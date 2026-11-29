// Isolation between tenants, key permissions, signatures, rate limits,
// response encryption and transport rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { testServer, client, request, signedHeaders } from './http.js';
import { revokeKey, createKey } from '../src/services/accesskeys.js';
import { updateApplication, responseKey, createApplication } from '../src/services/applications.js';
import { updateTenant } from '../src/services/tenants.js';
import { createBucket } from '../src/services/buckets.js';
import { testContext } from './helpers.js';
import { startServer } from '../src/app.js';
import { createUser } from '../src/services/users.js';

let t, alice, bob;
before(async () => {
  t = await testServer({ ALLOW_HTTP: 'true', AUTH_FAILURES_PER_MINUTE: '10000' });
  alice = await client(t, { name: 'alice', bucket: 'alice-data' });
  bob = await client(t, { name: 'bob', bucket: 'bob-data' });
  await t.request('PUT', '/api/v1/objects/alice-data/secret.txt', { as: alice, body: 'alice only' });
});
after(() => t.destroy());
const plain = (method, target, options) => request({ base: t.httpUrl }, method, target, options);

test('another tenant\'s resources look exactly like nonexistent ones', async () => {
  const upload = (await t.request('POST', '/api/v1/multipart/alice-data/pending', { as: alice })).json.uploadId;
  const pairs = [
    ['GET', '/api/v1/buckets/alice-data', '/api/v1/buckets/no-such-bucket'],
    ['DELETE', '/api/v1/buckets/alice-data', '/api/v1/buckets/no-such-bucket'],
    ['GET', '/api/v1/objects/alice-data', '/api/v1/objects/no-such-bucket'],
    ['GET', '/api/v1/objects/alice-data/secret.txt', '/api/v1/objects/no-such-bucket/secret.txt'],
    ['PUT', '/api/v1/objects/alice-data/secret.txt', '/api/v1/objects/no-such-bucket/secret.txt'],
    ['DELETE', '/api/v1/objects/alice-data/secret.txt', '/api/v1/objects/no-such-bucket/secret.txt'],
    ['GET', '/api/v1/url/alice-data/secret.txt', '/api/v1/url/no-such-bucket/secret.txt'],
    ['GET', `/api/v1/multipart/${upload}`, `/api/v1/multipart/up_${'0'.repeat(32)}`],
    ['PUT', `/api/v1/multipart/${upload}/1`, `/api/v1/multipart/up_${'0'.repeat(32)}/1`],
    ['POST', `/api/v1/multipart/${upload}/complete`, `/api/v1/multipart/up_${'0'.repeat(32)}/complete`],
    ['DELETE', `/api/v1/multipart/${upload}`, `/api/v1/multipart/up_${'0'.repeat(32)}`],
    ['GET', '/api/v1/multipart/alice-data', '/api/v1/multipart/no-such-bucket'],
    ['POST', '/api/v1/multipart/alice-data/x', '/api/v1/multipart/no-such-bucket/x']
  ];
  for (const [method, theirs, missing] of pairs) {
    const [x, y] = [await t.request(method, theirs, { as: bob }), await t.request(method, missing, { as: bob })];
    assert.deepEqual([x.status, x.json], [404, y.json], `${method} ${theirs}`);
  }
  const copy = await t.request('PUT', '/api/v1/objects/bob-data/stolen', { as: bob, headers: { 'x-los-copy-source': 'alice-data/secret.txt' } });
  assert.equal(copy.json.code, 'NoSuchBucket');
  assert.equal((await t.request('GET', '/api/v1/objects/alice-data/secret.txt', { as: alice })).text, 'alice only');
});

test('applications of one tenant are also separate, even with equal bucket names', async () => {
  const other = await createApplication(t.ctx, alice.tenant, { name: 'second-app' });
  await createBucket(t.ctx, other, 'alice-data');
  const { key, secret } = await createKey(t.ctx, other, { name: 'k', auth_type: 'hmac' }, 'test');
  assert.equal((await t.request('GET', '/api/v1/objects/alice-data/secret.txt', { as: { key, secret } })).json.code, 'NoSuchKey');
});

