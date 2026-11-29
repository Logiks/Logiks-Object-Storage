import crypto from 'node:crypto';
import { conflict, notFound } from '../errors.js';
import { newId, now } from '../util.js';
import { context, seal, unseal } from '../crypto/keyring.js';
import { getTenant } from './tenants.js';
import * as v from './validate.js';

export async function getApplication(ctx, id) {
  const app = await ctx.db.get('SELECT * FROM applications WHERE id=?', [id]);
  if (!app) throw notFound('Application', 'NoSuchApplication');
  return app;
}

const responseAad = app => context('response-key', app.tenant_id, app.id);
const sealResponseKey = (ctx, tenant, app) => seal(ctx.keyring.tenantKey(tenant), crypto.randomBytes(32), responseAad(app));

async function uniqueName(q, tenantId, name, exceptId = '') {
  if (await q.get('SELECT id FROM applications WHERE tenant_id=? AND LOWER(name)=LOWER(?) AND id<>?', [tenantId, name, exceptId])) throw conflict('An application with this name already exists');
}

export async function createApplication(ctx, tenant, input) {
  const id = newId(), name = v.text(input.name, 'name'), at = now();
  const row = {
    id, tenant_id: tenant.id, name, description: v.text(input.description, 'description', { max: 500, required: false }), status: 'active',
    encrypt_responses: 0, allow_http: input.allow_http === undefined ? 0 : Number(v.boolean(input.allow_http, 'allow_http')), response_key_sealed: null,
    quota_bytes: null, quota_objects: null, quota_object_size: null, quota_buckets: null, rate_limit_rpm: null, ...v.quotas(input),
    created_at: at, updated_at: at
  };
  if (input.encrypt_responses !== undefined && v.boolean(input.encrypt_responses, 'encrypt_responses')) {
    row.encrypt_responses = 1;
    row.response_key_sealed = sealResponseKey(ctx, tenant, row);
  }
  await ctx.db.tx(async q => {
    if (!await q.get('SELECT id FROM tenants WHERE id=?' + q.lock, [tenant.id])) throw notFound('Tenant', 'NoSuchTenant');
    await uniqueName(q, tenant.id, name);
    await q.insert('applications', row);
  });
  return getApplication(ctx, id);
}

export async function updateApplication(ctx, app, input) {
  const changes = { ...v.quotas(input) };
  if (input.name !== undefined) changes.name = v.text(input.name, 'name');
  if (input.description !== undefined) changes.description = v.text(input.description, 'description', { max: 500, required: false });
  if (input.status !== undefined) changes.status = v.choice(input.status, 'status', ['active', 'disabled']);
  if (input.allow_http !== undefined) changes.allow_http = Number(v.boolean(input.allow_http, 'allow_http'));
  if (input.encrypt_responses !== undefined) {
    changes.encrypt_responses = Number(v.boolean(input.encrypt_responses, 'encrypt_responses'));
    if (changes.encrypt_responses && !app.response_key_sealed) changes.response_key_sealed = sealResponseKey(ctx, await getTenant(ctx, app.tenant_id), app);
  }
  await ctx.db.tx(async q => {
    if (changes.name) await uniqueName(q, app.tenant_id, changes.name, app.id);
    await v.update(q, 'applications', app.id, { ...changes, updated_at: now() });
  });
  return getApplication(ctx, app.id);
}

export async function responseKey(ctx, tenant, app) {
  if (!app.response_key_sealed) return null;
  return unseal(ctx.keyring.tenantKey(tenant), app.response_key_sealed, responseAad(app));
}

export async function regenerateResponseKey(ctx, app) {
  const tenant = await getTenant(ctx, app.tenant_id);
  await v.update(ctx.db, 'applications', app.id, { response_key_sealed: sealResponseKey(ctx, tenant, app), updated_at: now() });
  return responseKey(ctx, tenant, await getApplication(ctx, app.id));
}

export async function deleteApplication(ctx, app) {
  await ctx.db.tx(async q => {
    await q.get('SELECT id FROM applications WHERE id=?' + q.lock, [app.id]);
    if (await q.get('SELECT id FROM buckets WHERE app_id=? LIMIT 1', [app.id])) throw conflict('Delete the application\'s buckets first', 'ApplicationNotEmpty');
    await q.run('DELETE FROM access_keys WHERE app_id=?', [app.id]);
    await q.run('DELETE FROM applications WHERE id=?', [app.id]);
  });
}
