import mysql from 'mysql2/promise';

// Keys are VARBINARY so comparisons are byte-exact (case and trailing spaces matter),
// and 1024 bytes plus the bucket stays within InnoDB's 3072-byte index limit.
const MAX_KEY_BYTES = 1024;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS objects (
    bucket VARBINARY(255) NOT NULL, \`key\` VARBINARY(${MAX_KEY_BYTES}) NOT NULL, size BIGINT NOT NULL, sha256 CHAR(64) NOT NULL,
    content_type TEXT, etag VARCHAR(80) NOT NULL, encrypted TINYINT NOT NULL DEFAULT 0, created_at VARCHAR(32) NOT NULL, updated_at VARCHAR(32) NOT NULL,
    PRIMARY KEY(bucket,\`key\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS multipart_uploads (
    upload_id CHAR(36) PRIMARY KEY, bucket VARBINARY(255) NOT NULL, \`key\` VARBINARY(${MAX_KEY_BYTES}) NOT NULL,
    content_type TEXT, created_at VARCHAR(32) NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'active'
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS multipart_parts (
    upload_id CHAR(36) NOT NULL, part_number INT NOT NULL, path TEXT NOT NULL,
    size BIGINT NOT NULL, sha256 CHAR(64) NOT NULL, encrypted TINYINT NOT NULL DEFAULT 0, created_at VARCHAR(32) NOT NULL,
    PRIMARY KEY(upload_id, part_number)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

// VARBINARY columns come back as Buffers.
function decode(row) {
  for (const [name, value] of Object.entries(row)) if (Buffer.isBuffer(value)) row[name] = value.toString('utf8');
  return row;
}

export async function createMysqlDb(env) {
  const pool = mysql.createPool({
    host: env.MYSQL_HOST || 'localhost',
    port: Number(env.MYSQL_PORT || 3306),
    user: env.MYSQL_USER || 'root',
    password: env.MYSQL_PASSWORD || '',
    database: env.MYSQL_DATABASE || 'object_storage',
    connectionLimit: Number(env.MYSQL_CONNECTION_LIMIT || 10),
    charset: 'utf8mb4'
  });
  for (const statement of SCHEMA) await pool.query(statement);
  // Add columns introduced after a database was first created.
  for (const table of ['objects', 'multipart_parts']) {
    const [columns] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE 'encrypted'`);
    if (!columns.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN encrypted TINYINT NOT NULL DEFAULT 0`);
  }

  const all = async (sql, params = []) => (await pool.query(sql, params))[0].map(decode);
  return {
    maxKeyBytes: MAX_KEY_BYTES,
    all,
    async get(sql, params = []) { return (await all(sql, params))[0]; },
    async run(sql, params = []) { await pool.query(sql, params); },
    // MySQL infers the conflict target from the primary key. The row alias needs MySQL 8.0.19+.
    async upsert(table, row, _conflictColumns, updateColumns) {
      const columns = Object.keys(row);
      await pool.query(`INSERT INTO ${table}(${columns.map(c => `\`${c}\``).join(',')}) VALUES(${columns.map(() => '?').join(',')}) AS new_row
        ON DUPLICATE KEY UPDATE ${updateColumns.map(c => `\`${c}\`=new_row.\`${c}\``).join(',')}`, Object.values(row));
    },
    async close() { await pool.end(); }
  };
}
