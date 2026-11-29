// Console authentication, roles, tenant isolation in the admin API, reports and audit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { testServer, client, request } from './http.js';
import { browser, signedIn, PASSWORD, API } from './console.js';
import { createUser, getUser } from '../src/services/users.js';
import { totpCode, currentStep, matchTotp } from '../src/services/totp.js';
import { toCsv, csvCell } from '../src/admin/csv.js';
import { createKey } from '../src/services/accesskeys.js';

let t, alice, bob, admin, aliceAdmin, bobAdmin, ids;
before(async () => {
  t = await testServer({ LOGIN_RATE_PER_MINUTE: '1000', LOCKOUT_MINUTES: '15' });
  alice = await client(t, { name: 'Alice Ltd', bucket: 'alice-data' });
  bob = await client(t, { name: 'Bob Inc', bucket: 'bob-data' });
  await t.request('PUT', '/api/v1/objects/alice-data/alice-secret.txt', { as: alice, body: 'secret' });
  admin = await signedIn(t, 'root');
  aliceAdmin = await signedIn(t, 'alice', { role: 'tenantadmin', tenantId: alice.tenant.id });
  bobAdmin = await signedIn(t, 'bobby', { role: 'tenantadmin', tenantId: bob.tenant.id });
  ids = { tenant: alice.tenant.id, app: alice.app.id, bucket: alice.bucket.id, key: alice.key.id, user: aliceAdmin.user.id };
});
after(() => t.destroy());

