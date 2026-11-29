// Quotas, listing, conditions, multipart bookkeeping, cleanup and migrations.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { testContext, testEnv, fixture, chunks, readObject, collect } from './helpers.js';
import * as objects from '../src/services/objects.js';
import { createBucket, getBucket, deleteBucket } from '../src/services/buckets.js';
import { updateTenant, getTenant, deleteTenant } from '../src/services/tenants.js';
import { updateApplication, getApplication, deleteApplication, createApplication } from '../src/services/applications.js';
import { createKey, hmacSecret, keyStatus, revokeKey, getKey } from '../src/services/accesskeys.js';
import { usage } from '../src/services/quotas.js';
import { cleanup } from '../src/services/cleanup.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/index.js';
import { createLogger } from '../src/log.js';

let t, f;
before(async () => { t = await testContext(); f = await fixture(t.ctx); });
after(() => t.destroy());
const body = text => chunks(Buffer.from(text));
const put = (key, text = 'x', options, bucket = f.bucket) => objects.put(t.ctx, bucket, key, body(text), options);
const blobCount = async () => { let n = 0; for await (const _ of t.blobs.list()) n++; return n; };

test('keys that were unsafe as file paths are ordinary distinct keys', async () => {
  const keys = ['a', 'a/b', 'd/f', 'd//f', '../../etc/passwd', '/leading', 'trailing/', '.', '..', 'café', 'CAFÉ', 'with space ', '100%', 'a_b', 'emoji-\u{1F600}'];
  for (const key of keys) await put(key, `content of ${key}`);
  for (const key of keys) assert.equal(String(await readObject(objects, t.ctx, f.bucket, key)), `content of ${key}`);
  for (const key of ['', 'a\0b', '\ud800', 'x'.repeat(1025)]) await assert.rejects(put(key), { status: 400 });
});

