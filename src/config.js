// Every setting the service reads. docs/configuration.md and .env.example are
// checked against SETTINGS by the tests, so add new variables here.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

export const SETTINGS = [
  // name, default, description
  ['DATA_DIR', './data', 'Base directory for metadata, objects, temporary files and backups'],
  ['STORAGE_ROOT', '<DATA_DIR>/objects', 'Encrypted object blobs'],
  ['TMP_ROOT', '<DATA_DIR>/tmp', 'In-progress uploads; must be on the same filesystem as STORAGE_ROOT'],
  ['BACKUP_DIR', '<DATA_DIR>/backups', 'Default destination for backups, including pre-update backups'],
  ['DB_DRIVER', 'sqlite', 'Metadata database: sqlite or mysql'],
  ['DB_PATH', '<DATA_DIR>/metadata.db', 'SQLite database file'],
  ['MYSQL_HOST', 'localhost', 'MySQL server host'],
  ['MYSQL_PORT', '3306', 'MySQL server port'],
  ['MYSQL_USER', 'object_storage', 'MySQL user'],
  ['MYSQL_PASSWORD', '', 'MySQL password'],
  ['MYSQL_DATABASE', 'object_storage', 'MySQL database; must already exist'],
  ['MYSQL_CONNECTION_LIMIT', '10', 'MySQL connection pool size'],
  ['ENCRYPTION_MASTER_KEY', '', 'Required. 32 random bytes as base64 or 64 hex characters'],
  ['ENCRYPTION_MASTER_KEY_PREVIOUS', '', 'The old master key, set only while rotating keys'],
  ['HOST', '0.0.0.0', 'Address the API listeners bind to'],
  ['PORT', '8080', 'Main API port'],
  ['CONSOLE_HOST', '127.0.0.1', 'Address the console binds to'],
  ['CONSOLE_PORT', '8081', 'Console and admin API port'],
  ['CONSOLE_PATH', '', 'For example /admin: serve the console under this path on PORT instead of on CONSOLE_PORT'],
  ['HTTP_PORT', '8082', 'Plain-HTTP API port, used only when ALLOW_HTTP=true'],
  ['ALLOW_HTTP', 'false', 'Open the plain-HTTP API port for applications that allow it'],
  ['REQUIRE_HTTPS', 'true', 'Set false (development and UAT only) to serve the API and console over plain HTTP without a certificate'],
  ['TLS_CERT_FILE', '', 'PEM certificate chain; with TLS_KEY_FILE the service terminates TLS itself'],
  ['TLS_KEY_FILE', '', 'PEM private key'],
  ['TRUSTED_PROXIES', '127.0.0.1/32,::1/128', 'Without native TLS: proxies whose X-Forwarded-* headers are believed'],
  ['PUBLIC_BASE_URL', '<derived>', 'Public URL of the API, used in presigned links and samples'],
  ['PUBLIC_HTTP_URL', '<derived>', 'Public URL of the plain-HTTP API port'],
  ['CONSOLE_PUBLIC_URL', '', 'Public URL of the console; when set, other origins are rejected'],
  ['AUTH_METHODS', 'hmac,bearer', 'Access-key authentication methods that are switched on'],
  ['CLOCK_SKEW_SECONDS', '300', 'Allowed difference between client and server time for signed requests'],
  ['PRESIGN_MAX_SECONDS', '604800', 'Longest lifetime of a presigned link'],
  ['ALLOW_PUBLIC_LINKS', 'false', 'Allow public links: URLs that download one file without a key, with or without an expiry'],
  ['MAX_OBJECT_SIZE', '107374182400', 'Largest object in bytes'],
  ['MIN_PART_SIZE', '5242880', 'Smallest multipart part in bytes, except the last one'],
  ['UPLOAD_EXPIRY_HOURS', '24', 'Unfinished multipart uploads older than this are removed'],
  ['CLEANUP_INTERVAL_MINUTES', '30', 'How often cleanup runs'],
  ['IDLE_TIMEOUT_SECONDS', '120', 'A connection that moves no data for this long is closed'],
  ['RATE_LIMIT_RPM', '6000', 'Default requests per minute per application; 0 means unlimited'],
  ['AUTH_FAILURES_PER_MINUTE', '30', 'Failed API authentications allowed per client address per minute'],
  ['SESSION_IDLE_MINUTES', '30', 'Console session idle timeout'],
  ['SESSION_MAX_HOURS', '12', 'Console session absolute lifetime'],
  ['PASSWORD_MIN_LENGTH', '12', 'Minimum console password length'],
  ['INITIAL_PASSWORD_HOURS', '72', 'How long a one-time initial password stays valid'],
  ['LOGIN_MAX_ATTEMPTS', '5', 'Failed sign-ins before an account is locked'],
  ['LOCKOUT_MINUTES', '15', 'How long a locked account stays locked'],
  ['LOGIN_RATE_PER_MINUTE', '20', 'Sign-in attempts allowed per client address per minute'],
  ['SUPERADMIN_TENANT_WRITE', 'false', 'Allow superadmins to change tenant data'],
  ['ACTIVITY_RETENTION_DAYS', '90', 'How long activity statistics are kept'],
  ['ALLOW_WEB_UPDATE', 'false', 'Allow superadmins to update and restart from the console'],
  ['UPDATE_REMOTE', 'origin', 'Git remote used for updates'],
  ['UPDATE_BRANCH', '', 'Branch to update from; empty means the checked-out branch'],
  ['LOG_LEVEL', 'info', 'error, warn, info, debug or silent']
];