test('read-only keys cannot write', async () => {
  const { key, secret } = await createKey(t.ctx, alice.app, { name: 'ro', auth_type: 'bearer', permission: 'ro' }, 'test');
  const ro = { key, secret };
  assert.equal((await t.request('GET', '/api/v1/objects/alice-data/secret.txt', { as: ro })).status, 200);
  assert.equal((await t.request('GET', '/api/v1/url/alice-data/secret.txt', { as: ro })).status, 200);
  for (const [method, target] of [['PUT', '/api/v1/objects/alice-data/new'], ['DELETE', '/api/v1/objects/alice-data/secret.txt'], ['PUT', '/api/v1/buckets/new-bucket'], ['DELETE', '/api/v1/buckets/alice-data'], ['POST', '/api/v1/delete/alice-data'], ['POST', '/api/v1/multipart/alice-data/x'], ['GET', '/api/v1/url/alice-data/y?method=PUT']]) {
    assert.equal((await t.request(method, target, { as: ro })).json.code, 'ReadOnlyKey', `${method} ${target}`);
  }
});

test('bucket-scoped keys are limited to their buckets', async () => {
  await createBucket(t.ctx, alice.app, 'alice-other');
  const hidden = (await t.request('POST', '/api/v1/multipart/alice-other/hidden', { as: alice })).json.uploadId;
  const { key, secret } = await createKey(t.ctx, alice.app, { name: 'scoped', auth_type: 'hmac', buckets: ['alice-data'] }, 'test');
  const scoped = { key, secret };
  assert.equal((await t.request('GET', '/api/v1/objects/alice-data/secret.txt', { as: scoped })).status, 200);
  assert.deepEqual((await t.request('GET', '/api/v1/buckets', { as: scoped })).json.buckets.map(b => b.name), ['alice-data']);
  for (const [method, target] of [['GET', '/api/v1/objects/alice-other'], ['PUT', '/api/v1/objects/alice-other/x'], ['PUT', '/api/v1/buckets/another'], ['DELETE', '/api/v1/buckets/alice-data']]) {
    assert.equal((await t.request(method, target, { as: scoped })).status, 403, `${method} ${target}`);
  }
  assert.equal((await t.request('PUT', `/api/v1/multipart/${hidden}/1`, { as: scoped, body: 'x' })).status, 404);
  assert.equal((await t.request('PUT', '/api/v1/objects/alice-data/c', { as: scoped, headers: { 'x-los-copy-source': 'alice-other/x' } })).status, 403);
});

test('revoked, expired, disabled and last-used', async () => {
  const { key, secret } = await createKey(t.ctx, alice.app, { name: 'temp', auth_type: 'hmac' }, 'test');
  const temp = { key, secret };
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: temp })).status, 200);
  const stored = await t.db.get('SELECT * FROM access_keys WHERE id=?', [key.id]);
  assert.ok(stored.last_used_at && stored.last_used_ip === '127.0.0.1');
  const link = new URL((await t.request('GET', '/api/v1/url/alice-data/secret.txt', { as: temp })).json.url);
  await t.db.run("UPDATE access_keys SET expires_at='2001-01-01T00:00:00.000Z' WHERE id=?", [key.id]);
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: temp })).json.code, 'AccessKeyExpired');
  await t.db.run('UPDATE access_keys SET expires_at=NULL WHERE id=?', [key.id]);
  await revokeKey(t.ctx, key);
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: temp })).json.code, 'AccessKeyRevoked');
  assert.equal((await t.request('GET', link.pathname + link.search)).json.code, 'AccessKeyRevoked');
  // A revoked key with a wrong secret learns nothing about the key.
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: { key, secret: 'wrong' } })).json.code, 'InvalidCredentials');

  await updateApplication(t.ctx, bob.app, { status: 'disabled' });
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: bob })).json.code, 'Disabled');
  await updateApplication(t.ctx, bob.app, { status: 'active' });
  await updateTenant(t.ctx, bob.tenant, { status: 'disabled' });
  assert.equal((await t.request('GET', '/api/v1/buckets', { as: bob })).status, 403);
  await updateTenant(t.ctx, bob.tenant, { status: 'active' });
});

