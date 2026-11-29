import { notFound, quotaExceeded, forbidden } from '../errors.js';

export const QUOTA_FIELDS = ['quota_bytes', 'quota_objects', 'quota_object_size', 'quota_buckets', 'rate_limit_rpm'];

// Locks the tenant and application rows for the rest of the transaction, which
// serialises quota checks, and confirms that both are still active.
export async function lockScope(q, tenantId, appId, { requireActive = true } = {}) {
  const tenant = await q.get('SELECT * FROM tenants WHERE id=?' + q.lock, [tenantId]);
  const app = await q.get('SELECT * FROM applications WHERE id=? AND tenant_id=?' + q.lock, [appId, tenantId]);
  if (!tenant || !app) throw notFound('Application', 'NoSuchApplication');
  if (requireActive && (tenant.status !== 'active' || app.status !== 'active')) throw forbidden('The tenant or application is disabled');
  return { tenant, app };
}

// column is "tenant_id" or "app_id". Pending multipart parts count towards storage.
export async function usage(q, column, id, excludeUpload = '') {
  const stored = await q.get(`SELECT COALESCE(SUM(bytes_used),0) AS bytes, COALESCE(SUM(object_count),0) AS objects, COUNT(*) AS buckets FROM buckets WHERE ${column}=?`, [id]);
  const pending = await q.get(`SELECT COALESCE(SUM(size),0) AS bytes FROM upload_parts WHERE ${column}=? AND upload_id<>?`, [id, excludeUpload]);
  return { bytes: Number(stored.bytes), objects: Number(stored.objects), buckets: Number(stored.buckets), pendingBytes: Number(pending.bytes) };
}

const scopes = ({ tenant, app }) => [['Tenant', 'tenant_id', tenant], ['Application', 'app_id', app]];

export const objectSizeLimit = (config, { tenant, app }) =>
  Math.min(config.maxObjectSize, ...[tenant.quota_object_size, app.quota_object_size].filter(v => v !== null).map(Number));

// How many more bytes may be stored, or Infinity.
export async function bytesAvailable(q, scope, excludeUpload) {
  let available = Infinity;
  for (const [, column, row] of scopes(scope)) {
    if (row.quota_bytes === null) continue;
    const used = await usage(q, column, row.id, excludeUpload);
    available = Math.min(available, Number(row.quota_bytes) - used.bytes - used.pendingBytes);
  }
  return available;
}

// Only growth is checked, so an over-quota tenant can still delete and shrink data.
export async function checkQuota(q, scope, { bytes = 0, objects = 0, excludeUpload } = {}) {
  for (const [label, column, row] of scopes(scope)) {
    const checkBytes = bytes > 0 && row.quota_bytes !== null, checkObjects = objects > 0 && row.quota_objects !== null;
    if (!checkBytes && !checkObjects) continue;
    const used = await usage(q, column, row.id, excludeUpload);
    if (checkBytes && used.bytes + used.pendingBytes + bytes > Number(row.quota_bytes)) throw quotaExceeded(`${label} storage quota exceeded`);
    if (checkObjects && used.objects + objects > Number(row.quota_objects)) throw quotaExceeded(`${label} object count quota exceeded`);
  }
}

export async function checkBucketQuota(q, scope) {
  for (const [label, column, row] of scopes(scope)) {
    if (row.quota_buckets === null) continue;
    const { count } = await q.get(`SELECT COUNT(*) AS count FROM buckets WHERE ${column}=?`, [row.id]);
    if (Number(count) >= Number(row.quota_buckets)) throw quotaExceeded(`${label} bucket quota exceeded`);
  }
}
