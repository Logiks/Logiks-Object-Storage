#!/usr/bin/env node
// Client for Logiks Object Storage using axios (npm install axios).
// For a private certificate authority pass caFile, or set LOS_CA_FILE.
//
//   import { Storage } from './logiks-storage-axios.mjs';
//   const store = new Storage({ url: 'https://storage.example.com', keyId: 'LOS…', secret: '…' });
//   await store.uploadFile('media', 'videos/intro.mp4', 'intro.mp4');
//   await store.downloadFile('media', 'videos/intro.mp4', 'copy.mp4');
//
// Command line (LOS_URL, LOS_KEY_ID and LOS_SECRET, or LOS_KEY for a bearer key;
// LOS_RESPONSE_KEY, LOS_CA_FILE and LOS_PART_SIZE are optional):
//   node logiks-storage-axios.mjs buckets | create-bucket B | delete-bucket B | ls B [prefix]
//   node logiks-storage-axios.mjs put B KEY FILE|- [content-type]
//   node logiks-storage-axios.mjs get B KEY FILE|- [first-last]
//   node logiks-storage-axios.mjs head B KEY | rm B KEY | copy B KEY B2 KEY2 | presign B KEY [get|put] [seconds]
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';

const MIB = 1024 * 1024;
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const encode = text => encodeURIComponent(text).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export class StorageError extends Error {
  constructor(status, code, message) { super(`${message} (${status} ${code})`); this.status = status; this.code = code; }
}

function keyPath(key) {
  // URL parsers remove "." and ".." segments, which would silently address another object.
  if (key.split('/').some(part => part === '.' || part === '..')) throw new StorageError(0, 'UnsupportedKey', 'This client cannot send keys with "." or ".." segments');
  return key.split('/').map(encode).join('/');
}

export class Storage {
  constructor({ url, keyId, secret, bearer, responseKey, partSize = 8 * MIB, caFile }) {
    if (!bearer && !(keyId && secret)) throw new Error('Give keyId and secret, or a bearer token');
    this.url = url.replace(/\/$/, ''); this.keyId = keyId; this.secret = secret; this.bearer = bearer; this.partSize = partSize;
    this.responseKey = responseKey ? Buffer.from(responseKey, 'base64') : null;
    this.http = axios.create({
      httpsAgent: caFile ? new https.Agent({ ca: fs.readFileSync(caFile) }) : undefined,
      maxRedirects: 0, maxBodyLength: Infinity, maxContentLength: Infinity, decompress: false, responseType: 'stream', validateStatus: () => true
    });
  }

  sign(method, url, headers, contentHash) {
    headers['x-los-content-sha256'] = contentHash;
    if (this.bearer) return { ...headers, authorization: `Bearer ${this.bearer}` };
    const signed = { ...headers, host: url.host, 'x-los-date': new Date().toISOString().replace(/\.\d+Z$/, 'Z') };
    const names = Object.keys(signed).sort();
    const text = ['LOS1-HMAC-SHA256', method, url.pathname + url.search, names.join(';'), ...names.map(n => `${n}:${String(signed[n]).trim()}`)].join('\n');
    const signature = crypto.createHmac('sha256', this.secret).update(text).digest('hex');
    delete signed.host; // axios sets it itself
    return { ...signed, authorization: `LOS1-HMAC-SHA256 Credential=${this.keyId}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
  }

  // Returns { status, headers, body } of a successful request; body is a stream.
  async request(method, target, { query = {}, headers = {}, body } = {}) {
    const search = Object.entries(query).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encode(String(v))}`).join('&');
    const url = new URL(this.url + target + (search ? `?${search}` : ''));
    const all = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const writes = method === 'PUT' || method === 'POST';
    if (writes && !all['x-los-copy-source']) all['content-type'] ??= 'application/octet-stream';
    const signed = this.sign(method, url, all, sha256(body ?? ''));
    // Stop axios adding a content type of its own, which would not be signed.
    if (!all['content-type']) signed['content-type'] = false;
    const response = await this.http.request({ method, url: url.href, headers: signed, data: writes ? body ?? Buffer.alloc(0) : undefined });
    if (response.status >= 300 && response.status !== 304) {
      let error = {};
      try { error = JSON.parse(await text(response.data)); } catch { /* not JSON */ }
      throw new StorageError(response.status, error.code || 'Error', error.error || response.statusText);
    }
    return { status: response.status, headers: Object.fromEntries(Object.entries(response.headers)), body: response.data };
  }
  async json(method, target, options = {}) {
    if (options.data !== undefined) options = { ...options, body: Buffer.from(JSON.stringify(options.data)), headers: { ...options.headers, 'content-type': 'application/json' } };
    const response = await this.request(method, target, options);
    const content = await text(response.body);
    return content ? JSON.parse(content) : null;
  }

