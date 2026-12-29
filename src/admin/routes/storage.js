// Tenants, applications, buckets, objects and access keys.
import { badRequest } from '../../errors.js';
import * as tenants from '../../services/tenants.js';
import * as applications from '../../services/applications.js';
import { createBucket, deleteBucket } from '../../services/buckets.js';
import * as keys from '../../services/accesskeys.js';
import * as objects from '../../services/objects.js';
import * as links from '../../services/links.js';
import { usage } from '../../services/quotas.js';
import { confirmPassword } from '../../services/users.js';
import { parseJson } from '../../util.js';
import { body } from '../../http/common.js';
import { sendObject } from '../../api/download.js';
import { linkUrl, publicUrl } from '../../api/app.js';
import { appFor, bucketFor, canWrite, keyFor, record, requireConfirmation, requireString, requireSuper, requireWrite, tenantFilter, tenantFor, visible } from '../context.js';

const num = value => value === null ? null : Number(value);
const limits = row => ({ quota_bytes: num(row.quota_bytes), quota_objects: num(row.quota_objects), quota_object_size: num(row.quota_object_size), quota_buckets: num(row.quota_buckets), rate_limit_rpm: num(row.rate_limit_rpm) });
const tenantView = t => ({ id: t.id, name: t.name, status: t.status, ...limits(t), createdAt: t.created_at });
const appView = a => ({ id: a.id, tenantId: a.tenant_id, tenantName: a.tenant_name, name: a.name, description: a.description, status: a.status, encrypt_responses: Boolean(a.encrypt_responses), allow_http: Boolean(a.allow_http), ...limits(a), createdAt: a.created_at });
const bucketView = b => ({ id: b.id, tenantId: b.tenant_id, appId: b.app_id, name: b.name, appName: b.app_name, tenantName: b.tenant_name, objectCount: Number(b.object_count), bytesUsed: Number(b.bytes_used), createdAt: b.created_at });
const keyView = k => ({ id: k.id, tenantId: k.tenant_id, appId: k.app_id, appName: k.app_name, name: k.name, authType: k.auth_type, permission: k.permission, buckets: parseJson(k.bucket_scope, null), status: keys.keyStatus(k), expiresAt: k.expires_at, revokedAt: k.revoked_at, lastUsedAt: k.last_used_at, lastUsedIp: k.last_used_ip, createdBy: k.created_by, createdAt: k.created_at });

// A command that can be pasted into a shell to try the application out.
function sample(ctx, app) {
  const base = publicUrl(ctx.config);
  const encrypted = app.encrypt_responses ? " \\\n  -H 'x-los-response-encryption: v1'" : '';
  const lines = {};
  if (ctx.config.authMethods.has('bearer')) {
    lines.bearer = `export LOS_KEY='<key id>.<secret>'\ncurl -H "Authorization: Bearer $LOS_KEY" -X PUT '${base}/api/v1/buckets/demo'\necho hello | curl -H "Authorization: Bearer $LOS_KEY" -T - '${base}/api/v1/objects/demo/hello.txt'\ncurl -H "Authorization: Bearer $LOS_KEY"${encrypted} '${base}/api/v1/objects/demo/hello.txt'`;
  }
  if (ctx.config.authMethods.has('hmac')) {
    lines.hmac = `export LOS_URL='${base}' LOS_KEY_ID='<key id>' LOS_SECRET='<secret>'${app.encrypt_responses ? " LOS_RESPONSE_KEY='<response key>'" : ''}\npython3 docs/clients/logiks_storage.py create-bucket demo\necho hello | python3 docs/clients/logiks_storage.py put demo hello.txt -\npython3 docs/clients/logiks_storage.py get demo hello.txt -`;
  }
  return lines;
}