test('signatures cover method, path, query, headers and time', async () => {
  const target = '/api/v1/objects/alice-data?limit=5';
  const base = { id: alice.key.id, secret: alice.secret };
  const good = signedHeaders(t.url, 'GET', target, base);
  const send = (method, path, headers) => t.request(method, path, { headers });
  assert.equal((await send('GET', target, good)).status, 200);
  assert.equal((await send('GET', '/api/v1/objects/alice-data?limit=6', good)).status, 401);
  assert.equal((await send('HEAD', target, good)).status, 401);
  assert.equal((await send('GET', target, { ...good, 'x-los-date': '2030-01-01T00:00:00Z' })).status, 401);
  assert.equal((await send('GET', target, { ...good, 'x-los-meta-added': 'x' })).json.code, 'UnsignedHeaders');
  assert.equal((await send('GET', target, { ...good, range: 'bytes=0-1' })).json.code, 'UnsignedHeaders');
  assert.equal((await send('GET', target, { ...good, authorization: good.authorization.replace(/.$/, c => c === '0' ? '1' : '0') })).status, 401);
  const old = signedHeaders(t.url, 'GET', target, { ...base, date: new Date(Date.now() - 3600_000) });
  assert.equal((await send('GET', target, old)).json.code, 'RequestTimeTooSkewed');
  const wrong = signedHeaders(t.url, 'GET', target, { ...base, secret: 'x'.repeat(43) });
  assert.equal((await send('GET', target, wrong)).json.code, 'InvalidCredentials');
  // An HMAC key cannot be used as a bearer token, and the reverse.
  assert.equal((await send('GET', target, { authorization: `Bearer ${alice.key.id}.${alice.secret}` })).status, 401);
});

test('response encryption refuses standard downloads and round-trips for opted-in clients', async () => {
  const c = await client(t, { name: 'crypted', app: { encrypt_responses: true } });
  const data = crypto.randomBytes(150_000);
  await t.request('PUT', '/api/v1/objects/media/e.bin', { as: c, body: data });
  const refused = await t.request('GET', '/api/v1/objects/media/e.bin', { as: c });
  assert.deepEqual([refused.status, refused.json.code], [403, 'ResponseEncryptionRequired']);
  assert.equal(refused.data.length < 400, true);
  const link = new URL((await t.request('GET', '/api/v1/url/media/e.bin', { as: c })).json.url);
  assert.equal((await t.request('GET', link.pathname + link.search)).json.code, 'ResponseEncryptionRequired');
  assert.equal((await t.request('HEAD', '/api/v1/objects/media/e.bin', { as: c })).status, 200);

  const secret = await responseKey(t.ctx, c.tenant, await t.db.get('SELECT * FROM applications WHERE id=?', [c.app.id]));
  for (const [range, start, end] of [[undefined, 0, data.length - 1], ['bytes=65000-140000', 65000, 140000]]) {
    const res = await t.request('GET', '/api/v1/objects/media/e.bin', { as: c, headers: { 'x-los-response-encryption': 'v1', ...(range && { range }) } });
    assert.equal(res.status, range ? 206 : 200);
    assert.equal(res.headers['x-los-response-encryption'], 'v1');
    assert.equal(res.data.includes(data.subarray(start, start + 64)), false);
    assert.equal(res.data.length, Number(res.headers['content-length']));
    assert.equal(res.headers['x-los-total-length'], String(data.length));
    const info = `los-response-v1\nmedia\ne.bin\n${res.headers.etag}\n${start}\n${end - start + 1}\n${data.length}`;
    assert.throws(() => decrypt(res.data, secret, info.replace(/\d+$/, String(end - start + 1) === String(data.length) ? '1' : String(end - start + 1))));
    assert.deepEqual(decrypt(res.data, secret, info), data.subarray(start, end + 1));
    assert.throws(() => decrypt(res.data.subarray(0, 24 + 65552), secret, info));
    assert.throws(() => decrypt(res.data, secret, info.replace('e.bin', 'f.bin')));
  }
});

