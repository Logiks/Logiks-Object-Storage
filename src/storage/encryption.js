// Optional encryption at rest (AES-256-GCM).
//
// File layout: MAGIC | wrap IV | wrapped data key | wrap tag | chunk 0 | chunk 1 | ...
// Every file has a random data key, wrapped by the master key and bound to the file's
// logical name, so one encrypted file cannot be substituted for another.
// Each chunk is CHUNK bytes of plaintext (the last may be shorter) followed by its tag.
// The chunk IV is the chunk number, and the final chunk is marked in the authenticated
// data, so reordered or truncated files fail to decrypt.
import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const MAGIC = Buffer.from('LOSENC01');
const KEY = 32, IV = 12, TAG = 16;
const HEADER = MAGIC.length + IV + KEY + TAG;
const CHUNK = 64 * 1024;
const SEALED = CHUNK + TAG;

export function loadEncryption(env = process.env) {
  const flag = (env.ENCRYPTION_ENABLED || 'false').toLowerCase();
  if (flag !== 'true' && flag !== 'false') throw new Error('ENCRYPTION_ENABLED must be "true" or "false"');
  const enabled = flag === 'true';
  const text = (env.ENCRYPTION_MASTER_KEY || '').trim();
  let masterKey = null;
  if (/^[0-9a-f]{64}$/i.test(text)) masterKey = Buffer.from(text, 'hex');
  else if (/^[A-Za-z0-9+/]{43}=$/.test(text)) masterKey = Buffer.from(text, 'base64');
  else if (text) throw new Error('ENCRYPTION_MASTER_KEY must be 32 bytes, as base64 or 64 hex characters');
  if (enabled && !masterKey) throw new Error('ENCRYPTION_ENABLED=true requires ENCRYPTION_MASTER_KEY');
  return { enabled, masterKey };
}

function chunkIv(index) { const iv = Buffer.alloc(IV); iv.writeUIntBE(index, IV - 6, 6); return iv; }

function seal(key, iv, aad, data) {
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG });
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key, iv, aad, sealed) {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
  try { return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]); }
  catch { throw new Error('Decryption failed: wrong master key, or the file is damaged or has been altered'); }
}

const chunkAad = final => Buffer.from([final ? 1 : 0]);
const wrapAad = name => Buffer.concat([MAGIC, Buffer.from(name)]);

export async function* encrypt(source, masterKey, name) {
  const key = crypto.randomBytes(KEY), iv = crypto.randomBytes(IV);
  yield Buffer.concat([MAGIC, iv, seal(masterKey, iv, wrapAad(name), key)]);
  const buffer = Buffer.alloc(CHUNK);
  let filled = 0, index = 0;
  for await (const data of source) {
    let offset = 0;
    while (offset < data.length) {
      // A full buffer is only written once more data arrives, so the last chunk is known.
      if (filled === CHUNK) { yield seal(key, chunkIv(index++), chunkAad(false), buffer); filled = 0; }
      const copied = data.copy(buffer, filled, offset);
      filled += copied; offset += copied;
    }
  }
  yield seal(key, chunkIv(index), chunkAad(true), buffer.subarray(0, filled));
}

async function readExactly(handle, position, length) {
  const buffer = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (!bytesRead) throw new Error('Encrypted file is truncated');
    done += bytesRead;
  }
  return buffer;
}

// Returns the plaintext size and a generator over an inclusive plaintext byte range.
export async function openEncrypted(handle, masterKey, name) {
  const body = (await handle.stat()).size - HEADER;
  const count = Math.ceil(body / SEALED);
  const lastLength = body - (count - 1) * SEALED;
  if (body < TAG || lastLength < TAG) throw new Error('Encrypted file is truncated');
  const header = await readExactly(handle, 0, HEADER);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not an encrypted file');
  const iv = header.subarray(MAGIC.length, MAGIC.length + IV);
  const key = unseal(masterKey, iv, wrapAad(name), header.subarray(MAGIC.length + IV));
  const chunk = async index => {
    const final = index === count - 1;
    const sealed = await readExactly(handle, HEADER + index * SEALED, final ? lastLength : SEALED);
    return unseal(key, chunkIv(index), chunkAad(final), sealed);
  };
  // Authenticating the final chunk up front proves the size before anything is sent.
  await chunk(count - 1);
  const size = body - count * TAG;
  async function* range(start = 0, end = size - 1) {
    if (end < start) return;
    for (let index = Math.floor(start / CHUNK); index <= Math.floor(end / CHUNK); index++) {
      const base = index * CHUNK;
      yield (await chunk(index)).subarray(Math.max(start - base, 0), end - base + 1);
    }
  }
  return { size, range };
}
