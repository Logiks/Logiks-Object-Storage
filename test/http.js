// A running server and an independent implementation of request signing for tests.
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { testContext, fixture } from './helpers.js';
import { startServer } from '../src/app.js';
import { createKey } from '../src/services/accesskeys.js';
import { createDevCertificate } from '../scripts/dev-cert.js';

export async function testServer(overrides = {}, { certNames } = {}) {
  const certDir = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'los-cert-test-'));
  const cert = createDevCertificate(certDir, certNames);
  const t = await testContext({ PORT: '0', CONSOLE_PORT: '0', HTTP_PORT: '0', HOST: '127.0.0.1', TLS_CERT_FILE: cert.cert, TLS_KEY_FILE: cert.key, ...overrides });
  const server = await startServer(t.ctx, { background: false });
  const ca = fs.readFileSync(cert.ca);
  // ports are chosen by the system, so public URLs are filled in afterwards.
  t.ctx.config.publicUrl ||= `https://localhost:${server.ports.api}`;
  if (server.ports.http) t.ctx.config.publicHttpUrl ||= `http://localhost:${server.ports.http}`;
  return {
    ...t, server, cert, ca,
    url: `https://localhost:${server.ports.api}`,
    httpUrl: server.ports.http && `http://localhost:${server.ports.http}`,
    request: (method, target, options) => request({ base: `https://localhost:${server.ports.api}`, ca }, method, target, options),
    async destroy() { await server.stop(); await t.destroy(); fs.rmSync(certDir, { recursive: true, force: true }); }
  };
}

export async function client(t, { name, bucket, app, tenant, authType = 'hmac', ...keyInput } = {}) {
  const f = await fixture(t.ctx, { name, bucket, app, tenant });
  const { key, secret } = await createKey(t.ctx, f.app, { name: 'k', auth_type: authType, ...keyInput }, 'test');
  return { ...f, key, secret };
}

const hex = data => crypto.createHash('sha256').update(data).digest('hex');

export function signedHeaders(base, method, target, { id, secret, headers = {}, body, date = new Date(), contentHash }) {
  const all = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  all.host = new URL(base).host;
  all['x-los-date'] = date.toISOString().replace(/\.\d+Z$/, 'Z');
  all['x-los-content-sha256'] = contentHash || hex(body || '');
  const names = Object.keys(all).sort();
  const text = ['LOS1-HMAC-SHA256', method, target, names.join(';'), ...names.map(n => `${n}:${String(all[n]).trim()}`)].join('\n');
  all.authorization = `LOS1-HMAC-SHA256 Credential=${id}, SignedHeaders=${names.join(';')}, Signature=${crypto.createHmac('sha256', secret).update(text).digest('hex')}`;
  return all;
}

// as: { key, secret } from client(); chooses bearer or HMAC from the key.
export function request({ base, ca }, method, target, { as, headers = {}, body, sign = {}, mutate } = {}) {
  if (body !== undefined && typeof body === 'object' && !Buffer.isBuffer(body)) { body = JSON.stringify(body); headers = { 'content-type': 'application/json', ...headers }; }
  let all = { ...headers };
  if (as) {
    if (as.key.auth_type === 'bearer') all.authorization = `Bearer ${as.key.id}.${as.secret}`;
    else all = signedHeaders(base, method, target, { id: as.key.id, secret: as.secret, headers, body, ...sign });
  }
  if (body !== undefined && all['transfer-encoding'] === undefined) all['content-length'] = Buffer.byteLength(body);
  mutate?.(all);
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const module = url.protocol === 'https:' ? https : http;
    const req = module.request({ host: url.hostname, port: url.port, method, path: target, headers: all, ca, agent: false }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const data = Buffer.concat(parts);
        let json;
        if (String(res.headers['content-type']).startsWith('application/json') && data.length) { try { json = JSON.parse(data); } catch { /* not JSON */ } }
        resolve({ status: res.statusCode, headers: res.headers, data, json, text: data.toString() });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
