// Shared helpers for the command-line scripts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const isMain = url => process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(url);

export function args(options = {}, usage = '') {
  try {
    const parsed = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, ...options }, allowPositionals: true });
    if (parsed.values.help) { console.log(usage); process.exit(0); }
    return parsed;
  } catch (e) { console.error(`${e.message}\n\n${usage}`); process.exit(2); }
}

export const run = main => main().catch(error => { console.error(`Error: ${error.message}`); process.exit(1); });

// Relative paths in .env are relative to the project directory, so scripts behave the same from anywhere.
export async function openContext(options = {}) {
  process.chdir(ROOT);
  const { loadConfig, loadEnvFile } = await import('../src/config.js');
  const { createContext } = await import('../src/context.js');
  const { createLogger } = await import('../src/log.js');
  loadEnvFile();
  return createContext({ config: loadConfig(), log: createLogger('warn', line => console.error(line)), ...options });
}
