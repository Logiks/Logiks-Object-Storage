// Health checks used by scripts/check.js.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { LATEST_VERSION, schemaVersion } from '../db/schema.js';
import { sealedSize } from '../crypto/chunked.js';
import { open, validateKey } from './objects.js';
import { referencedBlobs } from './cleanup.js';
import { loadSystemKey } from '../crypto/keyring.js';

// objects: false skips the stored data, for checking a freshly installed version.
export async function checkInstallation(ctx, { deep = false, objects: checkObjects = true } = {}) {
  const errors = [], warnings = [], notes = [];
  const { config, db } = ctx;
  const version = await schemaVersion(db);
  if (version !== LATEST_VERSION) errors.push(`Database schema is version ${version}; this release needs ${LATEST_VERSION}. Run scripts/migrate.js.`);
  else notes.push(`Database (${config.db.driver}) schema version ${version}`);

  const mode = file => fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : null;
  for (const file of [config.dataDir, config.storageRoot, config.tmpRoot, config.db.driver === 'sqlite' ? config.db.path : null]) {
    if (file && mode(file) !== null && mode(file) & 0o077) warnings.push(`${file} is readable by other users (mode ${mode(file).toString(8)})`);
  }
  if (config.tls) {
    try {
      const certificate = new crypto.X509Certificate(fs.readFileSync(config.tls.certFile));
      if (!certificate.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(config.tls.keyFile)))) errors.push('TLS_KEY_FILE does not match TLS_CERT_FILE');
      const days = Math.floor((Date.parse(certificate.validTo) - Date.now()) / 86400_000);
      if (days < 0) errors.push('The TLS certificate has expired');
      else if (days < 30) warnings.push(`The TLS certificate expires in ${days} days`);
      else notes.push(`TLS certificate valid for ${days} days`);
    } catch (e) { errors.push(`TLS files cannot be used: ${e.message}`); }
  } else if (config.requireHttps) notes.push('No TLS certificate: a trusted proxy must provide HTTPS');
  else warnings.push('REQUIRE_HTTPS is off: the API and console accept plain HTTP (development and UAT only)');
  if (config.allowHttp) warnings.push('ALLOW_HTTP is on: the plain-HTTP API port is open');
  if (version !== LATEST_VERSION) return { errors, warnings, notes };

  await loadSystemKey(db, ctx.keyring);
  let stale = 0;
  for (const tenant of await db.all('SELECT * FROM tenants')) {
    try { ctx.keyring.tenantKey(tenant); if (tenant.kek_id !== ctx.keyring.current.id) stale++; }
    catch (e) { errors.push(`Tenant "${tenant.name}": ${e.message}`); }
  }
  if (stale) warnings.push(`${stale} tenant key(s) are still wrapped by the previous master key; run scripts/rotate-key.js`);
  else if (config.previousMasterKey) warnings.push('All keys use the current master key; ENCRYPTION_MASTER_KEY_PREVIOUS can be removed');
  if (!await db.get("SELECT id FROM users WHERE role='superadmin' AND status='active' LIMIT 1")) warnings.push('There is no active superadmin; run scripts/create-superadmin.js');

  if (!checkObjects) return { errors, warnings, notes };

  // Every object: its blobs exist with the right length; with deep, it also decrypts.
  let objects = 0, offset = 0;
  for (;;) {
    const rows = await db.all(`SELECT bucket_id, \`key\`, size, sha256, parts FROM stored_objects ORDER BY bucket_id, \`key\` LIMIT 1000 OFFSET ${offset}`);
    if (!rows.length) break;
    offset += rows.length;
    for (const row of rows) {
      objects++;
      try {
        validateKey(row.key);
        if (!deep) { for (const [, id, size] of JSON.parse(row.parts)) if (fs.statSync(ctx.blobs.pathOf(id)).size !== sealedSize(size)) throw new Error('a blob has the wrong length'); continue; }
        const bucket = await db.get('SELECT * FROM buckets WHERE id=?', [row.bucket_id]);
        const handle = await open(ctx, bucket, row.key);
        try {
          const hash = crypto.createHash('sha256');
          for await (const chunk of handle.read()) hash.update(chunk);
          if (row.sha256 && hash.digest('hex') !== row.sha256) throw new Error('the content does not match its checksum');
        } finally { await handle.close(); }
      } catch (e) { errors.push(`Object ${row.bucket_id}/${row.key}: ${e.code === 'ENOENT' ? 'a blob is missing' : e.message}`); }
    }
  }
  notes.push(`${objects} object(s) ${deep ? 'decrypted and verified' : 'have their blobs (use --deep to decrypt them all)'}`);
  const wrong = await db.get(`SELECT COUNT(*) AS count FROM buckets b WHERE b.object_count <> (SELECT COUNT(*) FROM stored_objects o WHERE o.bucket_id=b.id)
    OR b.bytes_used <> (SELECT COALESCE(SUM(size),0) FROM stored_objects o WHERE o.bucket_id=b.id)`);
  if (Number(wrong.count)) errors.push(`${wrong.count} bucket(s) have wrong usage counters`);
  const used = await referencedBlobs(db);
  let orphans = 0;
  for await (const id of ctx.blobs.list()) if (!used.has(id)) orphans++;
  if (orphans) notes.push(`${orphans} unreferenced blob(s) awaiting cleanup`);
  const disk = fs.statfsSync(config.storageRoot);
  if (disk.bavail / disk.blocks < 0.05) warnings.push('Less than 5% of the storage disk is free');
  if ((await db.tableColumns('legacy_objects')).length) notes.push('Pre-0.2 data is present; see scripts/import-legacy.js');
  return { errors, warnings, notes };
}
