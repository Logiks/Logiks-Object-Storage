// The object API over TLS: objects, listing, ranges, conditions, multipart and presigned links.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { testServer, client } from './http.js';

let t, a;
before(async () => { t = await testServer({ MIN_PART_SIZE: '1024' }); a = await client(t); });
after(() => t.destroy());
const call = (method, target, options = {}) => t.request(method, target, { as: a, ...options });
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const put = (key, data, options = {}) => call('PUT', `/api/v1/objects/media/${key}`, { body: data, ...options });
const get = (key, options) => call('GET', `/api/v1/objects/media/${key}`, options);

test('health needs no key; everything else does', async () => {
  const health = await t.request('GET', '/api/v1/health');
  assert.equal(health.status, 200);
  assert.match(health.headers['strict-transport-security'], /max-age=/);
  assert.equal((await t.request('GET', '/api/v1/buckets')).status, 401);
  assert.equal((await t.request('GET', '/api/v1/objects/media/x', { headers: { 'x-api-key': 'change-me' } })).status, 401);
  assert.equal((await call('GET', '/api/v1/nothing')).status, 404);
});

for (const authType of ['hmac', 'bearer']) {
  test(`object round trip with a ${authType} key`, async () => {
    const c = await client(t, { name: `round-${authType}`, authType });
    const data = crypto.randomBytes(200_000);
    const created = await t.request('PUT', '/api/v1/objects/media/dir/file.bin', { as: c, body: data, headers: { 'content-type': 'application/x-thing', 'x-los-meta-author': 'me' } });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.sha256, sha(data));
    assert.equal(created.json.size, data.length);
    const read = await t.request('GET', '/api/v1/objects/media/dir/file.bin', { as: c });
    assert.deepEqual(read.data, data);
    assert.equal(read.headers['content-type'], 'application/x-thing');
    assert.equal(read.headers.etag, created.json.etag);
    assert.equal(read.headers['x-los-meta-author'], 'me');
    assert.equal(read.headers['x-content-type-options'], 'nosniff');
    assert.match(read.headers['content-security-policy'], /sandbox/);
    const head = await t.request('HEAD', '/api/v1/objects/media/dir/file.bin', { as: c });
    assert.deepEqual([head.status, head.headers['content-length'], head.data.length], [200, String(data.length), 0]);
    assert.equal((await t.request('DELETE', '/api/v1/objects/media/dir/file.bin', { as: c })).status, 204);
    assert.equal((await t.request('GET', '/api/v1/objects/media/dir/file.bin', { as: c })).json.code, 'NoSuchKey');
  });
}

test('JSON uploads are stored byte for byte', async () => {
  const body = '{"a":1}';
  const created = await put('data.json', Buffer.from(body), { headers: { 'content-type': 'application/json' } });
  assert.equal(created.json.size, body.length);
  assert.equal((await get('data.json')).text, body);
});

test('awkward keys survive the URL', async () => {
  const keys = ['a', 'a/b', 'a//b', '../up', 'x/%2F literal', 'q?mark#hash', 'café \u{1F600}', 'trailing/', 'new\nline'];
  const encode = key => key.split('/').map(encodeURIComponent).join('/').replaceAll('.', '%2E');
  for (const key of keys) assert.equal((await put(encode(key), Buffer.from(key))).status, 201, key);
  for (const key of keys) assert.equal((await get(encode(key))).text, key);
  const listed = await call('GET', '/api/v1/objects/media?limit=1000');
  for (const key of keys) assert.ok(listed.json.objects.some(o => o.key === key), key);
  assert.equal((await put('%E0%A4%A', Buffer.from('x'))).status, 400);
});