test('session cookies are Secure, HttpOnly, SameSite=Strict and host-bound; CSP is strict', async () => {
  const b = browser(t);
  const res = await b.login('root');
  const cookie = res.headers['set-cookie'][0];
  for (const part of ['__Host-los_session=', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) assert.ok(cookie.includes(part), part);
  assert.equal(cookie.includes('Domain'), false);
  const csp = res.headers['content-security-policy'];
  assert.match(csp, /default-src 'none'; script-src 'self'; style-src 'self'/);
  assert.equal(/unsafe/.test(csp), false);
  assert.match(res.headers['strict-transport-security'], /max-age/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const stored = await t.db.all('SELECT id FROM sessions');
  assert.equal(stored.some(s => cookie.includes(s.id)), false);
  assert.equal((await b.post('/logout')).status, 204);
});

test('every admin route needs a session', async () => {
  const anonymous = browser(t);
  for (const path of ['/session', '/tenants', '/applications', '/buckets', '/keys', '/users', '/audit', '/dashboard', '/system', '/search?q=al', '/reports/usage', `/buckets/${ids.bucket}/download?key=alice-secret.txt`]) {
    assert.equal((await anonymous.get(path)).status, 401, path);
  }
  assert.equal((await anonymous.post('/tenants', { name: 'x' })).status, 401);
});

test('changes need the CSRF token and a same-origin request', async () => {
  const body = { name: 'csrf-tenant' };
  assert.equal((await admin.call('POST', '/tenants', { body, headers: { 'x-csrf-token': 'wrong' } })).json.code, 'BadCsrfToken');
  assert.equal((await admin.call('POST', '/tenants', { body, headers: { origin: 'https://evil.example' } })).json.code, 'BadOrigin');
  assert.equal((await admin.call('POST', '/tenants', { body, headers: { 'sec-fetch-site': 'cross-site' } })).json.code, 'BadOrigin');
  const form = await browser(t).call('POST', '/login', { body: 'username=root', raw: true, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  assert.equal(await t.db.get("SELECT id FROM tenants WHERE name='csrf-tenant'"), undefined);
});

test('one-time initial password: single use, forces a change, expires', async () => {
  const { password } = await createUser(t.ctx, { username: 'newbie', role: 'superadmin' });
  const first = browser(t);
  const res = await first.login('newbie', password);
  assert.equal(res.json.user.mustChangePassword, true);
  assert.equal((await first.get('/tenants')).json.code, 'PasswordChangeRequired');
  assert.equal((await first.post('/account/totp/setup', { password })).json.code, 'PasswordChangeRequired');
  assert.equal((await browser(t).login('newbie', password)).status, 401, 'the initial password works only once');
  assert.equal((await first.post('/account/password', { currentPassword: password, newPassword: 'short' })).json.code, 'WeakPassword');
  assert.equal((await first.post('/account/password', { currentPassword: password, newPassword: 'a-brand-new-passphrase' })).status, 204);
  assert.equal((await first.get('/tenants')).status, 200);
  assert.equal((await browser(t).login('newbie', 'a-brand-new-passphrase')).status, 200);
  const expired = await createUser(t.ctx, { username: 'too-late', role: 'superadmin' });
  await t.db.run("UPDATE users SET initial_expires_at='2001-01-01T00:00:00.000Z' WHERE id=?", [expired.user.id]);
  assert.equal((await browser(t).login('too-late', expired.password)).status, 401);
  const row = await getUser(t.ctx, expired.user.id);
  assert.match(row.password_hash, /^scrypt\$32768\$8\$3\$/);
  assert.equal(JSON.stringify(row).includes(expired.password), false);
});

test('lockout after repeated failures, with identical answers', async () => {
  const user = await signedIn(t, 'locky');
  const unknown = await browser(t).login('nobody-here', 'whatever-password');
  const wrong = [];
  for (let i = 0; i < 5; i++) wrong.push(await browser(t).login('locky', 'wrong-password-here'));
  const locked = await browser(t).login('locky', PASSWORD);
  for (const res of [...wrong, locked]) assert.deepEqual([res.status, res.json], [401, unknown.json]);
  assert.equal((await admin.patch(`/users/${user.user.id}`, { unlock: true })).status, 200);
  assert.equal((await browser(t).login('locky')).status, 200);
});

test('parallel guesses cannot exceed the lockout limit', async () => {
  await signedIn(t, 'parallel');
  await Promise.all(Array.from({ length: 20 }, () => browser(t).login('parallel', 'wrong-password-here')));
  assert.equal((await browser(t).login('parallel')).status, 401);
});

test('sign-in rate limit per address', async () => {
  const s = await testServer({ LOGIN_RATE_PER_MINUTE: '3' });
  try {
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await browser(s).login('ghost', 'whatever-it-is')).status);
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
  } finally { await s.destroy(); }
});

test('TOTP: enrol, require, refuse replays, disable', async () => {
  const user = await signedIn(t, 'twofactor');
  assert.equal((await user.post('/account/totp/setup', { password: 'wrong' })).json.code, 'WrongPassword');
  const setup = (await user.post('/account/totp/setup', { password: PASSWORD })).json;
  assert.match(setup.uri, /^otpauth:\/\/totp\//);
  const secret = decodeBase32(setup.secret);
  assert.equal((await user.post('/account/totp/confirm', { code: '000000' })).status, totpCode(secret, currentStep()) === '000000' ? 204 : 400);
  const code = totpCode(secret, currentStep());
  assert.equal((await user.post('/account/totp/confirm', { code })).status, 204);
  assert.equal((await browser(t).login('twofactor')).json.code, 'TotpRequired');
  assert.equal((await browser(t).login('twofactor', PASSWORD, code)).status, 401, 'a used code is refused');
  const next = totpCode(secret, currentStep() + 1);
  assert.equal((await browser(t).login('twofactor', PASSWORD, next)).status, 200);
  assert.equal(JSON.stringify(await getUser(t.ctx, user.user.id)).includes(setup.secret), false);
  assert.equal((await user.post('/account/totp/disable', { password: PASSWORD, code: next })).status, 400);
});

test('TOTP matches the RFC 6238 test vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  for (const [time, expected] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']]) {
    assert.equal(totpCode(secret, Math.floor(time / 30)), expected);
    assert.equal(matchTotp(secret, expected, null, time * 1000), Math.floor(time / 30));
  }
});

