// Updating from Git, with a real remote, real migrations and real verification,
// including every kind of rollback.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { testContext, fixture, chunks, readObject } from './helpers.js';
import { copyProject, git, cleanEnv } from './project.js';
import { Updater, readState, stateFile } from '../src/services/updater.js';
import { schemaVersion, LATEST_VERSION } from '../src/db/schema.js';
import * as objects from '../src/services/objects.js';
import { testServer } from './http.js';
import { signedIn } from './console.js';

// A bare remote, a "developer" clone that pushes to it and the installed clone.
function repositories() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'los-update-'));
  const remote = path.join(base, 'remote.git'), dev = copyProject(path.join(base, 'dev')), installed = path.join(base, 'installed');
  git(base, 'init', '--bare', '--initial-branch=main', remote);
  // node_modules is a symlink here, which the "node_modules/" pattern does not match.
  fs.appendFileSync(path.join(dev, '.gitignore'), '\nnode_modules\n');
  git(dev, 'init', '--initial-branch=main');
  git(dev, 'add', '-A'); git(dev, 'commit', '-qm', 'first release'); git(dev, 'remote', 'add', 'origin', remote); git(dev, 'push', '-qu', 'origin', 'main');
  git(base, 'clone', '-q', remote, installed);
  fs.symlinkSync(path.join(dev, 'node_modules'), path.join(installed, 'node_modules'));
  const publish = (message, change) => {
    change(file => path.join(dev, file));
    git(dev, 'add', '-A'); git(dev, 'commit', '-qm', message); git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  };
  return { base, dev, installed, publish, head: () => git(installed, 'rev-parse', 'HEAD'), remove: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const append = (at, file, text) => fs.appendFileSync(at(file), text);
const addMigration = at => {
  const file = at('src/db/schema.js');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('export const LATEST_VERSION', `MIGRATIONS.push({ version: MIGRATIONS.length + 1, name: 'add a column', async up(db) {
  if (!(await db.tableColumns('buckets')).includes('note')) await db.exec('ALTER TABLE buckets ADD COLUMN note VARCHAR(20)');
} });
export const LATEST_VERSION`));
};
const breakStartup = at => append(at, 'src/app.js', '\nthis is not javascript\n');

async function installation(overrides) {
  const repos = repositories();
  const t = await testContext({ PORT: '0', CONSOLE_PORT: '0', HOST: '127.0.0.1', ...overrides });
  const f = await fixture(t.ctx);
  await objects.put(t.ctx, f.bucket, 'kept', chunks(Buffer.from('survives updates')));
  const updater = new Updater(t.ctx, { repoDir: repos.installed, env: t.env, runtime: {} });
  const intact = async () => {
    assert.equal(String(await readObject(objects, t.ctx, f.bucket, 'kept')), 'survives updates');
    assert.equal(t.ctx.maintenance, false);
    assert.equal(fs.existsSync(path.join(t.blobs.root, '.backup-lock')), false);
  };
  return { repos, t, f, updater, intact, async destroy() { await t.destroy(); repos.remove(); } };
}

