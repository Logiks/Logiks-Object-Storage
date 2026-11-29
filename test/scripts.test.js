// The command-line scripts, run as programs against a copy of the project.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { testContext, testEnv, fixture, chunks, readObject, masterKey } from './helpers.js';
import { copyProject, script } from './project.js';
import { loadConfig, parseMasterKey } from '../src/config.js';
import { createContext } from '../src/context.js';
import * as objects from '../src/services/objects.js';
import { createUser, signIn } from '../src/services/users.js';
import { createBackup, restoreBackup, verifyBackup } from '../src/services/backup.js';
import { createDb } from '../src/db/index.js';
import { createLogger } from '../src/log.js';

let project;
before(() => { project = copyProject(); });
after(() => fs.rmSync(project, { recursive: true, force: true }));
const open = env => createContext({ config: loadConfig(env), log: createLogger('silent') });

test('generate-master-key prints a usable key', () => {
  const a = script(project, 'generate-master-key.js', ['--raw'], {}), b = script(project, 'generate-master-key.js', [], {});
  assert.equal(parseMasterKey(a.out).length, 32);
  assert.match(b.out, /^ENCRYPTION_MASTER_KEY=[A-Za-z0-9+/]{43}=\n$/);
  assert.notEqual(b.out.includes(a.out.trim()), true);
});

test('scripts explain a missing master key', () => {
  const result = script(project, 'migrate.js', [], {});
  assert.equal(result.status, 1);
  assert.match(result.err, /ENCRYPTION_MASTER_KEY is required/);
});

test('migrate, create-superadmin, reset-password and check', async () => {
  const s = await testEnv();
  try {
    const empty = script(project, 'check.js', [], s.env);
    assert.equal(empty.status, 1);
    assert.match(empty.all, /schema is version 0/);
    assert.match(script(project, 'migrate.js', [], s.env).out, /Applied migration/);
    assert.match(script(project, 'migrate.js', [], s.env).out, /already up to date/);
    const created = script(project, 'create-superadmin.js', ['boss'], s.env);
    assert.equal(created.status, 0, created.err);
    const password = /\n {2}(\S{20,})\n/.exec(created.out)[1];
    assert.equal(script(project, 'create-superadmin.js', ['boss'], s.env).status, 1);
    let ctx = await open(s.env);
    assert.equal((await signIn(ctx, { username: 'boss', password })).username, 'boss');
    await ctx.close();
    const reset = script(project, 'reset-password.js', ['boss', '--reset-totp'], s.env);
    const next = /\n {2}(\S{20,})\n/.exec(reset.out)[1];
    ctx = await open(s.env);
    await assert.rejects(signIn(ctx, { username: 'boss', password }));
    assert.equal((await signIn(ctx, { username: 'boss', password: next })).username, 'boss');
    await ctx.close();
    assert.equal(script(project, 'reset-password.js', ['nobody'], s.env).status, 1);
    const checked = script(project, 'check.js', ['--verify'], s.env);
    assert.equal(checked.status, 0, checked.all);
    assert.match(checked.out, /server starts and answers health requests/);
    assert.equal(checked.all.includes(s.env.ENCRYPTION_MASTER_KEY), false);
  } finally { await s.remove(); }
});

async function populated() {
  const t = await testContext();
  const f = await fixture(t.ctx);
  const data = { 'a.txt': Buffer.from('alpha'), 'dir/ü.bin': crypto.randomBytes(150_000) };
  for (const [key, value] of Object.entries(data)) await objects.put(t.ctx, f.bucket, key, chunks(value));
  const upload = await objects.createUpload(t.ctx, f.bucket, 'multi');
  await objects.putPart(t.ctx, upload, 1, chunks(Buffer.from('first-')));
  await objects.putPart(t.ctx, upload, 2, chunks(Buffer.from('second')));
  await objects.completeUpload(t.ctx, upload);
  data.multi = Buffer.from('first-second');
  await createUser(t.ctx, { username: 'keeper', role: 'superadmin' });
  return { t, f, data };
}

async function assertData(ctx, f, data) {
  for (const [key, value] of Object.entries(data)) assert.deepEqual(await readObject(objects, ctx, f.bucket, key), value, key);
}

