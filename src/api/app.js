// The object API (version 1). Served on the main port and, if enabled, the plain-HTTP port.
import express from 'express';
import { AppError, badRequest, forbidden, notFound, tooManyRequests } from '../errors.js';
import { safeEqual } from '../util.js';
import { encryptResponse, encryptedLength } from '../crypto/response.js';
import { listBuckets, getBucket, createBucket, deleteBucket } from '../services/buckets.js';
import { responseKey } from '../services/applications.js';
import * as objects from '../services/objects.js';
import * as links from '../services/links.js';
import { audit } from '../services/audit.js';
import { RateLimiter } from '../http/ratelimit.js';
import { body, readJson, errorHandler } from '../http/common.js';
import { authenticate, authorize, presignSignature, UNSIGNED } from './auth.js';
import { sendObject } from './download.js';

const OBJECT = /^\/api\/v1\/objects\/([^/]+)\/(.+)$/s;
const PRESIGNED = /^\/objects\/([^/]+)\/(.+)$/s;
const UPLOAD = '(up_[0-9a-f]{32})';
// The part after the token is only there to give the link a readable file name.
const PUBLIC = /^\/p\/([^/]+)(?:\/[^/]*)?$/;

export const encodeKey = key => key.split('/').map(encodeURIComponent).join('/');
const publicBucket = b => ({ name: b.name, objectCount: Number(b.object_count), bytesUsed: Number(b.bytes_used), createdAt: b.created_at });

export function publicUrl(config, plain = false) {
  if (plain) return config.publicHttpUrl || `http://localhost:${config.httpPort}`;
  return config.publicUrl || `${config.requireHttps ? 'https' : 'http'}://localhost:${config.port}`;
}

export function presign(ctx, key, { method, bucket, objectKey, ttl, plain = false }) {
  let expires = Math.floor(Date.now() / 1000) + Math.min(Math.max(Math.trunc(Number(ttl)) || 3600, 1), ctx.config.presignMax);
  if (key.expires_at) expires = Math.min(expires, Math.floor(Date.parse(key.expires_at) / 1000));
  const signature = presignSignature(ctx.keyring.presignKey, { method, appId: key.app_id, keyId: key.id, bucket, objectKey, expires });
  return {
    url: `${publicUrl(ctx.config, plain)}/objects/${encodeURIComponent(bucket)}/${encodeKey(objectKey)}?los-key=${key.id}&los-expires=${expires}&los-signature=${signature}`,
    method, expiresAt: new Date(expires * 1000).toISOString()
  };
}

export function linkUrl(config, token, key) {
  const name = key.split('/').filter(Boolean).pop() || 'download';
  // Browsers resolve "." and ".." segments away.
  return `${publicUrl(config)}/p/${token}/${/^\.\.?$/.test(name) ? 'download' : encodeURIComponent(name)}`;
}

const declaredLength = req => req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);

// Rejects a body that differs from the hash the client signed or declared.
const verifyBody = req => result => {
  const expected = req.auth.contentHash;
  if (expected && expected !== UNSIGNED && !safeEqual(expected, result.sha256)) throw badRequest('The body does not match x-los-content-sha256', 'ContentHashMismatch');
};

const conditions = req => ({ ifMatch: req.headers['if-match'], ifNoneMatch: req.headers['if-none-match'] });

