// Console sessions. Only a hash of the cookie token is stored.
import crypto from 'node:crypto';
import { now, sha256 } from '../util.js';

export async function createSession(ctx, user, { ip, userAgent }) {
  const token = crypto.randomBytes(32).toString('base64url'), at = now();
  const session = {
    id: sha256(token), user_id: user.id, csrf: crypto.randomBytes(24).toString('base64url'), ip, user_agent: String(userAgent || '').slice(0, 300),
    created_at: at, last_seen_at: at, expires_at: new Date(Date.now() + ctx.config.sessionMaxHours * 3600_000).toISOString()
  };
  await ctx.db.insert('sessions', session);
  return { token, session };
}

// Returns { session, user } for a live session, otherwise null.
export async function readSession(ctx, token) {
  if (!token || token.length > 100) return null;
  const session = await ctx.db.get('SELECT * FROM sessions WHERE id=?', [sha256(token)]);
  if (!session) return null;
  const time = Date.now();
  const user = await ctx.db.get('SELECT * FROM users WHERE id=?', [session.user_id]);
  const tenantOk = !user?.tenant_id || await ctx.db.get("SELECT id FROM tenants WHERE id=? AND status='active'", [user.tenant_id]);
  if (Date.parse(session.expires_at) <= time || time - Date.parse(session.last_seen_at) > ctx.config.sessionIdleMinutes * 60_000 || user?.status !== 'active' || !tenantOk) {
    await endSession(ctx, session.id);
    return null;
  }
  if (time - Date.parse(session.last_seen_at) > 15_000) await ctx.db.run('UPDATE sessions SET last_seen_at=? WHERE id=?', [now(), session.id]);
  return { session, user };
}

export const endSession = (ctx, id) => ctx.db.run('DELETE FROM sessions WHERE id=?', [id]);