function decrypt(body, secret, info) {
  assert.equal(body.subarray(0, 8).toString(), 'LOSRSP01');
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, body.subarray(8, 24), info, 32));
  const out = [];
  for (let offset = 24, i = 0; offset < body.length; i++) {
    const chunk = body.subarray(offset, offset + 65552); offset += chunk.length;
    const iv = Buffer.alloc(12); iv.writeUIntBE(i, 6, 6);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAAD(Buffer.from([offset >= body.length ? 1 : 0])); d.setAuthTag(chunk.subarray(-16));
    out.push(d.update(chunk.subarray(0, -16)), d.final());
  }
  return Buffer.concat(out);
}

test('plain HTTP: per application, signed bodies only, no bearer keys, no HSTS', async () => {
  const open = await client(t, { name: 'open', app: { allow_http: true } });
  const body = 'over http';
  const stored = await plain('PUT', '/api/v1/objects/media/plain', { as: open, body });
  assert.equal(stored.status, 201, stored.text);
  assert.equal(stored.headers['strict-transport-security'], undefined);
  assert.equal((await plain('GET', '/api/v1/objects/media/plain', { as: open })).text, body);
  assert.equal((await plain('PUT', '/api/v1/objects/media/u', { as: open, body, sign: { contentHash: 'UNSIGNED-PAYLOAD' } })).json.code, 'SignedPayloadRequired');
  assert.equal((await plain('GET', '/api/v1/buckets', { as: alice })).json.code, 'HttpsRequired');
  const { key, secret } = await createKey(t.ctx, open.app, { name: 'b', auth_type: 'bearer' }, 'test');
  assert.equal((await plain('GET', '/api/v1/buckets', { as: { key, secret } })).json.code, 'HttpsRequired');
  assert.equal((await plain('GET', '/api/v1/buckets', { as: { key, secret }, headers: { 'x-forwarded-proto': 'https' } })).status, 403);
  // The console and admin API are never on this port.
  for (const path of ['/', '/api/admin/v1/session', '/index.html']) assert.equal((await plain('GET', path)).status, 404, path);
  const link = new URL((await plain('GET', '/api/v1/url/media/plain', { as: open })).json.url);
  assert.equal(link.protocol, 'http:');
  assert.equal((await plain('GET', link.pathname + link.search)).text, body);
});

test('the plain-HTTP port is closed unless ALLOW_HTTP=true', async () => {
  const s = await testServer();
  try { assert.equal(s.server.ports.http, undefined); } finally { await s.destroy(); }
});

