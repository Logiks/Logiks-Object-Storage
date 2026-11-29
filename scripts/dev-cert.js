#!/usr/bin/env node
// Creates a private certificate authority and a server certificate for development.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { args, run, isMain } from './lib.js';

export function createDevCertificate(out, names = [], days = 825) {
  if (!names.length) names = ['localhost', '127.0.0.1', '::1'];
  for (const name of names) {
    if (!net.isIP(name) && !/^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(name)) throw new Error(`"${name}" is not a DNS name or IP address`);
  }
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'los-cert-'));
  const openssl = (...a) => execFileSync('openssl', a, { cwd: work, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const san = names.map(n => `${net.isIP(n) ? 'IP' : 'DNS'}:${n}`).join(',');
    fs.writeFileSync(path.join(work, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
    fs.writeFileSync(path.join(work, 'server.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\nsubjectAltName=${san}\n`);
    for (const name of ['ca', 'server']) openssl('ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', `${name}-key.pem`);
    openssl('req', '-new', '-key', 'ca-key.pem', '-subj', '/CN=Logiks Object Storage development CA', '-out', 'ca.csr');
    openssl('x509', '-req', '-sha256', '-in', 'ca.csr', '-signkey', 'ca-key.pem', '-days', String(days), '-extfile', 'ca.ext', '-out', 'ca.pem');
    openssl('req', '-new', '-key', 'server-key.pem', '-subj', '/CN=Logiks Object Storage development server', '-out', 'server.csr');
    openssl('x509', '-req', '-sha256', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-set_serial', String(Date.now()), '-days', String(days), '-extfile', 'server.ext', '-out', 'server.pem');
    const files = {};
    // The CA key is discarded: this authority cannot issue anything else.
    for (const name of ['ca.pem', 'server.pem', 'server-key.pem']) {
      files[name] = path.join(out, name);
      fs.writeFileSync(files[name], fs.readFileSync(path.join(work, name)), { mode: 0o600 });
    }
    return { ca: files['ca.pem'], cert: files['server.pem'], key: files['server-key.pem'], names };
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('The openssl command is required');
    throw new Error(e.stderr ? e.stderr.toString() : e.message);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (isMain(import.meta.url)) run(async () => {
  const usage = 'Usage: node scripts/dev-cert.js [--out certs] [--days 825] [name-or-IP ...]\nDefault names: localhost 127.0.0.1 ::1';
  const { values, positionals } = args({ out: { type: 'string', default: 'certs' }, days: { type: 'string', default: '825' } }, usage);
  const result = createDevCertificate(path.resolve(values.out), positionals, Number(values.days));
  console.log(`Certificate for ${result.names.join(', ')}\n\nTLS_CERT_FILE=${result.cert}\nTLS_KEY_FILE=${result.key}\n\nClients must trust ${result.ca} (for example: curl --cacert ${result.ca}).\nFor development only.`);
});
