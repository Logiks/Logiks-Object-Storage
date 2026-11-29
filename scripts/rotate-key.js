#!/usr/bin/env node
// Re-wraps data keys under a new master key. Stored objects are not rewritten.
import { args, run, isMain, openContext } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  const usage = `Usage: node scripts/rotate-key.js

Before running it:
  1. Back up (node scripts/backup.js) and keep the old key.
  2. In .env set ENCRYPTION_MASTER_KEY to a new key (node scripts/generate-master-key.js)
     and ENCRYPTION_MASTER_KEY_PREVIOUS to the old one.
  3. Restart the service, so it can read keys under either.
Afterwards remove ENCRYPTION_MASTER_KEY_PREVIOUS and restart again.`;
  args({}, usage);
  const { rotateKeys } = await import('../src/crypto/keyring.js');
  const { audit } = await import('../src/services/audit.js');
  const ctx = await openContext();
  try {
    const result = await rotateKeys(ctx.db, ctx.keyring);
    await audit(ctx, { username: 'cli' }, 'key.master_rotate', { detail: { ...result, kekId: ctx.keyring.current.id } });
    console.log(`Re-wrapped ${result.tenants} tenant key(s) and ${result.system} system key under master key ${ctx.keyring.current.id}.`);
    console.log(ctx.config.previousMasterKey ? 'You can now remove ENCRYPTION_MASTER_KEY_PREVIOUS and restart. Backups made earlier still need the old key.' : 'No previous key is configured.\n\n' + usage);
  } finally { await ctx.close(); }
});