export function storageRoutes(router, ctx) {
  const audited = (req, action, tenantId, targetType, target, detail) => record(ctx, req, action, { tenantId, targetType, target, detail });
  const filtered = async (req, sql, alias) => {
    const tenantId = await tenantFilter(ctx, req, req.query.tenant);
    const where = [], params = [];
    if (tenantId) { where.push(`${alias}.tenant_id=?`); params.push(tenantId); }
    if (req.query.app && alias !== 'a') { where.push(`${alias}.app_id=?`); params.push((await appFor(ctx, req, req.query.app)).id); }
    return ctx.db.all(`${sql}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${alias}.name LIMIT 5000`, params);
  };

  // ---- Tenants ----
  router.get('/tenants', async (req, res) => {
    const own = await tenantFilter(ctx, req);
    const rows = await ctx.db.all(`SELECT * FROM tenants${own ? ' WHERE id=?' : ''} ORDER BY name`, own ? [own] : []);
    res.json({ tenants: await Promise.all(rows.map(async t => ({ ...tenantView(t), usage: await usage(ctx.db, 'tenant_id', t.id) }))) });
  });
  router.post('/tenants', async (req, res) => {
    requireSuper(req);
    const tenant = await tenants.createTenant(ctx, req.body);
    await audited(req, 'tenant.create', tenant.id, 'tenant', tenant.name);
    res.status(201).json(tenantView(tenant));
  });
  router.get('/tenants/:id', async (req, res) => {
    const tenant = await tenantFor(ctx, req, req.params.id);
    res.json({ ...tenantView(tenant), usage: await usage(ctx.db, 'tenant_id', tenant.id), canWrite: canWrite(ctx, req.user, tenant.id) });
  });
  router.patch('/tenants/:id', async (req, res) => {
    requireSuper(req);
    const tenant = await tenantFor(ctx, req, req.params.id);
    const updated = await tenants.updateTenant(ctx, tenant, req.body);
    await audited(req, 'tenant.update', tenant.id, 'tenant', tenant.name, req.body);
    res.json(tenantView(updated));
  });
  router.delete('/tenants/:id', async (req, res) => {
    requireSuper(req);
    const tenant = await tenantFor(ctx, req, req.params.id);
    requireConfirmation(req, tenant.name);
    await tenants.deleteTenant(ctx, tenant);
    await audited(req, 'tenant.delete', tenant.id, 'tenant', tenant.name);
    res.status(204).end();
  });

  // ---- Applications ----
  router.get('/applications', async (req, res) => {
    const rows = await filtered(req, 'SELECT a.*, t.name AS tenant_name FROM applications a JOIN tenants t ON t.id=a.tenant_id', 'a');
    res.json({ applications: await Promise.all(rows.map(async a => ({ ...appView(a), canWrite: canWrite(ctx, req.user, a.tenant_id), usage: await usage(ctx.db, 'app_id', a.id) }))) });
  });
  router.post('/applications', async (req, res) => {
    const tenant = await tenantFor(ctx, req, req.body.tenant_id || req.user.tenant_id);
    requireWrite(ctx, req, tenant.id);
    const app = await applications.createApplication(ctx, tenant, req.body);
    await audited(req, 'application.create', tenant.id, 'application', app.name, { encrypt_responses: Boolean(app.encrypt_responses), allow_http: Boolean(app.allow_http) });
    res.status(201).json(appView(app));
  });
  router.get('/applications/:id', async (req, res) => {
    const app = await appFor(ctx, req, req.params.id);
    const tenant = await tenants.getTenant(ctx, app.tenant_id);
    res.json({
      ...appView({ ...app, tenant_name: tenant.name }), usage: await usage(ctx.db, 'app_id', app.id), canWrite: canWrite(ctx, req.user, app.tenant_id),
      hasResponseKey: Boolean(app.response_key_sealed), samples: sample(ctx, app), apiUrl: publicUrl(ctx.config), httpEnabled: ctx.config.allowHttp,
      httpUrl: ctx.config.allowHttp ? publicUrl(ctx.config, true) : null
    });
  });
  router.patch('/applications/:id', async (req, res) => {
    const app = await appFor(ctx, req, req.params.id);
    requireWrite(ctx, req, app.tenant_id);
    const updated = await applications.updateApplication(ctx, app, req.body);
    await audited(req, 'application.update', app.tenant_id, 'application', app.name, req.body);
    res.json(appView(updated));
  });
  router.delete('/applications/:id', async (req, res) => {
    const app = await appFor(ctx, req, req.params.id);
    requireWrite(ctx, req, app.tenant_id);
    requireConfirmation(req, app.name);
    await applications.deleteApplication(ctx, app);
    await audited(req, 'application.delete', app.tenant_id, 'application', app.name);
    res.status(204).end();
  });
  // The response key decrypts the application's downloads, so showing it counts as a change.
  router.post('/applications/:id/response-key/reveal', async (req, res) => {
    const app = await appFor(ctx, req, req.params.id);
    requireWrite(ctx, req, app.tenant_id);
    await confirmPassword(ctx, req.user, req.body.password);
    const key = await applications.responseKey(ctx, await tenants.getTenant(ctx, app.tenant_id), app);
    if (!key) throw badRequest('Turn on "Encrypt responses" first to create a key');
    await audited(req, 'secret.response_key_reveal', app.tenant_id, 'application', app.name);
    res.json({ responseKey: key.toString('base64') });
  });
  router.post('/applications/:id/response-key/regenerate', async (req, res) => {
    const app = await appFor(ctx, req, req.params.id);
    requireWrite(ctx, req, app.tenant_id);
    requireConfirmation(req, app.name);
    await confirmPassword(ctx, req.user, req.body.password);
    const key = await applications.regenerateResponseKey(ctx, app);
    await audited(req, 'application.response_key_regenerate', app.tenant_id, 'application', app.name);
    await audited(req, 'secret.response_key_reveal', app.tenant_id, 'application', app.name);
    res.json({ responseKey: key.toString('base64') });
  });

  // ---- Buckets ----
  const BUCKETS = 'SELECT b.*, a.name AS app_name, t.name AS tenant_name FROM buckets b JOIN applications a ON a.id=b.app_id JOIN tenants t ON t.id=b.tenant_id';
  router.get('/buckets', async (req, res) => {
    const rows = await filtered(req, BUCKETS, 'b');
    res.json({ buckets: rows.map(b => ({ ...bucketView(b), canWrite: canWrite(ctx, req.user, b.tenant_id) })) });
  });
  router.post('/buckets', async (req, res) => {
    const app = await appFor(ctx, req, requireString(req.body.app_id, 'app_id'));
    requireWrite(ctx, req, app.tenant_id);
    const bucket = await createBucket(ctx, app, req.body.name);
    await audited(req, 'bucket.create', app.tenant_id, 'bucket', bucket.name, { application: app.name });
    res.status(201).json(bucketView(bucket));
  });
  router.get('/buckets/:id', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    const row = await ctx.db.get(`${BUCKETS} WHERE b.id=?`, [bucket.id]);
    const { encrypt_responses } = await applications.getApplication(ctx, row.app_id);
    const writable = canWrite(ctx, req.user, row.tenant_id);
    res.json({ ...bucketView(row), canWrite: writable, canShare: writable && ctx.config.allowPublicLinks && !encrypt_responses });
  });
  router.delete('/buckets/:id', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    requireWrite(ctx, req, bucket.tenant_id);
    requireConfirmation(req, bucket.name);
    await deleteBucket(ctx, bucket);
    await audited(req, 'bucket.delete', bucket.tenant_id, 'bucket', bucket.name);
    res.status(204).end();
  });

  // ---- Objects (keys travel in the query string) ----
  const keyOf = req => objects.validateKey(requireString(req.query.key, 'key'));
  router.get('/buckets/:id/objects', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    res.json(await objects.list(ctx, bucket, { prefix: String(req.query.prefix || ''), delimiter: '/', limit: req.query.limit || 100, cursor: req.query.cursor }));
  });
  router.get('/buckets/:id/object', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    const row = await objects.head(ctx, bucket, keyOf(req));
    res.json({ key: row.key, size: Number(row.size), contentType: row.content_type, etag: row.etag, sha256: row.sha256, versionId: row.version_id, parts: JSON.parse(row.parts).length, metadata: parseJson(row.metadata, {}), createdAt: row.created_at, updatedAt: row.updated_at });
  });
  router.get('/buckets/:id/download', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    const handle = await objects.open(ctx, bucket, keyOf(req));
    try {
      await audited(req, 'object.download', bucket.tenant_id, 'object', `${bucket.name}/${handle.row.key}`);
      await sendObject(req, res, handle, { disposition: 'attachment' });
    } finally { await handle.close(); }
  });
  router.put('/buckets/:id/object', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    requireWrite(ctx, req, bucket.tenant_id);
    const key = keyOf(req);
    const length = req.headers['content-length'];
    const type = req.headers['content-type'];
    const row = await objects.put(ctx, bucket, key, body(req, res), {
      declaredLength: length === undefined ? undefined : Number(length), contentType: type === 'application/octet-stream' ? undefined : type,
      conditions: { ifNoneMatch: req.headers['if-none-match'] }
    });
    await audited(req, 'object.upload', bucket.tenant_id, 'object', `${bucket.name}/${key}`, { size: row.size });
    res.status(201).json({ key, size: row.size, etag: row.etag });
  });
  router.post('/buckets/:id/delete-object', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    requireWrite(ctx, req, bucket.tenant_id);
    const key = objects.validateKey(requireString(req.body.key, 'key'));
    requireConfirmation(req, key);
    await objects.head(ctx, bucket, key);
    await objects.remove(ctx, bucket, key);
    await audited(req, 'object.delete', bucket.tenant_id, 'object', `${bucket.name}/${key}`);
    res.status(204).end();
  });

  // ---- Public links ----
  const LINKS = 'SELECT l.*, b.name AS bucket_name, a.name AS app_name, a.status AS app_status, a.encrypt_responses, t.status AS tenant_status FROM public_links l JOIN buckets b ON b.id=l.bucket_id JOIN applications a ON a.id=l.app_id JOIN tenants t ON t.id=l.tenant_id';
  // The address grants access to the file, so only those who may change it see it.
  async function linkViews(req, rows) {
    const found = new Map();
    return Promise.all(rows.map(async row => {
      const writable = canWrite(ctx, req.user, row.tenant_id);
      if (writable && !found.has(row.tenant_id)) found.set(row.tenant_id, tenants.getTenant(ctx, row.tenant_id));
      const works = ctx.config.allowPublicLinks && !row.encrypt_responses && row.app_status === 'active' && row.tenant_status === 'active';
      return {
        id: row.id, bucketId: row.bucket_id, bucket: row.bucket_name, appId: row.app_id, appName: row.app_name, key: row.key,
        url: writable ? linkUrl(ctx.config, links.linkToken(ctx, await found.get(row.tenant_id), row), row.key) : null,
        status: links.linkStatus(row) === 'expired' ? 'expired' : works ? 'active' : 'blocked',
        expiresAt: row.expires_at, createdBy: row.created_by, createdAt: row.created_at, canWrite: writable
      };
    }));
  }
  router.get('/links', async (req, res) => {
    const tenantId = await tenantFilter(ctx, req, req.query.tenant);
    const where = [], params = [];
    if (tenantId) { where.push('l.tenant_id=?'); params.push(tenantId); }
    if (req.query.bucket) { where.push('l.bucket_id=?'); params.push((await bucketFor(ctx, req, req.query.bucket)).id); }
    if (req.query.key !== undefined) { where.push('l.`key`=?'); params.push(Buffer.from(keyOf(req))); }
    const rows = await ctx.db.all(`${LINKS}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY l.created_at DESC LIMIT 5000`, params);
    res.json({ enabled: ctx.config.allowPublicLinks, links: await linkViews(req, rows) });
  });
  router.post('/buckets/:id/links', async (req, res) => {
    const bucket = await bucketFor(ctx, req, req.params.id);
    requireWrite(ctx, req, bucket.tenant_id);
    const app = await applications.getApplication(ctx, bucket.app_id);
    const { link } = await links.createLink(ctx, app, bucket, requireString(req.body.key, 'key'), req.body, req.user.username);
    await audited(req, 'link.create', bucket.tenant_id, 'object', `${bucket.name}/${link.key}`, { link: link.id, expiresAt: link.expires_at });
    const [view] = await linkViews(req, await ctx.db.all(`${LINKS} WHERE l.id=?`, [link.id]));
    res.status(201).json(view);
  });
  router.delete('/links/:id', async (req, res) => {
    const link = await visible(req, () => links.getLink(ctx, req.params.id), 'Link', 'NoSuchLink');
    requireWrite(ctx, req, link.tenant_id);
    const bucket = await ctx.db.get('SELECT name FROM buckets WHERE id=?', [link.bucket_id]);
    await links.deleteLink(ctx, link);
    await audited(req, 'link.delete', link.tenant_id, 'object', `${bucket?.name}/${link.key}`, { link: link.id });
    res.status(204).end();
  });

  // ---- Access keys ----
  router.get('/keys', async (req, res) => {
    const rows = await filtered(req, 'SELECT k.*, a.name AS app_name FROM access_keys k JOIN applications a ON a.id=k.app_id', 'k');
    res.json({ keys: rows.map(k => ({ ...keyView(k), canWrite: canWrite(ctx, req.user, k.tenant_id) })) });
  });
  router.post('/keys', async (req, res) => {
    const app = await appFor(ctx, req, requireString(req.body.app_id, 'app_id'));
    requireWrite(ctx, req, app.tenant_id);
    const { key, secret } = await keys.createKey(ctx, app, req.body, req.user.username);
    await audited(req, 'key.create', app.tenant_id, 'access_key', key.id, { name: key.name, method: key.auth_type, permission: key.permission });
    await audited(req, 'secret.access_key_reveal', app.tenant_id, 'access_key', key.id);
    res.status(201).json({ key: keyView(key), secret, bearerToken: key.auth_type === 'bearer' ? `${key.id}.${secret}` : undefined });
  });
  router.post('/keys/:id/revoke', async (req, res) => {
    const key = await keyFor(ctx, req, req.params.id);
    requireWrite(ctx, req, key.tenant_id);
    requireConfirmation(req, key.name);
    const revoked = await keys.revokeKey(ctx, key);
    await audited(req, 'key.revoke', key.tenant_id, 'access_key', key.id, { name: key.name });
    res.json(keyView(revoked));
  });
  router.delete('/keys/:id', async (req, res) => {
    const key = await keyFor(ctx, req, req.params.id);
    requireWrite(ctx, req, key.tenant_id);
    requireConfirmation(req, key.name);
    await keys.deleteKey(ctx, key);
    await audited(req, 'key.delete', key.tenant_id, 'access_key', key.id, { name: key.name });
    res.status(204).end();
  });
}