test('behind a proxy: HTTPS is required, and only trusted proxies are believed', async () => {
  const s = await testContext({ PORT: '0', CONSOLE_PORT: '0', HOST: '127.0.0.1' });
  const server = await startServer(s.ctx, { background: false });
  try {
    const base = `http://127.0.0.1:${server.ports.api}`;
    const c = await client(s, { authType: 'bearer' });
    const send = headers => request({ base }, 'GET', '/api/v1/buckets', { as: c, headers });
    assert.equal((await send({})).json.code, 'HttpsRequired');
    const ok = await send({ 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.9' });
    assert.equal(ok.status, 200);
    assert.ok(ok.headers['strict-transport-security']);
    assert.equal((await s.db.get('SELECT last_used_ip FROM access_keys WHERE id=?', [c.key.id])).last_used_ip, '203.0.113.9');
    assert.equal((await send({ 'x-forwarded-proto': 'http' })).status, 403);
    assert.equal((await request({ base }, 'GET', '/api/v1/health')).status, 200);
    s.ctx.config.trustedProxies = new (await import('node:net')).BlockList();
    assert.equal((await send({ 'x-forwarded-proto': 'https' })).status, 403);
  } finally { await server.stop(); await s.destroy(); }
});

test('REQUIRE_HTTPS=false serves the API and console without a certificate', async () => {
  const s = await testContext({ PORT: '0', CONSOLE_PORT: '0', HOST: '127.0.0.1', REQUIRE_HTTPS: 'false' });
  const server = await startServer(s.ctx, { background: false });
  try {
    const c = await client(s, { authType: 'bearer' });
    const api = { base: `http://127.0.0.1:${server.ports.api}` }, ui = { base: `http://127.0.0.1:${server.ports.console}` };
    assert.equal((await request(api, 'PUT', '/api/v1/objects/media/x', { as: c, body: 'plain' })).status, 201);
    const link = (await request(api, 'GET', '/api/v1/url/media/x', { as: c })).json.url;
    assert.match(link, /^http:/);
    assert.equal((await request(ui, 'GET', '/')).status, 200);
    const { user, password } = await createUser(s.ctx, { username: 'dev', role: 'superadmin' });
    const origin = ui.base;
    const login = await request(ui, 'POST', '/api/admin/v1/login', { headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ username: user.username, password }) });
    assert.equal(login.status, 200, login.text);
    const cookie = login.headers['set-cookie'][0];
    assert.match(cookie, /^los_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict/);
    assert.equal(login.headers['strict-transport-security'], undefined);
    const headers = { cookie: cookie.split(';')[0] };
    assert.equal((await request(ui, 'GET', '/api/admin/v1/session', { headers })).status, 200);
    // CSRF and origin protection stay in force.
    assert.equal((await request(ui, 'POST', '/api/admin/v1/logout', { headers })).json.code, 'BadCsrfToken');
    assert.equal((await request(ui, 'POST', '/api/admin/v1/logout', { headers: { ...headers, 'x-csrf-token': login.json.csrfToken, origin: 'http://evil.example' } })).json.code, 'BadOrigin');
    // A proxy that terminates TLS without X-Forwarded-Proto: the browser's origin is https.
    const behind = origin.replace('http:', 'https:');
    assert.equal((await request(ui, 'POST', '/api/admin/v1/logout', { headers: { ...headers, 'x-csrf-token': login.json.csrfToken, origin: behind } })).status, 204);
    // A proxy that does say so gets Secure cookies and HSTS.
    await s.db.run('UPDATE users SET initial_used_at=NULL');
    const forwarded = await request(ui, 'POST', '/api/admin/v1/login', { headers: { 'content-type': 'application/json', origin: behind, 'x-forwarded-proto': 'https' }, body: JSON.stringify({ username: user.username, password }) });
    assert.match(forwarded.headers['set-cookie'][0], /^__Host-los_session=[^;]+; Path=\/; Secure;/);
    assert.ok(forwarded.headers['strict-transport-security']);
  } finally { await server.stop(); await s.destroy(); }
});

test('REQUIRE_HTTPS=false cannot be combined with a certificate', async () => {
  const { loadConfig } = await import('../src/config.js');
  assert.throws(() => loadConfig({ ...t.env, REQUIRE_HTTPS: 'false' }), /remove TLS_CERT_FILE/);
});

