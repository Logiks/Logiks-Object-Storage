// Time-based one-time passwords (RFC 6238: SHA-1, 6 digits, 30 seconds).
import crypto from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(data) {
  let bits = 0, value = 0, out = '';
  for (const byte of data) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(counter).digest();
  const offset = mac[19] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const currentStep = (time = Date.now()) => Math.floor(time / 30_000);

// Returns the matching time step (allowing one step of clock drift), or null.
// Steps at or before lastStep are refused, so a code works only once.
export function matchTotp(secret, code, lastStep = null, time = Date.now()) {
  const text = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(text)) return null;
  const now = currentStep(time);
  for (const step of [now, now - 1, now + 1]) {
    if (crypto.timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(text)) && (lastStep === null || step > Number(lastStep))) return step;
  }
  return null;
}

export const otpauthUri = (secret, username) =>
  `otpauth://totp/${encodeURIComponent(`Logiks Object Storage:${username}`)}?secret=${base32(secret)}&issuer=${encodeURIComponent('Logiks Object Storage')}`;
