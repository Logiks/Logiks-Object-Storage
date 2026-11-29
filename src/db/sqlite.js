import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { decode, quote } from './index.js';

export function createSqliteDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Create the file first so that it, and the WAL files that copy its mode, are owner-only.
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  for (const name of [file, `${file}-wal`, `${file}-shm`]) if (fs.existsSync(name)) fs.chmodSync(name, 0o600);
  const raw = new Database(file);
  raw.pragma('journal_mode = WAL');
  raw.pragma('busy_timeout = 10000');
  raw.pragma('synchronous = FULL');

  const statements = new Map();
  const prepare = sql => {
    let statement = statements.get(sql);
    if (!statement) {
      if (statements.size > 500) statements.clear();
      statements.set(sql, statement = raw.prepare(sql));
    }
    return statement;
  };
  const query = {
    dialect: 'sqlite',
    lock: '',
    async get(sql, params = []) { return decode(prepare(sql).get(...params)); },
    async all(sql, params = []) { return prepare(sql).all(...params).map(decode); },
    async run(sql, params = []) { return { changes: prepare(sql).run(...params).changes }; },
    async upsert(table, row, conflictColumns, updateColumns) {
      const columns = Object.keys(row);
      prepare(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')})
        ON CONFLICT(${quote(conflictColumns)}) DO UPDATE SET ${updateColumns.map(c => `\`${c}\`=excluded.\`${c}\``).join(',')}`)
        .run(...Object.values(row));
    },
    async insert(table, row) {
      const columns = Object.keys(row);
      try { prepare(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')})`).run(...Object.values(row)); }
      catch (e) { throw /UNIQUE|PRIMARYKEY/.test(e.code) ? Object.assign(e, { duplicate: true }) : e; }
    },
    // Inserts a counter row, or adds to the counters of an existing one.
    async increment(table, keys, counters) {
      const row = { ...keys, ...counters }, columns = Object.keys(row);
      prepare(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')})
        ON CONFLICT(${quote(Object.keys(keys))}) DO UPDATE SET ${Object.keys(counters).map(c => `\`${c}\`=\`${c}\`+excluded.\`${c}\``).join(',')}`)
        .run(...Object.values(row));
    }
  };

  // There is one connection, so while a transaction is open every other query waits.
  let queue = Promise.resolve();
  const exclusive = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  const guarded = Object.fromEntries(['get', 'all', 'run', 'insert', 'upsert', 'increment'].map(name => [name, (...args) => exclusive(() => query[name](...args))]));

  return {
    ...query,
    ...guarded,
    // The callback must use only the query object it is given.
    tx(work, { readOnly = false } = {}) {
      return exclusive(async () => {
        // A read-only transaction gives a consistent view without blocking other processes' writes.
        raw.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
        try { const result = await work(query); raw.exec('COMMIT'); return result; }
        catch (e) { if (raw.inTransaction) raw.exec('ROLLBACK'); throw e; }
      });
    },
    async exec(sql) { return exclusive(() => raw.exec(sql)); },
    async listTables() { return exclusive(() => raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name)); },
    async tableColumns(table) { return exclusive(() => raw.pragma(`table_info(${table})`).map(c => c.name)); },
    async close() { await queue; raw.close(); }
  };
}
