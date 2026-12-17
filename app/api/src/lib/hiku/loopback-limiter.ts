/**
 * Ask Hiku: the Hiku-side loopback limiter (design 3.5, threat T18).
 *
 * At most `limit` loopback requests per user in any rolling `windowMs` (default 60 per 60 s since the
 * slice 1 review; was 30) across every tool, so a Hiku turn can spend at most 60% of a user's default
 * per-user bucket (100 per 60 s) and the user's own clicks keep at least 40 tokens. A refused request is
 * never sent. Inside an engine turn the route client waits for a free slot while the turn's time allows
 * (cancel still stops the wait); when it cannot, the engine's last answer step runs.
 *
 * Process memory, like lib/rate-limit.ts (the per-user buckets it protects live there too). The map
 * is bounded: users whose window is empty are dropped on the next take, and at most `maxUsers`
 * users are tracked (the oldest is evicted).
 */

export interface LoopbackLimiterOptions {
  limit?: number;
  windowMs?: number;
  maxUsers?: number;
  clock?: () => number;
}

export type LoopbackTake = { ok: true; remaining: number } | { ok: false; retryAfterS: number };

export const HIKU_LOOPBACK_PER_USER = 60;
export const HIKU_LOOPBACK_WINDOW_MS = 60_000;

export class HikuLoopbackLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxUsers: number;
  private readonly clock: () => number;
  /** Per user, the send times inside the window, oldest first. */
  private readonly sent = new Map<string, number[]>();

  constructor(options: LoopbackLimiterOptions = {}) {
    this.limit = options.limit ?? HIKU_LOOPBACK_PER_USER;
    this.windowMs = options.windowMs ?? HIKU_LOOPBACK_WINDOW_MS;
    this.maxUsers = options.maxUsers ?? 10_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  private window(userId: string, now: number): number[] {
    const list = (this.sent.get(userId) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.sent.delete(userId);
    else this.sent.set(userId, list);
    return list;
  }

  /** Spend one request for the user, or say how long until one is free. */
  take(userId: string): LoopbackTake {
    const now = this.clock();
    const list = this.window(userId, now);
    if (list.length >= this.limit) {
      const oldest = list[0];
      return { ok: false, retryAfterS: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) };
    }
    if (!this.sent.has(userId) && this.sent.size >= this.maxUsers) {
      const first = this.sent.keys().next();
      if (!first.done) this.sent.delete(first.value);
    }
    list.push(now);
    this.sent.set(userId, list);
    return { ok: true, remaining: this.limit - list.length };
  }

  /** Requests the user has left in the current window (tests and the status tool). */
  remaining(userId: string): number {
    return Math.max(0, this.limit - this.window(userId, this.clock()).length);
  }
}
