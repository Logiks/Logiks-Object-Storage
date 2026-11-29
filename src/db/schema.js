// The metadata schema, defined once for both drivers, and its migrations.
export const MAX_KEY_BYTES = 1024;

// Column types: id, str (indexable), text, key (binary object key), int, big, bool, serial.
const TYPES = {
  sqlite: { id: 'TEXT', str: 'TEXT', text: 'TEXT', key: 'BLOB', int: 'INTEGER', big: 'INTEGER', bool: 'INTEGER', serial: 'INTEGER PRIMARY KEY AUTOINCREMENT' },
  mysql: { id: 'VARCHAR(64)', str: 'VARCHAR(190)', text: 'MEDIUMTEXT', key: `VARBINARY(${MAX_KEY_BYTES})`, int: 'INT', big: 'BIGINT', bool: 'TINYINT', serial: 'BIGINT PRIMARY KEY AUTO_INCREMENT' }
};

// Appending "?" to a type makes the column nullable.
export const TABLES = {
  settings: { columns: { name: 'str', value: 'text' }, primary: ['name'] },
  tenants: {
    columns: { id: 'id', name: 'str', status: 'str', dek_wrapped: 'text', kek_id: 'str', quota_bytes: 'big?', quota_objects: 'big?', quota_object_size: 'big?', quota_buckets: 'int?', rate_limit_rpm: 'int?', created_at: 'str', updated_at: 'str' },
    primary: ['id'], unique: [['name']]
  },
  applications: {
    columns: { id: 'id', tenant_id: 'id', name: 'str', description: 'text', status: 'str', encrypt_responses: 'bool', allow_http: 'bool', response_key_sealed: 'text?', quota_bytes: 'big?', quota_objects: 'big?', quota_object_size: 'big?', quota_buckets: 'int?', rate_limit_rpm: 'int?', created_at: 'str', updated_at: 'str' },
    primary: ['id'], unique: [['tenant_id', 'name']]
  },
  buckets: {
    columns: { id: 'id', tenant_id: 'id', app_id: 'id', name: 'str', object_count: 'big', bytes_used: 'big', created_at: 'str' },
    primary: ['id'], unique: [['app_id', 'name']], indexes: [['tenant_id']]
  },
  // "parts" lists the blobs that make up an object; it is authenticated by dek_sealed.
  objects: {
    table: 'stored_objects',
    columns: { bucket_id: 'id', key: 'key', tenant_id: 'id', app_id: 'id', version_id: 'id', size: 'big', sha256: 'str?', etag: 'str', content_type: 'text', metadata: 'text', parts: 'text', dek_sealed: 'text', created_at: 'str', updated_at: 'str' },
    primary: ['bucket_id', 'key'], indexes: [['tenant_id'], ['app_id']]
  },
  uploads: {
    table: 'uploads',
    columns: { upload_id: 'id', tenant_id: 'id', app_id: 'id', bucket_id: 'id', key: 'key', version_id: 'id', content_type: 'text', metadata: 'text', dek_sealed: 'text', created_at: 'str' },
    primary: ['upload_id'], indexes: [['bucket_id'], ['tenant_id'], ['created_at']]
  },
  upload_parts: {
    columns: { upload_id: 'id', part_number: 'int', tenant_id: 'id', app_id: 'id', blob_id: 'id', size: 'big', sha256: 'str', created_at: 'str' },
    primary: ['upload_id', 'part_number'], indexes: [['tenant_id'], ['app_id']]
  },
  access_keys: {
    columns: { id: 'id', tenant_id: 'id', app_id: 'id', name: 'str', auth_type: 'str', secret_sealed: 'text?', secret_hash: 'str?', permission: 'str', bucket_scope: 'text?', expires_at: 'str?', revoked_at: 'str?', last_used_at: 'str?', last_used_ip: 'str?', created_by: 'str', created_at: 'str' },
    primary: ['id'], indexes: [['app_id'], ['tenant_id']]
  },
  // Found by the token's hash; the sealed copy lets the link be shown again.
  public_links: {
    columns: { id: 'id', tenant_id: 'id', app_id: 'id', bucket_id: 'id', key: 'key', token_hash: 'str', token_sealed: 'text', expires_at: 'str?', created_by: 'str', created_at: 'str' },
    primary: ['id'], unique: [['token_hash']], indexes: [['bucket_id'], ['tenant_id'], ['app_id']]
  },
  users: {
    columns: { id: 'id', username: 'str', display_name: 'str', role: 'str', tenant_id: 'id?', status: 'str', password_hash: 'text', must_change_password: 'bool', initial_expires_at: 'str?', initial_used_at: 'str?', totp_enabled: 'bool', totp_sealed: 'text?', totp_last_step: 'big?', failed_attempts: 'int', locked_until: 'str?', last_login_at: 'str?', password_changed_at: 'str?', created_at: 'str', updated_at: 'str' },
    primary: ['id'], unique: [['username']], indexes: [['tenant_id']]
  },
  sessions: {
    columns: { id: 'id', user_id: 'id', csrf: 'str', ip: 'str', user_agent: 'text', created_at: 'str', last_seen_at: 'str', expires_at: 'str' },
    primary: ['id'], indexes: [['user_id']]
  },
  audit_log: {
    columns: { id: 'serial', at: 'str', actor_id: 'id?', actor: 'str', tenant_id: 'id?', action: 'str', target_type: 'str?', target: 'text?', outcome: 'str', ip: 'str?', detail: 'text?' },
    indexes: [['at'], ['tenant_id', 'at'], ['action', 'at']]
  },
  // Hourly request counters.
  activity: {
    columns: { hour: 'str', tenant_id: 'id', app_id: 'id', op: 'str', requests: 'big', errors: 'big', bytes_in: 'big', bytes_out: 'big' },
    primary: ['hour', 'tenant_id', 'app_id', 'op'], indexes: [['tenant_id', 'hour']]
  }
};