test('listing: byte order, prefixes, delimiters, cursors and literal wildcards', async () => {
  const bucket = await createBucket(t.ctx, f.app, 'listing');
  const keys = ['a.txt', 'b/1', 'b/2', 'b/c/3', 'd.txt', 'e%f', 'e_f', 'ezf', 'z/9'];
  for (const key of [...keys].reverse()) await put(key, key, undefined, bucket);
  const names = r => r.objects.map(o => o.key);
  assert.deepEqual(names(await objects.list(t.ctx, bucket)), keys);
  assert.deepEqual(names(await objects.list(t.ctx, bucket, { prefix: 'e%' })), ['e%f']);
  assert.deepEqual(names(await objects.list(t.ctx, bucket, { prefix: 'e_' })), ['e_f']);
  const top = await objects.list(t.ctx, bucket, { delimiter: '/' });
  assert.deepEqual(names(top), ['a.txt', 'd.txt', 'e%f', 'e_f', 'ezf']);
  assert.deepEqual(top.commonPrefixes, ['b/', 'z/']);
  assert.equal(top.nextCursor, null);
  const inside = await objects.list(t.ctx, bucket, { prefix: 'b/', delimiter: '/' });
  assert.deepEqual([names(inside), inside.commonPrefixes], [['b/1', 'b/2'], ['b/c/']]);
  for (const delimiter of ['', '/']) {
    for (const limit of [1, 2, 3]) {
      const seen = [];
      let cursor;
      do {
        const page = await objects.list(t.ctx, bucket, { delimiter, limit, cursor });
        assert.ok(page.objects.length + page.commonPrefixes.length <= limit);
        seen.push(...names(page), ...page.commonPrefixes);
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(seen.sort(), delimiter ? ['a.txt', 'b/', 'd.txt', 'e%f', 'e_f', 'ezf', 'z/'].sort() : [...keys].sort());
    }
  }
  assert.deepEqual(names(await objects.list(t.ctx, bucket, { startAfter: 'e_f' })), ['ezf', 'z/9']);
});

test('conditional writes are applied atomically', async () => {
  await put('once', 'first', { conditions: { ifNoneMatch: '*' } });
  await assert.rejects(put('once', 'second', { conditions: { ifNoneMatch: '*' } }), { status: 412 });
  await assert.rejects(put('once', 'second', { conditions: { ifMatch: '"nope"' } }), { status: 412 });
  const row = await objects.head(t.ctx, f.bucket, 'once');
  await put('once', 'second', { conditions: { ifMatch: row.etag } });
  const racers = await Promise.allSettled([1, 2, 3, 4, 5].map(i => put('race', `writer ${i}`, { conditions: { ifNoneMatch: '*' } })));
  assert.equal(racers.filter(r => r.status === 'fulfilled').length, 1);
});

test('overwrites and deletes release blobs and keep counters correct', async () => {
  const bucket = await createBucket(t.ctx, f.app, 'counters');
  const before = await blobCount();
  await put('k', '12345', undefined, bucket);
  await put('k', '123', undefined, bucket);
  assert.equal(await blobCount(), before + 1);
  let row = await getBucket(t.ctx, f.app.id, 'counters');
  assert.deepEqual([row.object_count, row.bytes_used], [1, 3]);
  await assert.rejects(deleteBucket(t.ctx, bucket), { code: 'BucketNotEmpty' });
  await objects.remove(t.ctx, bucket, 'k');
  row = await getBucket(t.ctx, f.app.id, 'counters');
  assert.deepEqual([row.object_count, row.bytes_used, await blobCount()], [0, 0, before]);
  await deleteBucket(t.ctx, bucket);
});

test('a reader keeps its data while the object is deleted', async () => {
  await put('busy', 'still here');
  const handle = await objects.open(t.ctx, f.bucket, 'busy');
  await objects.remove(t.ctx, f.bucket, 'busy');
  assert.equal(String(await collect(handle.read())), 'still here');
  const [, blobId] = JSON.parse(handle.row.parts)[0];
  await handle.close();
  assert.equal(fs.existsSync(t.blobs.pathOf(blobId)), false);
});

test('quotas: storage, object count, object size and buckets', async () => {
  const q = await fixture(t.ctx, { name: 'quota', tenant: { quota_bytes: 20, quota_objects: 3 }, app: { quota_object_size: 15, quota_buckets: 2 } });
  const p = (key, size) => objects.put(t.ctx, q.bucket, key, body('x'.repeat(size)));
  await assert.rejects(p('big', 16), { code: 'EntityTooLarge' });
  await p('a', 10);
  await assert.rejects(p('b', 11), { code: 'QuotaExceeded' });
  await p('a', 15); // replacing an object only counts the difference
  await p('b', 5);
  await assert.rejects(p('c', 1), { code: 'QuotaExceeded' });
  await p('b', 0);
  await p('c', 1);
  await assert.rejects(p('d', 0), { code: 'QuotaExceeded' });
  await createBucket(t.ctx, q.app, 'second');
  await assert.rejects(createBucket(t.ctx, q.app, 'third'), { code: 'QuotaExceeded' });
  // Lowering a quota below current use still allows deletes.
  await updateTenant(t.ctx, q.tenant, { quota_bytes: 1 });
  await objects.remove(t.ctx, q.bucket, 'a');
});

test('concurrent uploads cannot exceed a quota', async () => {
  const q = await fixture(t.ctx, { name: 'concurrent', app: { quota_bytes: 300 } });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => objects.put(t.ctx, q.bucket, `o${i}`, body('x'.repeat(100)))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 3);
  assert.equal((await usage(t.db, 'app_id', q.app.id)).bytes, 300);
});

