/** Per-key token bucket (DECISIONS.md A28). PURE, in memory. capacity tokens, refilled continuously at capacity / windowMs. */
export class TokenBuckets {
  private b = new Map<string, { tokens: number; at: number }>();
  constructor(readonly capacity = 60, readonly windowMs = 60_000) {}
  /** Takes one token; returns 0 when allowed, else ms until the next token. */
  take(key: string, now: number): number {
    const rate = this.capacity / this.windowMs, e = this.b.get(key) ?? { tokens: this.capacity, at: now };
    e.tokens = Math.min(this.capacity, e.tokens + (now - e.at) * rate); e.at = now;
    if (e.tokens >= 1) { e.tokens -= 1; this.b.set(key, e); return 0; }
    this.b.set(key, e);
    if (this.b.size > 50_000) for (const [k, v] of this.b) if (now - v.at > this.windowMs) this.b.delete(k);
    return Math.ceil((1 - e.tokens) / rate);
  }
}
