// Blob format: MAGIC | chunk 0 | chunk 1 | ...
// Each chunk is up to CHUNK bytes of plaintext sealed with AES-256-GCM, followed by its tag.
// A blob's key is derived from the object's data key and the random blob id, so a
// (key, IV) pair is never used twice; the IV is the chunk number. The authenticated
// data binds each chunk to tenant, bucket, object key, version, part, position and
// whether it is the last one, which detects moved, reordered and truncated data.
import crypto from 'node:crypto';
import { context, derive } from './keyring.js';

export const MAGIC = Buffer.from('LOSOBJ02');
export const CHUNK = 64 * 1024;
export const TAG = 16;
const SEALED = CHUNK + TAG;

export const chunkCount = size => Math.max(1, Math.ceil(size / CHUNK));
export const sealedSize = size => MAGIC.length + size + chunkCount(size) * TAG;

function parameters(dataKey, blobId, binding) {
  return { key: derive(dataKey, blobId, 'blob/v1'), aad: (index, final) => context('chunk', ...binding, index, final) };
}
function iv(index) { const value = Buffer.alloc(12); value.writeUIntBE(index, 6, 6); return value; }

// binding: [tenantId, bucketId, objectKey, versionId, partNumber]
export async function* encryptBlob(source, dataKey, blobId, binding) {
  const { key, aad } = parameters(dataKey, blobId, binding);
  const seal = (index, final, data) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv(index), { authTagLength: TAG });
    cipher.setAAD(aad(index, final));
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  yield MAGIC;
  const buffer = Buffer.alloc(CHUNK);
  let filled = 0, index = 0;
  for await (const data of source) {
    for (let offset = 0; offset < data.length;) {
      // A full buffer is written only once more data arrives, so the last chunk is known.
      if (filled === CHUNK) { yield seal(index++, false, buffer); filled = 0; }
      const copied = data.copy(buffer, filled, offset);
      filled += copied; offset += copied;
    }
  }
  yield seal(index, true, buffer.subarray(0, filled));
}

async function readExactly(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (!bytesRead) throw new Error('Encrypted blob is truncated');
    done += bytesRead;
  }
  return buffer;
}

// Reads the inclusive plaintext range [start, end] of a blob whose authenticated size is known.
export async function* decryptBlob(handle, dataKey, blobId, binding, size, start = 0, end = size - 1) {
  if ((await handle.stat()).size !== sealedSize(size)) throw new Error('Encrypted blob has the wrong length: truncated or altered');
  if (!(await readExactly(handle, 0, MAGIC.length)).equals(MAGIC)) throw new Error('Not an encrypted blob');
  const { key, aad } = parameters(dataKey, blobId, binding);
  const count = chunkCount(size);
  const first = Math.floor(start / CHUNK), last = size ? Math.floor(end / CHUNK) : 0;
  for (let index = first; index <= last; index++) {
    const final = index === count - 1;
    const length = final ? size - index * CHUNK : CHUNK;
    const sealed = await readExactly(handle, MAGIC.length + index * SEALED, length + TAG);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv(index), { authTagLength: TAG });
    decipher.setAAD(aad(index, final));
    decipher.setAuthTag(sealed.subarray(length));
    let plain;
    try { plain = Buffer.concat([decipher.update(sealed.subarray(0, length)), decipher.final()]); }
    catch { throw new Error('Decryption failed: the blob is damaged or has been altered'); }
    const base = index * CHUNK;
    if (size) yield plain.subarray(Math.max(start - base, 0), end - base + 1);
  }
}
