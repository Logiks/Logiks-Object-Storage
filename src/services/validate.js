import { badRequest } from '../errors.js';
import { optionalCount } from '../util.js';
import { QUOTA_FIELDS } from './quotas.js';

export function text(value, name, { max = 100, required = true } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw badRequest(`${name} must be text`);
  const out = (value || '').trim();
  if (required && !out) throw badRequest(`${name} is required`);
  if (out.length > max) throw badRequest(`${name} must be at most ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(out)) throw badRequest(`${name} must not contain control characters`);
  return out;
}
export function choice(value, name, options) {
  if (!options.includes(value)) throw badRequest(`${name} must be one of: ${options.join(', ')}`);
  return value;
}
export function boolean(value, name) {
  if (typeof value !== 'boolean') throw badRequest(`${name} must be true or false`);
  return value;
}
// The quota fields present in the input; null or '' removes a limit.
export function quotas(input) {
  return Object.fromEntries(QUOTA_FIELDS.filter(f => input[f] !== undefined).map(f => [f, optionalCount(input[f], f, badRequest)]));
}
export async function update(q, table, id, changes) {
  const columns = Object.keys(changes);
  if (columns.length) await q.run(`UPDATE ${table} SET ${columns.map(c => `\`${c}\`=?`).join(',')} WHERE id=?`, [...Object.values(changes), id]);
}
