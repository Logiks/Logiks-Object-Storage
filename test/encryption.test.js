// Encryption at rest: round trips, range reads and detection of tampering.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { testContext, fixture, chunks, readObject, masterKey } from './helpers.js';
import * as objects from '../src/services/objects.js';
import { CHUNK, MAGIC, TAG, sealedSize } from '../src/crypto/chunked.js';
import { Keyring, rotateKeys, loadSystemKey } from '../src/crypto/keyring.js';
import { parseMasterKey } from '../src/config.js';

let t, f;
before(async () => { t = await testContext(); f = await fixture(t.ctx); });
after(() => t.destroy());

const put = (key, data, bucket = f.bucket) => objects.put(t.ctx, bucket, key, chunks(data));
const get = (key, start, end, bucket = f.bucket) => readObject(objects, t.ctx, bucket, key, start, end);
const blobsOf = row => JSON.parse(row.parts).map(p => t.blobs.pathOf(p[1]));
const rowOf = key => objects.head(t.ctx, f.bucket, key);

test('round trips at chunk boundaries', async () => {
  for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 3 * CHUNK + 17]) {
    const data = crypto.randomBytes(size);
    const row = await put(`size-${size}`, data);
    assert.equal(row.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.deepEqual(await get(`size-${size}`), data, `size ${size}`);
    assert.equal(fs.statSync(blobsOf(row)[0]).size, sealedSize(size));
  }
});

test('range reads return exactly the requested bytes', async () => {
  const data = crypto.randomBytes(3 * CHUNK + 100);
  await put('ranged', data);
  for (const [start, end] of [[0, 0], [CHUNK - 1, CHUNK], [CHUNK, 2 * CHUNK - 1], [5, 3 * CHUNK + 99], [3 * CHUNK + 99, 3 * CHUNK + 99]]) {
    assert.deepEqual(await get('ranged', start, end), data.subarray(start, end + 1), `${start}-${end}`);
  }
});