describe('updates', { concurrency: false }, () => {
  let i;
  before(async () => { i = await installation(); });
  after(() => i.destroy());

  test('check reports new commits and refuses local changes', async () => {
    assert.deepEqual([(await i.updater.check()).behind, (await i.updater.check()).problem], [0, null]);
    i.repos.publish('second release', at => append(at, 'src/version.js', '// second\n'));
    const found = await i.updater.check();
    assert.equal(found.behind, 1);
    assert.match(found.commits[0], /second release/);
    append(f => path.join(i.repos.installed, f), 'src/version.js', '// edited by hand\n');
    assert.match((await i.updater.check()).problem, /local changes/);
    const before = i.repos.head();
    const state = await i.updater.start();
    assert.equal(state.status, 'failed');
    assert.equal(i.repos.head(), before);
    assert.match(fs.readFileSync(path.join(i.repos.installed, 'src/version.js'), 'utf8'), /edited by hand/, 'local changes are never discarded');
    git(i.repos.installed, 'checkout', '-q', '--', 'src/version.js');
    await i.intact();
  });

  test('a good update is applied after a backup', async () => {
    const state = await i.updater.start();
    assert.equal(state.status, 'succeeded', state.log.join('\n'));
    assert.equal(i.repos.head(), state.to);
    assert.ok(fs.existsSync(path.join(state.backup, 'manifest.json')));
    assert.match(state.log.join('\n'), /Dependencies are unchanged/);
    assert.equal(readState(i.t.config).status, 'succeeded');
    await i.intact();
  });

  test('a version that cannot start is rolled back', async () => {
    const before = i.repos.head();
    i.repos.publish('broken release', breakStartup);
    const state = await i.updater.start();
    assert.equal(state.status, 'rolled back', state.log.join('\n'));
    assert.equal(i.repos.head(), before);
    assert.match(state.log.join('\n'), /Failed: .*check\.js --verify/s);
    await i.intact();
  });

  test('a failure after a migration restores the database', async () => {
    const before = i.repos.head();
    i.repos.publish('fix', at => fs.writeFileSync(at('src/app.js'), fs.readFileSync(at('src/app.js'), 'utf8').replace('\nthis is not javascript\n', '')));
    i.repos.publish('schema change then breakage', at => { addMigration(at); breakStartup(at); });
    let migrated = 0;
    const migrate = i.updater.migrate;
    i.updater.migrate = async function () { await migrate.call(this); migrated = await schemaVersion(i.t.db); };
    const state = await i.updater.start();
    i.updater.migrate = migrate;
    assert.equal(migrated, LATEST_VERSION + 1, state.log.join('\n'));
    assert.equal(state.status, 'rolled back', state.log.join('\n'));
    assert.equal(i.repos.head(), before);
    assert.equal(await schemaVersion(i.t.db), LATEST_VERSION);
    assert.equal((await i.t.db.tableColumns('buckets')).includes('note'), false);
    await i.intact();
  });

  test('dependency changes are installed, and reinstalled on rollback', async () => {
    i.repos.publish('repair', at => fs.writeFileSync(at('src/app.js'), fs.readFileSync(at('src/app.js'), 'utf8').replace('\nthis is not javascript\n', '')));
    i.repos.publish('new dependency', at => append(at, 'package.json', '\n'));
    let installs = 0;
    // npm is not run here; a failing install must still roll back.
    i.updater.install = async () => { if (++installs === 1) throw new Error('registry unreachable'); };
    const before = i.repos.head();
    const state = await i.updater.start();
    assert.equal(state.status, 'rolled back', state.log.join('\n'));
    assert.deepEqual([installs, i.repos.head()], [2, before]);
    i.updater.install = async () => { installs++; };
    assert.equal((await i.updater.start()).status, 'succeeded');
    assert.equal(installs, 3);
    assert.equal(await schemaVersion(i.t.db), LATEST_VERSION + 1);
    await i.intact();
  });

  test('diverged histories are refused', async () => {
    const dir = i.repos.installed;
    append(f => path.join(dir, f), 'src/version.js', '// local commit\n');
    git(dir, 'commit', '-qam', 'local');
    i.repos.publish('upstream', at => append(at, 'src/log.js', '// upstream\n'));
    assert.match((await i.updater.check()).problem, /diverged/);
    const before = i.repos.head();
    assert.equal((await i.updater.start()).status, 'failed');
    assert.equal(i.repos.head(), before);
  });
});

test('restart is requested only under a supervisor, and rollback failures are reported', async () => {
  const i = await installation();
  try {
    i.repos.publish('two', at => append(at, 'src/version.js', '// 2\n'));
    let restarts = 0;
    i.updater.runtime = { pm_id: '0' };
    const state = await i.updater.start({ restart: () => restarts++ });
    assert.deepEqual([state.status, state.pendingBoot, restarts, i.t.ctx.maintenance], ['succeeded', true, 1, true]);
    i.t.ctx.maintenance = false;
    i.repos.publish('three', at => append(at, 'src/version.js', '// 3\n'));
    i.updater.verify = async () => { throw new Error('nothing works'); };
    const failed = await i.updater.start();
    assert.equal(failed.status, 'rollback failed');
    assert.match(failed.log.at(-1), /Restore by hand from/);
  } finally { await i.destroy(); }
});

