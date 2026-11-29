// Dashboard, search, reports, audit log and system information.
import fs from 'node:fs';
import os from 'node:os';
import { badRequest, notFound } from '../../errors.js';
import { dashboard, search } from '../../services/overview.js';
import { REPORTS, refine } from '../../services/reports.js';
import { schemaVersion } from '../../db/schema.js';
import { VERSION } from '../../version.js';
import { publicUrl } from '../../api/app.js';
import { sendCsv } from '../csv.js';
import { record, requireSuper, tenantFilter } from '../context.js';

const AUDIT_COLUMNS = [['at', 'Time'], ['actor', 'Actor'], ['tenant', 'Tenant'], ['action', 'Action'], ['target_type', 'Target type'], ['target', 'Target'], ['outcome', 'Outcome'], ['ip', 'Address'], ['detail', 'Detail']].map(([key, label]) => ({ key, label }));
const PAGE = 1000;

export function insightRoutes(router, ctx) {
  router.get('/dashboard', async (req, res) => res.json(await dashboard(ctx, await tenantFilter(ctx, req))));
  router.get('/search', async (req, res) => res.json(await search(ctx, await tenantFilter(ctx, req), req.query.q)));

  router.get('/reports/:name', async (req, res) => {
    const report = Object.hasOwn(REPORTS, req.params.name) && REPORTS[req.params.name];
    if (!report) throw notFound('Report', 'NoSuchReport');
    const tenantId = await tenantFilter(ctx, req, req.query.tenant);
    const rows = refine(await report.rows(ctx, { tenantId, from: req.query.from, to: req.query.to }), req.query);
    if (req.query.format === 'csv') {
      await record(ctx, req, 'export.report', { tenantId, targetType: 'report', target: req.params.name, detail: { rows: rows.length } });
      return sendCsv(res, req.params.name, report.columns, rows);
    }
    res.json({ title: report.title, columns: report.columns, rows: rows.slice(0, PAGE), total: rows.length });
  });

  router.get('/audit', async (req, res) => {
    const tenantId = await tenantFilter(ctx, req, req.query.tenant);
    const where = [], params = [];
    const add = (sql, ...values) => { where.push(sql); params.push(...values); };
    const { actor, action, outcome, from, to, q, before, format } = req.query;
    if (tenantId) add('l.tenant_id=?', tenantId);
    if (actor) add('l.actor=?', String(actor));
    if (action) add('INSTR(l.action, ?)=1', String(action));
    if (outcome) add('l.outcome=?', String(outcome));
    for (const [value, name] of [[from, 'from'], [to, 'to']]) if (value && !/^\d{4}-\d\d-\d\d$/.test(value)) throw badRequest(`${name} must look like 2026-01-31`);
    if (from) add('l.at>=?', String(from));
    if (to) add('l.at<?', `${to}U`);
    if (q) add("(INSTR(LOWER(l.actor), LOWER(?))>0 OR INSTR(LOWER(COALESCE(l.target,'')), LOWER(?))>0 OR INSTR(LOWER(l.action), LOWER(?))>0)", String(q), String(q), String(q));
    if (before) add('l.id<?', Number(before) || 0);
    const limit = format === 'csv' ? 100000 : Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const rows = await ctx.db.all(
      `SELECT l.*, t.name AS tenant FROM audit_log l LEFT JOIN tenants t ON t.id=l.tenant_id${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ${limit + 1}`, params);
    const page = rows.slice(0, limit);
    if (format === 'csv') {
      await record(ctx, req, 'export.audit', { tenantId, detail: { rows: page.length } });
      return sendCsv(res, 'audit', AUDIT_COLUMNS, page);
    }
    res.json({ entries: page.map(r => ({ id: Number(r.id), at: r.at, actor: r.actor, tenant: r.tenant, action: r.action, targetType: r.target_type, target: r.target, outcome: r.outcome, ip: r.ip, detail: r.detail })), next: rows.length > limit ? Number(page.at(-1).id) : null });
  });

  router.get('/integration', (_req, res) => res.json({
    apiUrl: publicUrl(ctx.config), httpUrl: ctx.config.allowHttp ? publicUrl(ctx.config, true) : null, authMethods: [...ctx.config.authMethods],
    clockSkewSeconds: ctx.config.clockSkew, maxObjectSize: ctx.config.maxObjectSize, minPartSize: ctx.config.minPartSize, presignMaxSeconds: ctx.config.presignMax, publicLinks: ctx.config.allowPublicLinks
  }));

  router.get('/system', async (req, res) => {
    requireSuper(req);
    const { config } = ctx;
    const disk = await fs.promises.statfs(config.storageRoot);
    res.json({
      sections: [
        { title: 'Service', items: { Version: VERSION, 'Node.js': process.version, Platform: `${os.type()} ${os.release()} (${process.arch})`, 'Process ID': process.pid, 'Uptime (seconds)': Math.round(process.uptime()), 'Memory used (bytes)': process.memoryUsage().rss, Supervisor: process.env.pm_id !== undefined ? 'PM2' : process.env.INVOCATION_ID ? 'systemd' : 'none detected' } },
        { title: 'Storage', items: { Database: config.db.driver, 'Schema version': await schemaVersion(ctx.db), 'Data directory': config.dataDir, 'Object directory': config.storageRoot, 'Free disk space (bytes)': Number(disk.bavail) * Number(disk.bsize), 'Disk size (bytes)': Number(disk.blocks) * Number(disk.bsize) } },
        { title: 'Security', items: { Transport: config.tls ? 'TLS terminated by this service' : config.requireHttps ? 'Behind a trusted proxy' : 'Plain HTTP allowed (REQUIRE_HTTPS=false)', 'Plain HTTP API': config.allowHttp, 'Key authentication': [...config.authMethods].join(', '), 'Master key ID': ctx.keyring.current.id, 'Previous master key set': Boolean(config.previousMasterKey), 'Superadmin tenant writes': config.superadminTenantWrite, 'Web updates': config.allowWebUpdate } },
        { title: 'Limits', items: { 'Largest object (bytes)': config.maxObjectSize, 'Default requests per minute': config.rateLimitRpm, 'Upload expiry (hours)': config.uploadExpiryHours, 'Session idle timeout (minutes)': config.sessionIdleMinutes } }
      ]
    });
  });
}
