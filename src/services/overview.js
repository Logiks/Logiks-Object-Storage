// Dashboard figures, "needs attention" and global search. tenantId limits
// everything to one tenant; null means all tenants (superadmin).
import { now } from '../util.js';
import { keyStatus } from './accesskeys.js';
import { usage } from './quotas.js';

const DAY = 86400_000;
const where = (tenantId, column = 'tenant_id') => tenantId ? [` WHERE ${column}=?`, [tenantId]] : ['', []];

export async function dailyActivity(ctx, tenantId, days = 14) {
  const from = new Date(Date.now() - (days - 1) * DAY).toISOString().slice(0, 10);
  const rows = await ctx.db.all(
    `SELECT SUBSTR(hour,1,10) AS day, SUM(requests) AS requests, SUM(errors) AS errors, SUM(bytes_in) AS bytes_in, SUM(bytes_out) AS bytes_out
     FROM activity WHERE hour>=?${tenantId ? ' AND tenant_id=?' : ''} GROUP BY SUBSTR(hour,1,10)`, tenantId ? [from, tenantId] : [from]);
  const byDay = new Map(rows.map(r => [r.day, r]));
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.now() - (days - 1 - i) * DAY).toISOString().slice(0, 10), r = byDay.get(day);
    return { day, requests: Number(r?.requests || 0), errors: Number(r?.errors || 0), bytesIn: Number(r?.bytes_in || 0), bytesOut: Number(r?.bytes_out || 0) };
  });
}