  object(bucket, key) { return `/api/v1/objects/${encode(bucket)}/${keyPath(key)}`; }
  async listBuckets() { return (await this.json('GET', '/api/v1/buckets')).buckets; }
  createBucket(bucket) { return this.json('PUT', `/api/v1/buckets/${encode(bucket)}`); }
  deleteBucket(bucket) { return this.json('DELETE', `/api/v1/buckets/${encode(bucket)}`); }
  list(bucket, { prefix, delimiter, limit, cursor, startAfter } = {}) { return this.json('GET', `/api/v1/objects/${encode(bucket)}`, { query: { prefix, delimiter, limit, cursor, startAfter } }); }
  async *listAll(bucket, prefix) {
    let cursor;
    do {
      const page = await this.list(bucket, { prefix, limit: 1000, cursor });
      yield* page.objects;
      cursor = page.nextCursor;
    } while (cursor);
  }

  uploadHeaders({ contentType, metadata = {}, ifNoneMatch, ifMatch } = {}) {
    const headers = Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`x-los-meta-${k}`, v]));
    if (contentType) headers['content-type'] = contentType;
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    if (ifMatch) headers['if-match'] = ifMatch;
    return headers;
  }
  // Uploads a Buffer in one request.
  put(bucket, key, data, options) { return this.json('PUT', this.object(bucket, key), { headers: this.uploadHeaders(options), body: Buffer.from(data) }); }

  // Uploads a file path or an async iterable of Buffers, using multipart when it is large.
  async uploadFile(bucket, key, source, options) {
    const chunks = typeof source === 'string' ? fs.createReadStream(source, { highWaterMark: MIB }) : source;
    const size = this.partSize;
    let uploadId = null;
    const parts = [];
    const send = async data => {
      uploadId ??= (await this.json('POST', `/api/v1/multipart/${encode(bucket)}/${keyPath(key)}`, { headers: this.uploadHeaders(options) })).uploadId;
      const part = await this.uploadPart(uploadId, parts.length + 1, data);
      parts.push({ partNumber: part.partNumber, etag: part.etag });
    };
    try {
      let held = [], length = 0;
      for await (const chunk of chunks) {
        held.push(chunk); length += chunk.length;
        while (length > size) {
          const all = Buffer.concat(held);
          await send(all.subarray(0, size));
          held = [all.subarray(size)]; length = held[0].length;
        }
      }
      const rest = Buffer.concat(held);
      if (!uploadId) return await this.put(bucket, key, rest, options);
      await send(rest);
      return await this.completeUpload(uploadId, parts);
    } catch (e) {
      if (uploadId) await this.abortUpload(uploadId).catch(() => {});
      throw e;
    }
  }
  uploadPart(uploadId, number, data) { return this.json('PUT', `/api/v1/multipart/${uploadId}/${number}`, { body: data }); }
  completeUpload(uploadId, parts) { return this.json('POST', `/api/v1/multipart/${uploadId}/complete`, { data: { parts } }); }
  abortUpload(uploadId) { return this.json('DELETE', `/api/v1/multipart/${uploadId}`); }

  async head(bucket, key) {
    const response = await this.request('HEAD', this.object(bucket, key));
    response.body.resume();
    return response.headers;
  }

  // Yields the object, or the inclusive range [first, last]. With a response key the
  // body is decrypted and anything unencrypted is refused. A failure throws, so treat
  // data as complete only once the iteration ends normally.
  async *read(bucket, key, range) {
    const headers = {};
    if (range) headers.range = `bytes=${range[0]}-${range[1]}`;
    if (this.responseKey) headers['x-los-response-encryption'] = 'v1';
    const response = await this.request('GET', this.object(bucket, key), { headers });
    if (range && response.status !== 206) throw new StorageError(response.status, 'RangeIgnored', 'The server did not return the requested range');
    const received = response.headers;
    if (this.responseKey) return yield* decryptResponse(this.responseKey, bucket, key, received, response.body, range?.[0]);
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) { hash.update(chunk); size += chunk.length; yield Buffer.from(chunk); }
    if (size !== Number(received['content-length'] ?? size)) throw new StorageError(0, 'IncompleteBody', 'The download was cut short');
    if (!range && received['x-los-sha256'] && received['x-los-sha256'] !== hash.digest('hex')) throw new StorageError(0, 'ChecksumMismatch', 'The downloaded data does not match its checksum');
  }
  async get(bucket, key, range) {
    const out = [];
    for await (const chunk of this.read(bucket, key, range)) out.push(chunk);
    return Buffer.concat(out);
  }
  // The file appears only once the whole download has been verified.
  async downloadFile(bucket, key, file, range) { await writeAtomically(file, this.read(bucket, key, range)); }

  delete(bucket, key) { return this.json('DELETE', this.object(bucket, key)); }
  deleteMany(bucket, keys) { return this.json('POST', `/api/v1/delete/${encode(bucket)}`, { data: { keys } }); }
  copy(sourceBucket, sourceKey, bucket, key) { return this.json('PUT', this.object(bucket, key), { headers: { 'x-los-copy-source': `${encode(sourceBucket)}/${keyPath(sourceKey)}` }, body: Buffer.alloc(0) }); }
  presign(bucket, key, { method = 'GET', ttl = 3600 } = {}) { return this.json('GET', `/api/v1/url/${encode(bucket)}/${keyPath(key)}`, { query: { method: method.toUpperCase(), ttl } }); }
}

