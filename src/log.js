// Structured logging to stdout. Callers pass only identifiers and outcomes; as a
// safety net, fields whose names suggest a secret are always blanked.
const LEVELS = { silent: -1, error: 0, warn: 1, info: 2, debug: 3 };
const SENSITIVE = /secret|password|passwd|authorization|cookie|token|signature|csrf|(^|_)key$|masterkey|totp/i;

function clean(value, depth = 0) {
  if (value instanceof Error) return { name: value.name, code: value.code, message: value.message, stack: value.stack };
  if (!value || typeof value !== 'object' || depth > 3) return value;
  if (Buffer.isBuffer(value)) return '[bytes]';
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? '[redacted]' : clean(v, depth + 1)]));
}

export function createLogger(level = 'info', write = line => process.stdout.write(line + '\n')) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const log = name => (message, fields) => {
    if (LEVELS[name] <= threshold) write(JSON.stringify({ time: new Date().toISOString(), level: name, message, ...clean(fields || {}) }));
  };
  return { error: log('error'), warn: log('warn'), info: log('info'), debug: log('debug') };
}
