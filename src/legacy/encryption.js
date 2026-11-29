// Reads files encrypted by releases before 0.2, for scripts/import-legacy.js.
// Layout: "LOSENC01" | IV | wrapped file key | tag | chunks of 64 KiB + tag.
import crypto from 'node:crypto';

const MAGIC = Buffer.from('LOSENC01');
const IV = 12, TAG = 16, CHUNK = 64 * 1024, SEALED = CHUNK + TAG;
const HEADER = MAGIC.length + IV + 32 + TAG;

function unseal(key, iv, aad, sealed) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
  try { return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]); }
  catch { throw new Error('Decryption failed: wrong master key, or the file is damaged'); }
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

// name is the logical name the old release bound the file to: "object:<bucket>/<path>".
export async function* readLegacyEncrypted(handle, masterKey, name) {
  const body = (await handle.stat()).size - HEADER;
  const count = Math.ceil(body / SEALED), last = body - (count - 1) * SEALED;
  if (body < TAG || last < TAG) throw new Error('Encrypted file is truncated');
  const header = await readExactly(handle, 0, HEADER);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not an encrypted file');
  const key = unseal(masterKey, header.subarray(MAGIC.length, MAGIC.length + IV), Buffer.concat([MAGIC, Buffer.from(name)]), header.subarray(MAGIC.length + IV));
  for (let index = 0; index < count; index++) {
    const final = index === count - 1;
    const iv = Buffer.alloc(IV); iv.writeUIntBE(index, IV - 6, 6);
    yield unseal(key, iv, Buffer.from([final ? 1 : 0]), await readExactly(handle, HEADER + index * SEALED, final ? last : SEALED));
  }
}
