// Access-key authentication: bearer, HMAC-signed requests and presigned links.
import { AppError, forbidden, unauthorized, tooManyRequests } from '../errors.js';
import { hmac, safeEqual, sha256 } from '../util.js';
import { hmacSecret, keyStatus, touchKey } from '../services/accesskeys.js';

export const ALGORITHM = 'LOS1-HMAC-SHA256';
export const UNSIGNED = 'UNSIGNED-PAYLOAD';
// Headers that change what a request does must be covered by the signature.
const MUST_SIGN = ['content-type', 'range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range'];

export const stringToSign = (method, target, signedHeaders, headers) =>
  [ALGORITHM, method, target, signedHeaders.join(';'), ...signedHeaders.map(name => `${name}:${String(headers[name]).trim()}`)].join('\n');

export const presignSignature = (key, { method, appId, keyId, bucket, objectKey, expires }) =>
  hmac(key, JSON.stringify(['presign/v1', method, appId, keyId, bucket, objectKey, expires]));

const rejected = () => unauthorized('The access key or signature is not valid', 'InvalidCredentials');

async function findKey(ctx, id) {
  if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return null;
  return ctx.db.get('SELECT * FROM access_keys WHERE id=?', [id]);
}

async function scopeOf(ctx, key) {
  const tenant = await ctx.db.get('SELECT * FROM tenants WHERE id=?', [key.tenant_id]);
  const app = await ctx.db.get('SELECT * FROM applications WHERE id=? AND tenant_id=?', [key.app_id, key.tenant_id]);
  if (!tenant || !app) throw rejected();
  return { tenant, app };
}

async function fromBearer(ctx, req, token) {
  const [id, secret, ...extra] = token.split('.');
  if (!ctx.config.authMethods.has('bearer')) throw unauthorized('Bearer authentication is switched off', 'AuthMethodDisabled');
  if (req.plainHttp) throw forbidden('Bearer authentication needs HTTPS, because it sends the secret. Use HTTPS or an HMAC access key.', 'HttpsRequired');
  const key = secret && !extra.length ? await findKey(ctx, id) : null;
  req.claimedKey = key;
  if (!key || key.auth_type !== 'bearer' || !safeEqual(sha256(secret), key.secret_hash)) throw rejected();
  return { key, ...await scopeOf(ctx, key), contentHash: req.headers['x-los-content-sha256'] };
}

async function fromSignature(ctx, req, header) {
  if (!ctx.config.authMethods.has('hmac')) throw unauthorized('HMAC authentication is switched off', 'AuthMethodDisabled');
  const fields = Object.fromEntries(header.split(',').map(part => part.trim().split('=')));
  const { Credential: id, SignedHeaders: list, Signature: signature } = fields;
  const key = id ? await findKey(ctx, id) : null;
  req.claimedKey = key;
  if (!key || key.auth_type !== 'hmac' || !list || !/^[0-9a-f]{64}$/.test(signature || '')) throw rejected();
  const signed = list.split(';');
  const date = req.headers['x-los-date'], contentHash = req.headers['x-los-content-sha256'];
  const required = ['host', 'x-los-date', 'x-los-content-sha256', ...Object.keys(req.headers).filter(n => n.startsWith('x-los-') || MUST_SIGN.includes(n))];
  if (required.some(name => !signed.includes(name)) || signed.some(name => req.headers[name] === undefined)) {
    throw unauthorized('SignedHeaders must include host, every x-los- header and any content-type, range or conditional header', 'UnsignedHeaders');
  }
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(date) || Number.isNaN(Date.parse(date))) throw unauthorized('x-los-date must look like 2026-01-31T12:00:00Z', 'InvalidDate');
  if (contentHash !== UNSIGNED && !/^[0-9a-f]{64}$/.test(contentHash)) throw unauthorized('x-los-content-sha256 must be a lowercase SHA-256 or UNSIGNED-PAYLOAD', 'InvalidContentHash');
  const scope = await scopeOf(ctx, key);
  const expected = hmac(hmacSecret(ctx, scope.tenant, key), stringToSign(req.method, req.originalUrl, signed, req.headers));
  if (!safeEqual(expected, signature)) throw rejected();
  if (Math.abs(Date.now() - Date.parse(date)) > ctx.config.clockSkew * 1000) throw forbidden('The request time differs too much from the server time', 'RequestTimeTooSkewed');
  const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (req.plainHttp && hasBody && contentHash === UNSIGNED) throw forbidden('Over plain HTTP the body must be signed: send its SHA-256 in x-los-content-sha256', 'SignedPayloadRequired');
  return { key, ...scope, contentHash };
}

