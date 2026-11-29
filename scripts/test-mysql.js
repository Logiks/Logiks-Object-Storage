#!/usr/bin/env node
// Runs the test suite against a throwaway MySQL container. Needs Docker.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';

const image = process.env.MYSQL_IMAGE || 'mysql:8.4';
const name = 'los-test-mysql-' + crypto.randomBytes(4).toString('hex');
const password = crypto.randomBytes(16).toString('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

docker('run', '-d', '--rm', '--name', name, '-e', `MYSQL_ROOT_PASSWORD=${password}`, '-p', '127.0.0.1::3306', image, '--max-connections=500');
let status = 1;
try {
  const port = docker('port', name, '3306/tcp').split('\n')[0].split(':').pop();
  for (let attempt = 0; ; attempt++) {
    try { const c = await mysql.createConnection({ host: '127.0.0.1', port: Number(port), user: 'root', password }); await c.query('SELECT 1'); await c.end(); break; }
    catch (e) { if (attempt > 120) throw e; await new Promise(r => setTimeout(r, 1000)); }
  }
  console.log(`MySQL ${image} ready on port ${port}`);
  const files = process.argv.length > 2 ? process.argv.slice(2) : ['test/*.test.js'];
  status = spawnSync(process.execPath, ['--test', '--test-concurrency=2', ...files], { stdio: 'inherit', env: { ...process.env, TEST_MYSQL: `127.0.0.1:${port}:root:${password}` } }).status;
} finally {
  docker('rm', '-f', name);
}
process.exit(status);
