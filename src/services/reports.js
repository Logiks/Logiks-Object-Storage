// Tabular reports. Each returns rows for one tenant, or for all when tenantId is null.
import { badRequest } from '../errors.js';
import { now } from '../util.js';
import { keyStatus } from './accesskeys.js';
import { usage } from './quotas.js';

const DAY = 86400_000;
const col = (key, label, type = 'text') => ({ key, label, type });
const daysBetween = (a, b) => Math.floor((Date.parse(b) - Date.parse(a)) / DAY);
const date = (value, fallback) => {
  if (!value) return fallback;
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) throw badRequest('Dates must look like 2026-01-31');
  return value;
};
const scoped = (ctx, sql, tenantId, column) => ctx.db.all(sql + (tenantId ? ` WHERE ${column}=?` : ''), tenantId ? [tenantId] : []);

async function names(ctx) {
  const tenants = new Map((await ctx.db.all('SELECT id,name FROM tenants')).map(t => [t.id, t.name]));
  const apps = new Map((await ctx.db.all('SELECT id,name FROM applications')).map(a => [a.id, a.name]));
  return { tenant: id => tenants.get(id) || '', app: id => apps.get(id) || '' };
}

export const REPORTS = {
  usage: {
    title: 'Usage and quotas',
    columns: [col('level', 'Level'), col('tenant', 'Tenant'), col('application', 'Application'), col('bucket', 'Bucket'), col('buckets', 'Buckets', 'number'), col('objects', 'Objects', 'number'), col('bytes', 'Storage', 'bytes'), col('pending', 'Pending uploads', 'bytes'), col('quotaBytes', 'Storage quota', 'bytes'), col('bytesPercent', 'Storage used %', 'number'), col('quotaObjects', 'Object quota', 'number'), col('objectsPercent', 'Objects used %', 'number')],
    async rows(ctx, { tenantId }) {
      const name = await names(ctx), out = [];
      const percent = (used, limit) => limit === null ? null : Math.round(limit ? used / limit * 1000 : 1000) / 10;
      for (const [level, table, column, filter] of [['tenant', 'tenants', 'tenant_id', 'id'], ['application', 'applications', 'app_id', 'tenant_id']]) {
        for (const row of await scoped(ctx, `SELECT * FROM ${table}`, tenantId, filter)) {
          const used = await usage(ctx.db, column, row.id);
          out.push({
            level, tenant: name.tenant(row.tenant_id || row.id), application: level === 'application' ? row.name : '', bucket: '',
            buckets: used.buckets, objects: used.objects, bytes: used.bytes, pending: used.pendingBytes,
            quotaBytes: row.quota_bytes === null ? null : Number(row.quota_bytes), bytesPercent: percent(used.bytes + used.pendingBytes, row.quota_bytes === null ? null : Number(row.quota_bytes)),
            quotaObjects: row.quota_objects === null ? null : Number(row.quota_objects), objectsPercent: percent(used.objects, row.quota_objects === null ? null : Number(row.quota_objects))
          });
        }
      }
      for (const b of await scoped(ctx, 'SELECT * FROM buckets', tenantId, 'tenant_id')) {
        out.push({ level: 'bucket', tenant: name.tenant(b.tenant_id), application: name.app(b.app_id), bucket: b.name, buckets: null, objects: Number(b.object_count), bytes: Number(b.bytes_used), pending: null, quotaBytes: null, bytesPercent: null, quotaObjects: null, objectsPercent: null });
      }
      return out;
    }
  },
  activity: {
    title: 'Activity',
    columns: [col('day', 'Day'), col('tenant', 'Tenant'), col('application', 'Application'), col('operation', 'Operation'), col('requests', 'Requests', 'number'), col('errors', 'Errors', 'number'), col('bytesIn', 'Received', 'bytes'), col('bytesOut', 'Sent', 'bytes')],
    async rows(ctx, { tenantId, from, to }) {
      await ctx.activity.flush();
      const name = await names(ctx);
      const start = date(from, new Date(Date.now() - 13 * DAY).toISOString().slice(0, 10)), end = date(to, now().slice(0, 10));
      const rows = await ctx.db.all(
        `SELECT SUBSTR(hour,1,10) AS day, tenant_id, app_id, op, SUM(requests) AS requests, SUM(errors) AS errors, SUM(bytes_in) AS bytes_in, SUM(bytes_out) AS bytes_out
         FROM activity WHERE hour>=? AND hour<?${tenantId ? ' AND tenant_id=?' : ''} GROUP BY SUBSTR(hour,1,10), tenant_id, app_id, op ORDER BY day DESC LIMIT 100000`,
        [start, end + 'U', ...(tenantId ? [tenantId] : [])]);
      return rows.map(r => ({ day: r.day, tenant: name.tenant(r.tenant_id), application: name.app(r.app_id), operation: r.op, requests: Number(r.requests), errors: Number(r.errors), bytesIn: Number(r.bytes_in), bytesOut: Number(r.bytes_out) }));
    }
  },
  keys: {
    title: 'Access key health',
    columns: [col('health', 'Health'), col('tenant', 'Tenant'), col('application', 'Application'), col('name', 'Key name'), col('id', 'Key ID'), col('method', 'Method'), col('permission', 'Permission'), col('buckets', 'Buckets'), col('expiresAt', 'Expires', 'date'), col('lastUsedAt', 'Last used', 'date'), col('idleDays', 'Idle days', 'number'), col('createdAt', 'Created', 'date')],
    async rows(ctx, { tenantId }) {
      const name = await names(ctx), at = now();
      return (await scoped(ctx, 'SELECT * FROM access_keys', tenantId, 'tenant_id')).map(k => {
        const status = keyStatus(k, at), idle = daysBetween(k.last_used_at || k.created_at, at);
        let health = status === 'active' ? 'ok' : status;
        if (status === 'active') {
          if (k.expires_at && daysBetween(at, k.expires_at) < 14) health = 'expiring soon';
          else if (idle >= 90) health = 'unused';
          else if (!k.expires_at) health = 'no expiry';
        }
        return { health, tenant: name.tenant(k.tenant_id), application: name.app(k.app_id), name: k.name, id: k.id, method: k.auth_type, permission: k.permission === 'rw' ? 'read/write' : 'read-only', buckets: k.bucket_scope ? JSON.parse(k.bucket_scope).join(', ') : 'all', expiresAt: k.expires_at, lastUsedAt: k.last_used_at, idleDays: idle, createdAt: k.created_at };
      });
    }
  },
  security: {
    title: 'Security',
    columns: [col('severity', 'Severity'), col('category', 'Category'), col('tenant', 'Tenant'), col('subject', 'Subject'), col('detail', 'Detail')],
    async rows(ctx, { tenantId }) {
      await ctx.activity.flush();
      const name = await names(ctx), out = [], at = now();
      const add = (severity, category, tenant, subject, detail) => out.push({ severity, category, tenant, subject, detail });
      if (!tenantId) {
        if (ctx.config.superadminTenantWrite) add('warning', 'Server setting', '', 'SUPERADMIN_TENANT_WRITE', 'Superadmins can change tenant data');
        if (!ctx.config.requireHttps) add('critical', 'Server setting', '', 'REQUIRE_HTTPS', 'The API and console accept plain HTTP');
        if (ctx.config.allowHttp) add('warning', 'Server setting', '', 'ALLOW_HTTP', 'The plain-HTTP API port is open');
        if (ctx.config.allowWebUpdate) add('info', 'Server setting', '', 'ALLOW_WEB_UPDATE', 'Updates can be started from the console');
      }
      for (const u of await scoped(ctx, 'SELECT * FROM users', tenantId, 'tenant_id')) {
        const tenant = name.tenant(u.tenant_id);
        if (u.status !== 'active') continue;
        if (u.locked_until > at) add('warning', 'Locked account', tenant, u.username, `Locked until ${u.locked_until}`);
        if (!u.totp_enabled) add(u.role === 'superadmin' ? 'warning' : 'info', 'No two-factor sign-in', tenant, u.username, u.role);
        if (u.must_change_password) add('info', 'Initial password not replaced', tenant, u.username, u.initial_expires_at < at ? 'Expired' : `Valid until ${u.initial_expires_at}`);
      }
      for (const a of await scoped(ctx, 'SELECT * FROM applications', tenantId, 'tenant_id')) {
        if (a.allow_http) add('warning', 'Plain HTTP allowed', name.tenant(a.tenant_id), a.name, ctx.config.allowHttp ? 'In effect' : 'Switched off by the server');
      }
      const since = new Date(Date.now() - 7 * DAY).toISOString();
      const api = await ctx.db.all(`SELECT tenant_id, app_id, SUM(requests) AS count FROM activity WHERE op='auth_failure' AND hour>=?${tenantId ? ' AND tenant_id=?' : ''} GROUP BY tenant_id, app_id`, [since.slice(0, 13), ...(tenantId ? [tenantId] : [])]);
      for (const f of api) add(Number(f.count) > 50 ? 'warning' : 'info', 'Failed API authentication', name.tenant(f.tenant_id), name.app(f.app_id) || 'unknown access key', `${f.count} in 7 days`);
      const logins = await ctx.db.all(`SELECT actor, tenant_id, COUNT(*) AS count FROM audit_log WHERE action='auth.login' AND outcome<>'success' AND at>=?${tenantId ? ' AND tenant_id=?' : ''} GROUP BY actor, tenant_id`, [since, ...(tenantId ? [tenantId] : [])]);
      for (const f of logins) add(Number(f.count) >= ctx.config.loginMaxAttempts ? 'warning' : 'info', 'Failed sign-in', name.tenant(f.tenant_id), f.actor, `${f.count} in 7 days`);
      return out;
    }
  }
};

// Free-text filtering and sorting over the report rows.
export function refine(rows, { q, sort, dir } = {}) {
  let out = rows;
  if (q) {
    const needle = String(q).toLowerCase();
    out = out.filter(row => Object.values(row).some(value => String(value ?? '').toLowerCase().includes(needle)));
  }
  if (sort && out.length && Object.hasOwn(out[0], sort)) {
    const sign = dir === 'desc' ? -1 : 1;
    out = [...out].sort((a, b) => {
      const x = a[sort], y = b[sort];
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return sign * (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y)));
    });
  }
  return out;
}