export const tableName = name => TABLES[name].table || name;

async function createTable(db, name) {
  const spec = TABLES[name], table = tableName(name), mysql = db.dialect === 'mysql';
  const list = columns => columns.map(c => `\`${c}\``).join(',');
  const lines = Object.entries(spec.columns).map(([column, type]) => {
    const nullable = type.endsWith('?'), base = type.replace('?', '');
    return `\`${column}\` ${TYPES[db.dialect][base]}${base === 'serial' || nullable ? '' : ' NOT NULL'}`;
  });
  if (spec.primary) lines.push(`PRIMARY KEY(${list(spec.primary)})`);
  for (const columns of spec.unique || []) lines.push(`UNIQUE ${mysql ? `KEY \`u_${columns.join('_')}\`` : ''}(${list(columns)})`);
  // MySQL has no CREATE INDEX IF NOT EXISTS, so its indexes are declared inline.
  if (mysql) for (const columns of spec.indexes || []) lines.push(`KEY \`i_${columns.join('_')}\`(${list(columns)})`);
  await db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${lines.join(', ')})${mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''}`);
  if (!mysql) for (const columns of spec.indexes || []) await db.exec(`CREATE INDEX IF NOT EXISTS i_${table}_${columns.join('_')} ON ${table}(${list(columns)})`);
}

// The pre-0.2 tables are set aside for scripts/import-legacy.js. Nothing is deleted.
const LEGACY = { objects: 'legacy_objects', multipart_uploads: 'legacy_multipart_uploads', multipart_parts: 'legacy_multipart_parts' };

export const MIGRATIONS = [
  { version: 1, name: 'multi-tenant schema', async up(db) {
    for (const [from, to] of Object.entries(LEGACY)) {
      const columns = await db.tableColumns(from);
      if (columns.includes('bucket') && !(await db.tableColumns(to)).length) await db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
    }
    for (const name of Object.keys(TABLES)) await createTable(db, name);
  } },
  { version: 2, name: 'public links', up: db => createTable(db, 'public_links') }
];

export const LATEST_VERSION = MIGRATIONS.at(-1).version;

export async function schemaVersion(db) {
  if (!(await db.tableColumns('schema_migrations')).length) return 0;
  return Number((await db.get('SELECT MAX(version) AS version FROM schema_migrations'))?.version || 0);
}

// Migration steps must be safe to repeat: MySQL cannot roll back schema changes.
export async function migrate(db, migrations = MIGRATIONS) {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name VARCHAR(190) NOT NULL, applied_at VARCHAR(32) NOT NULL)');
  const current = await schemaVersion(db);
  const newest = migrations.at(-1).version;
  if (current > newest) throw new Error(`The database schema (version ${current}) is newer than this release (version ${newest}). Upgrade the service or restore a backup.`);
  const applied = [];
  for (const migration of migrations.filter(m => m.version > current)) {
    await migration.up(db);
    await db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)', [migration.version, migration.name, new Date().toISOString()]);
    applied.push(migration.version);
  }
  return applied;
}
