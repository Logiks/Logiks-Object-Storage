// Access keys belong to one application. "hmac" secrets are needed to check
// signatures, so they are sealed with the tenant key; "bearer" secrets are only hashed.
import { badRequest, notFound } from '../errors.js';
import { now, randomString, sha256 } from '../util.js';
import { context, seal, unseal } from '../crypto/keyring.js';
import { getTenant } from './tenants.js';
import { validateBucketName } from './buckets.js';
import * as v from './validate.js';

const secretAad = key => context('access-key', key.tenant_id, key.app_id, key.id);

export function keyStatus(key, at = now()) {
  if (key.revoked_at) return 'revoked';
  if (key.expires_at && key.expires_at <= at) return 'expired';
  return 'active';
}

export async function getKey(ctx, id) {
  const key = await ctx.db.get('SELECT * FROM access_keys WHERE id=?', [id]);
  if (!key) throw notFound('Access key', 'NoSuchAccessKey');
  return key;
}

// Returns the stored row and the secret. The secret cannot be shown again.
export async function createKey(ctx, app, input, createdBy) {
  const authType = v.choice(input.auth_type || [...ctx.config.authMethods][0], 'auth_type', ['hmac', 'bearer']);
  if (!ctx.config.authMethods.has(authType)) throw badRequest(`The ${authType} authentication method is switched off`);
  const permission = v.choice(input.permission || 'rw', 'permission', ['ro', 'rw']);
  let scope = null;
  if (input.buckets !== undefined && input.buckets !== null) {
    if (!Array.isArray(input.buckets) || input.buckets.length > 100) throw badRequest('buckets must be a list of up to 100 bucket names');
    if (input.buckets.length) scope = JSON.stringify([...new Set(input.buckets.map(validateBucketName))]);
  }
  let expiresAt = null;
  if (input.expires_at) {
    const time = new Date(input.expires_at);
    if (Number.isNaN(time.getTime())) throw badRequest('expires_at must be a date and time');
    if (time <= new Date()) throw badRequest('expires_at must be in the future');
    expiresAt = time.toISOString();
  }
  const key = {
    id: 'LOS' + randomString(17, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'), tenant_id: app.tenant_id, app_id: app.id,
    name: v.text(input.name, 'name'), auth_type: authType, secret_sealed: null, secret_hash: null, permission, bucket_scope: scope,
    expires_at: expiresAt, revoked_at: null, last_used_at: null, last_used_ip: null, created_by: createdBy, created_at: now()
  };
  const secret = randomString(43);
  if (authType === 'hmac') key.secret_sealed = seal(ctx.keyring.tenantKey(await getTenant(ctx, app.tenant_id)), Buffer.from(secret), secretAad(key));
  else key.secret_hash = sha256(secret);
  await ctx.db.insert('access_keys', key);
  return { key, secret };
}

export const hmacSecret = (ctx, tenant, key) => unseal(ctx.keyring.tenantKey(tenant), key.secret_sealed, secretAad(key)).toString();

export async function revokeKey(ctx, key) {
  await ctx.db.run('UPDATE access_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now(), key.id]);
  return getKey(ctx, key.id);
}

export async function deleteKey(ctx, key) {
  if (keyStatus(key) === 'active') throw badRequest('Revoke the access key before deleting it');
  await ctx.db.run('DELETE FROM access_keys WHERE id=?', [key.id]);
}

// "Last used" is written at most once a minute per key and address.
export async function touchKey(ctx, key, ip) {
  const at = now();
  if (key.last_used_at && key.last_used_ip === ip && Date.parse(at) - Date.parse(key.last_used_at) < 60_000) return;
  await ctx.db.run('UPDATE access_keys SET last_used_at=?, last_used_ip=? WHERE id=?', [at, ip, key.id]);
}
