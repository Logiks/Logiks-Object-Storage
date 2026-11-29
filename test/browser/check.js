#!/usr/bin/env node
// Drives every console page in a real browser against a throwaway server.
// Fails on script errors, CSP violations, unexpected HTTP errors, sideways
// scrolling, or user data turning into HTML. Set SHOTS=<dir> for screenshots.
// CHECK_CONSOLE_PATH=/admin checks the console served on the API port.
// Needs: npx playwright install chromium
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { testServer, client } from '../http.js';
import { createUser } from '../../src/services/users.js';
import { createKey } from '../../src/services/accesskeys.js';
import { totpCode, currentStep } from '../../src/services/totp.js';

const SHOTS = process.env.SHOTS;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const PASSWORD = 'correct-horse-battery-staple';
const EVIL = '<img src=x onerror="window.pwned=1">';

const CONSOLE_PATH = process.env.CHECK_CONSOLE_PATH || '';
const t = await testServer({ CONSOLE_PATH, ALLOW_HTTP: 'true', ALLOW_WEB_UPDATE: 'true', ALLOW_PUBLIC_LINKS: 'true', LOGIN_RATE_PER_MINUTE: '1000' });
const acme = await client(t, { name: 'Acme', bucket: 'media', tenant: { quota_bytes: 400_000 }, app: { allow_http: true } });
const evil = await client(t, { name: EVIL, bucket: 'evil-bucket' });
for (const key of ['reports/2026/summary.txt', 'reports/2026/data.csv', `${EVIL}.html`, 'readme.txt']) {
  await t.request('PUT', `/api/v1/objects/media/${key.split('/').map(encodeURIComponent).join('/')}`, { as: acme, body: `content of ${key}`.repeat(10), headers: { 'x-los-meta-note': 'hello' } });
}
await t.request('PUT', '/api/v1/objects/media/big.bin', { as: acme, body: crypto.randomBytes(340_000) });
await t.request('GET', '/api/v1/objects/media/absent', { as: acme });
await t.request('GET', '/api/v1/buckets', { headers: { authorization: 'Bearer bad.token' } });
await createKey(t.ctx, acme.app, { name: EVIL, auth_type: 'bearer', expires_at: new Date(Date.now() + 3 * 86400_000).toISOString() }, 'seed');
const root = await createUser(t.ctx, { username: 'root', role: 'superadmin' });
const manager = await createUser(t.ctx, { username: 'manager', role: 'tenantadmin', tenant_id: acme.tenant.id, display_name: EVIL });
await t.activity.flush();
for (let day = 1; day < 14; day += 2) {
  await t.db.insert('activity', { hour: new Date(Date.now() - day * 86400_000).toISOString().slice(0, 13), tenant_id: acme.tenant.id, app_id: acme.app.id, op: 'object.get', requests: 40 + day * 9, errors: day, bytes_in: 1000, bytes_out: 500000 });
}

const base = `https://localhost:${t.server.ports.console || t.server.ports.api}${CONSOLE_PATH}/`;
const browser = await chromium.launch();
const problems = [], visited = [];
let expected = [];

async function openPage(viewport, colorScheme = 'light') {
  const context = await browser.newContext({ viewport, colorScheme, ignoreHTTPSErrors: true, acceptDownloads: true });
  const page = await context.newPage();
  page.on('pageerror', e => problems.push(`${page.url()} script error: ${e.message}`));
  page.on('console', m => {
    if (!['error', 'warning'].includes(m.type())) return;
    // The browser logs every non-2xx response; those are checked separately.
    if (!m.text().startsWith('Failed to load resource')) problems.push(`${page.url()} console: ${m.text()}`);
  });
  page.on('response', r => {
    if (r.status() >= 400 && !expected.some(([status, part]) => status === r.status() && r.url().includes(part))) problems.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });
  page.on('dialog', d => d.accept());
  return page;
}