function decodeBase32(text) {
  let bits = 0, value = 0; const out = [];
  for (const c of text) { value = ((value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)) >>> 0; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}

test('sessions end on idle timeout, expiry, password reset and disabling', async () => {
  const user = await signedIn(t, 'sessions');
  await t.db.run('UPDATE sessions SET last_seen_at=? WHERE user_id=?', [new Date(Date.now() - 31 * 60_000).toISOString(), user.user.id]);
  assert.equal((await user.get('/session')).status, 401);
  await user.login('sessions');
  await t.db.run("UPDATE sessions SET expires_at='2001-01-01T00:00:00.000Z' WHERE user_id=?", [user.user.id]);
  assert.equal((await user.get('/session')).status, 401);
  await user.login('sessions');
  assert.equal((await admin.post(`/users/${user.user.id}/reset-password`, { confirm: 'sessions' })).status, 200);
  assert.equal((await user.get('/session')).status, 401);
  const other = await signedIn(t, 'disabled-user');
  await admin.patch(`/users/${other.user.id}`, { status: 'disabled' });
  assert.equal((await other.get('/session')).status, 401);
  assert.equal((await browser(t).login('disabled-user')).status, 401);
});

const foreign = () => [
  ['GET', `/tenants/${ids.tenant}`], ['GET', `/applications/${ids.app}`], ['PATCH', `/applications/${ids.app}`, { name: 'x' }],
  ['DELETE', `/applications/${ids.app}`, { confirm: 'web' }], ['POST', '/applications', { tenant_id: ids.tenant, name: 'planted' }],
  ['POST', `/applications/${ids.app}/response-key/reveal`, { password: PASSWORD }], ['POST', `/applications/${ids.app}/response-key/regenerate`, { password: PASSWORD, confirm: 'web' }],
  ['GET', `/buckets/${ids.bucket}`], ['DELETE', `/buckets/${ids.bucket}`, { confirm: 'alice-data' }], ['POST', '/buckets', { app_id: ids.app, name: 'planted' }],
  ['GET', `/buckets/${ids.bucket}/objects`], ['GET', `/buckets/${ids.bucket}/object?key=alice-secret.txt`], ['GET', `/buckets/${ids.bucket}/download?key=alice-secret.txt`],
  ['PUT', `/buckets/${ids.bucket}/object?key=planted`, 'data'], ['POST', `/buckets/${ids.bucket}/delete-object`, { key: 'alice-secret.txt', confirm: 'alice-secret.txt' }],
  ['POST', '/keys', { app_id: ids.app, name: 'planted' }], ['POST', `/keys/${ids.key}/revoke`, { confirm: 'k' }], ['DELETE', `/keys/${ids.key}`, { confirm: 'k' }],
  ['PATCH', `/users/${ids.user}`, { display_name: 'x' }], ['POST', `/users/${ids.user}/reset-password`, { confirm: 'alice' }], ['DELETE', `/users/${ids.user}`, { confirm: 'alice' }],
  ['GET', `/applications?tenant=${ids.tenant}`], ['GET', `/applications?app=${ids.app}`], ['GET', `/buckets?app=${ids.app}`], ['GET', `/keys?tenant=${ids.tenant}`],
  ['GET', `/users?tenant=${ids.tenant}`], ['GET', `/audit?tenant=${ids.tenant}`], ['GET', `/reports/usage?tenant=${ids.tenant}`]
];

test('a tenant admin finds nothing of another tenant', async () => {
  for (const [method, path, body] of foreign()) {
    const res = await bobAdmin.call(method, path, { body, raw: method === 'PUT' });
    if (path === `/buckets?app=${ids.app}`) { assert.equal(res.status, 404); continue; }
    if (path === `/applications?app=${ids.app}`) { assert.equal(res.text.includes('Alice'), false); continue; }
    assert.equal(res.status, 404, `${method} ${path} -> ${res.status} ${res.text}`);
    assert.notEqual(res.json.code, 'NoSuchRoute', `${method} ${path} has no route`);
  }
  const sweep = ['/tenants', '/applications', '/buckets', '/keys', '/users', '/dashboard', '/audit', '/search?q=al', '/search?q=secret', '/search?q=web', '/reports/usage', '/reports/activity', '/reports/keys', '/reports/security', '/reports/usage?format=csv', '/audit?format=csv'];
  for (const path of sweep) {
    const res = await bobAdmin.get(path);
    assert.equal(res.status, 200, path);
    for (const secret of [ids.tenant, ids.app, ids.bucket, ids.key, 'Alice Ltd', 'alice-data', 'alice-secret']) assert.equal(res.text.includes(secret), false, `${path} leaks ${secret}`);
  }
  assert.equal((await t.request('GET', '/api/v1/objects/alice-data/alice-secret.txt', { as: alice })).text, 'secret');
});

test('tenant admins manage their own tenant but not tenants or superadmins', async () => {
  assert.equal((await aliceAdmin.post('/tenants', { name: 'new' })).status, 403);
  assert.equal((await aliceAdmin.patch(`/tenants/${ids.tenant}`, { quota_bytes: null })).status, 403);
  assert.equal((await aliceAdmin.delete(`/tenants/${ids.tenant}`, { confirm: 'Alice Ltd' })).status, 403);
  assert.equal((await aliceAdmin.get('/system')).status, 403);
  assert.equal((await aliceAdmin.post('/users', { username: 'sneaky', role: 'superadmin' })).status, 403);
  assert.equal((await aliceAdmin.post('/users', { username: 'sneaky', role: 'tenantadmin', tenant_id: bob.tenant.id })).status, 404);
  assert.equal((await aliceAdmin.get(`/users`)).json.users.every(u => u.tenantId === ids.tenant), true);
  assert.equal((await aliceAdmin.post('/users', { username: 'alice-two', role: 'tenantadmin' })).status, 201);
  assert.equal((await aliceAdmin.delete(`/users/${admin.user.id}`, { confirm: 'root' })).status, 404);

  const app = (await aliceAdmin.post('/applications', { name: 'mobile', encrypt_responses: true })).json;
  assert.equal((await aliceAdmin.post(`/applications/${app.id}/response-key/reveal`, { password: 'wrong' })).json.code, 'WrongPassword');
  const revealed = await aliceAdmin.post(`/applications/${app.id}/response-key/reveal`, { password: PASSWORD });
  assert.equal(Buffer.from(revealed.json.responseKey, 'base64').length, 32);
  const bucket = (await aliceAdmin.post('/buckets', { app_id: app.id, name: 'uploads' })).json;
  const data = crypto.randomBytes(100_000);
  const put = await aliceAdmin.call('PUT', `/buckets/${bucket.id}/object?key=${encodeURIComponent('a b/<img src=x>.bin')}`, { body: data, raw: true, headers: { 'content-type': 'image/png' } });
  assert.equal(put.status, 201, put.text);
  const query = `key=${encodeURIComponent('a b/<img src=x>.bin')}`;
  const download = await aliceAdmin.get(`/buckets/${bucket.id}/download?${query}`);
  assert.deepEqual(download.data, data);
  assert.match(download.headers['content-disposition'], /^attachment;/);
  assert.match(download.headers['content-security-policy'], /sandbox/);
  assert.equal((await aliceAdmin.get(`/buckets/${bucket.id}/object?${query}`)).json.size, data.length);
  assert.deepEqual((await aliceAdmin.get(`/buckets/${bucket.id}/objects`)).json.commonPrefixes, ['a b/']);
  // Destructive actions need the typed name, checked by the server.
  assert.equal((await aliceAdmin.post(`/buckets/${bucket.id}/delete-object`, { key: 'a b/<img src=x>.bin' })).json.code, 'ConfirmationRequired');
  assert.equal((await aliceAdmin.delete(`/buckets/${bucket.id}`, { confirm: 'uploadz' })).json.code, 'ConfirmationRequired');
  assert.equal((await aliceAdmin.delete(`/buckets/${bucket.id}`, { confirm: 'uploads' })).json.code, 'BucketNotEmpty');
  assert.equal((await aliceAdmin.post(`/buckets/${bucket.id}/delete-object`, { key: 'a b/<img src=x>.bin', confirm: 'a b/<img src=x>.bin' })).status, 204);
  assert.equal((await aliceAdmin.delete(`/buckets/${bucket.id}`, { confirm: 'uploads' })).status, 204);
  assert.equal((await aliceAdmin.delete(`/applications/${app.id}`, { confirm: 'mobile' })).status, 204);
});

test('an access key secret is shown once', async () => {
  const created = await aliceAdmin.post('/keys', { app_id: ids.app, name: 'once', auth_type: 'bearer' });
  assert.equal(created.status, 201);
  const { secret, key, bearerToken } = created.json;
  assert.equal((await request({ base: t.url, ca: t.ca }, 'GET', '/api/v1/buckets', { headers: { authorization: `Bearer ${bearerToken}` } })).status, 200);
  for (const path of ['/keys', `/applications/${ids.app}`, '/reports/keys', '/audit', '/search?q=once']) assert.equal((await aliceAdmin.get(path)).text.includes(secret), false, path);
  assert.equal((await aliceAdmin.delete(`/keys/${key.id}`, { confirm: 'once' })).status, 400, 'must be revoked first');
  assert.equal((await aliceAdmin.post(`/keys/${key.id}/revoke`, { confirm: 'once' })).json.status, 'revoked');
  assert.equal((await aliceAdmin.delete(`/keys/${key.id}`, { confirm: 'once' })).status, 204);
});

test('superadmins read tenant data but cannot change it by default', async () => {
  const writes = foreign().filter(([method, path]) => method !== 'GET' && !path.startsWith('/users'));
  for (const [method, path, body] of writes) {
    const res = await admin.call(method, path, { body, raw: method === 'PUT' });
    assert.equal(res.json?.code, 'SuperadminReadOnly', `${method} ${path} -> ${res.status} ${res.text}`);
  }
  assert.equal((await admin.get(`/buckets/${ids.bucket}/download?key=alice-secret.txt`)).text, 'secret');
  const entry = (await admin.get('/audit?action=object.download&actor=root')).json.entries[0];
  assert.equal(entry.target, 'alice-data/alice-secret.txt');
});

test('SUPERADMIN_TENANT_WRITE=true allows it', async () => {
  const s = await testServer({ SUPERADMIN_TENANT_WRITE: 'true' });
  try {
    const c = await client(s);
    const root = await signedIn(s, 'root');
    assert.equal((await root.post('/buckets', { app_id: c.app.id, name: 'by-root' })).status, 201);
  } finally { await s.destroy(); }
});

test('tenant administration and the last superadmin', async () => {
  const tenant = (await admin.post('/tenants', { name: 'Temp', quota_bytes: 100, quota_buckets: 1 })).json;
  assert.equal((await admin.post('/tenants', { name: 'temp' })).status, 409);
  assert.equal((await admin.post('/tenants', { name: 'bad', quota_bytes: -1 })).status, 400);
  assert.equal((await admin.patch(`/tenants/${tenant.id}`, { quota_bytes: null, status: 'disabled' })).json.quota_bytes, null);
  assert.equal((await admin.delete(`/tenants/${tenant.id}`, { confirm: 'x' })).json.code, 'ConfirmationRequired');
  assert.equal((await admin.delete(`/tenants/${tenant.id}`, { confirm: 'Temp' })).status, 204);
  assert.equal((await admin.delete(`/tenants/${ids.tenant}`, { confirm: 'Alice Ltd' })).json.code, 'TenantNotEmpty');
  assert.equal((await admin.delete(`/users/${admin.user.id}`, { confirm: 'root' })).json.code, 'OwnAccount');
});

test('CSV export neutralises spreadsheet formulas', async () => {
  for (const dangerous of ['=1+1', '+1', '-1', '@x', '\tx', '\rx', '  =cmd', '＝x', '=HYPERLINK("http://e","x")']) assert.ok(csvCell(dangerous).startsWith('"\''), JSON.stringify(dangerous));
  assert.equal(csvCell(-5), '"-5"');
  assert.equal(csvCell('say "hi", ok'), '"say ""hi"", ok"');
  assert.equal(toCsv([{ key: 'a', label: 'A' }], [{ a: null }]), '"A"\r\n""\r\n');
  const evil = '=HYPERLINK("http://evil.example")';
  await createKey(t.ctx, alice.app, { name: evil, auth_type: 'hmac' }, 'test');
  const csv = (await aliceAdmin.get('/reports/keys?format=csv')).text;
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil.example"")"'));
});