test('range requests', async () => {
  const data = crypto.randomBytes(150_000);
  await put('range.bin', data);
  for (const [header, start, end] of [['bytes=0-0', 0, 0], ['bytes=65530-65545', 65530, 65545], ['bytes=149000-', 149000, 149999], ['bytes=-10', 149990, 149999], ['bytes=100-999999', 100, 149999]]) {
    const res = await get('range.bin', { headers: { range: header } });
    assert.equal(res.status, 206, header);
    assert.equal(res.headers['content-range'], `bytes ${start}-${end}/150000`);
    assert.deepEqual(res.data, data.subarray(start, end + 1));
  }
  const bad = await get('range.bin', { headers: { range: 'bytes=200000-' } });
  assert.deepEqual([bad.status, bad.headers['content-range']], [416, 'bytes */150000']);
  assert.equal((await get('range.bin', { headers: { range: 'bytes=0-1,5-6' } })).status, 200);
});

test('conditional requests', async () => {
  const first = await put('cond', Buffer.from('one'), { headers: { 'if-none-match': '*' } });
  assert.equal(first.status, 201);
  assert.equal((await put('cond', Buffer.from('two'), { headers: { 'if-none-match': '*' } })).status, 412);
  assert.equal((await put('cond', Buffer.from('two'), { headers: { 'if-match': '"wrong"' } })).status, 412);
  const { etag } = first.headers;
  assert.equal((await get('cond', { headers: { 'if-none-match': etag } })).status, 304);
  assert.equal((await get('cond', { headers: { 'if-match': etag } })).status, 200);
  assert.equal((await get('cond', { headers: { 'if-match': '"wrong"' } })).status, 412);
  const modified = (await get('cond')).headers['last-modified'];
  assert.equal((await get('cond', { headers: { 'if-modified-since': modified } })).status, 304);
  assert.equal((await get('cond', { headers: { 'if-unmodified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' } })).status, 412);
  // If-Range with a stale tag returns the whole object.
  assert.equal((await get('cond', { headers: { range: 'bytes=0-0', 'if-range': '"stale"' } })).status, 200);
  assert.equal((await put('cond', Buffer.from('two'), { headers: { 'if-match': etag } })).status, 201);
});

test('copy within the application', async () => {
  await put('source.txt', Buffer.from('copy me'), { headers: { 'content-type': 'text/plain', 'x-los-meta-tag': 't' } });
  const copied = await call('PUT', '/api/v1/objects/media/copied.txt', { headers: { 'x-los-copy-source': '/media/source.txt' } });
  assert.equal(copied.status, 201, copied.text);
  const read = await get('copied.txt');
  assert.deepEqual([read.text, read.headers['content-type'], read.headers['x-los-meta-tag']], ['copy me', 'text/plain', 't']);
});

test('buckets and batch delete', async () => {
  assert.equal((await call('PUT', '/api/v1/buckets/second')).status, 201);
  assert.equal((await call('PUT', '/api/v1/buckets/second')).status, 409);
  assert.equal((await call('PUT', '/api/v1/buckets/Bad_Name')).json.code, 'InvalidBucketName');
  await call('PUT', '/api/v1/objects/second/one', { body: '1' });
  await call('PUT', '/api/v1/objects/second/two', { body: '2' });
  assert.equal((await call('DELETE', '/api/v1/buckets/second')).json.code, 'BucketNotEmpty');
  assert.equal((await call('GET', '/api/v1/buckets/second')).json.objectCount, 2);
  assert.deepEqual((await call('POST', '/api/v1/delete/second', { body: { keys: ['one', 'two', 'absent'] } })).json.deleted.length, 3);
  assert.equal((await call('DELETE', '/api/v1/buckets/second')).status, 204);
  assert.deepEqual((await call('GET', '/api/v1/buckets')).json.buckets.map(b => b.name), ['media']);
  assert.equal((await call('PUT', '/api/v1/objects/nowhere/x', { body: 'x' })).json.code, 'NoSuchBucket');
});

