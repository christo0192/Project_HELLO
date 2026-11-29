/** S06 fix round (S06-DRK-2): the small in-process cache behind the two anonymous GETs. */
import { describe, expect, it } from 'vitest';
import { createR1PublicReadCache, readR1PublicCached, R1_PUBLIC_READ_CACHE_MAX_KEYS } from '../lib/r1/meet/public/read-cache.js';
import { r1MeetThrottleDigest, R1_MEET_READ_IP_LIMIT } from '../lib/r1/meet/public/tokens.js';

const source = { ['WORKER_CONTEXT_SECRET']: 'cache-' + 'c'.repeat(40) };

describe('createR1PublicReadCache', () => {
  it('serves a success for its lifetime only, by the monotonic clock', async () => {
    const cache = createR1PublicReadCache<string>(5000);
    expect(cache.peek('k', 0)).toBeUndefined();
    expect(await cache.load('k', 100, async () => 'v1')).toBe('v1');
    expect(cache.peek('k', 5099)).toBe('v1');
    expect(cache.peek('k', 5100)).toBeUndefined();
    // A clock that goes backwards never serves an entry from the "future".
    await cache.load('k', 6000, async () => 'v2');
    expect(cache.peek('k', 5999)).toBeUndefined();
  });
  it('shares one load in flight per key and never caches a failure', async () => {
    const cache = createR1PublicReadCache<number>(5000);
    let loads = 0, release: (value: number) => void = () => {};
    const read = () => { loads++; return new Promise<number>((resolve) => { release = resolve; }); };
    const both = Promise.all([cache.load('k', 0, read), cache.load('k', 0, read)]);
    await Promise.resolve(); await Promise.resolve();
    release(7);
    expect(await both).toEqual([7, 7]); expect(loads).toBe(1);
    const failing = createR1PublicReadCache<number>(5000);
    await expect(failing.load('k', 0, async () => { throw new Error('down'); })).rejects.toThrow('down');
    expect(failing.peek('k', 1)).toBeUndefined();
    await expect(failing.load('k', 1, () => { throw new Error('sync'); })).rejects.toThrow('sync');
    expect(await failing.load('k', 2, async () => 3)).toBe(3);
  });
  it('holds a bounded number of keys and clear() drops values and a load that predates it', async () => {
    const cache = createR1PublicReadCache<string>(5000);
    for (let i = 0; i <= R1_PUBLIC_READ_CACHE_MAX_KEYS; i++) await cache.load(`k${i}`, 0, async () => `v${i}`);
    expect(cache.peek('k0', 1)).toBeUndefined();
    expect(cache.peek(`k${R1_PUBLIC_READ_CACHE_MAX_KEYS}`, 1)).toBe(`v${R1_PUBLIC_READ_CACHE_MAX_KEYS}`);
    let release: (value: string) => void = () => {};
    const pending = cache.load('late', 0, () => new Promise<string>((resolve) => { release = resolve; }));
    await Promise.resolve();
    cache.clear();
    release('stale');
    expect(await pending).toBe('stale');
    expect(cache.peek('late', 1)).toBeUndefined();
    expect(cache.peek(`k${R1_PUBLIC_READ_CACHE_MAX_KEYS}`, 1)).toBeUndefined();
  });
  it('refuses a lifetime that is not a positive number', () => {
    for (const bad of [0, -1, NaN, Infinity]) expect(() => createR1PublicReadCache(bad)).toThrow();
  });
});

describe('readR1PublicCached', () => {
  function harness(over: number[] = []) {
    const hits: { keys: readonly string[]; limits: readonly number[] }[] = [];
    let clock = 0;
    const miss = {
      cache: createR1PublicReadCache<string>(5000), monotonicNow: () => clock, ip: '192.0.2.4',
      store: { throttleHit: async (i: { keys: readonly string[]; limits: readonly number[] }) => { hits.push(i); return { status: 'ok' as const, over }; } },
    };
    const context = { now: () => Date.parse('2030-01-01T03:00:00Z'), check: () => {}, source };
    return { hits, miss, context, tick: (ms: number) => { clock += ms; } };
  }
  it('a hit spends nothing; a miss spends the read_ip bucket once, then loads', async () => {
    const h = harness();
    let loads = 0;
    const read = async () => { loads++; return 'grid'; };
    expect(await readR1PublicCached(h.miss as never, 'k', h.context, read)).toBe('grid');
    expect(await readR1PublicCached(h.miss as never, 'k', h.context, read)).toBe('grid');
    expect(loads).toBe(1);
    expect(h.hits).toEqual([{ keys: [r1MeetThrottleDigest('read_ip', '192.0.2.4', source)], limits: [R1_MEET_READ_IP_LIMIT],
      windowSec: 3600, nowIso: '2030-01-01T03:00:00.000Z' }]);
    h.tick(5000);
    await readR1PublicCached(h.miss as never, 'k', h.context, read);
    expect(loads).toBe(2); expect(h.hits).toHaveLength(2);
  });
  it('over the limit: null and no load', async () => {
    const h = harness([0]);
    let loads = 0;
    expect(await readR1PublicCached(h.miss as never, 'k', h.context, async () => { loads++; return 'grid'; })).toBeNull();
    expect(loads).toBe(0);
  });
});
