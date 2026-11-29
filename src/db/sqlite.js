import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

export function createSqliteDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS objects (
    bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    content_type TEXT, etag TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(bucket,key)
  );
  CREATE TABLE IF NOT EXISTS multipart_uploads (
    upload_id TEXT PRIMARY KEY, bucket TEXT NOT NULL, key TEXT NOT NULL,
    content_type TEXT, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
  );
  CREATE TABLE IF NOT EXISTS multipart_parts (
    upload_id TEXT NOT NULL, part_number INTEGER NOT NULL, path TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
    PRIMARY KEY(upload_id, part_number)
  );`);
  // Add columns introduced after a database was first created.
  for (const table of ['objects', 'multipart_parts']) {
    if (!db.pragma(`table_info(${table})`).some(c => c.name === 'encrypted'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0`);
  }
  return {
    maxKeyBytes: Infinity,
    async get(sql, params = []) { return db.prepare(sql).get(...params); },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
    async run(sql, params = []) { db.prepare(sql).run(...params); },
    async upsert(table, row, conflictColumns, updateColumns) {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO ${table}(${columns.map(c => `\`${c}\``).join(',')}) VALUES(${columns.map(() => '?').join(',')})
        ON CONFLICT(${conflictColumns.map(c => `\`${c}\``).join(',')}) DO UPDATE SET ${updateColumns.map(c => `\`${c}\`=excluded.\`${c}\``).join(',')}`)
        .run(...Object.values(row));
    },
    async close() { db.close(); }
  };
}
