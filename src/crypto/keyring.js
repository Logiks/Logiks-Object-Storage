// Key hierarchy:
//   master key (environment) --HKDF--> key-encryption key (KEK)
//   KEK wraps one data key per tenant, plus one "system" data key
//   tenant data key seals object data keys, access-key secrets and response keys
// Rotating the master key re-wraps only the keys directly under the KEK.
import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV = 12, TAG = 16;

export const derive = (key, salt, info) => Buffer.from(crypto.hkdfSync('sha256', key, salt, info, 32));
// Unambiguous encoding of the values a ciphertext is bound to.
export const context = (...parts) => Buffer.from(JSON.stringify(parts));

export function seal(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG });
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return 'v1.' + Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64');
}

export function unseal(key, sealed, aad) {
  const data = Buffer.from(String(sealed).slice(3), 'base64');
  if (!String(sealed).startsWith('v1.') || data.length < IV + TAG) throw new Error('Not a sealed value');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, data.subarray(0, IV), { authTagLength: TAG });
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(data.length - TAG));
  try { return Buffer.concat([decipher.update(data.subarray(IV, data.length - TAG)), decipher.final()]); }
  catch { throw new Error('Decryption failed: wrong key, or the data has been altered'); }
}

function kek(masterKey) {
  const key = derive(masterKey, 'logiks-object-storage', 'kek/v1');
  const id = crypto.createHmac('sha256', key).update('kek-id').digest('hex').slice(0, 16);
  return { id, key };
}

export class Keyring {
  constructor(masterKey, previousMasterKey = null) {
    this.current = kek(masterKey);
    this.keks = new Map([[this.current.id, this.current.key]]);
    if (previousMasterKey) { const old = kek(previousMasterKey); this.keks.set(old.id, old.key); }
    this.presignKey = derive(this.current.key, '', 'presign/v1');
    this.presignKeys = [...this.keks.values()].map(k => derive(k, '', 'presign/v1'));
    this.cache = new Map();
  }
  wrap(dataKey, scope) { return { wrapped: seal(this.current.key, dataKey, context('kek', scope)), kekId: this.current.id }; }
  unwrap(wrapped, kekId, scope) {
    const cached = this.cache.get(wrapped);
    if (cached?.scope === scope) return cached.key;
    const key = this.keks.get(kekId);
    if (!key) throw new Error('A data key was wrapped by a master key that is not configured. Set ENCRYPTION_MASTER_KEY (and ENCRYPTION_MASTER_KEY_PREVIOUS while rotating).');
    const dataKey = unseal(key, wrapped, context('kek', scope));
    this.cache.set(wrapped, { scope, key: dataKey });
    return dataKey;
  }
  newDataKey(scope) { return this.wrap(crypto.randomBytes(32), scope); }
  // The data key of a tenant row.
  tenantKey(tenant) { return this.unwrap(tenant.dek_wrapped, tenant.kek_id, `tenant:${tenant.id}`); }
}

// The system data key protects secrets that belong to no tenant (console TOTP secrets).
// It also proves at start-up that the configured master key matches the database.
export async function loadSystemKey(db, keyring) {
  let row = await db.get("SELECT value FROM settings WHERE name='system_key'");
  if (!row) {
    const value = JSON.stringify(keyring.newDataKey('system'));
    await db.tx(async q => {
      if (!await q.get("SELECT value FROM settings WHERE name='system_key'")) await q.run("INSERT INTO settings(name,value) VALUES('system_key',?)", [value]);
    });
    row = await db.get("SELECT value FROM settings WHERE name='system_key'");
  }
  const { wrapped, kekId } = JSON.parse(row.value);
  return keyring.unwrap(wrapped, kekId, 'system');
}

// Re-wraps every key that is not yet under the current KEK. Object data is untouched.
export async function rotateKeys(db, keyring) {
  return db.tx(async q => {
    let tenants = 0, system = 0;
    for (const tenant of await q.all('SELECT * FROM tenants' + q.lock)) {
      if (tenant.kek_id === keyring.current.id) continue;
      const next = keyring.wrap(keyring.tenantKey(tenant), `tenant:${tenant.id}`);
      await q.run('UPDATE tenants SET dek_wrapped=?, kek_id=? WHERE id=?', [next.wrapped, next.kekId, tenant.id]);
      tenants++;
    }
    const row = await q.get("SELECT value FROM settings WHERE name='system_key'" + q.lock);
    if (row) {
      const { wrapped, kekId } = JSON.parse(row.value);
      if (kekId !== keyring.current.id) {
        const next = keyring.wrap(keyring.unwrap(wrapped, kekId, 'system'), 'system');
        await q.run("UPDATE settings SET value=? WHERE name='system_key'", [JSON.stringify(next)]);
        system++;
      }
    }
    return { tenants, system };
  });
}