const ready = page => page.waitForSelector('main[data-ready] h1');
async function go(page, hash) {
  const before = await page.locator('main').getAttribute('data-ready');
  const same = await page.evaluate(h => location.hash === h, hash);
  if (!same) {
    await page.evaluate(h => { location.hash = h; }, hash);
    await page.waitForFunction(b => document.querySelector('main')?.dataset.ready !== b, before);
  }
  await ready(page);
}
async function inspect(page, name) {
  await page.waitForLoadState('networkidle');
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    injected: document.querySelectorAll('img[src="x"]').length + (window.pwned ? 1 : 0),
    title: document.querySelector('h1')?.textContent || '',
    garbled: /\[object |\bundefined\b|\bNaN\b|Invalid Date/.exec(document.body.innerText)?.[0],
    unlabeled: [...document.querySelectorAll('input:not([type=hidden]):not([hidden]), select, textarea')].filter(e => !e.labels?.length && !e.getAttribute('aria-label')).map(e => e.name)
  }));
  if (result.overflow > 0) problems.push(`${name}: page scrolls sideways by ${result.overflow}px`);
  if (result.garbled) problems.push(`${name}: shows "${result.garbled}"`);
  if (result.injected) problems.push(`${name}: user data became HTML`);
  if (!result.title || result.title === 'Something went wrong') problems.push(`${name}: bad heading "${result.title}" ${await page.locator('main').innerText().catch(() => '')}`);
  if (result.unlabeled.length) problems.push(`${name}: unlabeled controls ${result.unlabeled}`);
  visited.push(name);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name.replace(/[^a-z0-9-]+/gi, '_')}.png`), fullPage: true });
}

const dialogOf = page => page.locator('dialog[open]').last();
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
async function confirmWith(page, text, action) {
  const d = dialogOf(page);
  assert.equal(await button(d, action).isDisabled(), true, `${action} must be disabled before typing`);
  await d.getByLabel('Confirmation').fill(text);
  await button(d, action).click();
}

async function firstSignIn(page, user) {
  expected = [[401, '/session'], [401, '/login']];
  await page.goto(base);
  await page.getByLabel('Username').fill(user.user.username);
  await page.getByLabel('Password').fill('wrong password entirely');
  await button(page, 'Sign in').click();
  await page.getByRole('alert').filter({ hasText: 'Sign-in failed' }).waitFor();
  await page.getByLabel('Password').fill(user.password);
  await button(page, 'Sign in').click();
  await page.getByRole('heading', { name: 'Choose a new password' }).waitFor();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `forced-password-${user.user.username}.png`), fullPage: true });
  visited.push(`forced password change (${user.user.username})`);
  await page.getByLabel('Current password').fill(user.password);
  await page.getByLabel('New password', { exact: false }).first().fill(PASSWORD);
  await page.getByLabel('Repeat new password').fill(PASSWORD);
  await button(page, 'Change password').click();
  await ready(page);
  expected = [];
}

try {
  // ---- Superadmin: every page, read-only for tenant data ----
  const admin = await openPage({ width: 1366, height: 900 });
  expected = [[401, '/session']];
  await admin.goto(base);
  await admin.getByRole('heading', { name: 'Object Storage' }).waitFor();
  assert.equal(await admin.getByLabel('Theme').count(), 0, 'no theme choice before signing in');
  for (const [name, size, scheme] of [['sign-in', { width: 1366, height: 900 }, 'light'], ['sign-in dark', { width: 1366, height: 900 }, 'dark'], ['sign-in mobile', { width: 375, height: 760 }, 'light']]) {
    await admin.setViewportSize(size); await admin.emulateMedia({ colorScheme: scheme });
    await inspect(admin, name);
  }
  await admin.setViewportSize({ width: 1366, height: 900 }); await admin.emulateMedia({ colorScheme: 'light' });
  await firstSignIn(admin, root);
  const bucketId = acme.bucket.id;
  const PAGES = ['dashboard', 'search', 'search?q=reports', 'tenants', `tenants/${acme.tenant.id}`, `tenants/${evil.tenant.id}`, 'applications', `applications/${acme.app.id}`, 'buckets', `buckets/${bucketId}`, `buckets/${bucketId}?prefix=reports%2F2026%2F`,
    'links', 'keys', 'reports/usage', 'reports/activity', 'reports/keys', 'reports/security', 'users', 'audit', 'system', 'updates', 'guide', 'account'];
  for (const route of PAGES) { await go(admin, `#/${route}`); await inspect(admin, `super ${route}`); }
  await go(admin, `#/buckets/${bucketId}`);
  assert.equal(await button(admin, 'Upload files').count(), 0, 'superadmin must not get an upload button');
  await go(admin, '#/keys');
  assert.equal(await button(admin, 'Revoke').count(), 0);

  // Superadmin creates and deletes a tenant and a user.
  await go(admin, '#/tenants');
  await button(admin, 'New tenant').click();
  await dialogOf(admin).getByLabel('Name', { exact: true }).fill('Browser Co');
  await dialogOf(admin).getByLabel('Storage quota').fill('lots');
  await button(dialogOf(admin), 'Create tenant').click();
  await dialogOf(admin).getByRole('alert').filter({ hasText: 'is not a size' }).waitFor();
  await dialogOf(admin).getByLabel('Storage quota').fill('2 GB');
  await button(dialogOf(admin), 'Create tenant').click();
  await admin.getByRole('link', { name: 'Browser Co' }).click();
  await admin.getByRole('heading', { name: 'Browser Co' }).waitFor();
  assert.equal(await admin.getByLabel('Storage quota').inputValue(), '2 GB');
  await button(admin, 'Delete tenant').click();
  await confirmWith(admin, 'Browser Co', 'Delete');
  await admin.getByRole('heading', { name: 'Tenants' }).waitFor();
  await go(admin, '#/users');
  await button(admin, 'New user').click();
  await dialogOf(admin).getByLabel('Username').fill('temp-admin');
  await dialogOf(admin).getByLabel('Role').selectOption('superadmin');
  await button(dialogOf(admin), 'Create user').click();
  await admin.getByRole('heading', { name: 'One-time initial password' }).waitFor();
  await button(dialogOf(admin), 'I have saved it').click();
  const row = admin.locator('tr', { hasText: 'temp-admin' });
  await button(row, 'Delete').click();
  await confirmWith(admin, 'temp-admin', 'Delete');
  await row.waitFor({ state: 'detached' });

  // Reports: sorting, filtering and CSV export.
  await go(admin, '#/reports/usage');
  await button(admin.locator('th'), 'Storage').click();
  await admin.locator('th[aria-sort="ascending"]').waitFor();
  await admin.getByLabel('Contains').fill('Acme');
  await button(admin, 'Apply').click();
  await admin.getByText('3 rows').waitFor();
  const [csv] = await Promise.all([admin.waitForEvent('download'), admin.getByRole('link', { name: 'Export CSV' }).click()]);
  assert.match(fs.readFileSync(await csv.path(), 'utf8'), /"Level","Tenant"/);
  await go(admin, '#/audit');
  await admin.getByLabel('Action').selectOption('export.');
  await button(admin, 'Apply').click();
  await admin.getByRole('cell', { name: 'export.report' }).first().waitFor();

  // The Updates page checks without asking for a password.
  await go(admin, '#/updates');
  assert.equal(await admin.getByLabel('Your password').count(), 0);
  // The check itself depends on this checkout's remote, so only the request is made here.
  assert.equal(await button(admin, 'Check for updates').count(), 1);

  // Theme choice is applied and remembered.
  await admin.getByLabel('Theme').selectOption('dark');
  assert.equal(await admin.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await admin.reload(); await ready(admin);
  assert.equal(await admin.getByLabel('Theme').inputValue(), 'dark');
  for (const route of ['dashboard', `buckets/${bucketId}`, `applications/${acme.app.id}`, 'reports/keys']) { await go(admin, `#/${route}`); await inspect(admin, `dark ${route}`); }
  await admin.getByLabel('Theme').selectOption('auto');
  assert.equal(await admin.evaluate(() => document.documentElement.dataset.theme), undefined);

  await button(admin, 'Sign out').click();
  await admin.getByRole('heading', { name: 'Object Storage' }).waitFor();

  // ---- Tenant admin: the working flows ----
  const page = await openPage({ width: 1280, height: 850 });
  await firstSignIn(page, manager);
  assert.equal(await page.getByRole('link', { name: 'System info' }).count(), 0);

  await go(page, '#/applications');
  await button(page, 'New application').click();
  await dialogOf(page).getByLabel('Name', { exact: true }).fill('Mobile');
  await dialogOf(page).getByLabel('Encrypt responses').check();
  await button(dialogOf(page), 'Create application').click();
  await page.getByRole('heading', { name: 'Mobile' }).waitFor();
  await inspect(page, 'admin new application');
  await page.getByLabel('Storage quota').fill('10 MB');
  await button(page, 'Save').click();
  await page.getByText('of 10 MB').waitFor();
  await button(page, 'Show key').click();
  await dialogOf(page).getByLabel('Your password').fill(PASSWORD);
  await button(dialogOf(page), 'Show key').click();
  await page.getByRole('heading', { name: 'Response key' , level: 2}).last().waitFor();
  assert.equal((await dialogOf(page).locator('pre').innerText()).length, 44);
  await button(dialogOf(page), 'I have saved it').click();
  const appId = page.url().split('/').pop();

  await go(page, '#/buckets');
  await button(page, 'New bucket').click();
  await dialogOf(page).locator('select[name="app_id"]').selectOption(appId);
  await dialogOf(page).getByLabel('Bucket name').fill('files');
  await button(dialogOf(page), 'Create bucket').click();
  await page.getByRole('link', { name: 'files', exact: true }).click();
  await page.getByRole('heading', { name: 'files' }).waitFor();

  const upload = { name: `${'notes'}.txt`, mimeType: 'text/plain', buffer: Buffer.from('uploaded from the browser') };
  await page.getByLabel('Files to upload').setInputFiles([upload, { name: 'photo & <b>.png', mimeType: 'image/png', buffer: crypto.randomBytes(5000) }]);
  await button(page, 'notes.txt').waitFor();
  await inspect(page, 'admin object browser');
  assert.equal(await button(page, 'Share').count(), 0, 'no sharing where responses are encrypted');

  // Uploading the same name again asks before replacing.
  expected = [[412, '/object']];
  await page.getByLabel('Files to upload').setInputFiles([upload]);
  await page.getByText('Uploaded 1 file', { exact: true }).last().waitFor();
  expected = [];
  await button(page, 'notes.txt').click();
  await dialogOf(page).getByText('text/plain').waitFor();
  await inspect(page, 'admin object details');
  const [file] = await Promise.all([page.waitForEvent('download'), dialogOf(page).getByRole('link', { name: 'Download' }).click()]);
  assert.equal(fs.readFileSync(await file.path(), 'utf8'), 'uploaded from the browser');
  await button(dialogOf(page), 'Delete').click();
  await confirmWith(page, 'notes.txt', 'Delete');
  await button(page, 'notes.txt').waitFor({ state: 'detached' });

  // Prefix navigation.
  await go(page, `#/buckets/${bucketId}`);
  await button(page, '📁 reports/').click();
  await button(page, '📁 2026/').click();
  await button(page, 'summary.txt').waitFor();
  await page.getByRole('navigation', { name: 'Prefix' }).getByRole('button', { name: 'media' }).click();
  await button(page, 'readme.txt').waitFor();

  // Sharing: create a public link, open it without signing in, then revoke it.
  await button(page.locator('tr', { hasText: 'readme.txt' }), 'Share').click();
  await dialogOf(page).getByLabel('Link expires after').selectOption('');
  await button(dialogOf(page), 'Create link').click();
  await dialogOf(page).getByText('Never expires', { exact: true }).last().waitFor();
  const shared = await dialogOf(page).locator('.share-link pre').innerText();
  await inspect(page, 'admin share dialog');
  const visitor = await browser.newContext({ ignoreHTTPSErrors: true });
  assert.equal(await (await visitor.request.get(shared)).text(), 'content of readme.txt'.repeat(10));
  await button(dialogOf(page), 'Close').click();
  await go(page, '#/links');
  await inspect(page, 'admin public links');
  await button(page.locator('tr', { hasText: 'readme.txt' }), 'Revoke').click();
  await page.getByText('No public links.', { exact: false }).waitFor();
  assert.equal((await visitor.request.get(shared)).status(), 404);
  await visitor.close();

  await go(page, '#/keys');
  await button(page, 'New access key').click();
  await dialogOf(page).locator('select[name="app_id"]').selectOption(appId);
  await dialogOf(page).locator('input[name="name"]').fill('browser key');
  await dialogOf(page).getByLabel('Authentication').selectOption('bearer');
  await button(dialogOf(page), 'Create key').click();
  await page.getByRole('heading', { name: 'Access key created' }).waitFor();
  const token = await dialogOf(page).locator('pre').innerText();
  assert.match(token, /^LOS[A-Z2-7]{17}\.[A-Za-z0-9]{43}$/);
  await inspect(page, 'admin key secret');
  await button(dialogOf(page), 'I have saved it').click();
  const keyRow = page.locator('tr', { hasText: 'browser key' });
  await keyRow.waitFor();
  assert.equal((await page.content()).includes(token.split('.')[1]), false, 'the secret must be gone');
  await button(keyRow, 'Revoke').click();
  await confirmWith(page, 'browser key', 'Revoke');
  await keyRow.getByText('revoked').waitFor();

  await page.getByLabel('Search everything').fill('summary');
  await page.getByLabel('Search everything').press('Enter');
  await page.getByRole('link', { name: 'reports/2026/summary.txt' }).click();
  await dialogOf(page).getByText('SHA-256').waitFor();
  await button(dialogOf(page), 'Close').click();

  // Two-factor sign-in from My account, then signing in with it.
  await go(page, '#/account');
  await button(page, 'Turn on').click();
  await dialogOf(page).getByLabel('Your password').fill(PASSWORD);
  await button(dialogOf(page), 'Continue').click();
  await page.getByRole('heading', { name: 'Add to your authenticator app' }).waitFor();
  const base32 = await dialogOf(page).locator('pre').first().innerText();
  const secret = Buffer.from(BigInt('0b' + [...base32].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')).toString(16).padStart(40, '0'), 'hex');
  await button(dialogOf(page), 'I have saved it').click();
  await dialogOf(page).getByLabel('Code from the app').fill(totpCode(secret, currentStep()));
  await button(dialogOf(page), 'Turn on').click();
  await button(page, 'Turn off').waitFor();
  await inspect(page, 'admin account with 2FA');
  await button(page, 'Sign out').click();
  expected = [[401, '/login']];
  await page.getByLabel('Username').fill('manager');
  await page.getByLabel('Password').fill(PASSWORD);
  await button(page, 'Sign in').click();
  await page.getByLabel('Authenticator code').fill(totpCode(secret, currentStep() + 1));
  await button(page, 'Sign in').click();
  await ready(page);
  expected = [];

  // ---- Phone-sized screen ----
  await page.setViewportSize({ width: 375, height: 760 });
  for (const route of ['dashboard', 'search?q=reports', 'tenants', `tenants/${acme.tenant.id}`, 'applications', `applications/${acme.app.id}`, 'buckets', `buckets/${bucketId}`, 'links', 'keys', 'reports/usage', 'reports/activity', 'reports/keys', 'reports/security', 'users', 'audit', 'guide', 'account']) {
    await go(page, `#/${route}`); await inspect(page, `mobile ${route}`);
  }
  assert.equal(await page.getByRole('link', { name: 'Dashboard' }).isVisible(), false);
  await button(page, 'Menu').click();
  await page.getByRole('link', { name: 'Dashboard' }).click();
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.shell').classList.contains('menu-open')), false);

  // An expired session returns to the sign-in page.
  await t.db.run('DELETE FROM sessions');
  expected = [[401, '/api/admin/v1/']];
  await page.evaluate(() => { location.hash = '#/keys'; });
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
} catch (e) {
  problems.push(`stopped: ${e.stack}`);
  if (SHOTS) for (const [i, p] of browser.contexts().flatMap(c => c.pages()).entries()) await p.screenshot({ path: path.join(SHOTS, `failure-${i}.png`), fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  await t.destroy();
}

console.log(`Checked ${visited.length} views.`);
if (problems.length) { console.error(`${problems.length} problem(s):\n- ${problems.join('\n- ')}`); process.exit(1); }
console.log('No problems found.');