test('multipart: pending parts count against quota, completion assembles in order', async () => {
  const q = await fixture(t.ctx, { name: 'multipart', app: { quota_bytes: 300_000 } });
  const upload = await objects.createUpload(t.ctx, q.bucket, 'big.bin', { contentType: 'application/x-test' });
  const parts = [crypto.randomBytes(100_000), crypto.randomBytes(70_000), crypto.randomBytes(5)];
  for (const i of [2, 0, 1]) await objects.putPart(t.ctx, upload, i + 1, chunks(parts[i]));
  await objects.putPart(t.ctx, upload, 2, chunks(parts[1])); // retrying a part is fine
  await assert.rejects(objects.putPart(t.ctx, upload, 4, chunks(Buffer.alloc(200_000))), { code: 'QuotaExceeded' });
  await assert.rejects(objects.completeUpload(t.ctx, upload, { parts: [{ partNumber: 2 }, { partNumber: 1 }] }), { code: 'InvalidPartOrder' });
  await assert.rejects(objects.completeUpload(t.ctx, upload, { parts: [{ partNumber: 1, etag: '"bad"' }] }), { code: 'InvalidPart' });
  const row = await objects.completeUpload(t.ctx, upload);
  const whole = Buffer.concat(parts);
  assert.equal(row.size, whole.length);
  assert.match(row.etag, /-3"$/);
  assert.deepEqual(await readObject(objects, t.ctx, q.bucket, 'big.bin'), whole);
  assert.deepEqual(await readObject(objects, t.ctx, q.bucket, 'big.bin', 99_990, 170_002), whole.subarray(99_990, 170_003));
  assert.equal((await usage(t.db, 'app_id', q.app.id)).pendingBytes, 0);
  await assert.rejects(objects.completeUpload(t.ctx, upload), { code: 'NoSuchUpload' });

  // Dropping a part from the stored manifest is detected.
  const manifest = JSON.parse(row.parts).slice(0, 2);
  await t.db.run('UPDATE stored_objects SET parts=?, size=? WHERE bucket_id=?', [JSON.stringify(manifest), 170_000, q.bucket.id]);
  await assert.rejects(objects.open(t.ctx, q.bucket, 'big.bin'), /altered/);
});

test('multipart: minimum part size, abort and part blobs', async () => {
  const s = await testContext({ MIN_PART_SIZE: '10' });
  try {
    const g = await fixture(s.ctx);
    const upload = await objects.createUpload(s.ctx, g.bucket, 'x');
    await objects.putPart(s.ctx, upload, 1, body('short'));
    await objects.putPart(s.ctx, upload, 2, body('end'));
    await assert.rejects(objects.completeUpload(s.ctx, upload), { code: 'EntityTooSmall' });
    await objects.abortUpload(s.ctx, upload);
    let n = 0; for await (const _ of s.blobs.list()) n++;
    assert.equal(n, 0);
    await assert.rejects(objects.putPart(s.ctx, upload, 1, body('late')), { code: 'NoSuchUpload' });
  } finally { await s.destroy(); }
});

test('cleanup removes abandoned uploads, temporary files and orphan blobs only', async () => {
  const q = await fixture(t.ctx, { name: 'cleanup' });
  await objects.put(t.ctx, q.bucket, 'keep', body('keep'));
  const upload = await objects.createUpload(t.ctx, q.bucket, 'abandoned');
  await objects.putPart(t.ctx, upload, 1, body('part'));
  const stray = path.join(t.blobs.tmpRoot, 'dead.upload');
  fs.writeFileSync(stray, 'x');
  const orphan = await t.blobs.write(body('orphan'), crypto.randomBytes(32), ['t', 'b', 'k', 'v', 0]);
  assert.deepEqual(await cleanup(t.ctx), { uploads: 0, tempFiles: 0, orphans: 0 });
  const result = await cleanup(t.ctx, { at: Date.now() + 48 * 3600_000 });
  assert.equal(result.uploads, 1);
  assert.equal(result.tempFiles, 1);
  assert.ok(result.orphans >= 1);
  assert.equal(fs.existsSync(t.blobs.pathOf(orphan)), false);
  assert.equal(String(await readObject(objects, t.ctx, q.bucket, 'keep')), 'keep');
});

test('names: buckets are unique per application, tenants and applications must be empty to delete', async () => {
  const other = await createApplication(t.ctx, f.tenant, { name: 'other' });
  await createBucket(t.ctx, other, 'media');
  await assert.rejects(createBucket(t.ctx, other, 'media'), { code: 'BucketAlreadyExists' });
  for (const name of ['A', 'ab', 'bad_name', '-x-', 'a..b', 'x'.repeat(64)]) await assert.rejects(createBucket(t.ctx, other, name), { code: 'InvalidBucketName' });
  await assert.rejects(deleteApplication(t.ctx, other), { code: 'ApplicationNotEmpty' });
  await assert.rejects(deleteTenant(t.ctx, f.tenant), { code: 'TenantNotEmpty' });
  await deleteBucket(t.ctx, await getBucket(t.ctx, other.id, 'media'));
  await deleteApplication(t.ctx, other);
  await assert.rejects(getApplication(t.ctx, other.id), { status: 404 });
});

test('access keys: HMAC secrets are sealed, bearer secrets only hashed', async () => {
  const tenant = await getTenant(t.ctx, f.tenant.id);
  const hmacKey = await createKey(t.ctx, f.app, { name: 'h', auth_type: 'hmac' }, 'test');
  const bearer = await createKey(t.ctx, f.app, { name: 'b', auth_type: 'bearer', permission: 'ro', buckets: ['media'] }, 'test');
  for (const { key, secret } of [hmacKey, bearer]) assert.equal(JSON.stringify(await getKey(t.ctx, key.id)).includes(secret), false);
  assert.equal(hmacSecret(t.ctx, tenant, hmacKey.key), hmacKey.secret);
  assert.equal(bearer.key.secret_sealed, null);
  assert.equal(keyStatus(await revokeKey(t.ctx, bearer.key)), 'revoked');
  await assert.rejects(createKey(t.ctx, f.app, { name: 'x', expires_at: '2001-01-01' }, 'test'), /future/);
});

test('response keys are created once and kept when the setting is toggled', async () => {
  const on = await updateApplication(t.ctx, f.app, { encrypt_responses: true });
  assert.ok(on.response_key_sealed);
  const off = await updateApplication(t.ctx, on, { encrypt_responses: false });
  assert.equal(off.response_key_sealed, on.response_key_sealed);
  const defaults = await createApplication(t.ctx, f.tenant, { name: 'defaults' });
  assert.deepEqual([defaults.encrypt_responses, defaults.allow_http], [0, 0]);
});

test('migrating a pre-0.2 database sets the old tables aside', async () => {
  const s = await testEnv();
  const config = loadConfig(s.env);
  const db = await createDb(config, { migrations: false });
  const keyType = db.dialect === 'sqlite' ? 'TEXT' : 'VARBINARY(1024)';
  await db.exec(`CREATE TABLE objects (bucket VARCHAR(255) NOT NULL, \`key\` ${keyType} NOT NULL, size BIGINT, PRIMARY KEY(bucket,\`key\`))`);
  await db.run("INSERT INTO objects(bucket,`key`,size) VALUES('media','old.txt',3)");
  await db.close();
  const upgraded = await createDb(config);
  assert.equal((await upgraded.get('SELECT * FROM legacy_objects')).bucket, 'media');
  assert.ok((await upgraded.tableColumns('stored_objects')).includes('dek_sealed'));
  await upgraded.close();
  await (await createDb(config)).close(); // running it again is harmless
  await s.remove();
});

test('logs never contain secrets', () => {
  const lines = [];
  const log = createLogger('debug', l => lines.push(l));
  log.info('event', { password: 'p1', secret: 's1', authorization: 'a1', cookie: 'c1', nested: { apiSecret: 's2', token: 't1' }, key: 'k1', ok: 'visible' });
  for (const value of ['p1', 's1', 'a1', 'c1', 's2', 't1', 'k1']) assert.equal(lines[0].includes(`"${value}"`), false, value);
  assert.match(lines[0], /visible/);
});
