// Object storage: encryption, quotas, conditions, listing and multipart uploads.
// Every function takes a bucket row that the caller has already authorised.
import crypto from 'node:crypto';
import mime from 'mime-types';
import { AppError, badRequest, notFound, preconditionFailed, quotaExceeded, tooLarge } from '../errors.js';
import { newId, now, parseJson } from '../util.js';
import { context, seal, unseal } from '../crypto/keyring.js';
import { MAX_KEY_BYTES } from '../db/schema.js';
import { lockScope, checkQuota, bytesAvailable, objectSizeLimit } from './quotas.js';

export const MAX_PARTS = 10000;
const noSuchKey = () => notFound('Object', 'NoSuchKey');
const noSuchUpload = () => notFound('Upload', 'NoSuchUpload');

export function validateKey(key) {
  if (typeof key !== 'string' || !key) throw badRequest('Object key required', 'InvalidKey');
  if (!key.isWellFormed() || key.includes('\0')) throw badRequest('Object key is not valid UTF-8 text', 'InvalidKey');
  if (Buffer.byteLength(key) > MAX_KEY_BYTES) throw badRequest(`Object key too long (at most ${MAX_KEY_BYTES} bytes)`, 'KeyTooLong');
  return key;
}

export function validateContentType(value, key) {
  const type = value || mime.lookup(key) || 'application/octet-stream';
  if (type.length > 255 || !/^[\x20-\x7e]+$/.test(type)) throw badRequest('Content-Type is not valid');
  return type;
}

// User metadata: up to 2 KB of names and printable values.
export function validateMetadata(metadata = {}) {
  let total = 0;
  for (const [name, value] of Object.entries(metadata)) {
    if (!/^[a-z0-9-]{1,64}$/.test(name) || typeof value !== 'string' || !/^[\x20-\x7e]*$/.test(value)) throw badRequest('Metadata names must be a-z, 0-9 or hyphen and values printable ASCII');
    total += name.length + value.length;
  }
  if (total > 2048) throw badRequest('Metadata is larger than 2 KB', 'MetadataTooLarge');
  return metadata;
}

// Everything the object's data key is bound to, so database tampering is detected.
const objectAad = row => context('object', row.tenant_id, row.bucket_id, row.key, row.version_id, Number(row.size), row.etag, row.content_type, row.metadata, row.parts);
const uploadAad = row => context('upload', row.tenant_id, row.bucket_id, row.key, row.version_id);
const binding = (row, partNumber) => [row.tenant_id, row.bucket_id, row.key, row.version_id, partNumber];
const objectBlobs = row => JSON.parse(row.parts).map(part => part[1]);

export async function head(ctx, bucket, key, q = ctx.db) {
  const row = await q.get('SELECT * FROM stored_objects WHERE bucket_id=? AND `key`=?' + (q === ctx.db ? '' : q.lock), [bucket.id, Buffer.from(validateKey(key))]);
  if (!row) throw noSuchKey();
  return row;
}
const find = async (ctx, bucket, key, q) => head(ctx, bucket, key, q).catch(e => { if (e.code === 'NoSuchKey') return null; throw e; });

// conditions: { ifMatch, ifNoneMatch } for writes.
export function checkWriteConditions({ ifMatch, ifNoneMatch } = {}, existing) {
  if (ifNoneMatch !== undefined) {
    if (ifNoneMatch !== '*') throw new AppError(400, 'InvalidRequest', 'Only If-None-Match: * is supported for writes');
    if (existing) throw preconditionFailed();
  }
  if (ifMatch !== undefined && (!existing || (ifMatch !== '*' && ifMatch !== existing.etag))) throw preconditionFailed();
}

// Counts and hashes plaintext on its way to disk, enforcing the size limits.
function measure(source, { limit, available, expected, verify }) {
  const hash = crypto.createHash('sha256');
  const result = { size: 0, sha256: null };
  result.stream = (async function* () {
    for await (const chunk of source) {
      result.size += chunk.length;
      if (result.size > limit) throw tooLarge('The object exceeds the maximum object size');
      if (result.size > available) throw quotaExceeded('Storage quota exceeded');
      hash.update(chunk);
      yield chunk;
    }
    if (expected !== undefined && result.size !== expected) throw badRequest('The body length does not match Content-Length', 'IncompleteBody');
    result.sha256 = hash.digest('hex');
    verify?.(result);
  })();
  return result;
}

