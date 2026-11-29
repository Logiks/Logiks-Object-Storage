// Updating from Git: check, back up, fast-forward, install, migrate, verify and
// restart, returning to the previous version if a step fails.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createBackup, lockBlobs } from './backup.js';
import { parseJson, now } from '../util.js';

const exec = promisify(execFile);
export const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const supervisor = (env = process.env) => env.pm_id !== undefined ? 'PM2' : env.INVOCATION_ID ? 'systemd' : null;
export const stateFile = config => path.join(config.dataDir, 'update-state.json');
export const readState = config => { try { return parseJson(fs.readFileSync(stateFile(config), 'utf8'), null); } catch { return null; } };
function writeState(config, state) {
  const temp = `${stateFile(config)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, stateFile(config));
}

export class Updater {
  // env is passed to child processes; repoDir and runtime can be replaced in tests.
  constructor(ctx, { repoDir = PROJECT_DIR, env = {}, runtime = process.env } = {}) {
    this.ctx = ctx; this.repoDir = repoDir; this.env = { ...process.env, ...env }; this.runtime = runtime; this.running = null;
  }
  async command(file, args, timeout = 10 * 60_000) {
    const env = { ...this.env, GIT_TERMINAL_PROMPT: '0', PATH: `${path.dirname(process.execPath)}${path.delimiter}${this.env.PATH || ''}` };
    try {
      const { stdout } = await exec(file, args, { cwd: this.repoDir, env, timeout, maxBuffer: 8 * 1024 * 1024 });
      return stdout.trim();
    } catch (e) {
      const output = String(e.stderr || e.stdout || e.message).trim().split('\n').slice(-15).join('\n');
      throw new Error(`${path.basename(file)} ${args.join(' ')} failed:\n${output}`);
    }
  }
  git(...args) { return this.command('git', args, 120_000); }

  async current() {
    return { commit: await this.git('rev-parse', 'HEAD'), subject: await this.git('log', '-1', '--format=%s'), branch: await this.git('rev-parse', '--abbrev-ref', 'HEAD') };
  }

  // Fetches and compares. "problem" explains why an update cannot be applied.
  async check() {
    if (!fs.existsSync(path.join(this.repoDir, '.git'))) throw new Error('This installation is not a Git checkout, so it cannot be updated from here');
    const { updateRemote: remote, updateBranch } = this.ctx.config;
    const current = await this.current();
    const branch = updateBranch || current.branch;
    for (const name of [remote, branch]) if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(name)) throw new Error(`"${name}" is not a valid remote or branch name`);
    await this.git('fetch', '--quiet', remote, branch);
    const target = await this.git('rev-parse', 'FETCH_HEAD');
    const [ahead, behind] = (await this.git('rev-list', '--left-right', '--count', `HEAD...${target}`)).split(/\s+/).map(Number);
    const dirty = await this.git('status', '--porcelain', '--untracked-files=no');
    let problem = null;
    if (current.branch === 'HEAD') problem = 'No branch is checked out';
    else if (current.branch !== branch) problem = `The checked-out branch is "${current.branch}", not "${branch}"`;
    else if (dirty) problem = 'Tracked files have local changes; commit or undo them first';
    else if (ahead && behind) problem = 'This installation and the remote have diverged; only fast-forward updates are applied';
    const commits = behind ? (await this.git('log', '--format=%h %s', '-n', '50', `HEAD..${target}`)).split('\n') : [];
    return { current, upstream: `${remote}/${branch}`, target, ahead, behind, commits, problem };
  }

  // The steps that run the new version's code. Tests replace individual ones.
  async install() { await this.command('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund']); }
  async migrate() { await this.command(process.execPath, ['scripts/migrate.js']); }
  async verify() { await this.command(process.execPath, ['scripts/check.js', '--verify']); }
  // Runs the restore script of whichever version is checked out.
  async restoreDatabase(backup) { await this.command(process.execPath, ['scripts/restore.js', '--database-only', '--force', backup]); }

  status() { return readState(this.ctx.config); }

  // Starts an update and returns once it is under way. done resolves when it ends.
  start({ restart } = {}) {
    if (this.running) throw new Error('An update is already running');
    this.running = this.apply(restart).finally(() => { this.running = null; });
    return this.running;
  }

  async apply(restart) {
    const { config } = this.ctx;
    const state = { status: 'running', startedAt: now(), finishedAt: null, from: null, to: null, backup: null, pendingBoot: false, log: [] };
    const save = () => writeState(config, state);
    const step = message => { state.log.push(`${now().slice(11, 19)} ${message}`); save(); this.ctx.log.info('Update', { step: message }); };
    let release = null, merged = false, installed = false, migrating = false, restarting = false;
    // Writes are refused, and blobs kept, so that restoring the database stays accurate.
    this.ctx.maintenance = true;
    try {
      step('Checking the repository');
      const found = await this.check();
      if (found.problem) throw new Error(found.problem);
      if (!found.behind) throw new Error('There is nothing to update');
      state.from = found.current.commit; state.to = found.target;
      release = lockBlobs(this.ctx.blobs);
      step('Backing up the database');
      state.backup = path.join(config.backupDir, `pre-update-${state.startedAt.replace(/[:.]/g, '-')}`);
      await createBackup(this.ctx, state.backup, { databaseOnly: true, locked: true, withSessions: true });
      step(`Fast-forwarding to ${state.to.slice(0, 10)}`);
      await this.git('merge', '--ff-only', '--quiet', state.to);
      merged = true;
      const changed = await this.git('diff', '--name-only', state.from, state.to);
      state.dependenciesChanged = changed.split('\n').some(f => f === 'package.json' || f === 'package-lock.json');
      if (state.dependenciesChanged) { step('Installing dependencies'); installed = true; await this.install(); }
      else step('Dependencies are unchanged');
      step('Migrating the database');
      migrating = true;
      await this.migrate();
      step('Verifying the new version');
      await this.verify();
      if (restart && supervisor(this.runtime)) {
        // The new process confirms the start; if it cannot start, it rolls back.
        state.pendingBoot = true; restarting = true;
        step(`Restarting under ${supervisor(this.runtime)}`);
      } else step('Installed. Restart the service to run the new version.');
      state.status = 'succeeded';
    } catch (error) {
      step(`Failed: ${error.message}`);
      state.status = 'failed';
      if (merged) {
        try {
          step(`Returning to ${state.from.slice(0, 10)}`);
          await this.git('reset', '--hard', '--quiet', state.from);
          if (installed) { step('Reinstalling the previous dependencies'); await this.install(); }
          if (migrating) { step('Restoring the database'); await this.restoreDatabase(state.backup); }
          step('Verifying the previous version');
          await this.verify();
          state.status = 'rolled back';
          step('Rolled back');
        } catch (rollback) {
          state.status = 'rollback failed';
          step(`Rollback failed: ${rollback.message}. Restore by hand from ${state.backup}`);
        }
      }
    } finally {
      state.finishedAt = now(); save();
      release?.();
      if (!restarting) this.ctx.maintenance = false;
    }
    if (restarting) restart();
    return state;
  }
}
