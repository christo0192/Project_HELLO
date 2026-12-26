/**
 * SEC-04: Configurable token-bucket rate limiter.
 *
 * Features:
 *  - Per-IP and per-authenticated-user key buckets
 *  - Configurable limits per endpoint group
 *  - 429 with integer Retry-After header
 *  - Bounded memory with idle bucket expiry
 *  - Trusted proxy configuration (default: no trust)
 *  - No caller-controlled X-Forwarded-For trust by default
 *  - Own allowances per kind of caller: lib/caller-rate-limit.ts
 *
 * Dependency-injectable store for testability.
 */

import { isIPv4, isIPv6 } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

// ── Types ────────────────────────────────────────────────────────────

export interface RateLimitConfig {
  /** Tokens per interval (max burst). */
  limit: number;
  /** Interval window in seconds (refill period). */
  windowSec: number;
  /** Max tokens per key (prevents unbounded storage). */
  maxKeys: number;
}

export interface BucketEntry {
  tokens: number;
  lastRefill: number; // epoch ms
}

/**
 * Rate limit store interface — injectable for tests.
 */
export interface RateLimitStore {
  get(key: string): BucketEntry | undefined;
  set(key: string, entry: BucketEntry): void;
  delete(key: string): void;
  size(): number;
  clear(): void;
}

// ── In-memory store with idle expiry ────────────────────────────────

/** The longest refill window the settings allow: a key idle for longer has a full bucket again. */
const IDLE_EXPIRY_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * At most `maxSize` keys, kept in order of last use (a Map keeps insertion order, and every use moves
 * the key to the end). Once a minute the keys idle for over an hour are dropped; when the store is
 * full, the hundredth part unused for longest is. Both walk from the front and in batches, so a new
 * key stays cheap however many there are. A dropped key starts again with a full bucket.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly store = new Map<string, { entry: BucketEntry; lastAccess: number }>();

  private sweptAt = 0;

  constructor(private readonly maxSize = 100_000) {}

  get(key: string): BucketEntry | undefined {
    const item = this.store.get(key);
    if (!item) return undefined;
    this.set(key, item.entry);
    return item.entry;
  }

  set(key: string, entry: BucketEntry): void {
    const now = Date.now();
    if (!this.store.delete(key)) this.makeRoom(now);
    this.store.set(key, { entry, lastAccess: now });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  /** Exposed for tests: get internal count of all entries. */
  internalCount(): number {
    return this.store.size;
  }

  private makeRoom(now: number): void {
    const full = this.store.size >= this.maxSize;
    if (!full && now - this.sweptAt < SWEEP_INTERVAL_MS) return;
    this.sweptAt = now;
    const keep = full ? this.maxSize - Math.max(1, Math.floor(this.maxSize / 100)) : this.maxSize;
    for (const [key, item] of this.store) {
      if (this.store.size <= keep && item.lastAccess >= now - IDLE_EXPIRY_MS) return;
      this.store.delete(key);
    }
  }
}

// ── Global store ─────────────────────────────────────────────────────

let _store: RateLimitStore = new MemoryRateLimitStore();

export function setRateLimitStore(store: RateLimitStore): void {
  _store = store;
}

export function getRateLimitStore(): RateLimitStore {
  return _store;
}

// ── IP resolution ───────────────────────────────────────────────────

/** `RATE_LIMIT_PER_CALLER=true`: every kind of caller has its own allowance. Anything else = off. */
export function perCallerRateLimits(): boolean {
  return process.env.RATE_LIMIT_PER_CALLER?.trim().toLowerCase() === 'true';
}

function plainIp(raw: string): string {
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/** The network a home or office IPv6 user gets (/64), as an address: one caller is one key. */
function ipv6Network(address: string): string {
  const [head, tail] = address.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  // An embedded dotted IPv4 tail fills two groups; it is never among the first four that are kept.
  const width = right.length + (right.at(-1)?.includes('.') ? 1 : 0);
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - width);
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right].slice(0, 4);
  return `${groups.map((group) => parseInt(group, 16).toString(16)).join(':')}::`;
}

/**
 * The address a request is limited by.
 *
 * With RATE_LIMIT_PER_CALLER on, a request that came through Fly's proxy is counted by the client
 * address the proxy reports in Fly-Client-IP. The proxy replaces whatever the client sent there. It
 * reaches a machine over IPv4 only, and other machines on the private network only over IPv6, so the
 * header is read only on a Fly machine and only from a peer that is IPv4 and not loopback. Everywhere
 * else it is ignored.
 *
 * Otherwise Express's `req.ip`: the socket peer, or, from a peer TRUSTED_PROXY names (loopback: the
 * API's own calls to itself), the address that peer passed on. X-Forwarded-For is never read here.
 */
