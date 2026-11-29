import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { encrypt, openEncrypted } from './encryption.js';

export class FileSystemStorage {
  constructor(root, tmpRoot, encryption = { enabled: false, masterKey: null }) {
    this.root = root; this.tmpRoot = tmpRoot; this.encryption = encryption;
  }
  safePath(bucket, key) {
    if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(bucket)) throw new Error('Invalid bucket');
    const clean = key.replace(/^\/+/, '');
    const full = path.resolve(this.root, bucket, clean);
    const base = path.resolve(this.root, bucket) + path.sep;
    if (!full.startsWith(base) || clean.includes('\\0')) throw new Error('Invalid object key');
    return full;
  }
  // The logical names that encrypted files are bound to.
  objectName(target) { return 'object:' + path.relative(path.resolve(this.root), target).split(path.sep).join('/'); }
  partName(file) { return 'part:' + path.basename(file); }
  partPath(uploadId, partNumber) { return path.join(this.tmpRoot, `${uploadId}-${partNumber}.part`); }

  // Streams to a temporary file, then renames it into place. Size and hash describe the plaintext.
  async writeFile(target, name, source, maxBytes) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.mkdir(this.tmpRoot, { recursive: true });
    const temp = path.join(this.tmpRoot, crypto.randomUUID() + '.upload');
    const hash = crypto.createHash('sha256');
    const { enabled, masterKey } = this.encryption;
    let size = 0;
    async function* measured() {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > maxBytes) throw Object.assign(new Error('Object exceeds MAX_OBJECT_SIZE'), { code: 'LIMIT' });
        hash.update(chunk);
        yield chunk;
      }
    }
    try {
      await pipeline(enabled ? encrypt(measured(), masterKey, name) : measured(), fs.createWriteStream(temp, { flags: 'wx' }));
      await fs.promises.rename(temp, target);
      return { path: target, size, sha256: hash.digest('hex'), encrypted: enabled ? 1 : 0 };
    } catch (e) { await fs.promises.rm(temp, { force: true }); throw e; }
  }
  putStream(bucket, key, source, maxBytes) {
    const target = this.safePath(bucket, key);
    return this.writeFile(target, this.objectName(target), source, maxBytes);
  }
  putPart(uploadId, partNumber, source, maxBytes) {
    const file = this.partPath(uploadId, partNumber);
    return this.writeFile(file, this.partName(file), source, maxBytes);
  }

  // Returns { size, stream(start, end), close() }. A returned stream closes the file itself.
  async openFile(file, name, encrypted) {
    const { masterKey } = this.encryption;
    if (encrypted && !masterKey) throw new Error('File is encrypted but ENCRYPTION_MASTER_KEY is not set');
    const handle = await fs.promises.open(file, 'r');
    const close = () => handle.close();
    try {
      if (!encrypted) {
        const { size } = await handle.stat();
        return { size, close, stream: (start, end) => handle.createReadStream(start === undefined ? {} : { start, end }) };
      }
      const { size, range } = await openEncrypted(handle, masterKey, name);
      const stream = (start, end) => {
        const out = Readable.from(range(start, end), { objectMode: false });
        out.once('close', () => close().catch(() => {}));
        return out;
      };
      return { size, close, stream };
    } catch (e) { await close(); throw e; }
  }
  open(bucket, key, encrypted) {
    const target = this.safePath(bucket, key);
    return this.openFile(target, this.objectName(target), encrypted);
  }
  openPart(file, encrypted) { return this.openFile(file, this.partName(file), encrypted); }

  async remove(bucket, key) { await fs.promises.rm(this.safePath(bucket, key), { force: true }); }
  exists(bucket, key) { return fs.promises.access(this.safePath(bucket, key)).then(() => true).catch(() => false); }
}