async function fromPresigned(ctx, req, bucket, objectKey) {
  const { 'los-key': id, 'los-expires': expires, 'los-signature': signature } = req.query;
  if (typeof id !== 'string' || typeof expires !== 'string' || typeof signature !== 'string') throw forbidden('Invalid or expired URL', 'InvalidUrl');
  const key = await findKey(ctx, id);
  req.claimedKey = key;
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const valid = key && /^\d{1,12}$/.test(expires) && ctx.keyring.presignKeys.some(secret =>
    safeEqual(presignSignature(secret, { method, appId: key.app_id, keyId: key.id, bucket, objectKey, expires: Number(expires) }), signature));
  if (!valid || Number(expires) < Date.now() / 1000) throw forbidden('Invalid or expired URL', 'InvalidUrl');
  if (!ctx.config.authMethods.has(key.auth_type)) throw forbidden('Invalid or expired URL', 'InvalidUrl');
  return { key, ...await scopeOf(ctx, key), presigned: true };
}

// Authenticates, then applies the checks that hold for every request.
export async function authenticate(ctx, limiter, req, presigned) {
  const { ip } = req.transport;
  const failureLimit = ctx.config.authFailuresPerMinute;
  const wait = limiter.check(`fail:${ip}`, failureLimit);
  if (wait) throw tooManyRequests(wait);
  let auth;
  try {
    if (presigned) auth = await fromPresigned(ctx, req, presigned.bucket, presigned.key);
    else {
      const [scheme, ...rest] = String(req.headers.authorization || '').split(' ');
      if (scheme === 'Bearer') auth = await fromBearer(ctx, req, rest.join(' ').trim());
      else if (scheme === ALGORITHM) auth = await fromSignature(ctx, req, rest.join(' '));
      else throw unauthorized();
    }
    const status = keyStatus(auth.key);
    if (status !== 'active') throw unauthorized(`The access key has ${status === 'revoked' ? 'been revoked' : 'expired'}`, status === 'revoked' ? 'AccessKeyRevoked' : 'AccessKeyExpired');
  } catch (e) {
    if (e instanceof AppError && e.status < 500) {
      limiter.take(`fail:${ip}`, failureLimit);
      ctx.activity.record({ tenantId: req.claimedKey?.tenant_id, appId: req.claimedKey?.app_id }, 'auth_failure', { error: true });
    }
    throw e;
  }
  const { tenant, app, key } = auth;
  req.auth = auth;
  if (tenant.status !== 'active' || app.status !== 'active') throw forbidden('The tenant or application is disabled', 'Disabled');
  if (req.plainHttp && !app.allow_http) throw forbidden('This application does not allow plain HTTP', 'HttpsRequired');
  const retry = limiter.take(`tenant:${tenant.id}`, tenant.rate_limit_rpm ?? 0) || limiter.take(`app:${app.id}`, app.rate_limit_rpm ?? ctx.config.rateLimitRpm);
  if (retry) throw tooManyRequests(retry);
  await touchKey(ctx, key, ip);
  auth.scope = key.bucket_scope ? JSON.parse(key.bucket_scope) : null;
  return auth;
}

// What an authenticated key may do.
export function authorize(auth, { bucket, write = false, manageBuckets = false }) {
  if (write && auth.key.permission !== 'rw') throw forbidden('This access key is read-only', 'ReadOnlyKey');
  if (manageBuckets && auth.scope) throw forbidden('An access key limited to certain buckets cannot create or delete buckets');
  if (bucket !== undefined && auth.scope && !auth.scope.includes(bucket)) throw forbidden('This access key has no access to the bucket');
}
