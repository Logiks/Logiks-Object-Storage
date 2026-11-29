// Public links: who can create them, what they serve, and when they stop working.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { testServer, client } from './http.js';
import { signedIn } from './console.js';
import { createKey, revokeKey } from '../src/services/accesskeys.js';
import { updateApplication } from '../src/services/applications.js';

let t, a, b, ro;
before(async () => {
  t = await testServer({ ALLOW_PUBLIC_LINKS: 'true', ALLOW_HTTP: 'true', AUTH_FAILURES_PER_MINUTE: '1000' });
  a = await client(t, { name: 'Linker', bucket: 'files', app: { allow_http: true } });
  b = await client(t, { name: 'Other', bucket: 'other' });
  ro = { ...a, ...await createKey(t.ctx, a.app, { name: 'ro', auth_type: 'hmac', permission: 'ro' }, 'test') };
});
after(() => t.destroy());

const put = (key, body, headers) => t.request('PUT', `/api/v1/objects/files/${key}`, { as: a, body, headers });
const share = (key, input = {}, as = a) => t.request('POST', `/api/v1/links/files/${key}`, { as, body: input });
const path = url => new URL(url).pathname + new URL(url).search;
const open = (url, options) => t.request('GET', path(url), options);

test('a link downloads the file without a key, and nothing more', async () => {
  await put('dir/report%202.txt', 'shared text', { 'x-los-meta-owner': 'private-note' });
  const made = await share('dir/report%202.txt');
  assert.equal(made.status, 201);
  assert.equal(made.json.expiresAt, null);
  assert.match(made.json.url, /\/p\/[A-Za-z0-9]{32}\/report%202\.txt$/);
  const got = await open(made.json.url);
  assert.equal(got.status, 200);
  assert.equal(got.text, 'shared text');
  assert.equal(got.headers['x-los-meta-owner'], undefined);
  assert.equal(got.headers['referrer-policy'], 'no-referrer');
  assert.match(got.headers['content-security-policy'], /sandbox/);
  assert.match(got.headers['content-disposition'], /^inline/);
  assert.match((await open(`${made.json.url}?download`)).headers['content-disposition'], /^attachment/);
  assert.equal((await open(made.json.url, { headers: { range: 'bytes=0-5' } })).text, 'shared');
  assert.equal((await t.request('HEAD', path(made.json.url))).status, 200);
  for (const method of ['PUT', 'DELETE', 'POST']) assert.equal((await t.request(method, path(made.json.url), { body: 'x' })).status, 404, method);
  const stored = await t.db.get('SELECT * FROM public_links WHERE id=?', [made.json.id]);
  assert.equal(JSON.stringify(stored).includes(made.json.url.split('/')[4]), false, 'the token is not stored in the clear');
});

test('expiry, revocation and unknown tokens all answer "not found"', async () => {
  await put('temp.txt', 'temporary');
  const made = (await share('temp.txt', { expiresIn: 3600 })).json;
  assert.ok(Date.parse(made.expiresAt) > Date.now() + 3500_000);
  await t.db.run("UPDATE public_links SET expires_at='2001-01-01T00:00:00.000Z' WHERE id=?", [made.id]);
  assert.equal((await open(made.url)).json.code, 'NoSuchLink');
  const other = (await share('temp.txt')).json;
  assert.equal((await t.request('DELETE', `/api/v1/links/_/${other.id}`, { as: b })).status, 404, 'another application');
  assert.equal((await t.request('DELETE', `/api/v1/links/_/${other.id}`, { as: ro })).status, 403);
  assert.equal((await open(other.url)).status, 200);
  assert.equal((await t.request('DELETE', `/api/v1/links/_/${other.id}`, { as: a })).status, 204);
  assert.equal((await open(other.url)).status, 404);
  assert.equal((await t.request('GET', `/p/${'x'.repeat(32)}`)).status, 404);
});

