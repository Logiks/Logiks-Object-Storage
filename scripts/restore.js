#!/usr/bin/env node
// Restores a backup. Stop the service first.
import fs from 'node:fs';
import path from 'node:path';
import { args, run, isMain, openContext } from './lib.js';

const running = file => {
  try { const pid = Number(fs.readFileSync(file, 'utf8')); process.kill(pid, 0); return pid; } catch { return null; }
};

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/restore.js <backup directory> [--force] [--database-only]\n  --force          replace a database that already holds data\n  --database-only  leave the stored blobs as they are';
  const cwd = process.cwd();
  const { values, positionals } = args({ force: { type: 'boolean' }, 'database-only': { type: 'boolean' } }, usage);
  if (positionals.length !== 1) { console.error(usage); process.exit(2); }
  const { restoreBackup } = await import('../src/services/backup.js');
  const ctx = await openContext({ migrations: false });
  try {
    // The updater restores while its own (maintenance-mode) service is running.
    const pid = running(path.join(ctx.config.dataDir, 'server.pid'));
    if (pid && !values.force) throw new Error(`The service appears to be running (process ${pid}). Stop it first.`);
    if (pid) console.error(`Warning: the service appears to be running (process ${pid}). Restart it after the restore.`);
    const result = await restoreBackup(ctx, path.resolve(cwd, positionals[0]), { force: values.force, databaseOnly: values['database-only'] });
    const { audit } = await import('../src/services/audit.js');
    await audit(ctx, { username: 'cli' }, 'backup.restore', { targetType: 'backup', target: positionals[0], detail: { rows: result.rows, blobs: result.blobs } });
    console.log(`Restored ${result.rows} database rows and ${result.blobs} blobs from the backup of ${result.createdAt}.`);
  } finally { await ctx.close(); }
});