test('backup and restore onto an empty installation', async () => {
  const { t, f, data } = await populated();
  const fresh = await testEnv({ ENCRYPTION_MASTER_KEY: t.env.ENCRYPTION_MASTER_KEY });
  const wrong = await testEnv();
  const target = path.join(t.dir, 'backup-1');
  try {
    const result = script(project, 'backup.js', [target, '--verify'], t.env);
    assert.equal(result.status, 0, result.all);
    assert.equal(fs.statSync(path.join(target, 'manifest.json')).mode & 0o077, 0);
    const everything = fs.readdirSync(target, { recursive: true }).filter(n => fs.statSync(path.join(target, n)).isFile()).map(n => fs.readFileSync(path.join(target, n)).toString('latin1')).join('');
    assert.equal(everything.includes(t.env.ENCRYPTION_MASTER_KEY), false);
    assert.equal(fs.existsSync(path.join(t.blobs.root, '.backup-lock')), false);

    assert.match(script(project, 'restore.js', [target], wrong.env).err, /not configured/);
    const restored = script(project, 'restore.js', [target], fresh.env);
    assert.equal(restored.status, 0, restored.all);
    const ctx = await open(fresh.env);
    await assertData(ctx, f, data);
    await ctx.close();
    assert.equal(script(project, 'check.js', ['--deep'], fresh.env).status, 0);
    assert.match(script(project, 'restore.js', [target], fresh.env).err, /already holds data/);
    assert.equal(script(project, 'restore.js', [target, '--force'], fresh.env).status, 0);
  } finally { await t.destroy(); await fresh.remove(); await wrong.remove(); }
});

test('restore refuses a damaged backup before touching anything', async () => {
  const { t, f, data } = await populated();
  try {
    const target = path.join(t.dir, 'backup-2');
    await createBackup(t.ctx, target);
    await verifyBackup(target);
    const [blob] = fs.readdirSync(path.join(target, 'objects'));
    fs.appendFileSync(path.join(target, 'objects', blob), 'x');
    await objects.remove(t.ctx, f.bucket, 'a.txt');
    await assert.rejects(restoreBackup(t.ctx, target, { force: true }), /damaged/);
    await assert.rejects(readObject(objects, t.ctx, f.bucket, 'a.txt'), { code: 'NoSuchKey' });
    fs.truncateSync(path.join(target, 'objects', blob), fs.statSync(path.join(target, 'objects', blob)).size - 1);
    fs.appendFileSync(path.join(target, 'database', 'users.ndjson'), '{}\n');
    await assert.rejects(restoreBackup(t.ctx, target, { force: true }), /damaged: users/);
    fs.rmSync(path.join(target, 'manifest.json'));
    await assert.rejects(verifyBackup(target), /not a complete backup/);
    assert.deepEqual(await readObject(objects, t.ctx, f.bucket, 'multi'), data.multi);
  } finally { await t.destroy(); }
});

test('objects deleted during a backup stay available to it', async () => {
  const { t, f } = await populated();
  try {
    const { lockBlobs } = await import('../src/services/backup.js');
    const row = await objects.head(t.ctx, f.bucket, 'a.txt');
    const file = t.blobs.pathOf(JSON.parse(row.parts)[0][1]);
    const release = lockBlobs(t.blobs);
    await objects.remove(t.ctx, f.bucket, 'a.txt');
    assert.equal(fs.existsSync(file), true);
    assert.throws(() => lockBlobs(t.blobs), /Another backup/);
    release();
  } finally { await t.destroy(); }
});

test('rotate-key moves to a new master key', async () => {
  const { t, f, data } = await populated();
  try {
    const next = masterKey(), old = t.env.ENCRYPTION_MASTER_KEY;
    const both = { ...t.env, ENCRYPTION_MASTER_KEY: next, ENCRYPTION_MASTER_KEY_PREVIOUS: old };
    assert.match(script(project, 'check.js', [], both).out, /still wrapped by the previous/);
    const rotated = script(project, 'rotate-key.js', [], both);
    assert.equal(rotated.status, 0, rotated.all);
    assert.match(rotated.out, /Re-wrapped 1 tenant key\(s\) and 1 system key/);
    for (const secret of [next, old]) assert.equal(rotated.all.includes(secret), false);
    const only = { ...t.env, ENCRYPTION_MASTER_KEY: next };
    assert.equal(script(project, 'check.js', ['--deep'], only).status, 0);
    const ctx = await open(only);
    await assertData(ctx, f, data);
    await ctx.close();
    assert.equal(script(project, 'check.js', [], t.env).status, 1);
  } finally { await t.destroy(); }
});

test('check reports missing and damaged data', async () => {
  const { t, f } = await populated();
  try {
    const row = await objects.head(t.ctx, f.bucket, 'a.txt');
    const file = t.blobs.pathOf(JSON.parse(row.parts)[0][1]);
    const bytes = fs.readFileSync(file); bytes[10] ^= 1; fs.writeFileSync(file, bytes);
    assert.equal(script(project, 'check.js', [], t.env).status, 0);
    assert.match(script(project, 'check.js', ['--deep'], t.env).err, /a\.txt: Decryption failed/);
    fs.rmSync(file);
    assert.match(script(project, 'check.js', [], t.env).err, /a blob is missing/);
  } finally { await t.destroy(); }
});