function userMetadata(headers) {
  const entries = Object.entries(headers).filter(([name]) => name.startsWith('x-los-meta-')).map(([name, value]) => [name.slice(11), value]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function createApi(ctx, { plain = false, limiter = new RateLimiter() } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('query parser', 'simple');

  app.use((req, res, next) => {
    const started = Date.now();
    req.plainHttp = plain && !req.socket.encrypted;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.once('close', () => {
      // The query string is left out: presigned links carry a signature there.
      ctx.log.info('request', { method: req.method, path: logPath(req), status: res.statusCode, ms: Date.now() - started, ip: req.transport.ip, appId: req.auth?.app.id, accessKeyId: req.auth?.key.id });
      if (req.auth) {
        ctx.activity.record({ tenantId: req.auth.tenant.id, appId: req.auth.app.id }, req.operation || 'other',
          { error: res.statusCode >= 400, bytesIn: req.bytesIn || 0, bytesOut: req.bytesOut || 0 });
      }
    });
    next();
  });

  app.get('/api/v1/health', (_req, res) => res.json({ ok: true, service: 'object-storage', maxObjectSize: ctx.config.maxObjectSize }));

  app.use((req, _res, next) => {
    if (!plain && ctx.config.requireHttps && !req.transport.secure) return next(forbidden('HTTPS is required. Behind a proxy, add it to TRUSTED_PROXIES and send X-Forwarded-Proto: https.', 'HttpsRequired'));
    if (ctx.maintenance && !['GET', 'HEAD'].includes(req.method)) return next(new AppError(503, 'Maintenance', 'The service is being updated; try again shortly', { retryAfter: 30 }));
    next();
  });

  // ---- Public links (no access key) ----
  async function shared(req, res) {
    const { ip } = req.transport, failureLimit = ctx.config.authFailuresPerMinute;
    const wait = limiter.check(`fail:${ip}`, failureLimit);
    if (wait) throw tooManyRequests(wait);
    const found = await links.resolveLink(ctx, req.params[0]).catch(e => {
      if (e.code === 'NoSuchLink') limiter.take(`fail:${ip}`, failureLimit);
      throw e;
    });
    const { tenant, app, bucket, link } = found;
    const retry = limiter.take(`tenant:${tenant.id}`, tenant.rate_limit_rpm ?? 0) || limiter.take(`app:${app.id}`, app.rate_limit_rpm ?? ctx.config.rateLimitRpm);
    if (retry) throw tooManyRequests(retry);
    res.once('close', () => ctx.activity.record({ tenantId: tenant.id, appId: app.id }, 'link.get', { error: res.statusCode >= 400, bytesOut: req.bytesOut || 0 }));
    const handle = await objects.open(ctx, bucket, link.key);
    try {
      res.set({ 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
      req.bytesOut = await sendObject(req, res, handle, { disposition: req.query.download === undefined ? 'inline' : 'attachment', metadata: false });
    } finally { await handle.close(); }
  }
  // Never on the plain-HTTP port: the link itself is the secret.
  if (!plain) {
    app.head(PUBLIC, shared);
    app.get(PUBLIC, shared);
  }

  // Wraps a handler with authentication and authorisation.
  const route = (method, path, operation, options, handler) => app[method](path, async (req, res) => {
    req.operation = operation;
    const auth = await authenticate(ctx, limiter, req, options.presigned ? { bucket: req.params[0], key: req.params[1] } : null);
    authorize(auth, { bucket: options.bucket?.(req), write: options.write, manageBuckets: options.manageBuckets });
    await handler(req, res, auth);
  });
  const first = req => req.params[0];
  const read = { bucket: first }, write = { bucket: first, write: true };
  const bucketOf = (auth, name) => getBucket(ctx, auth.app.id, name);

  const receive = (req, res) => {
    const source = body(req, res);
    return (async function* () { for await (const chunk of source) { req.bytesIn = (req.bytesIn || 0) + chunk.length; yield chunk; } })();
  };
  const stored = (res, bucket, key, row) => res.status(201).set('ETag', row.etag).json({
    bucket: bucket.name, key, size: row.size, sha256: row.sha256, etag: row.etag, contentType: row.content_type,
    url: `${publicUrl(ctx.config, res.req.plainHttp)}/api/v1/objects/${bucket.name}/${encodeKey(key)}`
  });

  // ---- Buckets ----
  route('get', '/api/v1/buckets', 'bucket.list', {}, async (req, res, auth) => {
    const buckets = await listBuckets(ctx, auth.app.id);
    res.json({ buckets: buckets.filter(b => !auth.scope || auth.scope.includes(b.name)).map(publicBucket) });
  });
  const BUCKET = /^\/api\/v1\/buckets\/([^/]+)$/;
  route('put', BUCKET, 'bucket.create', { ...write, manageBuckets: true }, async (req, res, auth) => {
    const bucket = await createBucket(ctx, auth.app, req.params[0]);
    await audit(ctx, keyActor(req), 'bucket.create', { tenantId: auth.tenant.id, targetType: 'bucket', target: bucket.name });
    res.status(201).json(publicBucket(bucket));
  });
  route('get', BUCKET, 'bucket.head', read, async (req, res, auth) => res.json(publicBucket(await bucketOf(auth, req.params[0]))));
  route('delete', BUCKET, 'bucket.delete', { ...write, manageBuckets: true }, async (req, res, auth) => {
    await deleteBucket(ctx, await bucketOf(auth, req.params[0]));
    await audit(ctx, keyActor(req), 'bucket.delete', { tenantId: auth.tenant.id, targetType: 'bucket', target: req.params[0] });
    res.status(204).end();
  });

  // ---- Objects ----
  route('get', /^\/api\/v1\/objects\/([^/]+)\/?$/, 'object.list', read, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    const { prefix, delimiter, limit, cursor, startAfter } = req.query;
    const result = await objects.list(ctx, bucket, { prefix: String(prefix || ''), delimiter: String(delimiter || ''), limit, cursor, startAfter: startAfter && String(startAfter) });
    res.json({ bucket: bucket.name, ...result });
  });

  async function upload(req, res, auth) {
    const [name, key] = [req.params[0], req.params[1]];
    const bucket = await bucketOf(auth, name);
    const copySource = req.headers['x-los-copy-source'];
    if (copySource !== undefined) {
      const match = /^\/?([^/]+)\/(.+)$/s.exec(decodeURIComponent(copySource));
      if (!match) throw badRequest('x-los-copy-source must be bucket/key, URL-encoded');
      authorize(auth, { bucket: match[1] });
      req.operation = 'object.copy';
      return stored(res, bucket, key, await objects.copy(ctx, await bucketOf(auth, match[1]), match[2], bucket, key, {
        contentType: req.headers['content-type'], metadata: userMetadata(req.headers), conditions: conditions(req), ifSourceMatch: req.headers['x-los-copy-source-if-match']
      }));
    }
    if (req.headers['content-range'] !== undefined) throw badRequest('Content-Range uploads are not supported; use a multipart upload', 'NotSupported');
    const row = await objects.put(ctx, bucket, key, receive(req, res), {
      declaredLength: declaredLength(req), contentType: req.headers['content-type'], metadata: userMetadata(req.headers), conditions: conditions(req), verify: verifyBody(req)
    });
    stored(res, bucket, key, row);
  }

  async function download(req, res, auth) {
    const bucket = await bucketOf(auth, req.params[0]);
    const wantsEncryption = auth.app.encrypt_responses && req.method === 'GET';
    if (wantsEncryption && req.headers['x-los-response-encryption'] !== 'v1') {
      throw forbidden('This application encrypts responses. Send the header "x-los-response-encryption: v1" and decrypt the body with the application\'s response key.', 'ResponseEncryptionRequired');
    }
    const responseSecret = wantsEncryption ? await responseKey(ctx, auth.tenant, auth.app) : null;
    const handle = await objects.open(ctx, bucket, req.params[1]);
    try {
      const encrypt = responseSecret && { length: encryptedLength, wrap: (source, details) => encryptResponse(source, responseSecret, { bucket: bucket.name, key: req.params[1], ...details }) };
      req.bytesOut = await sendObject(req, res, handle, { encrypt });
    } finally { await handle.close(); }
  }

  // HEAD routes come first: Express would otherwise answer HEAD with the GET handler.
  route('head', OBJECT, 'object.head', read, download);
  route('get', OBJECT, 'object.get', read, download);
  route('put', OBJECT, 'object.put', write, upload);
  route('delete', OBJECT, 'object.delete', write, async (req, res, auth) => {
    await objects.remove(ctx, await bucketOf(auth, req.params[0]), req.params[1]);
    res.status(204).end();
  });

  route('post', /^\/api\/v1\/delete\/([^/]+)$/, 'object.delete', write, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    const { keys } = await readJson(req, res, { expectedHash: signedHash(auth) });
    if (!Array.isArray(keys) || !keys.length || keys.length > 1000) throw badRequest('keys must be a list of 1 to 1000 object keys');
    keys.forEach(objects.validateKey);
    for (const key of keys) await objects.remove(ctx, bucket, key);
    res.json({ deleted: keys });
  });

  // ---- Presigned links ----
  route('get', /^\/api\/v1\/url\/([^/]+)\/(.+)$/s, 'url.create', read, async (req, res, auth) => {
    const method = String(req.query.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'PUT') throw badRequest('method must be GET or PUT');
    authorize(auth, { write: method === 'PUT' });
    const bucket = await bucketOf(auth, req.params[0]);
    if (method === 'GET') await objects.head(ctx, bucket, req.params[1]);
    else objects.validateKey(req.params[1]);
    res.json(presign(ctx, auth.key, { method, bucket: bucket.name, objectKey: req.params[1], ttl: req.query.ttl, plain: req.plainHttp }));
  });
  route('head', PRESIGNED, 'object.head', { ...read, presigned: true }, download);
  route('get', PRESIGNED, 'object.get', { ...read, presigned: true }, download);
  route('put', PRESIGNED, 'object.put', { ...write, presigned: true }, async (req, res, auth) => {
    // A link grants exactly one upload target.
    if (req.headers['x-los-copy-source'] !== undefined) throw forbidden('A presigned link cannot copy objects');
    await upload(req, res, auth);
  });

  // ---- Managing public links (read/write keys only) ----
  const linkView = (auth, bucket, link, token = links.linkToken(ctx, auth.tenant, link)) => ({
    id: link.id, bucket: bucket.name, key: link.key, url: linkUrl(ctx.config, token, link.key), status: links.linkStatus(link), expiresAt: link.expires_at, createdAt: link.created_at
  });
  const LINKS = /^\/api\/v1\/links\/([^/_]+)\/(.+)$/s;
  route('post', LINKS, 'link.create', write, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    const input = await readJson(req, res, { expectedHash: signedHash(auth) });
    const { link, token } = await links.createLink(ctx, auth.app, bucket, req.params[1], input, `access-key:${auth.key.id}`);
    await audit(ctx, keyActor(req), 'link.create', { tenantId: auth.tenant.id, targetType: 'object', target: `${bucket.name}/${link.key}`, detail: { link: link.id, expiresAt: link.expires_at } });
    res.status(201).json(linkView(auth, bucket, link, token));
  });
  route('get', /^\/api\/v1\/links\/([^/_]+)$/, 'link.list', write, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    const found = await links.listLinks(ctx, bucket, req.query.key === undefined ? undefined : String(req.query.key));
    res.json({ bucket: bucket.name, links: found.map(link => linkView(auth, bucket, link)) });
  });
  route('delete', /^\/api\/v1\/links\/_\/([0-9a-f]{32})$/, 'link.delete', { write: true }, async (req, res, auth) => {
    const link = await links.getLink(ctx, req.params[0]);
    const bucket = link.app_id === auth.app.id ? await ctx.db.get('SELECT * FROM buckets WHERE id=?', [link.bucket_id]) : null;
    // Another application's link, or one outside the key's buckets, does not exist.
    if (!bucket || (auth.scope && !auth.scope.includes(bucket.name))) throw notFound('Link', 'NoSuchLink');
    await links.deleteLink(ctx, link);
    await audit(ctx, keyActor(req), 'link.delete', { tenantId: auth.tenant.id, targetType: 'object', target: `${bucket.name}/${link.key}`, detail: { link: link.id } });
    res.status(204).end();
  });

  // ---- Multipart uploads ----
  async function uploadFor(auth, id, writing) {
    const found = await objects.getUpload(ctx, auth.app.id, id);
    const bucket = await ctx.db.get('SELECT * FROM buckets WHERE id=? AND app_id=?', [found.bucket_id, auth.app.id]);
    if (!bucket) throw notFound('Upload', 'NoSuchUpload');
    // An upload in a bucket outside the key's scope does not exist as far as that key knows.
    if (auth.scope && !auth.scope.includes(bucket.name)) throw notFound('Upload', 'NoSuchUpload');
    authorize(auth, { write: writing });
    return { upload: found, bucket };
  }
  route('put', new RegExp(`^/api/v1/multipart/${UPLOAD}/([^/]+)$`), 'multipart.part', { write: true }, async (req, res, auth) => {
    const { upload: found } = await uploadFor(auth, req.params[0], true);
    const part = await objects.putPart(ctx, found, req.params[1], receive(req, res), { declaredLength: declaredLength(req), verify: verifyBody(req) });
    res.status(201).set('ETag', part.etag).json({ uploadId: found.upload_id, ...part });
  });
  route('post', new RegExp(`^/api/v1/multipart/${UPLOAD}/complete$`), 'multipart.complete', { write: true }, async (req, res, auth) => {
    const { upload: found, bucket } = await uploadFor(auth, req.params[0], true);
    const { parts } = await readJson(req, res, { expectedHash: signedHash(auth) });
    const row = await objects.completeUpload(ctx, found, { parts, conditions: conditions(req) });
    stored(res, bucket, row.key, row);
  });
  const ONE_UPLOAD = new RegExp(`^/api/v1/multipart/${UPLOAD}$`);
  route('get', ONE_UPLOAD, 'multipart.list', {}, async (req, res, auth) => {
    const { upload: found, bucket } = await uploadFor(auth, req.params[0], false);
    res.json({ uploadId: found.upload_id, bucket: bucket.name, key: found.key, parts: await objects.listParts(ctx, found) });
  });
  route('delete', ONE_UPLOAD, 'multipart.abort', { write: true }, async (req, res, auth) => {
    const { upload: found } = await uploadFor(auth, req.params[0], true);
    await objects.abortUpload(ctx, found);
    res.status(204).end();
  });
  route('get', /^\/api\/v1\/multipart\/([^/_]+)$/, 'multipart.list', read, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    res.json({ bucket: bucket.name, uploads: await objects.listUploads(ctx, bucket) });
  });
  route('post', /^\/api\/v1\/multipart\/([^/_]+)\/(.+)$/s, 'multipart.create', write, async (req, res, auth) => {
    const bucket = await bucketOf(auth, req.params[0]);
    const found = await objects.createUpload(ctx, bucket, req.params[1], { contentType: req.headers['x-los-content-type'] || req.headers['content-type'], metadata: userMetadata(req.headers) });
    res.status(201).json({ uploadId: found.upload_id, bucket: bucket.name, key: found.key });
  });

  app.use((_req, _res, next) => next(notFound('Route', 'NoSuchRoute')));
  app.use(errorHandler(ctx));
  return app;
}

// A public link's token must not reach the logs.
const logPath = req => req.path.startsWith('/p/') ? '/p/[token]' : req.path;
const keyActor = req => ({ id: null, username: `access-key:${req.auth.key.id}`, ip: req.transport.ip });
const signedHash = auth => auth.contentHash && auth.contentHash !== UNSIGNED ? auth.contentHash : undefined;
