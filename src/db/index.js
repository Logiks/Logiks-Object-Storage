// Each driver is imported lazily so only the selected one has to load.
export async function createDb(env = process.env) {
  const driver = (env.DB_DRIVER || 'sqlite').toLowerCase();
  if (driver === 'sqlite') {
    const { createSqliteDb } = await import('./sqlite.js');
    return createSqliteDb(env.DB_PATH || './data/metadata.db');
  }
  if (driver === 'mysql') {
    const { createMysqlDb } = await import('./mysql.js');
    return createMysqlDb(env);
  }
  throw new Error(`Unsupported DB_DRIVER "${env.DB_DRIVER}" (expected "sqlite" or "mysql")`);
}