test('neither plaintext nor object keys appear on disk', async () => {
  const secret = Buffer.from('VERY-RECOGNISABLE-PLAINTEXT'.repeat(100));
  const row = await put('reports/quarterly-secret-name.txt', secret);
  const [file] = blobsOf(row);
  assert.equal(fs.readFileSync(file).includes('RECOGNISABLE'), false);
  assert.equal(file.includes('quarterly'), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(t.blobs.root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(t.dir).mode & 0o777, 0o700);
});

async function damaged(key, change, size = 3 * CHUNK + 50) {
  const row = await put(key, crypto.randomBytes(size));
  const [file] = blobsOf(row);
  fs.writeFileSync(file, change(fs.readFileSync(file)));
  await assert.rejects(get(key), /altered|truncated|wrong length|Not an encrypted/);
}
const SEALED = CHUNK + TAG;
const chunkAt = (data, i) => data.subarray(MAGIC.length + i * SEALED, MAGIC.length + (i + 1) * SEALED);

test('detects a flipped bit', () => damaged('flip', d => { d[MAGIC.length + SEALED + 5] ^= 1; return d; }));
test('detects truncation', () => damaged('short', d => d.subarray(0, d.length - 1)));
test('detects a dropped final chunk', () => damaged('drop', d => d.subarray(0, MAGIC.length + 3 * SEALED)));
test('detects appended data', () => damaged('long', d => Buffer.concat([d, Buffer.alloc(4)])));
test('detects reordered chunks', () => damaged('swap', d => Buffer.concat([MAGIC, chunkAt(d, 1), chunkAt(d, 0), d.subarray(MAGIC.length + 2 * SEALED)])));

test('detects a blob moved to another object', async () => {
  const a = await put('swap-a', Buffer.alloc(100, 'a')), b = await put('swap-b', Buffer.alloc(100, 'b'));
  fs.copyFileSync(blobsOf(a)[0], blobsOf(b)[0]);
  await assert.rejects(get('swap-b'), /altered/);
});

for (const [name, sql] of [
  ['object key', "UPDATE stored_objects SET `key`=CAST('renamed' AS BINARY) WHERE `key`=?"],
  ['version', "UPDATE stored_objects SET version_id='forged' WHERE `key`=?"],
  ['size', 'UPDATE stored_objects SET size=size-1 WHERE `key`=?'],
  ['content type', "UPDATE stored_objects SET content_type='text/html' WHERE `key`=?"]
]) {
  test(`detects database tampering with the ${name}`, async () => {
    const key = `db-${name.replace(' ', '-')}`;
    await put(key, Buffer.alloc(100, 1));
    const statement = t.db.dialect === 'sqlite' ? sql.replace("CAST('renamed' AS BINARY)", "CAST('renamed' AS BLOB)") : sql;
    await t.db.run(statement, [Buffer.from(key)]);
    await assert.rejects(get(name === 'object key' ? 'renamed' : key), /altered/);
  });
}

test('detects an object row moved to another bucket or tenant', async () => {
  const other = await fixture(t.ctx, { name: 'other', bucket: 'media' });
  await put('moved', Buffer.from('private'));
  await t.db.run('UPDATE stored_objects SET bucket_id=?, tenant_id=?, app_id=? WHERE `key`=?', [other.bucket.id, other.tenant.id, other.app.id, Buffer.from('moved')]);
  await assert.rejects(get('moved', undefined, undefined, other.bucket), /altered|wrong key/);
});

test('master key rotation re-wraps keys and leaves object data untouched', async () => {
  const s = await testContext();
  try {
    const g = await fixture(s.ctx);
    const data = crypto.randomBytes(1000);
    const row = await objects.put(s.ctx, g.bucket, 'kept', chunks(data));
    const [file] = blobsOf.call(null, row).map(() => s.blobs.pathOf(JSON.parse(row.parts)[0][1]));
    const before = fs.readFileSync(file);
    const oldKey = parseMasterKey(s.env.ENCRYPTION_MASTER_KEY), newKey = parseMasterKey(masterKey());
    s.ctx.keyring = new Keyring(newKey, oldKey);
    assert.deepEqual(await rotateKeys(s.db, s.ctx.keyring), { tenants: 1, system: 1 });
    assert.deepEqual(await rotateKeys(s.db, s.ctx.keyring), { tenants: 0, system: 0 });
    // The old key is no longer needed.
    s.ctx.keyring = new Keyring(newKey);
    await loadSystemKey(s.db, s.ctx.keyring);
    assert.deepEqual(await readObject(objects, s.ctx, g.bucket, 'kept'), data);
    assert.deepEqual(fs.readFileSync(file), before);
    await assert.rejects(loadSystemKey(s.db, new Keyring(oldKey)), /not configured/);
  } finally { await s.destroy(); }
});

test('a failed upload leaves no blob or temporary file', async () => {
  const countBlobs = async () => { let n = 0; for await (const _ of t.blobs.list()) n++; return n; };
  const before = await countBlobs();
  async function* broken() { yield Buffer.alloc(CHUNK * 2); throw new Error('client went away'); }
  await assert.rejects(objects.put(t.ctx, f.bucket, 'broken', broken()), /client went away/);
  assert.equal(await countBlobs(), before);
  assert.deepEqual(fs.readdirSync(t.blobs.tmpRoot), []);
  await assert.rejects(rowOf('broken'), { code: 'NoSuchKey' });
  // Failing before the temporary file has even been opened must not leave it behind.
  for (let i = 0; i < 100; i++) {
    async function* immediately() { throw new Error('refused'); }
    await assert.rejects(t.blobs.write(immediately(), crypto.randomBytes(32), ['t']), /refused/);
  }
  assert.deepEqual(fs.readdirSync(t.blobs.tmpRoot), []);
});
