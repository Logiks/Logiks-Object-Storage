import { now } from '../util.js';

// actor: { id, username, ip }. Never put secrets in detail.
export async function audit(ctx, actor, action, { tenantId = null, targetType = null, target = null, outcome = 'success', detail = null } = {}) {
  await ctx.db.run('INSERT INTO audit_log(at,actor_id,actor,tenant_id,action,target_type,target,outcome,ip,detail) VALUES(?,?,?,?,?,?,?,?,?,?)', [
    now(), actor?.id ?? null, String(actor?.username || 'system').slice(0, 190), tenantId, action, targetType,
    target === null ? null : String(target).slice(0, 2000), outcome, actor?.ip ?? null, detail ? JSON.stringify(detail) : null
  ]);
}
