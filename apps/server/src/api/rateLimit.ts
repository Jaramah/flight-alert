/**
 * Minimal fixed-window rate limiter (in-memory). Used as an abuse boundary on the
 * unauthenticated device-registration endpoint. A single-node MVP primitive; a
 * multi-instance deployment would back this with Redis, but the interface stays the same.
 */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;

  constructor(maxPerWindow: number, windowMs: number) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  /** Returns true if the key is allowed to proceed, false if the window quota is exhausted. */
  allow(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (entry === undefined || now - entry.windowStart >= this.windowMs) {
      this.hits.set(key, { count: 1, windowStart: now });
      return true;
    }
    if (entry.count >= this.maxPerWindow) return false;
    entry.count += 1;
    return true;
  }

  /** Drop windows that have fully elapsed (opportunistic cleanup). */
  prune(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
  }
}