test('listing over the API', async () => {
  const c = await client(t, { name: 'lister' });
  for (const key of ['p/1', 'p/2', 'p/q/3', 'r']) await t.request('PUT', `/api/v1/objects/media/${key}`, { as: c, body: key });
  const page = (await t.request('GET', '/api/v1/objects/media?prefix=p%2F&delimiter=%2F&limit=2', { as: c })).json;
  assert.deepEqual([page.objects.map(o => o.key), page.commonPrefixes], [['p/1', 'p/2'], []]);
  const next = (await t.request('GET', `/api/v1/objects/media?prefix=p%2F&delimiter=%2F&limit=2&cursor=${page.nextCursor}`, { as: c })).json;
  assert.deepEqual([next.objects, next.commonPrefixes, next.nextCursor], [[], ['p/q/'], null]);
  assert.equal((await t.request('GET', '/api/v1/objects/media?cursor=garbage', { as: c })).status, 400);
});

test('multipart upload', async () => {
  const parts = [crypto.randomBytes(70_000), crypto.randomBytes(80_000), crypto.randomBytes(7)];
  const created = await call('POST', '/api/v1/multipart/media/large/file.bin', { headers: { 'content-type': 'application/x-big' } });
  assert.equal(created.status, 201, created.text);
  const { uploadId } = created.json;
  const etags = [];
  for (const [i, data] of parts.entries()) {
    const part = await call('PUT', `/api/v1/multipart/${uploadId}/${i + 1}`, { body: data });
    assert.equal(part.status, 201, part.text);
    assert.equal(part.json.sha256, sha(data));
    etags.push({ partNumber: i + 1, etag: part.json.etag });
  }
  assert.equal((await call('GET', `/api/v1/multipart/${uploadId}`)).json.parts.length, 3);
  assert.equal((await call('GET', '/api/v1/multipart/media')).json.uploads[0].uploadId, uploadId);
  assert.equal((await call('PUT', `/api/v1/multipart/${uploadId}/10001`, { body: 'x' })).status, 400);
  const done = await call('POST', `/api/v1/multipart/${uploadId}/complete`, { body: { parts: etags } });
  assert.equal(done.status, 201, done.text);
  assert.match(done.json.etag, /-3"$/);
  assert.equal(done.json.contentType, 'application/x-big');
  const whole = Buffer.concat(parts);
  assert.deepEqual((await get('large/file.bin')).data, whole);
  assert.deepEqual((await get('large/file.bin', { headers: { range: 'bytes=69990-150003' } })).data, whole.subarray(69990, 150004));
  assert.equal((await call('POST', `/api/v1/multipart/${uploadId}/complete`)).status, 404);

  const aborted = (await call('POST', '/api/v1/multipart/media/aborted')).json.uploadId;
  await call('PUT', `/api/v1/multipart/${aborted}/1`, { body: 'x' });
  assert.equal((await call('DELETE', `/api/v1/multipart/${aborted}`)).status, 204);
  assert.equal((await call('PUT', `/api/v1/multipart/${aborted}/2`, { body: 'x' })).json.code, 'NoSuchUpload');
});

test('presigned links', async () => {
  const c = await client(t, { name: 'presigned', authType: 'bearer' });
  await t.request('PUT', '/api/v1/objects/media/shared%20file', { as: c, body: 'shared' });
  const link = (await t.request('GET', '/api/v1/url/media/shared%20file?ttl=60', { as: c })).json;
  const path = new URL(link.url).pathname + new URL(link.url).search;
  assert.equal(link.url.includes(c.secret), false);
  assert.equal((await t.request('GET', path)).text, 'shared');
  assert.equal((await t.request('HEAD', path)).status, 200);
  for (const changed of [path.replace('shared%20file', 'other'), path.replace(/los-expires=(\d+)/, (_, n) => `los-expires=${Number(n) + 1}`), path.replace(/.$/, ch => ch === '0' ? '1' : '0'), path.replace(/&los-signature=.*/, '&los-signature=ab'), path.split('?')[0], `${path}&los-signature=x`]) {
    assert.equal((await t.request('GET', changed)).status, 403, changed);
  }
  assert.equal((await t.request('PUT', path, { body: 'overwrite' })).status, 403);
  assert.equal((await t.request('DELETE', path)).status, 404);
  const upload = (await t.request('GET', '/api/v1/url/media/incoming?method=PUT&ttl=60', { as: c })).json;
  const target = new URL(upload.url).pathname + new URL(upload.url).search;
  assert.equal((await t.request('PUT', target, { body: 'sent' })).status, 201);
  assert.equal((await t.request('PUT', target, { headers: { 'x-los-copy-source': 'media/shared%20file' } })).status, 403);
  assert.equal((await t.request('GET', '/api/v1/objects/media/incoming', { as: c })).text, 'sent');
  // Expired links stop working.
  const short = (await t.request('GET', '/api/v1/url/media/incoming?ttl=1', { as: c })).json;
  await new Promise(r => setTimeout(r, 2100));
  assert.equal((await t.request('GET', new URL(short.url).pathname + new URL(short.url).search)).status, 403);
});

test('uploads are verified and interrupted uploads leave nothing behind', async () => {
  const wrong = await put('hash', Buffer.from('actual'), { sign: { contentHash: sha('claimed') } });
  assert.equal(wrong.json.code, 'ContentHashMismatch');
  assert.equal((await get('hash')).status, 404);
  const chunked = await put('chunked', Buffer.from('streamed'), { headers: { 'transfer-encoding': 'chunked' }, sign: { contentHash: 'UNSIGNED-PAYLOAD' } });
  assert.equal(chunked.status, 201, chunked.text);
  assert.equal((await get('chunked')).text, 'streamed');
  // Declare more than is sent, then hang up.
  const https = await import('node:https');
  const { signedHeaders } = await import('./http.js');
  const headers = signedHeaders(t.url, 'PUT', '/api/v1/objects/media/cut', { id: a.key.id, secret: a.secret, contentHash: 'UNSIGNED-PAYLOAD' });
  await new Promise(resolve => {
    const req = https.request(`${t.url}/api/v1/objects/media/cut`, { method: 'PUT', ca: t.ca, headers: { ...headers, 'content-length': 1_000_000 } });
    req.on('error', () => {});
    req.write(Buffer.alloc(200_000), () => setTimeout(() => { req.destroy(); resolve(); }, 100));
  });
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await get('cut')).status, 404);
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(t.blobs.tmpRoot), []);
});

