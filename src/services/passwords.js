import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { badRequest } from '../errors.js';
import { randomString } from '../util.js';

const scrypt = promisify(crypto.scrypt);
const N = 2 ** 15, r = 8, p = 3, LENGTH = 32;
const options = (n, rr, pp) => ({ N: n, r: rr, p: pp, maxmem: 192 * n * rr });

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, LENGTH, options(N, r, p));
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const [scheme, n, rr, pp, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, options(Number(n), Number(rr), Number(pp)));
  return crypto.timingSafeEqual(actual, expected);
}

export function validatePassword(config, password, username) {
  if (typeof password !== 'string' || password.length < config.passwordMinLength) throw badRequest(`The password must be at least ${config.passwordMinLength} characters`, 'WeakPassword');
  if (password.length > 256) throw badRequest('The password must be at most 256 characters', 'WeakPassword');
  if (new Set(password).size < 5) throw badRequest('The password repeats too few characters', 'WeakPassword');
  if (username && password.toLowerCase().includes(username.toLowerCase())) throw badRequest('The password must not contain the username', 'WeakPassword');
  return password;
}

// Readable characters only, so a one-time password can be typed by hand.
export const generatePassword = (length = 20) => randomString(Math.max(length, 20), 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789');
