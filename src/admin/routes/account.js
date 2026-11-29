// The signed-in user's own account.
import * as users from '../../services/users.js';
import { record } from '../context.js';

export function accountRoutes(router, ctx) {
  const audited = (req, action) => record(ctx, req, action, { tenantId: req.user.tenant_id, targetType: 'user', target: req.user.username });

  router.post('/account/password', async (req, res) => {
    await users.changePassword(ctx, req.user, req.body, req.session.id);
    await audited(req, 'account.password_change');
    res.status(204).end();
  });
  // The remaining account actions need the initial password to have been replaced.
  const ready = (req, res, next) => req.user.must_change_password ? next('router') : next();

  router.patch('/account', ready, async (req, res) => {
    const user = await users.updateUser(ctx, req.user, { display_name: req.body.display_name });
    await audited(req, 'account.update');
    res.json({ user: users.publicUser(user) });
  });
  router.get('/account/sessions', ready, async (req, res) => {
    const rows = await ctx.db.all('SELECT id,ip,user_agent,created_at,last_seen_at FROM sessions WHERE user_id=? ORDER BY last_seen_at DESC', [req.user.id]);
    res.json({ sessions: rows.map(s => ({ current: s.id === req.session.id, ip: s.ip, userAgent: s.user_agent, createdAt: s.created_at, lastSeenAt: s.last_seen_at })) });
  });
  router.post('/account/sessions/revoke', ready, async (req, res) => {
    await ctx.db.run('DELETE FROM sessions WHERE user_id=? AND id<>?', [req.user.id, req.session.id]);
    await audited(req, 'account.sessions_revoke');
    res.status(204).end();
  });
  router.post('/account/totp/setup', ready, async (req, res) => {
    const secret = await users.setupTotp(ctx, req.user, req.body.password);
    await audited(req, 'secret.totp_reveal');
    res.json(secret);
  });
  router.post('/account/totp/confirm', ready, async (req, res) => {
    await users.confirmTotp(ctx, req.user, req.body.code);
    await audited(req, 'account.totp_enable');
    res.status(204).end();
  });
  router.post('/account/totp/disable', ready, async (req, res) => {
    await users.disableTotp(ctx, req.user, req.body);
    await audited(req, 'account.totp_disable');
    res.status(204).end();
  });
}