async function text(stream) {
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

// Decrypts an encrypted response body. first is the start of the requested range.
export async function* decryptResponse(responseKey, bucket, key, headers, body, first) {
  const fail = message => { throw new StorageError(0, 'DecryptionFailed', message); };
  if (headers['x-los-response-encryption'] !== 'v1') fail('The response is not encrypted, but a response key is configured');
  const [start, length, total] = ['range-start', 'plaintext-length', 'total-length'].map(n => Number(headers[`x-los-${n}`]));
  if (first === undefined ? start !== 0 || length !== total : start !== first) fail('The response is not the part of the object that was asked for');
  const SEALED = 65536 + 16;
  let held = [], size = 0, derived = null, index = 0, written = 0;
  const take = n => { const all = Buffer.concat(held); held = [all.subarray(n)]; size = held[0].length; return all.subarray(0, n); };
  const open = (chunk, final) => {
    const iv = Buffer.alloc(12); iv.writeUIntBE(index++, 6, 6);
    const decipher = crypto.createDecipheriv('aes-256-gcm', derived, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from([final ? 1 : 0]));
    try {
      decipher.setAuthTag(chunk.subarray(chunk.length - 16));
      const plain = Buffer.concat([decipher.update(chunk.subarray(0, chunk.length - 16)), decipher.final()]);
      written += plain.length;
      return plain;
    } catch { return fail('The data is damaged, truncated or altered, or the response key is wrong'); }
  };
  for await (const piece of body) {
    held.push(Buffer.from(piece)); size += piece.length;
    if (!derived && size >= 24) {
      const prefix = take(24);
      if (prefix.subarray(0, 8).toString() !== 'LOSRSP01') fail('Not an encrypted response');
      const info = `los-response-v1\n${bucket}\n${key}\n${headers.etag}\n${start}\n${length}\n${total}`;
      derived = Buffer.from(crypto.hkdfSync('sha256', responseKey, prefix.subarray(8), info, 32));
    }
    // The last chunk is recognised only at the end, so one is always held back.
    while (derived && size > SEALED) yield open(take(SEALED), false);
  }
  if (!derived || size < 16) fail('The response is truncated');
  yield open(take(size), true);
  if (written !== length) fail('The decrypted length is wrong');
}

async function writeAtomically(file, chunks) {
  const temporary = path.join(path.dirname(path.resolve(file)), `.${crypto.randomUUID()}.part`);
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    for await (const chunk of chunks) await handle.write(chunk);
    await handle.close();
    await fs.promises.rename(temporary, file);
  } catch (e) {
    await handle.close().catch(() => {});
    await fs.promises.rm(temporary, { force: true });
    throw e;
  }
}

async function main([command, ...args]) {
  const env = process.env;
  const store = new Storage({ url: env.LOS_URL || 'https://localhost:8080', keyId: env.LOS_KEY_ID, secret: env.LOS_SECRET, bearer: env.LOS_KEY, responseKey: env.LOS_RESPONSE_KEY, partSize: Number(env.LOS_PART_SIZE) || undefined, caFile: env.LOS_CA_FILE });
  const show = value => console.log(JSON.stringify(value));
  const range = text => text?.split('-').map(Number);
  const commands = {
    buckets: async () => show(await store.listBuckets()),
    'create-bucket': async () => show(await store.createBucket(args[0])),
    'delete-bucket': () => store.deleteBucket(args[0]),
    ls: async () => { const all = []; for await (const o of store.listAll(args[0], args[1])) all.push(o); show(all); },
    put: async () => show(await store.uploadFile(args[0], args[1], args[2] === '-' ? process.stdin : args[2], { contentType: args[3] })),
    get: async () => {
      if (args[2] !== '-') return store.downloadFile(args[0], args[1], args[2], range(args[3]));
      for await (const chunk of store.read(args[0], args[1], range(args[3]))) process.stdout.write(chunk);
    },
    head: async () => show(await store.head(args[0], args[1])),
    rm: () => store.delete(args[0], args[1]),
    copy: async () => show(await store.copy(...args)),
    presign: async () => show(await store.presign(args[0], args[1], { method: args[2], ttl: args[3] }))
  };
  if (!Object.hasOwn(commands, command)) { console.error('Commands: buckets, create-bucket, delete-bucket, ls, put, get, head, rm, copy, presign'); process.exit(2); }
  await commands[command]();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(`Error: ${e.cause?.message || e.message}`); process.exit(1); });
}
