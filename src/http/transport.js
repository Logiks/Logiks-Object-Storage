// Listeners and transport security. The main API and the console are only served
// over TLS: either terminated here (TLS_CERT_FILE) or by a trusted proxy that sets
// X-Forwarded-Proto. The optional plain-HTTP port serves the API only.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const normalizeIp = ip => (ip || '').replace(/^::ffff:(?=\d+\.)/, '');

const isTrusted = (config, ip) => net.isIP(ip) !== 0 && config.trustedProxies.check(ip, `ipv${net.isIP(ip)}`);

// plain: true for the listener that deliberately serves unencrypted HTTP.
export function describeRequest(config, req, { plain = false } = {}) {
  const peer = normalizeIp(req.socket.remoteAddress);
  const trusted = !config.tls && isTrusted(config, peer);
  let ip = peer;
  if (trusted && req.headers['x-forwarded-for']) {
    // Walk back through the chain; the first address that is not a proxy is the client.
    for (const hop of String(req.headers['x-forwarded-for']).split(',').map(s => normalizeIp(s.trim())).reverse()) {
      if (!net.isIP(hop)) break;
      ip = hop;
      if (!isTrusted(config, hop)) break;
    }
  }
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',').pop().trim().toLowerCase();
  const secure = Boolean(req.socket.encrypted) || (!plain && trusted && forwarded === 'https');
  return { ip, secure };
}

export function createServer(config, handler, { plain = false } = {}) {
  const native = config.tls && !plain;
  const server = native
    ? https.createServer({ cert: fs.readFileSync(config.tls.certFile), key: fs.readFileSync(config.tls.keyFile), minVersion: 'TLSv1.2' })
    : http.createServer();
  const dispatch = (req, res) => {
    req.transport = describeRequest(config, req, { plain });
    if (req.transport.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    handler(req, res);
  };
  server.on('request', dispatch);
  // "100 Continue" is sent only once a request has been authorised.
  server.on('checkContinue', (req, res) => { req.awaitingContinue = true; dispatch(req, res); });
  // Large transfers may take hours, so only idle connections are timed out.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.timeout = config.idleTimeout * 1000;
  return server;
}

export const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => { server.removeListener('error', reject); resolve(server.address().port); });
});

export const close = (server, graceMs = 5000) => new Promise(resolve => {
  const timer = setTimeout(() => server.closeAllConnections(), graceMs);
  server.close(() => { clearTimeout(timer); resolve(); });
  server.closeIdleConnections();
});
