#!/usr/bin/env node
// Imports objects stored by releases before 0.2 into one application.
// The old files are only read, never changed or deleted.
import fs from 'node:fs';
import path from 'node:path';
import { args, run, isMain, openContext, ROOT } from './lib.js';

export async function importLegacy(ctx, app, { legacyRoot, legacyKey, rename = {}, dryRun = false, report = () => {} }) {
  const { getBucket, createBucket, validateBucketName } = await import('../src/services/buckets.js');
  const objects = await import('../src/services/objects.js');
  const { readLegacyEncrypted } = await import('../src/legacy/encryption.js');
  if (!(await ctx.db.tableColumns('legacy_objects')).length) throw new Error('There is no pre-0.2 data in this database');
  const result = { imported: 0, skipped: 0, failed: 0 };
  const root = path.resolve(legacyRoot);
  const buckets = new Map();
  for (let offset = 0; ; offset += 500) {
    const rows = await ctx.db.all(`SELECT * FROM legacy_objects ORDER BY bucket, \`key\` LIMIT 500 OFFSET ${offset}`);
    if (!rows.length) break;
    for (const row of rows) {
      const label = `${row.bucket}/${row.key}`;
      try {
        const name = rename[row.bucket] || row.bucket;
        validateBucketName(name);
        objects.validateKey(row.key);
        // The old release used the key as a path; stay inside the bucket's folder.
        const base = path.resolve(root, row.bucket) + path.sep;
        const file = path.resolve(root, row.bucket, row.key.replace(/^\/+/, ''));
        if (!file.startsWith(base) || !fs.realpathSync(file).startsWith(fs.realpathSync(base))) throw new Error('the file would be outside the old storage directory');
        if (dryRun) { await fs.promises.access(file); report(`would import ${label} into ${name}`); result.imported++; continue; }
        if (!buckets.has(name)) buckets.set(name, await getBucket(ctx, app.id, name).catch(e => { if (e.code !== 'NoSuchBucket') throw e; return createBucket(ctx, app, name); }));
        const bucket = buckets.get(name);
        const existing = await objects.head(ctx, bucket, row.key).catch(e => { if (e.code !== 'NoSuchKey') throw e; return null; });
        // Never replace something that is already there.
        if (existing) { result.skipped++; report(`skipped ${label}: ${name} already has this key`); continue; }
        const handle = await fs.promises.open(file, 'r');
        try {
          if (row.encrypted && !legacyKey) throw new Error('the file is encrypted: give the old master key');
          const source = row.encrypted
            ? readLegacyEncrypted(handle, legacyKey, 'object:' + path.relative(root, file).split(path.sep).join('/'))
            : handle.createReadStream({ autoClose: false });
          await objects.put(ctx, bucket, row.key, source, {
            contentType: row.content_type || undefined,
            verify: done => { if (done.sha256 !== row.sha256) throw new Error('the file does not match its recorded checksum'); }
          });
        } finally { await handle.close(); }
        result.imported++;
        report(`imported ${label} into ${name}`);
      } catch (e) { result.failed++; report(`FAILED ${label}: ${e.code === 'ENOENT' ? 'the file is missing' : e.message}`); }
    }
  }
  return result;
}

if (isMain(import.meta.url)) run(async () => {
  const usage = `Usage: node scripts/import-legacy.js --app <application id> [options]
  --legacy-root <dir>     old STORAGE_ROOT (default: the current STORAGE_ROOT)
  --rename old=new        import a bucket under another name (repeatable)
  --dry-run               only report what would happen
Encrypted old files are read with LEGACY_MASTER_KEY, or else ENCRYPTION_MASTER_KEY.`;
  const cwd = process.cwd();
  const { values } = args({ app: { type: 'string' }, 'legacy-root': { type: 'string' }, rename: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } }, usage);
  if (!values.app) { console.error(usage); process.exit(2); }
  const ctx = await openContext();
  try {
    const { getApplication } = await import('../src/services/applications.js');
    const { parseMasterKey } = await import('../src/config.js');
    const { audit } = await import('../src/services/audit.js');
    const app = await getApplication(ctx, values.app);
    const result = await importLegacy(ctx, app, {
      legacyRoot: values['legacy-root'] ? path.resolve(cwd, values['legacy-root']) : ctx.config.storageRoot,
      legacyKey: parseMasterKey(process.env.LEGACY_MASTER_KEY, 'LEGACY_MASTER_KEY') || ctx.config.masterKey,
      rename: Object.fromEntries((values.rename || []).map(pair => pair.split('='))),
      dryRun: values['dry-run'], report: line => console.log(line)
    });
    if (!values['dry-run']) await audit(ctx, { username: 'cli' }, 'object.legacy_import', { tenantId: app.tenant_id, targetType: 'application', target: app.name, detail: result });
    console.log(`\n${result.imported} ${values['dry-run'] ? 'to import' : 'imported'}, ${result.skipped} skipped, ${result.failed} failed. The old files were not changed.`);
    if (result.failed) process.exitCode = 1;
  } finally { await ctx.close(); }
});