test('CONSOLE_PATH serves the console on the API port, and never on the plain-HTTP port', async () => {
  const s = await testServer({ CONSOLE_PATH: '/admin/', ALLOW_HTTP: 'true' });
  try {
    assert.equal(s.server.ports.console, undefined);
    const moved = await s.request('GET', '/admin');
    assert.deepEqual([moved.status, moved.headers.location], [308, '/admin/']);
    const page = await s.request('GET', '/admin/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    // Every address in the page is relative, so it stays under the path.
    assert.equal(/(src|href)="\//.test(page.text), false);
    assert.equal((await s.request('GET', '/admin/js/main.js')).status, 200);
    assert.equal((await s.request('GET', '/admin/api/admin/v1/session')).json.code, 'NotSignedIn');
    const { user, password } = await createUser(s.ctx, { username: 'pathy', role: 'superadmin' });
    const login = await s.request('POST', '/admin/api/admin/v1/login', { headers: { origin: s.url }, body: { username: user.username, password } });
    assert.equal(login.status, 200, login.text);
    const c = await client(s);
    assert.equal((await s.request('GET', '/api/v1/buckets', { as: c })).status, 200);
    assert.equal((await s.request('GET', '/administrator', { as: c })).status, 404);
    // The session cookie means nothing to the object API.
    assert.equal((await s.request('GET', '/api/v1/buckets', { headers: { cookie: login.headers['set-cookie'][0].split(';')[0] } })).status, 401);
    for (const path of ['/admin', '/admin/', '/admin/api/admin/v1/session']) assert.equal((await request({ base: s.httpUrl }, 'GET', path)).status, 404, path);
  } finally { await s.destroy(); }
});

test('CONSOLE_PATH cannot hide the API', async () => {
  const { loadConfig } = await import('../src/config.js');
  for (const bad of ['admin', '/api', '/api/admin', '/objects', '/a b', '//x']) assert.throws(() => loadConfig({ ...t.env, CONSOLE_PATH: bad }), /CONSOLE_PATH/, bad);
});

test('TLS below 1.2 is refused', async () => {
  const tls = await import('node:tls');
  const connect = version => new Promise(resolve => {
    const socket = tls.connect({ host: '127.0.0.1', port: t.server.ports.api, ca: t.ca, servername: 'localhost', minVersion: version, maxVersion: version, ciphers: 'DEFAULT@SECLEVEL=0' }, () => { resolve(socket.getProtocol()); socket.destroy(); });
    socket.on('error', () => resolve(null));
  });
  assert.equal(await connect('TLSv1.1'), null);
  assert.equal(await connect('TLSv1.2'), 'TLSv1.2');
  assert.equal(await connect('TLSv1.3'), 'TLSv1.3');
});

test('rate limits and failed-authentication limits', async () => {
  const s = await testServer({ AUTH_FAILURES_PER_MINUTE: '3' });
  try {
    const c = await client(s, { app: { rate_limit_rpm: 3 } });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await s.request('GET', '/api/v1/buckets', { as: c })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    const limited = await s.request('GET', '/api/v1/buckets', { as: c });
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    const failed = [];
    for (let i = 0; i < 5; i++) failed.push((await s.request('GET', '/api/v1/buckets', { headers: { authorization: 'Bearer a.b' } })).status);
    assert.deepEqual(failed, [401, 401, 401, 429, 429]);
  } finally { await s.destroy(); }
});

test('logs and activity contain no secrets', async () => {
  const link = (await t.request('GET', '/api/v1/url/alice-data/secret.txt', { as: alice })).json.url;
  await t.request('GET', new URL(link).pathname + new URL(link).search);
  await new Promise(r => setTimeout(r, 100));
  const log = t.lines.join('\n');
  assert.ok(log.includes('"message":"request"'));
  for (const secret of [alice.secret, bob.secret, new URL(link).searchParams.get('los-signature'), t.env.ENCRYPTION_MASTER_KEY]) assert.equal(log.includes(secret), false);
  await t.activity.flush();
  const ops = (await t.db.all('SELECT DISTINCT op FROM activity')).map(r => r.op);
  assert.ok(ops.includes('object.get') && ops.includes('auth_failure'));
});
