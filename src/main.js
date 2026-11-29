// Starts the service. Loaded by server.js.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { startServer } from './app.js';

// Exit status used to ask the supervisor for a restart.
export const RESTART_CODE = 75;

export async function main() {
  const ctx = await createContext({ config: loadConfig() });
  let server, stopping = false;
  const pidFile = path.join(ctx.config.dataDir, 'server.pid');
  async function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    await server.stop();
    await ctx.close();
    fs.rmSync(pidFile, { force: true });
    process.exit(code);
  }
  // A short delay lets the response that asked for the restart be delivered.
  ctx.restart = () => setTimeout(() => stop(RESTART_CODE), 500);
  try { server = await startServer(ctx); }
  catch (e) { await ctx.close(); throw e; }
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());
}
