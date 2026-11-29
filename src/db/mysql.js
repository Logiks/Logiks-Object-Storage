import mysql from 'mysql2/promise';
import { decode, quote } from './index.js';

export async function createMysqlDb(options) {
  const pool = mysql.createPool({
    host: options.host, port: options.port, user: options.user, password: options.password, database: options.database,
    connectionLimit: options.connectionLimit, charset: 'utf8mb4', decimalNumbers: true
  });
  const wrap = (connection, lock) => {
    const all = async (sql, params = []) => (await connection.query(sql, params))[0].map(decode);
    return {
      dialect: 'mysql',
      lock,
      all,
      async get(sql, params = []) { return (await all(sql, params))[0]; },
      async run(sql, params = []) { return { changes: (await connection.query(sql, params))[0].affectedRows }; },
      async insert(table, row) {
        const columns = Object.keys(row);
        try { await connection.query(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')})`, Object.values(row)); }
        catch (e) { throw e.code === 'ER_DUP_ENTRY' ? Object.assign(e, { duplicate: true }) : e; }
      },
      // MySQL infers the conflict target from the primary key. The row alias needs MySQL 8.0.19+.
      async upsert(table, row, _conflictColumns, updateColumns) {
        const columns = Object.keys(row);
        await connection.query(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')}) AS new_row
          ON DUPLICATE KEY UPDATE ${updateColumns.map(c => `\`${c}\`=new_row.\`${c}\``).join(',')}`, Object.values(row));
      },
      async increment(table, keys, counters) {
        const row = { ...keys, ...counters }, columns = Object.keys(row);
        await connection.query(`INSERT INTO ${table}(${quote(columns)}) VALUES(${columns.map(() => '?').join(',')}) AS new_row
          ON DUPLICATE KEY UPDATE ${Object.keys(counters).map(c => `\`${c}\`=${table}.\`${c}\`+new_row.\`${c}\``).join(',')}`, Object.values(row));
      }
    };
  };
  const base = wrap(pool, '');
  try { await pool.query('SELECT 1'); } catch (e) { await pool.end(); throw e; }

  return {
    ...base,
    // The callback must use only the query object it is given. Deadlocks are retried.
    async tx(work, { isolation = 'READ COMMITTED' } = {}) {
      for (let attempt = 1; ; attempt++) {
        const connection = await pool.getConnection();
        try {
          await connection.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
          await connection.beginTransaction();
          const result = await work(wrap(connection, ' FOR UPDATE'));
          await connection.commit();
          return result;
        } catch (e) {
          await connection.rollback().catch(() => {});
          if (attempt >= 5 || !['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(e.code)) throw e;
        } finally { connection.release(); }
      }
    },
    async exec(sql) { await pool.query(sql); },
    async listTables() {
      const [rows] = await pool.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
      return rows.map(r => r.name);
    },
    async tableColumns(table) {
      const [rows] = await pool.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
      return rows.map(r => r.name);
    },
    async close() { await pool.end(); }
  };
}
