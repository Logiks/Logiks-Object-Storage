#!/usr/bin/env node
// Creates a superadmin and prints a one-time initial password.
import { args, run, isMain, openContext } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/create-superadmin.js <username> [--name "Display name"]';
  const { values, positionals } = args({ name: { type: 'string' } }, usage);
  if (positionals.length !== 1) { console.error(usage); process.exit(2); }
  const ctx = await openContext();
  try {
    const { createUser } = await import('../src/services/users.js');
    const { audit } = await import('../src/services/audit.js');
    const { user, password } = await createUser(ctx, { username: positionals[0], role: 'superadmin', display_name: values.name });
    await audit(ctx, { username: 'cli' }, 'user.create', { targetType: 'user', target: user.username, detail: { role: 'superadmin' } });
    console.log(`Superadmin "${user.username}" created.\n\nOne-time initial password (shown only now):\n\n  ${password}\n\nIt works once, within ${ctx.config.initialPasswordHours} hours, and must be changed at first sign-in.`);
  } finally { await ctx.close(); }
});
