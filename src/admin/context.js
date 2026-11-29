// Request helpers and permission rules for the admin API.
//   superadmin   sees everything; manages tenants and users; changes tenant data
//                only when SUPERADMIN_TENANT_WRITE=true
//   tenantadmin  sees and changes only their own tenant; anything else is "not found"
import { AppError, badRequest, forbidden, notFound } from '../errors.js';
import { audit } from '../services/audit.js';
import { getTenant } from '../services/tenants.js';
import { getApplication } from '../services/applications.js';

export const isSuper = user => user.role === 'superadmin';

export function requireSuper(req) {
  if (!isSuper(req.user)) throw forbidden('Only a superadmin can do this', 'SuperadminOnly');
}
export const canWrite = (ctx, user, tenantId) => isSuper(user) ? ctx.config.superadminTenantWrite : user.tenant_id === tenantId;
export function requireWrite(ctx, req, tenantId) {
  if (!canWrite(ctx, req.user, tenantId)) throw forbidden('Superadmins can view tenant data but not change it (SUPERADMIN_TENANT_WRITE is false)', 'SuperadminReadOnly');
}

// Loads a record and hides it from administrators of other tenants.
export async function visible(req, load, what, code) {
  const row = await load();
  if (!row || (!isSuper(req.user) && row.tenant_id !== req.user.tenant_id)) throw notFound(what, code);
  return row;
}
export async function tenantFor(ctx, req, id) {
  if (!isSuper(req.user) && id !== req.user.tenant_id) throw notFound('Tenant', 'NoSuchTenant');
  return getTenant(ctx, String(id));
}
export const appFor = (ctx, req, id) => visible(req, () => getApplication(ctx, String(id)), 'Application', 'NoSuchApplication');
export const bucketFor = (ctx, req, id) => visible(req, () => ctx.db.get('SELECT * FROM buckets WHERE id=?', [String(id)]), 'Bucket', 'NoSuchBucket');
export const keyFor = (ctx, req, id) => visible(req, () => ctx.db.get('SELECT * FROM access_keys WHERE id=?', [String(id)]), 'Access key', 'NoSuchAccessKey');

// The tenant a list or report is limited to: always one's own for tenant admins.
export async function tenantFilter(ctx, req, requested) {
  if (!isSuper(req.user)) {
    if (requested && requested !== req.user.tenant_id) throw notFound('Tenant', 'NoSuchTenant');
    return req.user.tenant_id;
  }
  return requested ? (await getTenant(ctx, String(requested))).id : null;
}

export const actor = req => ({ id: req.user?.id, username: req.user?.username, ip: req.transport.ip });
export const record = (ctx, req, action, details) => audit(ctx, actor(req), action, details);

// Destructive actions require the name of the thing being destroyed.
export function requireConfirmation(req, expected) {
  if (req.body?.confirm !== expected) throw new AppError(400, 'ConfirmationRequired', `Type "${expected}" to confirm`);
}
export function requireString(value, name) {
  if (typeof value !== 'string' || !value) throw badRequest(`${name} is required`);
  return value;
}
