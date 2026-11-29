// Both drivers expose the same interface:
//   get/all/run(sql, params), insert, upsert, increment, tx(fn), lock, close
// SQL must be valid for SQLite and MySQL. Object keys are binary in both, so they
// compare byte by byte; pass them as Buffers.
import { migrate } from './schema.js';

export async function createDb(config, { migrations = true } = {}) {
  // Each driver is imported lazily so only the selected one has to load.
  const db = config.db.driver === 'mysql'
    ? await (await import('./mysql.js')).createMysqlDb(config.db)
    : (await import('./sqlite.js')).createSqliteDb(config.db.path);
  if (migrations) {
    try { await migrate(db); } catch (e) { await db.close(); throw e; }
  }
  return db;
}

// VARBINARY and BLOB columns come back as Buffers.
export function decode(row) {
  if (row) for (const name in row) if (Buffer.isBuffer(row[name])) row[name] = row[name].toString('utf8');
  return row;
}

export const quote = names => names.map(name => `\`${name}\``).join(',');
