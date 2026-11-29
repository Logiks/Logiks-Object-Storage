const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
export function bytes(value) {
  if (value === null || value === undefined) return '—';
  let n = Number(value), i = 0;
  while (n >= 1024 && i < UNITS.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${UNITS[i]}`;
}
export const number = value => value === null || value === undefined ? '—' : Number(value).toLocaleString();
export const dateTime = value => value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
export const date = value => value ? new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—';

// "10 GB" -> 10737418240. Empty means no limit.
export function parseBytes(text) {
  const value = String(text).trim();
  if (!value) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|pb)?$/i.exec(value);
  if (!match) throw new Error(`"${value}" is not a size. Use for example 500 MB or 2 GB.`);
  return Math.round(Number(match[1]) * 1024 ** Math.max(UNITS.indexOf((match[2] || 'B').toUpperCase()), 0));
}
// The shortest exact text that parseBytes turns back into the same number.
export function bytesInput(value) {
  if (value === null || value === undefined) return '';
  for (let i = UNITS.length - 1; i > 0; i--) if (value && value % 1024 ** i === 0) return `${value / 1024 ** i} ${UNITS[i]}`;
  return String(value);
}