test('reports filter and sort; audit records and filters', async () => {
  await t.request('GET', '/api/v1/buckets', { as: alice });
  for (const name of ['usage', 'activity', 'keys', 'security']) {
    const res = await admin.get(`/reports/${name}`);
    assert.equal(res.status, 200, name);
    assert.ok(res.json.rows.length > 0 && res.json.columns.length > 0, name);
  }
  assert.equal((await admin.get('/reports/nope')).status, 404);
  assert.equal((await admin.get('/reports/__proto__')).status, 404);
  assert.equal((await admin.get('/reports/activity?from=yesterday')).status, 400);
  const sorted = (await admin.get('/reports/usage?sort=bytes&dir=desc&q=bucket')).json.rows.map(r => r.bytes);
  assert.deepEqual(sorted, [...sorted].sort((a, b) => b - a));
  const actions = new Set((await admin.get('/audit?limit=500')).json.entries.map(e => e.action));
  for (const action of ['auth.login', 'auth.logout', 'tenant.create', 'tenant.delete', 'application.create', 'bucket.delete', 'object.upload', 'object.delete', 'key.create', 'key.revoke', 'secret.access_key_reveal', 'secret.response_key_reveal', 'secret.totp_reveal', 'secret.initial_password', 'user.create', 'user.password_reset', 'export.report', 'export.audit', 'account.totp_enable']) {
    const found = actions.has(action) || (await admin.get(`/audit?action=${action}`)).json.entries.length;
    assert.ok(found, action);
  }
  const failures = (await admin.get('/audit?action=auth.login&outcome=failure&actor=locky')).json.entries;
  assert.ok(failures.length >= 5);
  const page = (await admin.get('/audit?limit=2')).json;
  assert.ok(page.next && (await admin.get(`/audit?limit=2&before=${page.next}`)).json.entries[0].id < page.entries[1].id);
});

test('search treats wildcards literally and the dashboard counts', async () => {
  assert.ok((await admin.get('/search?q=alice-secret')).json.results.some(r => r.type === 'Object'));
  assert.equal((await admin.get('/search?q=%25%25')).json.results.filter(r => r.type !== 'Access key').length, 0);
  const dash = (await admin.get('/dashboard')).json;
  assert.ok(dash.counts.tenants >= 2 && dash.counts.objects >= 1 && dash.activity.length === 14);
  assert.ok(dash.attention.some(a => a.message.includes('two-factor')));
  assert.ok((await admin.get('/system')).json.sections.length);
  const text = (await admin.get('/system')).text;
  assert.equal(text.includes(t.env.ENCRYPTION_MASTER_KEY), false);
});

test('the console is never served over plain HTTP', async () => {
  const s = await testServer({ ALLOW_HTTP: 'true' });
  try {
    const plain = await request({ base: `http://localhost:${s.server.ports.http}` }, 'POST', `${API}/login`, { headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(plain.status, 404);
    await assert.rejects(request({ base: `http://localhost:${s.server.ports.console}` }, 'GET', '/'));
  } finally { await s.destroy(); }
});
