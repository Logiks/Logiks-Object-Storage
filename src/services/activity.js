// Request counters, buffered in memory and written in hourly buckets.
export class Activity {
  constructor(db, log) {
    this.db = db; this.log = log; this.pending = new Map();
    this.timer = setInterval(() => this.flush().catch(e => log.error('Could not save activity', { error: e })), 5000);
    this.timer.unref();
  }
  record({ tenantId = '', appId = '' }, op, { error = false, bytesIn = 0, bytesOut = 0 } = {}) {
    const hour = new Date().toISOString().slice(0, 13);
    const id = JSON.stringify([hour, tenantId, appId, op]);
    const row = this.pending.get(id) || { requests: 0, errors: 0, bytes_in: 0, bytes_out: 0 };
    row.requests++; row.errors += error ? 1 : 0; row.bytes_in += bytesIn; row.bytes_out += bytesOut;
    this.pending.set(id, row);
  }
  async flush() {
    const batch = this.pending;
    this.pending = new Map();
    for (const [id, counters] of batch) {
      const [hour, tenant_id, app_id, op] = JSON.parse(id);
      await this.db.increment('activity', { hour, tenant_id, app_id, op }, counters);
    }
  }
  async stop() { clearInterval(this.timer); await this.flush(); }
}