test('damage on disk is reported, not served', async () => {
  const fs = await import('node:fs');
  await put('damaged', crypto.randomBytes(1000));
  const row = await t.db.get('SELECT * FROM stored_objects WHERE `key`=?', [Buffer.from('damaged')]);
  const file = t.blobs.pathOf(JSON.parse(row.parts)[0][1]);
  const bytes = fs.readFileSync(file); bytes[100] ^= 1; fs.writeFileSync(file, bytes);
  const res = await get('damaged');
  assert.equal(res.status, 500);
  assert.equal(res.json.error, 'Internal server error');
  assert.equal(res.text.includes(t.dir), false);
});

test('Expect: 100-continue is answered only after authorisation', async () => {
  const https = await import('node:https');
  const attempt = headers => new Promise((resolve, reject) => {
    let continued = false;
    const req = https.request(`${t.url}/api/v1/objects/media/expect`, { method: 'PUT', ca: t.ca, agent: false, headers: { ...headers, expect: '100-continue', 'content-length': 4 } });
    req.on('continue', () => { continued = true; req.end('data'); });
    req.on('response', res => { res.resume(); res.on('end', () => { resolve({ continued, status: res.statusCode }); req.destroy(); }); });
    req.on('error', reject);
    req.flushHeaders();
  });
  assert.deepEqual(await attempt({ authorization: 'Bearer nope.nope' }), { continued: false, status: 401 });
  const { signedHeaders } = await import('./http.js');
  const headers = signedHeaders(t.url, 'PUT', '/api/v1/objects/media/expect', { id: a.key.id, secret: a.secret, body: 'data' });
  assert.deepEqual(await attempt(headers), { continued: true, status: 201 });
});