// Reads the scope and limits before any data is accepted.
async function admit(ctx, bucket, { declaredLength, replacedBytes = 0, excludeUpload }) {
  const scope = await ctx.db.tx(async q => {
    const rows = await lockScope(q, bucket.tenant_id, bucket.app_id);
    const free = await bytesAvailable(q, rows, excludeUpload);
    return { ...rows, available: free + replacedBytes };
  });
  scope.limit = objectSizeLimit(ctx.config, scope);
  if (declaredLength !== undefined && declaredLength > scope.limit) throw tooLarge('The object exceeds the maximum object size');
  if (declaredLength !== undefined && declaredLength > scope.available) throw quotaExceeded('Storage quota exceeded');
  return scope;
}

// Writes the object row inside a transaction and returns the blobs it replaced.
async function commitObject(ctx, q, scope, bucket, row, conditions, excludeUpload) {
  if (!await q.get('SELECT id FROM buckets WHERE id=?' + q.lock, [bucket.id])) throw notFound('Bucket', 'NoSuchBucket');
  const existing = await find(ctx, bucket, row.key, q);
  checkWriteConditions(conditions, existing);
  const bytes = row.size - Number(existing?.size || 0), objects = existing ? 0 : 1;
  await checkQuota(q, scope, { bytes, objects, excludeUpload });
  const stored = { ...row, key: Buffer.from(row.key), created_at: existing?.created_at || row.updated_at };
  await q.upsert('stored_objects', stored, ['bucket_id', 'key'], ['version_id', 'size', 'sha256', 'etag', 'content_type', 'metadata', 'parts', 'dek_sealed', 'updated_at']);
  await q.run('UPDATE buckets SET object_count=object_count+?, bytes_used=bytes_used+? WHERE id=?', [objects, bytes, bucket.id]);
  row.created_at = stored.created_at;
  return existing ? objectBlobs(existing) : [];
}

export async function put(ctx, bucket, key, source, { declaredLength, contentType, metadata, conditions, verify } = {}) {
  validateKey(key);
  const type = validateContentType(contentType, key);
  validateMetadata(metadata);
  const existing = await find(ctx, bucket, key);
  checkWriteConditions(conditions, existing);
  const scope = await admit(ctx, bucket, { declaredLength, replacedBytes: Number(existing?.size || 0) });
  const dataKey = crypto.randomBytes(32);
  const row = { bucket_id: bucket.id, key, tenant_id: bucket.tenant_id, app_id: bucket.app_id, version_id: newId() };
  const measured = measure(source, { ...scope, expected: declaredLength, verify });
  const blobId = await ctx.blobs.write(measured.stream, dataKey, binding(row, 0));
  try {
    Object.assign(row, { size: measured.size, sha256: measured.sha256, etag: `"${measured.sha256}"`, content_type: type, metadata: JSON.stringify(metadata || {}), parts: JSON.stringify([[0, blobId, measured.size]]), updated_at: now() });
    row.dek_sealed = seal(ctx.keyring.tenantKey(scope.tenant), dataKey, objectAad(row));
    const replaced = await ctx.db.tx(async q => commitObject(ctx, q, await lockScope(q, bucket.tenant_id, bucket.app_id), bucket, row, conditions));
    await ctx.blobs.remove(replaced);
    return row;
  } catch (e) { await ctx.blobs.remove([blobId]); throw e; }
}

// Returns { row, read(start, end), close() }. close() must always be called.
export async function open(ctx, bucket, key) {
  for (let attempt = 1; ; attempt++) {
    const row = await head(ctx, bucket, key);
    const parts = JSON.parse(row.parts);
    const close = ctx.blobs.retain(parts.map(p => p[1]));
    try {
      const tenant = await ctx.db.get('SELECT * FROM tenants WHERE id=?', [bucket.tenant_id]);
      // The row must belong to the authorised bucket for this to succeed.
      const dataKey = unseal(ctx.keyring.tenantKey(tenant), row.dek_sealed, objectAad({ ...row, tenant_id: bucket.tenant_id, bucket_id: bucket.id }));
      for (const [, blobId, size] of parts) await ctx.blobs.verifyLength(blobId, size);
      const total = Number(row.size);
      const read = async function* (start = 0, end = total - 1) {
        let offset = 0;
        for (const [partNumber, blobId, size] of parts) {
          // An empty object still authenticates its single empty chunk.
          if (!total || (offset + size > start && offset <= end)) {
            yield* ctx.blobs.read(blobId, dataKey, binding(row, partNumber), size, Math.max(start - offset, 0), Math.min(end - offset, size - 1));
          }
          offset += size;
        }
      };
      return { row, read, close };
    } catch (e) {
      await close();
      // The object may have been replaced between reading its row and its blobs.
      if (e.code !== 'ENOENT' || attempt >= 3) throw e;
    }
  }
}