const DEFAULTS = Object.fromEntries(SETTINGS.map(([name, value]) => [name, value.startsWith('<') ? '' : value]));

// Loads .env (if present) without overriding variables that are already set.
export function loadEnvFile(dir = process.cwd()) {
  const file = path.join(dir, '.env');
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export function parseMasterKey(text, name = 'ENCRYPTION_MASTER_KEY') {
  const value = (text || '').trim();
  if (!value) return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) return Buffer.from(value, 'base64');
  throw new Error(`${name} must be 32 bytes, as base64 or 64 hex characters`);
}

export function loadConfig(env = process.env) {
  const text = name => String(env[name] ?? '').trim() || DEFAULTS[name];
  const flag = name => {
    const value = text(name).toLowerCase();
    if (value !== 'true' && value !== 'false') throw new Error(`${name} must be "true" or "false"`);
    return value === 'true';
  };
  const int = (name, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const value = Number(text(name));
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const port = name => int(name, 0, 65535);

  const dataDir = path.resolve(text('DATA_DIR'));
  const dir = (name, fallback) => path.resolve(env[name] || path.join(dataDir, fallback));

  const masterKey = parseMasterKey(env.ENCRYPTION_MASTER_KEY);
  if (!masterKey) throw new Error('ENCRYPTION_MASTER_KEY is required. Generate one with: node scripts/generate-master-key.js');

  const driver = text('DB_DRIVER').toLowerCase();
  if (driver !== 'sqlite' && driver !== 'mysql') throw new Error(`Unsupported DB_DRIVER "${driver}" (expected "sqlite" or "mysql")`);

  const certFile = text('TLS_CERT_FILE'), keyFile = text('TLS_KEY_FILE');
  if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither');

  const requireHttps = flag('REQUIRE_HTTPS');
  if (!requireHttps && certFile) throw new Error('REQUIRE_HTTPS=false serves plain HTTP: remove TLS_CERT_FILE and TLS_KEY_FILE, or set REQUIRE_HTTPS=true');

  const consolePath = text('CONSOLE_PATH').replace(/\/+$/, '');
  if (consolePath && (!/^(\/[a-z0-9_-]+)+$/i.test(consolePath) || /^\/(api|objects|p)(\/|$)/i.test(consolePath))) {
    throw new Error('CONSOLE_PATH must look like /admin, and cannot be under /api, /objects or /p');
  }

  const proxies = new net.BlockList();
  for (const entry of text('TRUSTED_PROXIES').split(',').map(s => s.trim()).filter(Boolean)) {
    const [address, bits] = entry.split('/');
    const family = net.isIP(address);
    if (!family) throw new Error(`TRUSTED_PROXIES: "${entry}" is not an IP address or CIDR range`);
    proxies.addSubnet(address, bits === undefined ? (family === 4 ? 32 : 128) : Number(bits), `ipv${family}`);
  }

  const authMethods = new Set(text('AUTH_METHODS').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
  for (const method of authMethods) if (method !== 'hmac' && method !== 'bearer') throw new Error(`AUTH_METHODS: unknown method "${method}"`);
  if (!authMethods.size) throw new Error('AUTH_METHODS must enable at least one method');

  const config = {
    dataDir,
    storageRoot: dir('STORAGE_ROOT', 'objects'),
    tmpRoot: dir('TMP_ROOT', 'tmp'),
    backupDir: dir('BACKUP_DIR', 'backups'),
    db: {
      driver,
      path: dir('DB_PATH', 'metadata.db'),
      host: text('MYSQL_HOST'), port: port('MYSQL_PORT'), user: text('MYSQL_USER'),
      password: env.MYSQL_PASSWORD || '', database: text('MYSQL_DATABASE'),
      connectionLimit: int('MYSQL_CONNECTION_LIMIT', 1, 1000)
    },
    masterKey,
    previousMasterKey: parseMasterKey(env.ENCRYPTION_MASTER_KEY_PREVIOUS, 'ENCRYPTION_MASTER_KEY_PREVIOUS'),
    host: text('HOST'), port: port('PORT'),
    consoleHost: text('CONSOLE_HOST'), consolePort: port('CONSOLE_PORT'), consolePath,
    httpPort: port('HTTP_PORT'), allowHttp: flag('ALLOW_HTTP'),
    tls: certFile ? { certFile: path.resolve(certFile), keyFile: path.resolve(keyFile) } : null,
    trustedProxies: proxies,
    requireHttps,
    publicUrl: text('PUBLIC_BASE_URL').replace(/\/$/, ''),
    publicHttpUrl: text('PUBLIC_HTTP_URL').replace(/\/$/, ''),
    consolePublicUrl: text('CONSOLE_PUBLIC_URL').replace(/\/$/, ''),
    authMethods,
    clockSkew: int('CLOCK_SKEW_SECONDS', 30, 3600),
    presignMax: int('PRESIGN_MAX_SECONDS', 1, 604800),
    allowPublicLinks: flag('ALLOW_PUBLIC_LINKS'),
    maxObjectSize: int('MAX_OBJECT_SIZE', 1),
    minPartSize: int('MIN_PART_SIZE', 0),
    uploadExpiryHours: int('UPLOAD_EXPIRY_HOURS', 1),
    cleanupIntervalMinutes: int('CLEANUP_INTERVAL_MINUTES', 1),
    idleTimeout: int('IDLE_TIMEOUT_SECONDS', 5),
    rateLimitRpm: int('RATE_LIMIT_RPM'),
    authFailuresPerMinute: int('AUTH_FAILURES_PER_MINUTE', 1),
    sessionIdleMinutes: int('SESSION_IDLE_MINUTES', 1),
    sessionMaxHours: int('SESSION_MAX_HOURS', 1),
    passwordMinLength: int('PASSWORD_MIN_LENGTH', 8, 128),
    initialPasswordHours: int('INITIAL_PASSWORD_HOURS', 1),
    loginMaxAttempts: int('LOGIN_MAX_ATTEMPTS', 1),
    lockoutMinutes: int('LOCKOUT_MINUTES', 1),
    loginRatePerMinute: int('LOGIN_RATE_PER_MINUTE', 1),
    superadminTenantWrite: flag('SUPERADMIN_TENANT_WRITE'),
    activityRetentionDays: int('ACTIVITY_RETENTION_DAYS', 1),
    allowWebUpdate: flag('ALLOW_WEB_UPDATE'),
    updateRemote: text('UPDATE_REMOTE'),
    updateBranch: text('UPDATE_BRANCH'),
    logLevel: text('LOG_LEVEL').toLowerCase()
  };
  return config;
}
