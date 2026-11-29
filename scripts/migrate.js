#!/usr/bin/env node
// Brings the database schema up to date.
import { args, run, isMain, openContext } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  args({}, 'Usage: node scripts/migrate.js');
  const { migrate, schemaVersion } = await import('../src/db/schema.js');
  const ctx = await openContext({ migrations: false });
  try {
    const applied = await migrate(ctx.db);
    console.log(applied.length ? `Applied migration(s) ${applied.join(', ')}.` : 'The database is already up to date.');
    console.log(`Schema version: ${await schemaVersion(ctx.db)}`);
  } finally { await ctx.close(); }
});
