// Shared test setup. Set TEST_MYSQL=host:port:user:password to run against MySQL;
// each context then gets its own throwaway database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/context.js';
import { createLogger } from '../src/log.js';
import { createTenant } from '../src/services/tenants.js';
import { createApplication } from '../src/services/applications.js';
import { createBucket } from '../src/services/buckets.js';

export const masterKey = () => crypto.randomBytes(32).toString('base64');

export async function testEnv(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'los-test-'));
  const env = { DATA_DIR: dir, ENCRYPTION_MASTER_KEY: masterKey(), MIN_PART_SIZE: '0', LOG_LEVEL: 'silent', ...overrides };
  let dropDatabase = async () => {};
  if (process.env.TEST_MYSQL) {
    const [host, port, user, ...password] = process.env.TEST_MYSQL.split(':');
    const mysql = await import('mysql2/promise');
    const database = 'los_test_' + crypto.randomBytes(8).toString('hex');
    const connect = () => mysql.createConnection({ host, port: Number(port), user, password: password.join(':') });
    const admin = await connect();
    await admin.query(`CREATE DATABASE ${database}`);
    await admin.end();
    Object.assign(env, { DB_DRIVER: 'mysql', MYSQL_HOST: host, MYSQL_PORT: port, MYSQL_USER: user, MYSQL_PASSWORD: password.join(':'), MYSQL_DATABASE: database });
    dropDatabase = async () => { const c = await connect(); await c.query(`DROP DATABASE ${database}`); await c.end(); };
  }
  return { env, dir, async remove() { await dropDatabase(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

export async function testContext(overrides) {
  const setup = await testEnv(overrides);
  const lines = [];
  const ctx = await createContext({ config: loadConfig(setup.env), log: createLogger('debug', line => lines.push(line)) });
  return { ...ctx, ctx, env: setup.env, dir: setup.dir, lines, async destroy() { await ctx.close(); await setup.remove(); } };
}

export async function fixture(ctx, { tenant: tenantInput = {}, app: appInput = {}, name = 'acme', bucket = 'media' } = {}) {
  const tenant = await createTenant(ctx, { name, ...tenantInput });
  const app = await createApplication(ctx, tenant, { name: 'web', ...appInput });
  return { tenant, app, bucket: await createBucket(ctx, app, bucket) };
}

export async function* chunks(data, size = 10_000) {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

export async function collect(iterable) {
  const out = [];
  for await (const chunk of iterable) out.push(chunk);
  return Buffer.concat(out);
}

export async function readObject(objects, ctx, bucket, key, start, end) {
  const handle = await objects.open(ctx, bucket, key);
  try { return await collect(handle.read(start, end)); } finally { await handle.close(); }
}
