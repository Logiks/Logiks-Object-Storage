#!/usr/bin/env node
// Checks configuration, database, keys and stored data.
import http from 'node:http';
import https from 'node:https';
import { args, run, isMain, openContext } from './lib.js';

// Starts the server on temporary ports and asks each for its health.
async function bootTest(ctx) {
  const { startServer } = await import('../src/app.js');
  Object.assign(ctx.config, { port: 0, consolePort: 0, httpPort: 0, host: '127.0.0.1', consoleHost: '127.0.0.1' });
  const server = await startServer(ctx, { background: false });
  try {
    for (const port of Object.entries(server.ports)) {
      const [name, number] = port;
      const module = ctx.config.tls && name !== 'http' ? https : http;
      await new Promise((resolve, reject) => {
        module.get({ host: '127.0.0.1', port: number, path: '/api/v1/health', rejectUnauthorized: false, timeout: 10_000, agent: false },
          res => { res.resume(); res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error(`${name} listener answered ${res.statusCode}`))); }).on('error', reject);
      });
    }
  } finally { await server.stop(); }
}

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/check.js [--deep] [--verify]\n  --deep    decrypt and verify every object\n  --verify  check configuration and keys and start the server on temporary ports,\n            without examining stored objects (used after an update)';
  const { values } = args({ deep: { type: 'boolean' }, verify: { type: 'boolean' } }, usage);
  const { checkInstallation } = await import('../src/services/check.js');
  const ctx = await openContext({ migrations: false });
  let result;
  try {
    result = await checkInstallation(ctx, { deep: values.deep, objects: !values.verify || values.deep });
    if (values.verify && !result.errors.length) { await bootTest(ctx); result.notes.push('The server starts and answers health requests'); }
  } finally { await ctx.close(); }
  for (const [label, list] of [['ok     ', result.notes], ['warning', result.warnings], ['ERROR  ', result.errors]]) for (const line of list) console.log(`${label} ${line}`);
  console.log(result.errors.length ? `\n${result.errors.length} error(s).` : '\nNo errors.');
  if (result.errors.length) { console.error(result.errors.join('\n')); process.exit(1); }
  process.exit(0);
});
