// The documentation is checked against the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { SETTINGS } from '../src/config.js';
import { testServer, client } from './http.js';
import { createKey } from '../src/services/accesskeys.js';
import { ROOT, cleanEnv } from './project.js';

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('every setting is in configuration.md and .env.example, and nothing else is', () => {
  const names = SETTINGS.map(s => s[0]);
  const example = [...read('.env.example').matchAll(/^#?([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]);
  assert.deepEqual([...example].sort(), [...names].sort());
  const documented = read('docs/configuration.md');
  for (const name of names) assert.ok(documented.includes(`| \`${name}\` |`), name);
});

test('every variable the code reads is a documented setting', () => {
  const source = read('src/config.js');
  const used = new Set([...source.matchAll(/(?:text|flag|int|port|dir)\('([A-Z0-9_]+)'/g), ...source.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)].map(m => m[1]));
  for (const name of used) assert.ok(SETTINGS.some(s => s[0] === name), name);
});

test('openapi.yaml lists exactly the admin routes', () => {
  const routes = new Set();
  const files = ['src/admin/app.js', ...fs.readdirSync(path.join(ROOT, 'src/admin/routes')).map(f => `src/admin/routes/${f}`)];
  for (const file of files) {
    for (const m of read(file).matchAll(/\b(?:router|api|guarded)(?:\.(get|post|put|patch|delete))?\('(\/[^']*)'/g)) routes.add(`${m[1] || 'post'} ${m[2].replace(/:(\w+)/g, '{$1}')}`);
  }
  const documented = new Set();
  let current = null;
  for (const line of read('openapi.yaml').split('\ncomponents:')[0].split('\n')) {
    const found = /^ {2}(\/\S*):$/.exec(line);
    if (found) current = found[1];
    const method = current && /^ {4}(get|post|put|patch|delete):/.exec(line);
    if (method) documented.add(`${method[1]} ${current}`);
  }
  assert.deepEqual([...documented].sort(), [...routes].sort());
});

test('curl.txt runs from start to finish with both kinds of key', async () => {
  const t = await testServer({ MIN_PART_SIZE: '5242880' });
  try {
    const a = await client(t);
    const bearer = await createKey(t.ctx, a.app, { name: 'bearer', auth_type: 'bearer' }, 'test');
    const env = cleanEnv({ LOS_URL: t.url, LOS_CA: t.cert.ca, LOS_KEY: `${bearer.key.id}.${bearer.secret}`, LOS_KEY_ID: a.key.id, LOS_SECRET: a.secret });
    const output = await new Promise((resolve, reject) => execFile('bash', [path.join(ROOT, 'curl.txt')], { env, timeout: 60_000 }, (error, stdout, stderr) => error ? reject(new Error(stderr + stdout)) : resolve(stdout)));
    assert.match(output, /bearer examples done/);
    assert.match(output, /signed examples done/);
    assert.ok(output.split('hello, storage').length > 4);
  } finally { await t.destroy(); }
});

test('documented scripts, clients and files exist', () => {
  const docs = ['README.md', ...fs.readdirSync(path.join(ROOT, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`)];
  for (const file of docs) {
    const text = read(file);
    for (const [, name] of text.matchAll(/\b((?:scripts|(?:docs\/)?clients)\/[\w.-]+\.(?:js|mjs|py|php))/g)) assert.ok(fs.existsSync(path.join(ROOT, name)), `${file}: ${name}`);
    for (const [, link] of text.matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)) assert.ok(fs.existsSync(path.resolve(ROOT, path.dirname(file), link)), `${file}: ${link}`);
  }
});
