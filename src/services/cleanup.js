// Removes expired uploads, stray temporary files, unreferenced blobs, old
// sessions and old activity.
import fs from 'node:fs';
import path from 'node:path';
import { now } from '../util.js';
import { abortUpload } from './objects.js';
import { BACKUP_LOCK } from '../storage/blobs.js';

const ORPHAN_GRACE_MS = 60 * 60 * 1000;
// A lock this old was left behind by a backup that was killed.
const STALE_LOCK_MS = 24 * 60 * 60 * 1000;

export async function referencedBlobs(db) {
  return db.tx(async q => {
    const used = new Set((await q.all('SELECT blob_id FROM upload_parts')).map(r => r.blob_id));
    for (const row of await q.all('SELECT parts FROM stored_objects')) for (const part of JSON.parse(row.parts)) used.add(part[1]);
    return used;
  }, { isolation: 'REPEATABLE READ' });
}

export async function cleanup(ctx, { orphanGraceMs = ORPHAN_GRACE_MS, at = Date.now() } = {}) {
  const result = { uploads: 0, tempFiles: 0, orphans: 0 };
  const expiry = new Date(at - ctx.config.uploadExpiryHours * 3600_000).toISOString();
  for (const upload of await ctx.db.all('SELECT * FROM uploads WHERE created_at<?', [expiry])) {
    await abortUpload(ctx, upload).then(() => result.uploads++, e => { if (e.code !== 'NoSuchUpload' && e.code !== 'NoSuchApplication') throw e; });
  }
  for (const name of await fs.promises.readdir(ctx.blobs.tmpRoot)) {
    const file = path.join(ctx.blobs.tmpRoot, name);
    const stat = await fs.promises.stat(file).catch(() => null);
    // Writes in progress keep updating the modification time.
    if (stat?.isFile() && /\.(upload|part)$/.test(name) && at - stat.mtimeMs > ctx.config.uploadExpiryHours * 3600_000) { await fs.promises.rm(file, { force: true }); result.tempFiles++; }
  }
  const lock = path.join(ctx.blobs.root, BACKUP_LOCK);
  const locked = await fs.promises.stat(lock).catch(() => null);
  if (locked && at - locked.mtimeMs > STALE_LOCK_MS) await fs.promises.rm(lock, { force: true });
  if (!ctx.blobs.backupRunning()) {
    const old = [];
    for await (const id of ctx.blobs.list()) {
      const stat = await fs.promises.stat(ctx.blobs.pathOf(id)).catch(() => null);
      if (stat && at - stat.mtimeMs >= orphanGraceMs) old.push(id);
    }
    if (old.length) {
      const used = await referencedBlobs(ctx.db);
      const orphans = old.filter(id => !used.has(id));
      await ctx.blobs.remove(orphans);
      result.orphans = orphans.length;
    }
  }
  await ctx.db.run('DELETE FROM sessions WHERE expires_at<?', [now()]);
  await ctx.db.run('DELETE FROM activity WHERE hour<?', [new Date(at - ctx.config.activityRetentionDays * 86400_000).toISOString().slice(0, 13)]);
  return result;
}
