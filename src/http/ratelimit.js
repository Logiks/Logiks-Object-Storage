// In-memory token buckets: "limit" events per minute, with bursts up to the limit.
// Counters are per process, which is why the service runs as a single instance.
export class RateLimiter {
  constructor(now = () => Date.now()) { this.now = now; this.buckets = new Map(); }
  bucket(id, limit) {
    const time = this.now();
    let b = this.buckets.get(id);
    if (!b) {
      if (this.buckets.size >= 50_000) this.prune();
      this.buckets.set(id, b = { tokens: limit, time });
    }
    b.tokens = Math.min(limit, b.tokens + (time - b.time) * limit / 60_000);
    b.time = time;
    return b;
  }
  // Returns 0 if allowed, otherwise the number of seconds to wait.
  take(id, limit) {
    if (!limit) return 0;
    const b = this.bucket(id, limit);
    if (b.tokens >= 1) { b.tokens--; return 0; }
    return Math.max(1, Math.ceil((1 - b.tokens) * 60 / limit));
  }
  // Like take(), without consuming anything.
  check(id, limit) {
    const b = this.bucket(id, limit);
    return b.tokens >= 1 ? 0 : Math.max(1, Math.ceil((1 - b.tokens) * 60 / limit));
  }
  prune() {
    const cutoff = this.now() - 60_000;
    for (const [id, b] of this.buckets) if (b.time < cutoff) this.buckets.delete(id);
    if (this.buckets.size >= 50_000) this.buckets.clear();
  }
}