test('import-legacy brings pre-0.2 objects in, encrypted or not', async () => {
  const s = await testEnv();
  const config = loadConfig(s.env);
  try {
    // Recreate what the old release left behind.
    const legacyKey = config.masterKey;
    const db = await createDb(config, { migrations: false });
    const keyType = db.dialect === 'sqlite' ? 'TEXT' : 'VARBINARY(1024)';
    await db.exec(`CREATE TABLE objects (bucket VARCHAR(255) NOT NULL, \`key\` ${keyType} NOT NULL, size BIGINT NOT NULL, sha256 CHAR(64) NOT NULL, content_type TEXT, etag VARCHAR(80) NOT NULL, encrypted INT NOT NULL DEFAULT 0, created_at VARCHAR(32), updated_at VARCHAR(32), PRIMARY KEY(bucket,\`key\`))`);
    const root = path.join(s.dir, 'old-objects');
    const sha = data => crypto.createHash('sha256').update(data).digest('hex');
    const add = async (bucket, key, data, stored, encrypted = 0) => {
      if (stored) { fs.mkdirSync(path.dirname(path.join(root, bucket, key)), { recursive: true }); fs.writeFileSync(path.join(root, bucket, key), stored); }
      await db.run("INSERT INTO objects(bucket,`key`,size,sha256,content_type,etag,encrypted) VALUES(?,?,?,?,'text/plain','x',?)", [bucket, key, data.length, sha(data), encrypted]);
    };
    const plain = Buffer.from('old plain'), secret = crypto.randomBytes(70_000);
    await add('media', 'dir/plain.txt', plain, plain);
    await add('media', 'secret.bin', secret, legacyEncrypt(secret, legacyKey, 'object:media/secret.bin'), 1);
    await add('media', 'gone', plain, null);
    await add('media', '../outside', plain, null);
    await add('media', 'changed', plain, Buffer.from('not what was recorded'));
    await db.close();
    const ctx = await open(s.env);
    const f = await fixture(ctx, { bucket: 'elsewhere' });
    await ctx.close();
    const run = extra => script(project, 'import-legacy.js', ['--app', f.app.id, '--legacy-root', root, '--rename', 'media=archive', ...extra], s.env);
    assert.match(run(['--dry-run']).out, /would import media\/dir\/plain.txt/);
    const first = run([]);
    assert.equal(first.status, 1, first.all);
    assert.match(first.out, /2 imported, 0 skipped, 3 failed/);
    assert.match(first.out, /outside the old storage directory/);
    assert.match(run([]).out, /0 imported, 2 skipped, 3 failed/);
    const again = await open(s.env);
    const { getBucket } = await import('../src/services/buckets.js');
    const bucket = await getBucket(again, f.app.id, 'archive');
    assert.deepEqual(await readObject(objects, again, bucket, 'dir/plain.txt'), plain);
    assert.deepEqual(await readObject(objects, again, bucket, 'secret.bin'), secret);
    await again.close();
    assert.deepEqual(fs.readFileSync(path.join(root, 'media/dir/plain.txt')), plain);
  } finally { await s.remove(); }
});

// The pre-0.2 file format, as the old release wrote it.
function legacyEncrypt(data, masterKey, name) {
  const magic = Buffer.from('LOSENC01'), key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const seal = (k, n, aad, plain) => { const c = crypto.createCipheriv('aes-256-gcm', k, n); c.setAAD(aad); return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]); };
  const out = [magic, iv, seal(masterKey, iv, Buffer.concat([magic, Buffer.from(name)]), key)];
  const count = Math.max(1, Math.ceil(data.length / 65536));
  for (let i = 0; i < count; i++) {
    const n = Buffer.alloc(12); n.writeUIntBE(i, 6, 6);
    out.push(seal(key, n, Buffer.from([i === count - 1 ? 1 : 0]), data.subarray(i * 65536, (i + 1) * 65536)));
  }
  return Buffer.concat(out);
}

test('dev-cert covers DNS and IP names', () => {
  const out = path.join(project, 'certs-test');
  const result = script(project, 'dev-cert.js', ['--out', out, 'files.example.test', '192.0.2.7', '::1'], {});
  assert.equal(result.status, 0, result.err);
  const cert = new crypto.X509Certificate(fs.readFileSync(path.join(out, 'server.pem')));
  const ca = new crypto.X509Certificate(fs.readFileSync(path.join(out, 'ca.pem')));
  assert.equal(cert.verify(ca.publicKey), true);
  assert.ok(cert.checkHost('files.example.test') && cert.checkIP('192.0.2.7') && cert.checkIP('::1'));
  assert.equal(cert.checkHost('other.example.test'), undefined);
  assert.equal(fs.statSync(path.join(out, 'server-key.pem')).mode & 0o077, 0);
  assert.equal(fs.existsSync(path.join(out, 'ca-key.pem')), false);
  assert.equal(script(project, 'dev-cert.js', ['--out', out, 'bad name;rm'], {}).status, 1);
});
