// A throwaway copy of the project, so scripts and updates never touch this
// checkout, its .env file or its data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function copyProject(target = fs.mkdtempSync(path.join(os.tmpdir(), 'los-project-'))) {
  fs.mkdirSync(target, { recursive: true });
  for (const name of ['src', 'scripts', 'public', 'package.json', 'package-lock.json', '.gitignore']) fs.cpSync(path.join(ROOT, name), path.join(target, name), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(target, 'node_modules'));
  return target;
}

// Only what the test passes in, plus what is needed to run programs.
export const cleanEnv = env => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...env });

export function script(dir, name, args, env) {
  const result = spawnSync(process.execPath, [path.join(dir, 'scripts', name), ...args], { cwd: dir, env: cleanEnv(env), encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, out: result.stdout, err: result.stderr, all: result.stdout + result.stderr };
}

export const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
