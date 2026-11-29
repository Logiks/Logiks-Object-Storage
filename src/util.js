import crypto from 'node:crypto';

export const now = () => new Date().toISOString();
export const newId = (prefix = '') => prefix + crypto.randomBytes(16).toString('hex');
export const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
export const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function randomString(length, alphabet = ALPHABET) {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

// Parses an optional non-negative integer; null and '' mean "no value".
export function optionalCount(value, name, fail) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw fail(`${name} must be a whole number of 0 or more`);
  return n;
}

export function parseJson(text, fallback) {
  try { return text ? JSON.parse(text) : fallback; } catch { return fallback; }
}