test('a version that fails on its first real start rolls itself back', async () => {
  const i = await installation();
  try {
    const before = i.repos.head();
    i.repos.publish('breaks only when started', at => { addMigration(at); append(at, 'src/main.js', '\nthrow new Error("boot failure");\n'); });
    i.updater.verify = async () => {};
    i.updater.runtime = { INVOCATION_ID: 'x' };
    const state = await i.updater.start({ restart: () => {} });
    assert.equal(state.pendingBoot, true, state.log.join('\n'));
    assert.equal(await schemaVersion(i.t.db), LATEST_VERSION + 1);
    // What the supervisor does next: start the new code.
    const code = await new Promise(resolve => spawn(process.execPath, ['src/server.js'], { cwd: i.repos.installed, env: cleanEnv(i.t.env), stdio: 'ignore' }).on('exit', resolve));
    assert.equal(code, 1);
    const after = JSON.parse(fs.readFileSync(stateFile(i.t.config), 'utf8'));
    assert.equal(after.status, 'rolled back', after.log.join('\n'));
    assert.equal(i.repos.head(), before);
    assert.equal(await schemaVersion(i.t.db), LATEST_VERSION);
    i.t.ctx.maintenance = false;
    await i.intact();
  } finally { await i.destroy(); }
});

test('the server starts, reports ready and stops cleanly', async () => {
  const i = await installation();
  try {
    const child = spawn(process.execPath, ['src/server.js'], { cwd: i.repos.installed, env: cleanEnv({ ...i.t.env, LOG_LEVEL: 'info' }) });
    let output = '';
    await new Promise((resolve, reject) => {
      child.stdout.on('data', d => { output += d; if (output.includes('Object Storage listening')) resolve(); });
      child.on('exit', code => reject(new Error(`exited ${code}: ${output}`)));
    });
    await new Promise(r => setTimeout(r, 200));
    const exited = new Promise(resolve => child.removeAllListeners('exit').on('exit', resolve));
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.equal(fs.existsSync(path.join(i.t.dir, 'server.pid')), false);
    assert.equal(output.includes(i.t.env.ENCRYPTION_MASTER_KEY), false);
  } finally { await i.destroy(); }
});

test('the updates page: superadmin only, switched on explicitly, typed confirmation, no password', async () => {
  const off = await testServer();
  const on = await testServer({ ALLOW_WEB_UPDATE: 'true' });
  const repos = repositories();
  try {
    const rootOff = await signedIn(off, 'root');
    assert.deepEqual((await rootOff.get('/updates')).json, { enabled: false });
    assert.equal((await rootOff.post('/updates/apply', { confirm: 'update' })).json.code, 'WebUpdateDisabled');
    const f = await fixture(on.ctx);
    const tenantAdmin = await signedIn(on, 'tenant-admin', { role: 'tenantadmin', tenantId: f.tenant.id });
    for (const res of [await tenantAdmin.get('/updates'), await tenantAdmin.post('/updates/check'), await tenantAdmin.post('/updates/restart', { confirm: 'restart' })]) assert.equal(res.status, 403);
    const root = await signedIn(on, 'root');
    let restarted = 0;
    on.ctx.restart = () => restarted++;
    on.ctx.updater = new Updater(on.ctx, { repoDir: repos.installed, env: on.env, runtime: {} });
    for (const path of ['apply', 'restart']) assert.equal((await root.post(`/updates/${path}`)).json.code, 'ConfirmationRequired');
    assert.equal((await root.call('POST', '/updates/check', { body: {}, headers: { 'x-csrf-token': 'wrong' } })).json.code, 'BadCsrfToken');
    repos.publish('console update', at => append(at, 'src/version.js', '// ui\n'));
    assert.equal((await root.post('/updates/check')).json.behind, 1);
    assert.equal((await root.post('/updates/restart', { confirm: 'restart' })).json.code, 'NoSupervisor');
    assert.equal((await root.post('/updates/apply', { confirm: 'update' })).status, 202);
    // While it runs, nothing else can be changed.
    assert.equal((await root.post('/tenants', { name: 'during' })).status, 503);
    assert.equal((await on.request('PUT', '/api/v1/buckets/during')).status, 503);
    await on.ctx.updater.running;
    assert.equal((await root.get('/updates')).json.run.status, 'succeeded');
    on.ctx.updater.runtime = { pm_id: '1' };
    assert.equal((await root.post('/updates/restart', { confirm: 'restart' })).status, 202);
    assert.equal(restarted, 1);
    await new Promise(r => setTimeout(r, 100));
    const actions = (await root.get('/audit?action=update.')).json.entries.map(e => e.action);
    for (const action of ['update.check', 'update.apply', 'update.finish', 'update.restart']) assert.ok(actions.includes(action), action);
  } finally { await off.destroy(); await on.destroy(); repos.remove(); }
});
