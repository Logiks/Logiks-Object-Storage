// Console users. Tenant admins manage the administrators of their own tenant.
import { badRequest, forbidden } from '../../errors.js';
import * as users from '../../services/users.js';
import { isSuper, record, requireConfirmation, tenantFilter, visible } from '../context.js';

export function userRoutes(router, ctx) {
  const target = req => visible(req, () => ctx.db.get('SELECT * FROM users WHERE id=?', [req.params.id]), 'User', 'NoSuchUser');
  const audited = (req, action, user, detail) => record(ctx, req, action, { tenantId: user.tenant_id, targetType: 'user', target: user.username, detail });
  const notSelf = (req, user) => { if (user.id === req.user.id) throw badRequest('Use My account to change your own account', 'OwnAccount'); };

  router.get('/users', async (req, res) => {
    const tenantId = await tenantFilter(ctx, req, req.query.tenant);
    const rows = await ctx.db.all(`SELECT u.*, t.name AS tenant_name FROM users u LEFT JOIN tenants t ON t.id=u.tenant_id${tenantId ? ' WHERE u.tenant_id=?' : ''} ORDER BY u.username`, tenantId ? [tenantId] : []);
    res.json({ users: rows.map(u => ({ ...users.publicUser(u), tenantName: u.tenant_name })) });
  });
  router.post('/users', async (req, res) => {
    const input = { ...req.body };
    if (!isSuper(req.user)) {
      if (input.role !== 'tenantadmin') throw forbidden('Only a superadmin can create superadmins', 'SuperadminOnly');
      input.tenant_id = await tenantFilter(ctx, req, input.tenant_id);
    }
    const { user, password } = await users.createUser(ctx, input);
    await audited(req, 'user.create', user, { role: user.role });
    await audited(req, 'secret.initial_password', user);
    res.status(201).json({ user: users.publicUser(user), initialPassword: password });
  });
  router.patch('/users/:id', async (req, res) => {
    const user = await target(req);
    if (req.body.status !== undefined) notSelf(req, user);
    const updated = await users.updateUser(ctx, user, req.body);
    await audited(req, 'user.update', user, { status: req.body.status, unlock: req.body.unlock });
    res.json({ user: users.publicUser(updated) });
  });
  router.post('/users/:id/reset-password', async (req, res) => {
    const user = await target(req);
    notSelf(req, user);
    requireConfirmation(req, user.username);
    const password = await users.resetPassword(ctx, user, { resetTotp: req.body.resetTotp === true });
    await audited(req, 'user.password_reset', user, { resetTotp: req.body.resetTotp === true });
    await audited(req, 'secret.initial_password', user);
    res.json({ initialPassword: password });
  });
  router.delete('/users/:id', async (req, res) => {
    const user = await target(req);
    notSelf(req, user);
    requireConfirmation(req, user.username);
    await users.deleteUser(ctx, user);
    await audited(req, 'user.delete', user);
    res.status(204).end();
  });
}
