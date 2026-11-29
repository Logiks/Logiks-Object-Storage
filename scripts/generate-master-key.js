#!/usr/bin/env node
// Prints a new random master key.
import crypto from 'node:crypto';
import { args, run, isMain } from './lib.js';

if (isMain(import.meta.url)) run(async () => {
  const { values } = args({ raw: { type: 'boolean' } }, 'Usage: node scripts/generate-master-key.js [--raw]');
  const key = crypto.randomBytes(32).toString('base64');
  console.log(values.raw ? key : `ENCRYPTION_MASTER_KEY=${key}`);
  if (!values.raw) console.error('\nAdd this line to .env. Keep a copy somewhere safe and separate from backups:\nwithout it, stored data cannot be recovered.');
});
