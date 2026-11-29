#!/usr/bin/env node
// Gives a user a new one-time initial password and unlocks the account.
import { args, run, isMain, openContext } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/reset-password.js <username> [--reset-totp] [--enable]';
  const { values, positionals } = args({ 'reset-totp': { type: 'boolean' }, enable: { type: 'boolean' } }, usage);
  if (positionals.length !== 1) { console.error(usage); process.exit(2); }
  const ctx = await openContext();
  try {
    const users = await import('../src/services/users.js');
    const { audit } = await import('../src/services/audit.js');
    let user = await users.findUser(ctx, positionals[0]);
    if (!user) throw new Error(`No user named "${positionals[0]}"`);
    if (values.enable) user = await users.updateUser(ctx, user, { status: 'active' });
    const password = await users.resetPassword(ctx, user, { resetTotp: values['reset-totp'] });
    await audit(ctx, { username: 'cli' }, 'user.password_reset', { tenantId: user.tenant_id, targetType: 'user', target: user.username, detail: { resetTotp: Boolean(values['reset-totp']) } });
    console.log(`One-time initial password for "${user.username}" (shown only now):\n\n  ${password}\n\nExisting sessions were ended.${user.status === 'active' ? '' : ' The account is disabled; add --enable to turn it on.'}${user.totp_enabled && !values['reset-totp'] ? ' Two-factor sign-in is still required; add --reset-totp to remove it.' : ''}`);
  } finally { await ctx.close(); }
});
