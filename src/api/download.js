// Sends an object: conditional requests, ranges and optional response encryption.
// Used by the object API and by console downloads.
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { preconditionFailed } from '../errors.js';
import { parseJson } from '../util.js';

const etagMatches = (header, etag) => header.split(',').map(s => s.trim().replace(/^W\//, '')).some(tag => tag === '*' || tag === etag);
const seconds = value => Math.floor(Date.parse(value) / 1000);

// Returns 304 or 200, or throws 412, following RFC 9110 precedence.
export function evaluateReadConditions(headers, row) {
  const modified = seconds(row.updated_at);
  if (headers['if-match'] !== undefined) { if (!etagMatches(headers['if-match'], row.etag)) throw preconditionFailed(); }
  else if (seconds(headers['if-unmodified-since']) < modified) throw preconditionFailed();
  if (headers['if-none-match'] !== undefined) return etagMatches(headers['if-none-match'], row.etag) ? 304 : 200;
  return seconds(headers['if-modified-since']) >= modified ? 304 : 200;
}

// Returns null to send everything, false if unsatisfiable, or [start, end].
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (!match[1] && !match[2])) return null;
  const [, first, last] = match;
  if (!first) {
    const length = Math.min(Number(last), size);
    return length ? [size - length, size - 1] : false;
  }
  const start = Number(first), end = last ? Number(last) : size - 1;
  if (last && end < start) return null;
  return start < size ? [start, Math.min(end, size - 1)] : false;
}

export function objectHeaders(res, row, filename, { metadata = true } = {}) {
  // setHeader, unlike res.set, leaves the stored Content-Type exactly as it was.
  const set = headers => { for (const [name, value] of Object.entries(headers)) res.setHeader(name, value); };
  set({
    'Accept-Ranges': 'bytes', 'Content-Type': row.content_type, ETag: row.etag, 'Last-Modified': new Date(row.updated_at).toUTCString(),
    'Content-Disposition': `${filename.disposition}; filename*=UTF-8''${encodeURIComponent(filename.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
    // Stored content must never run as script, whatever its type claims.
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=0, must-revalidate'
  });
  if (row.sha256) res.setHeader('x-los-sha256', row.sha256);
  if (metadata) for (const [name, value] of Object.entries(parseJson(row.metadata, {}))) res.setHeader(`x-los-meta-${name}`, value);
}

// handle comes from objects.open(). encrypt, if given, is { wrap(source, details), length(n) }.
// Returns the number of body bytes sent.
export async function sendObject(req, res, handle, { disposition = 'inline', encrypt, metadata } = {}) {
  const { row } = handle, size = Number(row.size);
  const name = row.key.split('/').filter(Boolean).pop() || 'download';
  const status = evaluateReadConditions(req.headers, row);
  objectHeaders(res, row, { disposition, name }, { metadata });
  if (status === 304) { res.status(304).end(); return 0; }
  const ifRange = req.headers['if-range'];
  const rangeApplies = req.method === 'GET' && (ifRange === undefined || ifRange === row.etag || seconds(ifRange) >= seconds(row.updated_at));
  const range = rangeApplies ? parseRange(req.headers.range, size) : null;
  if (range === false) { res.status(416).set('Content-Range', `bytes */${size}`).json({ error: 'The requested range cannot be satisfied', code: 'InvalidRange' }); return 0; }
  const [start, end] = range || [0, size - 1];
  const length = end - start + 1;
  if (range) res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`);
  if (req.method === 'HEAD') { res.set('Content-Length', String(size)).end(); return 0; }

  let source = handle.read(start, end), sent = length;
  if (encrypt) {
    sent = encrypt.length(length);
    res.set({
      'Content-Type': 'application/vnd.logiks.encrypted', 'x-los-response-encryption': 'v1', 'x-los-content-type': row.content_type,
      'x-los-plaintext-length': String(length), 'x-los-range-start': String(start), 'x-los-total-length': String(size)
    });
    res.removeHeader('x-los-sha256');
    source = encrypt.wrap(source, { etag: row.etag, start, length, total: size });
  }
  // Decrypt the first chunk before committing to a status, so damage is reported as an error.
  const iterator = source[Symbol.asyncIterator]();
  const first = await iterator.next();
  res.set('Content-Length', String(sent));
  const all = (async function* () {
    for (let next = first; !next.done; next = await iterator.next()) yield next.value;
  })();
  try { await pipeline(Readable.from(all, { objectMode: false }), res); }
  finally { await iterator.return?.(); }
  return sent;
}