export async function remove(ctx, bucket, key) {
  validateKey(key);
  const blobs = await ctx.db.tx(async q => {
    await lockScope(q, bucket.tenant_id, bucket.app_id, { requireActive: false });
    const row = await find(ctx, bucket, key, q);
    if (!row) return null;
    await q.run('DELETE FROM stored_objects WHERE bucket_id=? AND `key`=?', [bucket.id, Buffer.from(key)]);
    await q.run('DELETE FROM public_links WHERE bucket_id=? AND `key`=?', [bucket.id, Buffer.from(key)]);
    await q.run('UPDATE buckets SET object_count=object_count-1, bytes_used=bytes_used-? WHERE id=?', [Number(row.size), bucket.id]);
    return objectBlobs(row);
  });
  if (blobs) await ctx.blobs.remove(blobs);
  return Boolean(blobs);
}

// Copies within one application. The data is re-encrypted for its new name.
export async function copy(ctx, sourceBucket, sourceKey, bucket, key, { contentType, metadata, conditions, ifSourceMatch } = {}) {
  const source = await open(ctx, sourceBucket, sourceKey);
  try {
    if (ifSourceMatch !== undefined && ifSourceMatch !== source.row.etag) throw preconditionFailed();
    return await put(ctx, bucket, key, source.read(), {
      declaredLength: Number(source.row.size), conditions,
      contentType: contentType || source.row.content_type, metadata: metadata || parseJson(source.row.metadata, {})
    });
  } finally { await source.close(); }
}

// The smallest byte string greater than every string starting with prefix.
function after(prefix) {
  for (let i = prefix.length - 1; i >= 0; i--) {
    if (prefix[i] < 0xff) { const out = Buffer.from(prefix.subarray(0, i + 1)); out[i]++; return out; }
  }
  return null;
}

const encodeCursor = (from, exclusive) => Buffer.from(JSON.stringify([from.toString('base64'), exclusive])).toString('base64url');
function decodeCursor(cursor) {
  const value = parseJson(Buffer.from(String(cursor), 'base64url').toString(), null);
  if (!Array.isArray(value) || typeof value[0] !== 'string') throw badRequest('Invalid cursor');
  return { from: Buffer.from(value[0], 'base64'), exclusive: Boolean(value[1]) };
}

// Lists keys in byte order. With a delimiter, keys sharing a segment are grouped.
export async function list(ctx, bucket, { prefix = '', delimiter = '', limit = 100, cursor, startAfter } = {}) {
  limit = Math.min(Math.max(Math.trunc(Number(limit)) || 100, 1), 1000);
  const start = Buffer.from(prefix), end = start.length ? after(start) : null;
  let from = start, exclusive = false;
  const advance = (candidate, strict) => {
    const order = Buffer.compare(candidate, from);
    if (order > 0 || (order === 0 && strict)) { from = candidate; exclusive = strict; }
  };
  if (startAfter) advance(Buffer.from(startAfter), true);
  if (cursor) { const c = decodeCursor(cursor); advance(c.from, c.exclusive); }

  const objects = [], commonPrefixes = [];
  const query = size => ctx.db.all(
    `SELECT \`key\`,size,content_type,etag,created_at,updated_at FROM stored_objects WHERE bucket_id=? AND \`key\`${exclusive ? '>' : '>='}?${end ? ' AND `key`<?' : ''} ORDER BY \`key\` LIMIT ${Number(size)}`,
    [bucket.id, from, ...(end ? [end] : [])]);
  let done = false;
  while (!done && objects.length + commonPrefixes.length < limit) {
    const batch = Math.min(limit - objects.length - commonPrefixes.length, 500);
    const rows = await query(batch);
    done = rows.length < batch;
    for (const row of rows) {
      const split = delimiter ? row.key.indexOf(delimiter, prefix.length) : -1;
      if (split >= 0) {
        const group = row.key.slice(0, split + delimiter.length);
        commonPrefixes.push(group);
        // Jump past every other key in the group.
        const next = after(Buffer.from(group));
        done = !next;
        if (next) { from = next; exclusive = false; }
        break;
      }
      objects.push({ ...row, size: Number(row.size) });
      from = Buffer.from(row.key); exclusive = true;
    }
  }
  const more = !done && (await query(1)).length > 0;
  return { objects, commonPrefixes, nextCursor: more ? encodeCursor(from, exclusive) : null };
}