export function getClientIp(req: Request): string {
  if (perCallerRateLimits() && process.env.FLY_MACHINE_ID) {
    const peer = plainIp(req.socket.remoteAddress ?? '');
    const reported = req.headers['fly-client-ip'];
    if (isIPv4(peer) && !peer.startsWith('127.') && typeof reported === 'string') {
      const address = plainIp(reported.trim());
      if (isIPv4(address)) return address;
      if (isIPv6(address)) return ipv6Network(address);
    }
  }
  // Normalize IPv4-mapped IPv6 so one client cannot obtain two buckets by
  // address representation alone.
  return plainIp(req.ip ?? req.socket.remoteAddress ?? 'unknown');
}

export function getUserKey(req: Request): string | null {
  return req.authUser?.id ?? null;
}

// ── Bucket operations ───────────────────────────────────────────────

/**
 * Compute tokens for a bucket given elapsed time.
 */
export function refillBucket(
  entry: BucketEntry,
  nowMs: number,
  config: RateLimitConfig,
): BucketEntry {
  const elapsedSec = (nowMs - entry.lastRefill) / 1000;
  const refillTokens = elapsedSec * (config.limit / config.windowSec);
  const tokens = Math.min(config.limit, entry.tokens + refillTokens);
  return { tokens, lastRefill: nowMs };
}

/**
 * Attempt to consume one token from a bucket.
 * Returns remaining tokens (negative if over limit).
 */
export function consumeToken(
  key: string,
  config: RateLimitConfig,
  nowMs: number = Date.now(),
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  let entry = _store.get(key);

  if (!entry) {
    entry = { tokens: config.limit - 1, lastRefill: nowMs };
    _store.set(key, entry);
    return { allowed: true, remaining: config.limit - 1, retryAfterSec: 0 };
  }

  // Refill
  entry = refillBucket(entry, nowMs, config);

  if (entry.tokens >= 1) {
    entry.tokens -= 1;
    _store.set(key, entry);
    return { allowed: true, remaining: Math.floor(entry.tokens), retryAfterSec: 0 };
  }

  // Over limit — compute Retry-After
  const tokensPerSec = config.limit / config.windowSec;
  const deficitSec = Math.ceil((1 - entry.tokens) / tokensPerSec);
  const retryAfterSec = Math.max(1, deficitSec);
  _store.set(key, entry);
  return { allowed: false, remaining: 0, retryAfterSec };
}

/** Give back a request that was spent from `key` and turned out not to count. */
export function returnToken(key: string, config: RateLimitConfig, nowMs: number = Date.now()): void {
  const entry = _store.get(key);
  // No entry: it was idle for so long that the bucket is full again.
  if (!entry) return;
  const now = refillBucket(entry, nowMs, config);
  _store.set(key, { ...now, tokens: Math.min(config.limit, now.tokens + 1) });
}

/** Spend one request from `key`. Over the limit: answer 429 with Retry-After and return false. */
export function spendOrRefuse(res: Response, key: string, config: RateLimitConfig): boolean {
  const result = consumeToken(key, config);
  res.setHeader('X-RateLimit-Limit', config.limit);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, result.remaining));
  if (result.allowed) return true;
  // Integer Retry-After per spec
  const retryAfter = Math.ceil(result.retryAfterSec);
  res.setHeader('Retry-After', String(retryAfter));
  res.status(429).json({
    error: {
      type: 'rate_limit_exceeded',
      message: 'Too many requests. Please try again later.',
      retry_after_seconds: retryAfter,
    },
  });
  return false;
}

// ── Middleware factory ──────────────────────────────────────────────

export interface RateLimitMiddlewareOptions {
  /** Limit config. */
  config: RateLimitConfig;
  /** Optional key prefix for grouping (e.g., "api:roles:") */
  prefix?: string;
  /** Whether to use authenticated user key instead of IP. */
  useUserKey?: boolean;
  /** Only answers with this status count: with any other, the request is given back when the answer ends. */
  countsOnly?: number;
  /** Override client IP resolution (for testing). */
  getIpOverride?: (req: Request) => string;
}

/**
 * Create Express middleware that enforces token-bucket rate limiting.
 *
 * Responds with 429 + Retry-After header when limit exceeded.
 */
export function createRateLimitMiddleware(opts: RateLimitMiddlewareOptions) {
  const { config, prefix = 'rl:', useUserKey = false, countsOnly, getIpOverride } = opts;

  return (req: Request, res: Response, next: NextFunction): void => {
    let key: string;
    if (useUserKey && req.authUser?.id) {
      key = `${prefix}user:${req.authUser.id}`;
    } else {
      const ip = getIpOverride ? getIpOverride(req) : getClientIp(req);
      key = `${prefix}${ip}`;
    }

    if (!spendOrRefuse(res, key, config)) return;
    if (countsOnly !== undefined) {
      let done = false;
      // 'finish' for an answer that was sent, 'close' for a caller who left before it.
      const settle = (): void => {
        if (done) return;
        done = true;
        if (res.statusCode !== countsOnly) returnToken(key, config);
      };
      res.once('finish', settle);
      res.once('close', settle);
    }
    next();
  };
}
