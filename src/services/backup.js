// Backups are directories that work with either database driver:
//   manifest.json           what the backup contains, with checksums
//   database/<table>.ndjson one JSON row per line
//   blobs.ndjson            size and checksum of every blob
//   objects/<id>            the encrypted blobs (not in database-only backups)
// The master key is never included. Without it a backup cannot be read.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { TABLES, tableName, MIGRATIONS, LATEST_VERSION, migrate, schemaVersion } from '../db/schema.js';
import { BACKUP_LOCK } from '../storage/blobs.js';
import { VERSION } from '../version.js';

const FORMAT = 1;
const PAGE = 2000;
// Sessions are normally left out, so that a restore signs everybody out.
const BACKED_UP = Object.keys(TABLES).filter(name => name !== 'sessions');

async function writeLines(file, produce) {
  const hash = crypto.createHash('sha256');
  const handle = await fs.promises.open(file, 'wx', 0o600);
  let lines = 0;
  try {
    await produce(async rows => {
      if (!rows.length) return;
      const text = rows.map(row => JSON.stringify(row) + '\n').join('');
      hash.update(text); lines += rows.length;
      await handle.write(text);
    });
    await handle.sync();
  } finally { await handle.close(); }
  return { rows: lines, sha256: hash.digest('hex') };
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

const lines = file => readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });

// Takes the lock that makes the blob store defer deletions. Returns a release function.
export function lockBlobs(blobs) {
  const file = path.join(blobs.root, BACKUP_LOCK);
  try { fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (e) { throw e.code === 'EEXIST' ? new Error(`Another backup or update is running (remove ${file} if it is not)`) : e; }
  return () => fs.rmSync(file, { force: true });
}

// Safe to run while the service is running. withSessions is for update rollbacks,
// which should not sign everybody out.
export async function createBackup(ctx, destination, { databaseOnly = false, locked = false, withSessions = false } = {}) {
  const target = path.resolve(destination);
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`${target} already exists and is not empty`);
  fs.mkdirSync(path.join(target, 'database'), { recursive: true, mode: 0o700 });
  const release = locked ? () => {} : lockBlobs(ctx.blobs);
  try {
    const manifest = { format: FORMAT, createdAt: new Date().toISOString(), version: VERSION, schemaVersion: await schemaVersion(ctx.db), databaseOnly, tables: {} };
    const referenced = new Set();
    await ctx.db.tx(async q => {
      for (const name of withSessions ? Object.keys(TABLES) : BACKED_UP) {
        const spec = TABLES[name];
        const order = (spec.primary || ['id']).map(c => `\`${c}\``).join(',');
        manifest.tables[name] = await writeLines(path.join(target, 'database', `${name}.ndjson`), async write => {
          for (let offset = 0; ; offset += PAGE) {
            const rows = await q.all(`SELECT * FROM ${tableName(name)} ORDER BY ${order} LIMIT ${PAGE} OFFSET ${offset}`);
            if (name === 'objects') for (const row of rows) for (const part of JSON.parse(row.parts)) referenced.add(part[1]);
            if (name === 'upload_parts') for (const row of rows) referenced.add(row.blob_id);
            await write(rows);
            if (rows.length < PAGE) break;
          }
        });
      }
    }, { isolation: 'REPEATABLE READ', readOnly: true });

    if (!databaseOnly) {
      fs.mkdirSync(path.join(target, 'objects'), { mode: 0o700 });
      let bytes = 0;
      manifest.blobs = await writeLines(path.join(target, 'blobs.ndjson'), async write => {
        for (const id of referenced) {
          const copy = path.join(target, 'objects', id);
          await fs.promises.copyFile(ctx.blobs.pathOf(id), copy, fs.constants.COPYFILE_EXCL).catch(e => {
            throw e.code === 'ENOENT' ? new Error(`Blob ${id} is referenced by the database but missing on disk; run scripts/check.js`) : e;
          });
          await fs.promises.chmod(copy, 0o600);
          const { size } = await fs.promises.stat(copy);
          bytes += size;
          await write([{ id, size, sha256: await fileHash(copy) }]);
        }
      });
      manifest.blobBytes = bytes;
    }
    // Written last: a backup without a manifest is incomplete.
    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' });
    return { path: target, manifest };
  } finally { release(); }
}