export async function needsAttention(ctx, tenantId) {
  const items = [];
  const add = (severity, message, link) => items.push({ severity, message, link });
  const at = now(), soon = new Date(Date.now() + 14 * DAY).toISOString(), stale = new Date(Date.now() - 90 * DAY).toISOString();
  const [w, p] = where(tenantId);

  const keys = await ctx.db.all('SELECT * FROM access_keys' + w, p);
  for (const key of keys) {
    const status = keyStatus(key, at);
    const link = `#/keys?app=${key.app_id}`;
    if (status === 'active' && key.expires_at && key.expires_at < soon) add('warning', `Access key "${key.name}" expires on ${key.expires_at.slice(0, 10)}`, link);
    else if (status === 'expired') add('warning', `Access key "${key.name}" has expired and should be revoked`, link);
    else if (status === 'active' && (key.last_used_at || key.created_at) < stale) add('info', `Access key "${key.name}" has not been used for 90 days`, link);
  }

  for (const [table, column, label, link] of [['tenants', 'tenant_id', 'Tenant', 'tenants'], ['applications', 'app_id', 'Application', 'applications']]) {
    const [tw, tp] = where(tenantId, table === 'tenants' ? 'id' : 'tenant_id');
    for (const row of await ctx.db.all(`SELECT * FROM ${table}` + tw, tp)) {
      if (row.quota_bytes === null && row.quota_objects === null) continue;
      const used = await usage(ctx.db, column, row.id);
      for (const [what, value, limit] of [['storage', used.bytes + used.pendingBytes, row.quota_bytes], ['object', used.objects, row.quota_objects]]) {
        if (limit === null || value < Number(limit) * 0.8) continue;
        add(value >= Number(limit) ? 'critical' : 'warning', `${label} "${row.name}" has used ${limit ? Math.floor(value / limit * 100) : 100}% of its ${what} quota`, `#/${link}/${row.id}`);
      }
    }
  }

  for (const app of await ctx.db.all('SELECT id,name FROM applications WHERE allow_http=1' + (tenantId ? ' AND tenant_id=?' : ''), p)) {
    add(ctx.config.allowHttp ? 'warning' : 'info', `Application "${app.name}" allows plain HTTP${ctx.config.allowHttp ? '' : ' (the server has it switched off)'}`, `#/applications/${app.id}`);
  }
  for (const user of await ctx.db.all('SELECT * FROM users WHERE locked_until>?' + (tenantId ? ' AND tenant_id=?' : ''), [at, ...p])) add('warning', `User "${user.username}" is locked after failed sign-ins`, '#/users');
  if (!tenantId) {
    for (const user of await ctx.db.all("SELECT username FROM users WHERE role='superadmin' AND status='active' AND totp_enabled=0")) add('info', `Superadmin "${user.username}" has not turned on two-factor sign-in`, '#/users');
  }
  const failures = await ctx.db.get(`SELECT COALESCE(SUM(requests),0) AS count FROM activity WHERE op='auth_failure' AND hour>=?${tenantId ? ' AND tenant_id=?' : ''}`, [new Date(Date.now() - DAY).toISOString().slice(0, 13), ...p]);
  if (Number(failures.count)) add(Number(failures.count) > 50 ? 'warning' : 'info', `${failures.count} failed API authentications in the last 24 hours`, '#/reports/security');
  const old = await ctx.db.get(`SELECT COUNT(*) AS count FROM uploads WHERE created_at<?${tenantId ? ' AND tenant_id=?' : ''}`, [new Date(Date.now() - ctx.config.uploadExpiryHours * 3600_000).toISOString(), ...p]);
  if (Number(old.count)) add('info', `${old.count} unfinished uploads are past their expiry and await cleanup`, '#/buckets');
  const rank = { critical: 0, warning: 1, info: 2 };
  return items.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export async function dashboard(ctx, tenantId) {
  await ctx.activity.flush();
  const [w, p] = where(tenantId);
  const count = async table => Number((await ctx.db.get(`SELECT COUNT(*) AS count FROM ${table}${table === 'tenants' ? where(tenantId, 'id')[0] : w}`, p)).count);
  const totals = await ctx.db.get('SELECT COALESCE(SUM(object_count),0) AS objects, COALESCE(SUM(bytes_used),0) AS bytes FROM buckets' + w, p);
  const keys = await ctx.db.all('SELECT revoked_at,expires_at FROM access_keys' + w, p);
  return {
    counts: {
      tenants: await count('tenants'), applications: await count('applications'), buckets: await count('buckets'),
      objects: Number(totals.objects), bytes: Number(totals.bytes), activeKeys: keys.filter(k => keyStatus(k) === 'active').length, users: await count('users')
    },
    activity: await dailyActivity(ctx, tenantId),
    attention: await needsAttention(ctx, tenantId)
  };
}

export async function search(ctx, tenantId, term) {
  const q = String(term || '').trim().slice(0, 200);
  if (q.length < 2) return { results: [] };
  // INSTR rather than LIKE, so % and _ are ordinary characters.
  const match = columns => `(${columns.map(c => `INSTR(LOWER(${c}), LOWER(?))>0`).join(' OR ')})`;
  const find = (sql, columns, column = 'tenant_id', extra = []) => ctx.db.all(
    `${sql} WHERE ${columns ? match(columns) : 'INSTR(o.`key`, ?)>0'}${tenantId ? ` AND ${column}=?` : ''} LIMIT 20`,
    [...(columns ? columns.map(() => q) : extra), ...(tenantId ? [tenantId] : [])]);
  const results = [];
  const add = (type, label, detail, link) => results.push({ type, label, detail, link });
  for (const r of await find('SELECT id,name FROM tenants', ['name'], 'id')) add('Tenant', r.name, '', `#/tenants/${r.id}`);
  for (const r of await find('SELECT a.id,a.name,t.name AS tenant FROM applications a JOIN tenants t ON t.id=a.tenant_id', ['a.name'], 'a.tenant_id')) add('Application', r.name, r.tenant, `#/applications/${r.id}`);
  for (const r of await find('SELECT b.id,b.name,a.name AS app FROM buckets b JOIN applications a ON a.id=b.app_id', ['b.name'], 'b.tenant_id')) add('Bucket', r.name, r.app, `#/buckets/${r.id}`);
  for (const r of await find('SELECT k.id,k.name,k.app_id FROM access_keys k', ['k.name', 'k.id'], 'k.tenant_id')) add('Access key', r.name, r.id, `#/keys?app=${r.app_id}`);
  for (const r of await find('SELECT u.username,u.display_name FROM users u', ['u.username', 'u.display_name'], 'u.tenant_id')) add('User', r.username, r.display_name, `#/users?q=${encodeURIComponent(r.username)}`);
  for (const r of await find('SELECT o.`key`,o.bucket_id,b.name AS bucket FROM stored_objects o JOIN buckets b ON b.id=o.bucket_id', null, 'o.tenant_id', [Buffer.from(q)])) {
    add('Object', r.key, r.bucket, `#/buckets/${r.bucket_id}?object=${encodeURIComponent(r.key)}`);
  }
  return { results };
}
