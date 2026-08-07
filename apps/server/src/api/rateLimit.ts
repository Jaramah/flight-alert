/**
 * Minimal fixed-window rate limiter (in-memory) with a BOUNDED map so unauthenticated
 * traffic from many distinct keys cannot grow memory without limit. On each admission it
 * opportunistically prunes elapsed windows, and enforces a hard `maxKeys` cap by evicting
 * the oldest window when full. A single-node MVP primitive; a multi-instance deployment
 * would back this with Redis, but the interface stays the same.
 */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(maxPerWindow: number, windowMs: number, maxKeys = 10_000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  /** Returns true if the key is allowed to proceed, false if the window quota is exhausted. */
  allow(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (entry !== undefined && now - entry.windowStart < this.windowMs) {
      if (entry.count >= this.maxPerWindow) return false;
      entry.count += 1;
      return true;
    }

    // New window for this key. Keep the map bounded before inserting.
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      this.prune(now);
      if (this.hits.size >= this.maxKeys) this.evictOldest();
    }
    this.hits.set(key, { count: 1, windowStart: now });
    return true;
  }

  /** Drop windows that have fully elapsed. */
  prune(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
  }

  /** Evict the single oldest-window entry (fallback when everything is still live and full). */
  private evictOldest(): void {
    let oldestKey: string | undefined;
    let oldestStart = Infinity;
    for (const [key, entry] of this.hits) {
      if (entry.windowStart < oldestStart) {
        oldestStart = entry.windowStart;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) this.hits.delete(oldestKey);
  }

  /** Current number of tracked keys (for tests/observability). */
  size(): number {
    return this.hits.size;
  }
}