// ---- Multipart uploads ----

export async function getUpload(ctx, appId, uploadId, q = ctx.db) {
  const upload = await q.get('SELECT * FROM uploads WHERE upload_id=? AND app_id=?' + (q === ctx.db ? '' : q.lock), [String(uploadId), appId]);
  if (!upload) throw noSuchUpload();
  return upload;
}

export async function createUpload(ctx, bucket, key, { contentType, metadata } = {}) {
  validateKey(key);
  const upload = { upload_id: 'up_' + newId(), tenant_id: bucket.tenant_id, app_id: bucket.app_id, bucket_id: bucket.id, key, version_id: newId(), content_type: validateContentType(contentType, key), metadata: JSON.stringify(validateMetadata(metadata) || {}), created_at: now() };
  await ctx.db.tx(async q => {
    const { tenant } = await lockScope(q, bucket.tenant_id, bucket.app_id);
    if (!await q.get('SELECT id FROM buckets WHERE id=?', [bucket.id])) throw notFound('Bucket', 'NoSuchBucket');
    upload.dek_sealed = seal(ctx.keyring.tenantKey(tenant), crypto.randomBytes(32), uploadAad(upload));
    await q.insert('uploads', { ...upload, key: Buffer.from(key) });
  });
  return upload;
}

const uploadKey = async (ctx, upload) => unseal(ctx.keyring.tenantKey(await ctx.db.get('SELECT * FROM tenants WHERE id=?', [upload.tenant_id])), upload.dek_sealed, uploadAad(upload));

export async function putPart(ctx, upload, partNumber, source, { declaredLength, verify } = {}) {
  const number = Number(partNumber);
  if (!Number.isInteger(number) || number < 1 || number > MAX_PARTS) throw badRequest('Part numbers run from 1 to 10000', 'InvalidPartNumber');
  const previous = await ctx.db.get('SELECT size FROM upload_parts WHERE upload_id=? AND part_number=?', [upload.upload_id, number]);
  const scope = await admit(ctx, { tenant_id: upload.tenant_id, app_id: upload.app_id }, { declaredLength, replacedBytes: Number(previous?.size || 0) });
  const measured = measure(source, { ...scope, expected: declaredLength, verify });
  const blobId = await ctx.blobs.write(measured.stream, await uploadKey(ctx, upload), binding(upload, number));
  try {
    const replaced = await ctx.db.tx(async q => {
      const rows = await lockScope(q, upload.tenant_id, upload.app_id);
      await getUpload(ctx, upload.app_id, upload.upload_id, q);
      const old = await q.get('SELECT blob_id,size FROM upload_parts WHERE upload_id=? AND part_number=?', [upload.upload_id, number]);
      // Pending bytes already include the part being replaced.
      await checkQuota(q, rows, { bytes: measured.size - Number(old?.size || 0) });
      await q.upsert('upload_parts', { upload_id: upload.upload_id, part_number: number, tenant_id: upload.tenant_id, app_id: upload.app_id, blob_id: blobId, size: measured.size, sha256: measured.sha256, created_at: now() },
        ['upload_id', 'part_number'], ['blob_id', 'size', 'sha256', 'created_at']);
      return old ? [old.blob_id] : [];
    });
    await ctx.blobs.remove(replaced);
  } catch (e) { await ctx.blobs.remove([blobId]); throw e; }
  return { partNumber: number, size: measured.size, sha256: measured.sha256, etag: `"${measured.sha256}"` };
}

export async function listParts(ctx, upload) {
  const rows = await ctx.db.all('SELECT part_number,size,sha256,created_at FROM upload_parts WHERE upload_id=? ORDER BY part_number', [upload.upload_id]);
  return rows.map(r => ({ partNumber: r.part_number, size: Number(r.size), sha256: r.sha256, etag: `"${r.sha256}"`, createdAt: r.created_at }));
}

