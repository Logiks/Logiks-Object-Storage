import { conflict, notFound } from '../errors.js';
import { newId, now } from '../util.js';
import * as v from './validate.js';

export const getTenant = async (ctx, id) => await ctx.db.get('SELECT * FROM tenants WHERE id=?', [id]) ?? fail();
const fail = () => { throw notFound('Tenant', 'NoSuchTenant'); };

async function uniqueName(q, name, exceptId = '') {
  if (await q.get('SELECT id FROM tenants WHERE LOWER(name)=LOWER(?) AND id<>?', [name, exceptId])) throw conflict('A tenant with this name already exists');
}

export async function createTenant(ctx, input) {
  const id = newId(), name = v.text(input.name, 'name'), at = now();
  const key = ctx.keyring.newDataKey(`tenant:${id}`);
  const limits = { quota_bytes: null, quota_objects: null, quota_object_size: null, quota_buckets: null, rate_limit_rpm: null, ...v.quotas(input) };
  await ctx.db.tx(async q => {
    await uniqueName(q, name);
    const row = { id, name, status: 'active', dek_wrapped: key.wrapped, kek_id: key.kekId, ...limits, created_at: at, updated_at: at };
    await q.insert('tenants', row);
  });
  return getTenant(ctx, id);
}

export async function updateTenant(ctx, tenant, input) {
  const changes = { ...v.quotas(input) };
  if (input.name !== undefined) changes.name = v.text(input.name, 'name');
  if (input.status !== undefined) changes.status = v.choice(input.status, 'status', ['active', 'disabled']);
  await ctx.db.tx(async q => {
    if (changes.name) await uniqueName(q, changes.name, tenant.id);
    await v.update(q, 'tenants', tenant.id, { ...changes, updated_at: now() });
  });
  return getTenant(ctx, tenant.id);
}

// Only an empty tenant can be removed. Its users are removed with it.
export async function deleteTenant(ctx, tenant) {
  await ctx.db.tx(async q => {
    await q.get('SELECT id FROM tenants WHERE id=?' + q.lock, [tenant.id]);
    if (await q.get('SELECT id FROM applications WHERE tenant_id=? LIMIT 1', [tenant.id])) throw conflict('Delete the tenant\'s applications first', 'TenantNotEmpty');
    await q.run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id=?)', [tenant.id]);
    await q.run('DELETE FROM users WHERE tenant_id=?', [tenant.id]);
    await q.run('DELETE FROM tenants WHERE id=?', [tenant.id]);
  });
}
