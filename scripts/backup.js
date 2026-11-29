#!/usr/bin/env node
// Backs up metadata and objects. Safe while the service is running.
import path from 'node:path';
import { args, run, isMain, openContext } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/backup.js [directory] [--database-only] [--verify]\nDefault directory: BACKUP_DIR/<timestamp>';
  const cwd = process.cwd();
  const { values, positionals } = args({ 'database-only': { type: 'boolean' }, verify: { type: 'boolean' } }, usage);
  const { createBackup, verifyBackup } = await import('../src/services/backup.js');
  const ctx = await openContext({ migrations: false });
  try {
    const target = positionals[0] ? path.resolve(cwd, positionals[0]) : path.join(ctx.config.backupDir, new Date().toISOString().replace(/[:.]/g, '-'));
    const { manifest } = await createBackup(ctx, target, { databaseOnly: values['database-only'] });
    if (values.verify) await verifyBackup(target);
    const { audit } = await import('../src/services/audit.js');
    // A backup is an export of everything, so it is recorded (once the schema exists).
    if (manifest.schemaVersion) await audit(ctx, { username: 'cli' }, 'export.backup', { targetType: 'backup', target, detail: { databaseOnly: manifest.databaseOnly } });
    const rows = Object.values(manifest.tables).reduce((sum, t) => sum + t.rows, 0);
    console.log(`Backup written to ${target}\n${rows} database rows${manifest.databaseOnly ? '' : `, ${manifest.blobs.rows} blobs (${manifest.blobBytes} bytes)`}${values.verify ? ', verified' : ''}.`);
    console.log('The master key is not in the backup; keep it separately.');
  } finally { await ctx.close(); }
});
