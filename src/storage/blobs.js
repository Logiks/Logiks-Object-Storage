// Encrypted blobs on local disk. File names are random ids; object keys never
// become paths. Blobs are written to a temporary file, flushed, then renamed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { encryptBlob, decryptBlob, sealedSize } from '../crypto/chunked.js';

const BLOB_ID = /^[0-9a-f]{32}$/;
// While this file exists, deletions are deferred so that a running backup stays complete.
export const BACKUP_LOCK = '.backup-lock';

export class BlobStore {
  constructor(root, tmpRoot) {
    this.root = path.resolve(root); this.tmpRoot = path.resolve(tmpRoot);
    this.readers = new Map(); this.doomed = new Set();
    for (const dir of [this.root, this.tmpRoot]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    if (fs.statSync(this.root).dev !== fs.statSync(this.tmpRoot).dev) throw new Error('STORAGE_ROOT and TMP_ROOT must be on the same filesystem');
  }
  pathOf(blobId) {
    if (!BLOB_ID.test(blobId)) throw new Error('Invalid blob id');
    return path.join(this.root, blobId.slice(0, 2), blobId.slice(2, 4), blobId);
  }
  // Streams plaintext into a new encrypted blob. If the source throws, nothing is kept.
  async write(source, dataKey, binding) {
    const blobId = crypto.randomBytes(16).toString('hex');
    const temp = path.join(this.tmpRoot, `${blobId}.upload`);
    const target = this.pathOf(blobId);
    const output = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600, flush: true });
    const closed = new Promise(resolve => output.once('close', resolve));
    try {
      await pipeline(encryptBlob(source, dataKey, blobId, binding), output);
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.promises.rename(temp, target);
      await syncDirectory(path.dirname(target));
      return blobId;
    } catch (e) {
      // The file may still be being opened; removing it before then would leave it behind.
      output.destroy();
      await closed;
      await fs.promises.rm(temp, { force: true });
      throw e;
    }
  }
  // Fails early if a blob is missing or its length does not match.
  async verifyLength(blobId, size) {
    const stat = await fs.promises.stat(this.pathOf(blobId));
    if (stat.size !== sealedSize(size)) throw new Error('Encrypted blob has the wrong length: truncated or altered');
  }
  async *read(blobId, dataKey, binding, size, start, end) {
    const handle = await fs.promises.open(this.pathOf(blobId), 'r');
    try { yield* decryptBlob(handle, dataKey, blobId, binding, size, start, end); }
    finally { await handle.close(); }
  }
  // Keeps blobs on disk while they are being read. Call the returned function when done.
  retain(blobIds) {
    for (const id of blobIds) this.readers.set(id, (this.readers.get(id) || 0) + 1);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const free = [];
      for (const id of blobIds) {
        const count = this.readers.get(id) - 1;
        if (count) this.readers.set(id, count);
        else { this.readers.delete(id); if (this.doomed.delete(id)) free.push(id); }
      }
      await this.remove(free);
    };
  }
  backupRunning() { return fs.existsSync(path.join(this.root, BACKUP_LOCK)); }
  // Deletes blobs that nothing refers to. Anything skipped here is collected by cleanup.
  async remove(blobIds) {
    if (this.backupRunning()) return;
    for (const id of blobIds) {
      if (this.readers.has(id)) this.doomed.add(id);
      else await fs.promises.rm(this.pathOf(id), { force: true });
    }
  }
  async *list() {
    for (const a of await fs.promises.readdir(this.root, { withFileTypes: true })) {
      if (!a.isDirectory() || !/^[0-9a-f]{2}$/.test(a.name)) continue;
      for (const b of await fs.promises.readdir(path.join(this.root, a.name))) {
        for (const name of await fs.promises.readdir(path.join(this.root, a.name, b))) if (BLOB_ID.test(name)) yield name;
      }
    }
  }
}

async function syncDirectory(dir) {
  const handle = await fs.promises.open(dir, 'r');
  try { await handle.sync(); } catch { /* not supported on every platform */ } finally { await handle.close(); }
}
