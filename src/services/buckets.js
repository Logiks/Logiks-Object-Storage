import { badRequest, conflict, notFound } from '../errors.js';
import { newId, now } from '../util.js';
import { lockScope, checkBucketQuota } from './quotas.js';

export function validateBucketName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) || name.includes('..')) {
    throw badRequest('Bucket names are 3 to 63 characters: lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit', 'InvalidBucketName');
  }
  return name;
}

// Buckets are always looked up within one application, so others' buckets do not exist.
export async function getBucket(ctx, appId, name) {
  const bucket = await ctx.db.get('SELECT * FROM buckets WHERE app_id=? AND name=?', [appId, String(name)]);
  if (!bucket) throw notFound('Bucket', 'NoSuchBucket');
  return bucket;
}

export const listBuckets = (ctx, appId) => ctx.db.all('SELECT * FROM buckets WHERE app_id=? ORDER BY name', [appId]);

export async function createBucket(ctx, app, name) {
  validateBucketName(name);
  const row = { id: newId(), tenant_id: app.tenant_id, app_id: app.id, name, object_count: 0, bytes_used: 0, created_at: now() };
  await ctx.db.tx(async q => {
    const scope = await lockScope(q, app.tenant_id, app.id);
    if (await q.get('SELECT id FROM buckets WHERE app_id=? AND name=?', [app.id, name])) throw conflict('The bucket already exists', 'BucketAlreadyExists');
    await checkBucketQuota(q, scope);
    await q.insert('buckets', row);
  });
  return row;
}

// Unfinished uploads are discarded along with an otherwise empty bucket.
export async function deleteBucket(ctx, bucket) {
  const blobs = await ctx.db.tx(async q => {
    await lockScope(q, bucket.tenant_id, bucket.app_id, { requireActive: false });
    if (await q.get('SELECT bucket_id FROM stored_objects WHERE bucket_id=? LIMIT 1', [bucket.id])) throw conflict('The bucket is not empty', 'BucketNotEmpty');
    const parts = await q.all('SELECT p.blob_id FROM upload_parts p JOIN uploads u ON u.upload_id=p.upload_id WHERE u.bucket_id=?', [bucket.id]);
    await q.run('DELETE FROM upload_parts WHERE upload_id IN (SELECT upload_id FROM uploads WHERE bucket_id=?)', [bucket.id]);
    await q.run('DELETE FROM uploads WHERE bucket_id=?', [bucket.id]);
    await q.run('DELETE FROM buckets WHERE id=?', [bucket.id]);
    return parts.map(p => p.blob_id);
  });
  await ctx.blobs.remove(blobs);
}