export async function listUploads(ctx, bucket) {
  return ctx.db.all('SELECT upload_id AS uploadId,`key`,created_at AS createdAt FROM uploads WHERE bucket_id=? ORDER BY created_at LIMIT 1000', [bucket.id]);
}

// requested: optional [{ partNumber, etag }] in ascending order; by default every part.
export async function completeUpload(ctx, upload, { parts: requested, conditions } = {}) {
  if (requested !== undefined) {
    if (!Array.isArray(requested) || !requested.length || requested.length > MAX_PARTS) throw badRequest('parts must be a non-empty list', 'InvalidPart');
    if (requested.some((p, i) => !p || !Number.isInteger(p.partNumber) || (i && p.partNumber <= requested[i - 1].partNumber))) throw badRequest('parts must be listed in ascending part number order', 'InvalidPartOrder');
  }
  const dataKey = await uploadKey(ctx, upload);
  const bucket = { id: upload.bucket_id, tenant_id: upload.tenant_id, app_id: upload.app_id };
  const { row, unused } = await ctx.db.tx(async q => {
    const scope = await lockScope(q, upload.tenant_id, upload.app_id);
    await getUpload(ctx, upload.app_id, upload.upload_id, q);
    const stored = await q.all('SELECT * FROM upload_parts WHERE upload_id=? ORDER BY part_number', [upload.upload_id]);
    const byNumber = new Map(stored.map(p => [p.part_number, p]));
    const chosen = requested ? requested.map(r => {
      const part = byNumber.get(r.partNumber);
      if (!part || (r.etag !== undefined && String(r.etag).replaceAll('"', '') !== part.sha256)) throw badRequest(`Part ${r.partNumber} was not uploaded or its ETag differs`, 'InvalidPart');
      return part;
    }) : stored;
    if (!chosen.length) throw badRequest('No parts', 'InvalidPart');
    if (chosen.slice(0, -1).some(p => Number(p.size) < ctx.config.minPartSize)) throw badRequest(`Every part except the last must be at least ${ctx.config.minPartSize} bytes`, 'EntityTooSmall');
    const size = chosen.reduce((sum, p) => sum + Number(p.size), 0);
    if (size > objectSizeLimit(ctx.config, scope)) throw tooLarge('The object exceeds the maximum object size');
    const digest = crypto.createHash('sha256').update(Buffer.concat(chosen.map(p => Buffer.from(p.sha256, 'hex')))).digest('hex');
    const row = {
      bucket_id: upload.bucket_id, key: upload.key, tenant_id: upload.tenant_id, app_id: upload.app_id, version_id: upload.version_id,
      size, sha256: null, etag: `"${digest}-${chosen.length}"`, content_type: upload.content_type, metadata: upload.metadata,
      parts: JSON.stringify(chosen.map(p => [p.part_number, p.blob_id, Number(p.size)])), updated_at: now()
    };
    row.dek_sealed = seal(ctx.keyring.tenantKey(scope.tenant), dataKey, objectAad(row));
    const replaced = await commitObject(ctx, q, scope, bucket, row, conditions, upload.upload_id);
    await q.run('DELETE FROM upload_parts WHERE upload_id=?', [upload.upload_id]);
    await q.run('DELETE FROM uploads WHERE upload_id=?', [upload.upload_id]);
    const used = new Set(chosen.map(p => p.blob_id));
    return { row, unused: [...replaced, ...stored.filter(p => !used.has(p.blob_id)).map(p => p.blob_id)] };
  });
  await ctx.blobs.remove(unused);
  return row;
}

export async function abortUpload(ctx, upload) {
  const blobs = await ctx.db.tx(async q => {
    await lockScope(q, upload.tenant_id, upload.app_id, { requireActive: false });
    await getUpload(ctx, upload.app_id, upload.upload_id, q);
    const parts = await q.all('SELECT blob_id FROM upload_parts WHERE upload_id=?', [upload.upload_id]);
    await q.run('DELETE FROM upload_parts WHERE upload_id=?', [upload.upload_id]);
    await q.run('DELETE FROM uploads WHERE upload_id=?', [upload.upload_id]);
    return parts.map(p => p.blob_id);
  });
  await ctx.blobs.remove(blobs);
}