test('bad input, read-only keys and missing files are refused', async () => {
  await put('input.txt', 'x');
  for (const input of [{ expiresIn: 0 }, { expiresIn: '60' }, { expiresIn: 1e15 }, { expiresAt: '2001-01-01' }, { expiresAt: 'soon' }, { expiresIn: 60, expiresAt: '2999-01-01' }]) {
    assert.equal((await share('input.txt', input)).status, 400, JSON.stringify(input));
  }
  assert.equal((await share('input.txt', {}, ro)).json.code, 'ReadOnlyKey');
  assert.equal((await t.request('GET', '/api/v1/links/files', { as: ro })).status, 403);
  assert.equal((await share('absent.txt')).json.code, 'NoSuchKey');
  assert.equal((await share('input.txt', {}, b)).status, 404);
});

test('a link follows the name, ends with the file, and survives its creating key', async () => {
  await put('live.txt', 'first');
  const second = { ...a, ...await createKey(t.ctx, a.app, { name: 'temp', auth_type: 'hmac' }, 'test') };
  const made = (await share('live.txt', {}, second)).json;
  await put('live.txt', 'second');
  await revokeKey(t.ctx, second.key);
  assert.equal((await open(made.url)).text, 'second');
  const listed = await t.request('GET', '/api/v1/links/files?key=live.txt', { as: a });
  assert.deepEqual(listed.json.links.map(l => l.url), [made.url]);
  await t.request('DELETE', '/api/v1/objects/files/live.txt', { as: a });
  await put('live.txt', 'unrelated new file');
  assert.equal((await open(made.url)).status, 404);
});

test('links stop while switched off, disabled or encrypted, and never use plain HTTP', async () => {
  await put('gate.txt', 'gated');
  const { url } = (await share('gate.txt')).json;
  t.ctx.config.allowPublicLinks = false;
  assert.equal((await open(url)).status, 404);
  assert.equal((await share('gate.txt')).json.code, 'PublicLinksDisabled');
  t.ctx.config.allowPublicLinks = true;
  let app = await updateApplication(t.ctx, a.app, { status: 'disabled' });
  assert.equal((await open(url)).status, 404);
  app = await updateApplication(t.ctx, app, { status: 'active', encrypt_responses: true });
  assert.equal((await open(url)).status, 404);
  assert.equal((await share('gate.txt')).json.code, 'PublicLinksDisabled');
  await updateApplication(t.ctx, app, { encrypt_responses: false });
  assert.equal((await open(url)).status, 200);
  const plain = await new Promise(resolve => import('./http.js').then(({ request }) => resolve(request({ base: t.httpUrl }, 'GET', path(url)))));
  assert.equal(plain.status, 404);
});

test('console: tenant admins share and revoke; others cannot see the address', async () => {
  await put('console.txt', 'from the console');
  const owner = await signedIn(t, 'linkowner', { role: 'tenantadmin', tenantId: a.tenant.id });
  const stranger = await signedIn(t, 'stranger', { role: 'tenantadmin', tenantId: b.tenant.id });
  const root = await signedIn(t, 'linkroot');
  const input = { key: 'console.txt', expiresIn: 60 };
  assert.equal((await stranger.post(`/buckets/${a.bucket.id}/links`, input)).status, 404);
  assert.equal((await root.post(`/buckets/${a.bucket.id}/links`, input)).status, 403);
  const made = await owner.post(`/buckets/${a.bucket.id}/links`, input);
  assert.equal(made.status, 201);
  assert.equal((await open(made.json.url)).text, 'from the console');
  const mine = (await owner.get(`/links?bucket=${a.bucket.id}&key=console.txt`)).json;
  assert.equal(mine.links[0].url, made.json.url);
  assert.equal((await root.get(`/links?bucket=${a.bucket.id}&key=console.txt`)).json.links[0].url, null);
  assert.equal((await stranger.get('/links')).json.links.length, 0);
  assert.equal((await stranger.call('DELETE', `/links/${made.json.id}`)).status, 404);
  assert.equal((await root.call('DELETE', `/links/${made.json.id}`)).status, 403);
  assert.equal((await owner.call('DELETE', `/links/${made.json.id}`)).status, 204);
  assert.equal((await open(made.json.url)).status, 404);
  assert.ok(await t.db.get("SELECT id FROM audit_log WHERE action='link.create' AND actor='linkowner'"));
});
