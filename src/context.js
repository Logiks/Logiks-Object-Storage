// Opens everything the services need. Used by the server, the scripts and the tests.
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { createDb } from './db/index.js';
import { Keyring, loadSystemKey } from './crypto/keyring.js';
import { BlobStore } from './storage/blobs.js';
import { Activity } from './services/activity.js';
import fs from 'node:fs';

export async function createContext({ config = loadConfig(), log = createLogger(config.logLevel), migrations = true } = {}) {
  process.umask(0o077);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(config.dataDir, 0o700);
  const db = await createDb(config, { migrations });
  try {
    const keyring = new Keyring(config.masterKey, config.previousMasterKey);
    // Without migrations the database may be empty; the key is then loaded on first use.
    const systemKey = migrations || (await db.tableColumns('settings')).length ? await loadSystemKey(db, keyring) : null;
    const blobs = new BlobStore(config.storageRoot, config.tmpRoot);
    const activity = new Activity(db, log);
    return {
      config, log, db, keyring, systemKey, blobs, activity,
      async close() { await activity.stop(); await db.close(); }
    };
  } catch (e) { await db.close(); throw e; }
}
