/**
 * Short in-process caches for the two anonymous GETs (S06 fix round, S06-DRK-2). The slot grid and
 * the consent notice hold no personal data and change rarely, so one answer can serve every visitor
 * for a few seconds: a burst of GETs costs at most one database read per key and window, and at most
 * one read is in flight per key (later callers share it). Each cache is small (a handful of keys),
 * time-bounded by the monotonic clock, never stores a failure, and lives in one router instance.
 */

import type { R1MeetPublicStore } from './store.js';
import { r1MeetThrottleDigest, R1_MEET_READ_IP_LIMIT } from './tokens.js';

export const R1_PUBLIC_READ_CACHE_MAX_KEYS = 4;

export interface R1PublicReadCache<T> {
  /** The value cached for `key` when it is younger than the cache's lifetime, else undefined. */
  peek(key: string, nowMs: number): T | undefined;
  /** Load `key` once (callers in flight share the load) and cache a success for the lifetime. */
  load(key: string, nowMs: number, read: () => Promise<T>): Promise<T>;
  /** Forget every key (a commit changed what the cached answers show). */
  clear(): void;
}

export function createR1PublicReadCache<T>(lifetimeMs: number): R1PublicReadCache<T> {
  if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0) throw new Error('r1_public_read_cache_lifetime');
  const values = new Map<string, { readonly value: T; readonly at: number }>();
  const loads = new Map<string, Promise<T>>();
  let generation = 0;
  return Object.freeze({
    peek(key: string, nowMs: number): T | undefined {
      const entry = values.get(key);
      if (entry === undefined) return undefined;
      const age = nowMs - entry.at;
      if (!Number.isFinite(age) || age < 0 || age >= lifetimeMs) {
        values.delete(key);
        return undefined;
      }
      return entry.value;
    },
    load(key: string, nowMs: number, read: () => Promise<T>): Promise<T> {
      const running = loads.get(key);
      if (running !== undefined) return running;
      const started = generation;
      // Deferred one tick, so `promise` is assigned before the finally below can run.
      const promise: Promise<T> = Promise.resolve().then(async () => {
        try {
          const value = await read();
          // A clear() while this read ran means it may predate a commit: answer it, do not keep it.
          if (started === generation) {
            values.delete(key);
            while (values.size >= R1_PUBLIC_READ_CACHE_MAX_KEYS) values.delete(values.keys().next().value as string);
            values.set(key, Object.freeze({ value, at: nowMs }));
          }
          return value;
        } finally {
          if (loads.get(key) === promise) loads.delete(key);
        }
      });
      loads.set(key, promise);
      return promise;
    },
    clear(): void {
      generation++;
      values.clear();
      loads.clear();
    },
  });
}

/** What a cached GET needs to spend the caller's per-IP read bucket on a cache miss. */
export interface R1PublicReadMiss<T> {
  readonly cache: R1PublicReadCache<T>;
  readonly monotonicNow: () => number;
  /** Resolved by getClientIp(req), never a raw forwarded header. */
  readonly ip: string;
  readonly store: Pick<R1MeetPublicStore, 'throttleHit'>;
}

/**
 * The cached value, or (on a miss) the per-IP `read_ip` bucket and then one shared load. Only a miss
 * touches the database, so a hit writes no throttle row. Answers null when the IP is over its limit
 * (or the bucket answer is not ok); a database failure throws.
 */
export async function readR1PublicCached<T>(miss: R1PublicReadMiss<T>, key: string,
  context: { readonly now: () => number; readonly check: () => void; readonly source?: NodeJS.ProcessEnv },
  read: () => Promise<T>): Promise<T | null> {
  const hit = miss.cache.peek(key, miss.monotonicNow());
  if (hit !== undefined) return hit;
  const bucket = r1MeetThrottleDigest('read_ip', miss.ip, context.source);
  if (bucket !== null) {
    context.check();
    const answer = await miss.store.throttleHit({ keys: [bucket], limits: [R1_MEET_READ_IP_LIMIT], windowSec: 3600,
      nowIso: new Date(context.now()).toISOString() });
    context.check();
    if (answer.status !== 'ok' || answer.over.length > 0) return null;
  }
  return miss.cache.load(key, miss.monotonicNow(), read);
}
