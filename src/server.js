// Entry point. It depends only on Node itself, so that it can still put the
// previous version back if a freshly installed one fails to start.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
process.umask(0o077);
if (fs.existsSync('.env')) process.loadEnvFile('.env');

const stateFile = path.resolve(process.env.DATA_DIR || './data', 'update-state.json');
let update = null;
try { update = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* no update has been run */ }
const save = () => fs.writeFileSync(stateFile, JSON.stringify(update, null, 2), { mode: 0o600 });

function rollBack(reason) {
  const note = message => { update.log.push(`${new Date().toISOString().slice(11, 19)} ${message}`); save(); console.error(message); };
  note(`The new version did not start: ${reason}`);
  update.pendingBoot = false;
  const run = (file, args) => execFileSync(file, args, { cwd: root, stdio: 'inherit', env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` } });
  try {
    run('git', ['reset', '--hard', '--quiet', update.from]);
    if (update.dependenciesChanged) run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund']);
    run(process.execPath, ['scripts/restore.js', '--database-only', '--force', update.backup]);
    update.status = 'rolled back';
    note('Rolled back to the previous version');
  } catch (e) {
    update.status = 'rollback failed';
    note(`Rollback failed: ${e.message}. Restore by hand from ${update.backup}`);
  }
}

try {
  const { main } = await import('./main.js');
  await main();
  if (update?.pendingBoot) {
    update.pendingBoot = false;
    update.log.push(`${new Date().toISOString().slice(11, 19)} The new version is running`);
    save();
  }
} catch (error) {
  console.error(`Could not start: ${error.message}`);
  if (update?.pendingBoot) rollBack(error.message);
  process.exit(1);
}
