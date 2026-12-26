export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

/** Hook interface. Production should back this with Redis or the edge; the default is per-process only. */
export interface RateLimiter {
  consume(key: string, route: string): Promise<RateLimitDecision>;
}

/** Fixed-window in-memory limiter: correct for one process, not shared across instances. */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}
  async consume(key: string, route: string): Promise<RateLimitDecision> {
    const t = this.now();
    const k = `${key}|${route}`;
    let w = this.windows.get(k);
    if (!w || t - w.start >= 60_000) {
      w = { start: t, count: 0 };
      this.windows.set(k, w);
      if (this.windows.size > 50_000) for (const [wk, wv] of this.windows) if (t - wv.start >= 60_000) this.windows.delete(wk);
    }
    w.count += 1;
    return { allowed: w.count <= this.perMinute, limit: this.perMinute, remaining: Math.max(0, this.perMinute - w.count), resetSeconds: Math.ceil((60_000 - (t - w.start)) / 1000) };
  }
}