export function readManifest(source) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8')); }
  catch { throw new Error(`${source} is not a complete backup: manifest.json is missing or unreadable`); }
  if (manifest.format !== FORMAT) throw new Error(`Unsupported backup format ${manifest.format}`);
  if (manifest.schemaVersion > LATEST_VERSION) throw new Error('The backup comes from a newer release');
  return manifest;
}

// Checks every file in a backup against its checksum.
export async function verifyBackup(source) {
  const manifest = readManifest(source);
  for (const [name, { sha256 }] of Object.entries(manifest.tables)) {
    if (!Object.hasOwn(TABLES, name)) throw new Error(`The backup contains an unknown table "${name}"`);
    if (await fileHash(path.join(source, 'database', `${name}.ndjson`)) !== sha256) throw new Error(`The backup is damaged: ${name}`);
  }
  if (!manifest.databaseOnly) {
    if (await fileHash(path.join(source, 'blobs.ndjson')) !== manifest.blobs.sha256) throw new Error('The backup is damaged: blob list');
    for await (const line of lines(path.join(source, 'blobs.ndjson'))) {
      const { id, sha256 } = JSON.parse(line);
      if (!/^[0-9a-f]{32}$/.test(id) || await fileHash(path.join(source, 'objects', id)) !== sha256) throw new Error(`The backup is damaged: blob ${id}`);
    }
  }
  return manifest;
}

// Replaces the database (and restores blobs). The service must be stopped.
// force is needed to overwrite a database that holds data.
export async function restoreBackup(ctx, source, { force = false, databaseOnly = false } = {}) {
  const manifest = await verifyBackup(source);
  const withBlobs = !databaseOnly && !manifest.databaseOnly;
  // Refuse before changing anything if this server's keys cannot read the backup.
  for await (const line of lines(path.join(source, 'database', 'tenants.ndjson'))) {
    const tenant = JSON.parse(line);
    ctx.keyring.tenantKey(tenant);
  }
  for await (const line of lines(path.join(source, 'database', 'settings.ndjson'))) {
    const row = JSON.parse(line);
    if (row.name === 'system_key') { const { wrapped, kekId } = JSON.parse(row.value); ctx.keyring.unwrap(wrapped, kekId, 'system'); }
  }
  const existing = await ctx.db.listTables();
  if (!force) {
    for (const table of ['tenants', 'users']) {
      if (existing.includes(table) && await ctx.db.get(`SELECT id FROM ${table} LIMIT 1`)) throw new Error('The database already holds data; use --force to replace it');
    }
  }
  let blobs = 0;
  if (withBlobs) {
    for await (const line of lines(path.join(source, 'blobs.ndjson'))) {
      const { id } = JSON.parse(line);
      const target = ctx.blobs.pathOf(id);
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const temp = path.join(ctx.blobs.tmpRoot, `${id}.upload`);
      await fs.promises.copyFile(path.join(source, 'objects', id), temp);
      await fs.promises.chmod(temp, 0o600);
      await fs.promises.rename(temp, target);
      blobs++;
    }
  }
  // Rebuild the tables as they were, then bring them up to date. Pre-0.2 tables are left alone.
  for (const table of existing) if (!table.startsWith('legacy_')) await ctx.db.exec(`DROP TABLE \`${table}\``);
  await migrate(ctx.db, MIGRATIONS.filter(m => m.version <= manifest.schemaVersion));
  let rows = 0;
  await ctx.db.tx(async q => {
    // The system key created while opening the database is replaced by the backed-up one.
    await q.run('DELETE FROM settings');
    for (const name of Object.keys(manifest.tables)) {
      const binary = Object.entries(TABLES[name].columns).filter(([, type]) => type === 'key').map(([column]) => column);
      for await (const line of lines(path.join(source, 'database', `${name}.ndjson`))) {
        const row = JSON.parse(line);
        for (const column of binary) row[column] = Buffer.from(row[column]);
        await q.insert(tableName(name), row);
        rows++;
      }
    }
  });
  await migrate(ctx.db);
  return { rows, blobs, createdAt: manifest.createdAt };
}
