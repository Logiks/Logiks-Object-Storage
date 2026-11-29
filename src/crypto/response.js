// "Encrypt responses": object bodies are encrypted with the application's response key.
//
//   body  = "LOSRSP01" | salt(16) | chunk 0 | chunk 1 | ...
//   chunk = AES-256-GCM(up to 65536 plaintext bytes) | tag(16), IV = 12-byte big-endian counter
//   AAD   = one byte: 1 for the last chunk, otherwise 0
//   key   = HKDF-SHA256(response key, salt, info)
//   info  = "los-response-v1\n<bucket>\n<key>\n<etag>\n<range start>\n<plaintext length>\n<object size>"
//
// Binding the object, version, range and sizes into the key means a response cannot be
// truncated, swapped for another, or a partial one passed off as the whole object.
// The client libraries implement decryption.
import crypto from 'node:crypto';

export const RESPONSE_MAGIC = Buffer.from('LOSRSP01');
export const RESPONSE_CHUNK = 64 * 1024;
const SALT = 16, TAG = 16;

export const responseInfo = ({ bucket, key, etag, start, length, total }) => `los-response-v1\n${bucket}\n${key}\n${etag}\n${start}\n${length}\n${total}`;
export const encryptedLength = length => RESPONSE_MAGIC.length + SALT + length + Math.max(1, Math.ceil(length / RESPONSE_CHUNK)) * TAG;

function iv(index) { const value = Buffer.alloc(12); value.writeUIntBE(index, 6, 6); return value; }

export async function* encryptResponse(source, responseKey, details) {
  const salt = crypto.randomBytes(SALT);
  const key = Buffer.from(crypto.hkdfSync('sha256', responseKey, salt, responseInfo(details), 32));
  const seal = (index, final, data) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv(index), { authTagLength: TAG });
    cipher.setAAD(Buffer.from([final ? 1 : 0]));
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  yield Buffer.concat([RESPONSE_MAGIC, salt]);
  const buffer = Buffer.alloc(RESPONSE_CHUNK);
  let filled = 0, index = 0;
  for await (const data of source) {
    for (let offset = 0; offset < data.length;) {
      if (filled === RESPONSE_CHUNK) { yield seal(index++, false, buffer); filled = 0; }
      const copied = data.copy(buffer, filled, offset);
      filled += copied; offset += copied;
    }
  }
  yield seal(index, true, buffer.subarray(0, filled));
}
