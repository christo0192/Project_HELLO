/**
 * M064 independent tests (WP-T1): the caller-line pool,
 * `integrations/phone-caller-lines/pool.ts` (`rendezvousPick`,
 * `createPhoneCallerLinePool`, `POOL_STALE_MS`).
 *
 * Written blind from design-v4 §2.2, §5.7 and §8 AC-A6, AC-A7:
 *   - rendezvousPick: score = sha256 hex of `${numberDigest}:${line.id}`,
 *     highest wins (string compare), ties to the smaller id; lines whose
 *     trunkId fails ^[A-Za-z0-9_]{1,128}$ are skipped; empty -> null; pure.
 *   - the pool calls `list_phone_caller_lines`, caches ttlMs (default 30 000);
 *     an RPC error or malformed rows -> the LAST GOOD rows while that read is
 *     at most staleMs old (default POOL_STALE_MS = 600 000); never a good read,
 *     or one older than staleMs -> null; a good read of zero rows -> null at
 *     once. Ages on opts.clock.
 *
 * The expected winner is recomputed here with node:crypto, independently.
 * Digests are sha256 of built values, never of a real number.
 *
 * Rulings applied (amendment S7 and the coordinator's clarification): a
 * failed read is not repeated until ttlMs after that attempt; a pick at
 * exactly ttlMs after the last read reads again; a pick at exactly staleMs
 * after the last good read is still served; a malformed read = data not an
 * array, or a row without a string id or a string livekit_trunk_id; a row
 * whose trunk id only fails the pattern is skipped at pick time.
 *
 * Orchestrator amendment O1: each read is bounded by readTimeoutMs (default
 * POOL_READ_TIMEOUT_MS = 3000); a read that has not answered by then is a
 * failed read; pick never throws and never waits longer than the limit; a
 * late answer never replaces rows from a newer good read. The abortSignal
 * method may be offered by a fake but is not required to be called.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  rendezvousPick,
  createPhoneCallerLinePool,
  POOL_READ_TIMEOUT_MS,
  POOL_STALE_MS,
  STAMP_TIMEOUT_MS,
  type PhoneCallerLinePick,
} from '../integrations/phone-caller-lines/pool.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
/** Digest of a BUILT number '+919' + 9 digits. */
const digestOf = (i: number) => sha('+91' + '9' + String(i).padStart(9, '0'));
const DIGESTS = Array.from({ length: 1000 }, (_, i) => digestOf(i + 1));

const L1 = { id: '11111111-1111-4111-8111-111111111111', trunkId: 'ST_line1' };
const L2 = { id: '22222222-2222-4222-8222-222222222222', trunkId: 'ST_line2' };
const L3 = { id: '33333333-3333-4333-8333-333333333333', trunkId: 'ST_line3' };

const TRUNK_RE = /^[A-Za-z0-9_]{1,128}$/;
function expectedPick(d: string, lines: readonly { id: string; trunkId: string }[]): PhoneCallerLinePick | null {
  let best: { id: string; trunkId: string; score: string } | null = null;
  for (const l of lines) {
    if (!TRUNK_RE.test(l.trunkId)) continue;
    const score = sha(`${d}:${l.id}`);
    if (best === null || score > best.score || (score === best.score && l.id < best.id)) {
      best = { ...l, score };
    }
  }
  return best === null ? null : { lineId: best.id, trunkId: best.trunkId };
}

describe('M064 constants', () => {
  it('POOL_STALE_MS is 10 minutes and STAMP_TIMEOUT_MS is 1.5 s', () => {
    expect(POOL_STALE_MS).toBe(600_000);
    expect(STAMP_TIMEOUT_MS).toBe(1500);
  });
});

describe('M064 rendezvousPick (AC-A6)', () => {
  it('picks exactly the highest sha256(`${digest}:${id}`) line, shaped { lineId, trunkId }', () => {
    for (const d of DIGESTS.slice(0, 300)) {
      expect(rendezvousPick(d, [L1, L2, L3])).toEqual(expectedPick(d, [L1, L2, L3]));
    }
    const one = rendezvousPick(DIGESTS[0], [L1, L2]);
    expect(Object.keys(one!).sort()).toEqual(['lineId', 'trunkId']);
  });

  it('is deterministic and does not depend on the order of the lines', () => {
    for (const d of DIGESTS.slice(0, 200)) {
      const a = rendezvousPick(d, [L1, L2, L3]);
      expect(rendezvousPick(d, [L3, L1, L2])).toEqual(a);
      expect(rendezvousPick(d, [L2, L3, L1])).toEqual(a);
      expect(rendezvousPick(d, [L1, L2, L3])).toEqual(a);
    }
  });

  it('does not mutate its input', () => {
    const lines = Object.freeze([Object.freeze({ ...L1 }), Object.freeze({ ...L2 })]);
    expect(() => rendezvousPick(DIGESTS[1], lines)).not.toThrow();
  });

  it('1,000 built digests over 2 lines: each line gets 40-60%', () => {
    let n1 = 0;
    for (const d of DIGESTS) if (rendezvousPick(d, [L1, L2])!.lineId === L1.id) n1 += 1;
    expect(n1).toBeGreaterThanOrEqual(400);
    expect(n1).toBeLessThanOrEqual(600);
  });

  it('removing a line moves only the digests that had it', () => {
    let moved = 0;
    for (const d of DIGESTS) {
      const before = rendezvousPick(d, [L1, L2, L3])!;
      const after = rendezvousPick(d, [L1, L3])!;
      if (before.lineId !== L2.id) {
        expect(after, d).toEqual(before);
      } else {
        moved += 1;
        expect([L1.id, L3.id]).toContain(after.lineId);
      }
    }
    expect(moved).toBeGreaterThan(0);
  });

  it('adding a line moves digests only onto the new line', () => {
    for (const d of DIGESTS) {
      const before = rendezvousPick(d, [L1, L2])!;
      const after = rendezvousPick(d, [L1, L2, L3])!;
      if (after.lineId !== L3.id) expect(after, d).toEqual(before);
    }
  });

  it('one line: everybody gets it; zero lines: null', () => {
    for (const d of DIGESTS.slice(0, 50)) expect(rendezvousPick(d, [L2])).toEqual({ lineId: L2.id, trunkId: L2.trunkId });
    expect(rendezvousPick(DIGESTS[0], [])).toBeNull();
  });

  it('a line with a bad trunk id is never picked (space, dash, empty, 129 chars, unicode)', () => {
    const bads = ['bad id', 'ST-dash', '', 'T'.repeat(129), 'ST_ü', 'ST_1;DROP', 'ST_1\n'];
    for (const trunkId of bads) {
      const bad = { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', trunkId };
      for (const d of DIGESTS.slice(0, 100)) {
        const p = rendezvousPick(d, [L1, bad]);
        expect(p, JSON.stringify(trunkId)).toEqual({ lineId: L1.id, trunkId: L1.trunkId });
      }
      expect(rendezvousPick(DIGESTS[0], [bad]), JSON.stringify(trunkId)).toBeNull();
    }
  });

  it('a 128-character trunk id is accepted', () => {
    const long = { id: L3.id, trunkId: 'T'.repeat(128) };
    expect(rendezvousPick(DIGESTS[0], [long])).toEqual({ lineId: L3.id, trunkId: long.trunkId });
  });

  it('equal scores (the same id twice) resolve deterministically to that id', () => {
    const twinA = { id: L1.id, trunkId: 'ST_a' };
    const twinB = { id: L1.id, trunkId: 'ST_b' };
    const p = rendezvousPick(DIGESTS[3], [twinA, twinB]);
    expect(p?.lineId).toBe(L1.id);
  });
});

// ── The pool ────────────────────────────────────────────────────────────
type Answer = { data?: unknown; error?: unknown } | 'reject' | 'throw';
function dbRow(l: { id: string; trunkId: string }) {
  return { id: l.id, livekit_trunk_id: l.trunkId, number_sha256: sha(`line:${l.id}`) };
}
function fakeClient(initial: Answer) {
  let answer: Answer = initial;
  const rpc = vi.fn((_name: string, _args?: unknown) => {
    if (answer === 'throw') throw new Error('client exploded');
    const p: Promise<unknown> & { abortSignal?: unknown } =
      answer === 'reject'
        ? Promise.reject(new Error('network'))
        : Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null });
    p.abortSignal = () => p;
    return p;
  });
  return {
    client: { rpc } as unknown as SupabaseClient,
    rpc,
    set(a: Answer) {
      answer = a;
    },
  };
}
const GOOD_12: Answer = { data: [dbRow(L1), dbRow(L2)] };
const GOOD_1: Answer = { data: [dbRow(L1)] };
const ERR: Answer = { error: { message: 'boom' } };

describe('M064 pool: reads and cache (AC-A7)', () => {
  it('calls list_phone_caller_lines and picks with rendezvousPick over the rows', async () => {
    const f = fakeClient(GOOD_12);
    let t = 1_000_000;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    for (const d of DIGESTS.slice(0, 20)) {
      expect(await pool.pick(d)).toEqual(rendezvousPick(d, [L1, L2]));
    }
    expect(f.rpc).toHaveBeenCalledTimes(1);
    expect(f.rpc.mock.calls[0][0]).toBe('list_phone_caller_lines');
    // A function without arguments: no second argument, or an empty object.
    const args = f.rpc.mock.calls[0][1];
    expect(args === undefined || (typeof args === 'object' && args !== null && Object.keys(args).length === 0)).toBe(true);
    t += 1;
  });

  it('two picks within 30 s -> one RPC; exactly 30 s after the read -> a second RPC (default ttl)', async () => {
    const f = fakeClient(GOOD_12);
    let t = 5_000_000;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    await pool.pick(DIGESTS[0]);
    t += 29_999;
    await pool.pick(DIGESTS[1]);
    expect(f.rpc).toHaveBeenCalledTimes(1);
    t += 1; // exactly ttlMs after the read
    await pool.pick(DIGESTS[2]);
    expect(f.rpc).toHaveBeenCalledTimes(2);
  });

  it('a custom ttlMs is honoured', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { ttlMs: 1000, clock: () => t });
    await pool.pick(DIGESTS[0]);
    t = 999;
    await pool.pick(DIGESTS[0]);
    expect(f.rpc).toHaveBeenCalledTimes(1);
    t = 1000;
    await pool.pick(DIGESTS[0]);
    expect(f.rpc).toHaveBeenCalledTimes(2);
  });

  it('a newer good read replaces the cached rows (a removed line stops being picked)', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const before = await Promise.all(DIGESTS.slice(0, 60).map((d) => pool.pick(d)));
    expect(before.some((p) => p?.lineId === L2.id)).toBe(true);
    f.set(GOOD_1);
    t = 31_000;
    await pool.pick(DIGESTS[0]);
    for (const d of DIGESTS.slice(0, 60)) {
      expect(await pool.pick(d)).toEqual({ lineId: L1.id, trunkId: L1.trunkId });
    }
  });

  it('one line, many digests: everybody gets that line', async () => {
    const f = fakeClient(GOOD_1);
    const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
    for (const d of DIGESTS.slice(0, 30)) expect(await pool.pick(d)).toEqual({ lineId: L1.id, trunkId: L1.trunkId });
  });
});

describe('M064 pool: failures fail closed (AC-A7)', () => {
  it('RPC error with no earlier good read -> null', async () => {
    const f = fakeClient(ERR);
    const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
    expect(await pool.pick(DIGESTS[0])).toBeNull();
  });

  it('a rejected or synchronously throwing client -> null, never a throw', async () => {
    for (const a of ['reject', 'throw'] as const) {
      const f = fakeClient(a);
      const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
      await expect(pool.pick(DIGESTS[0]), a).resolves.toBeNull();
    }
  });

  it('malformed rows with no earlier good read -> null', async () => {
    for (const data of [{ not: 'a list' }, 'rows', 7, [{ id: 5, livekit_trunk_id: 'ST_x' }], [{ id: L1.id }], [null]]) {
      const f = fakeClient({ data });
      const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
      expect(await pool.pick(DIGESTS[0]), JSON.stringify(data)).toBeNull();
    }
  });

  it('after a good read: an error at +31 s serves the last good rows, up to POOL_STALE_MS, then null', async () => {
    const f = fakeClient(GOOD_12);
    let t = 10_000_000;
    const t0 = t;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const d = DIGESTS[7];
    const good = rendezvousPick(d, [L1, L2]);
    expect(await pool.pick(d)).toEqual(good);

    f.set(ERR);
    t = t0 + 31_000;
    expect(await pool.pick(d)).toEqual(good);

    t = t0 + POOL_STALE_MS; // exactly 10 minutes after the good read: still served
    expect(await pool.pick(d)).toEqual(good);

    t = t0 + POOL_STALE_MS + 1; // 1 ms later: fail closed
    expect(await pool.pick(d)).toBeNull();
    expect(await pool.pick(DIGESTS[8])).toBeNull();

    // A later good read restores picks.
    f.set(GOOD_12);
    t = t0 + POOL_STALE_MS + 1 + 30_001;
    expect(await pool.pick(d)).toEqual(good);
  });

  it('after a good read: malformed rows at +31 s are treated like an error (last good rows served)', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const d = DIGESTS[11];
    const good = rendezvousPick(d, [L1, L2]);
    await pool.pick(d);
    for (const bad of [{ data: { not: 'a list' } }, { data: [{ id: 99 }] }, { data: [{ id: L1.id, livekit_trunk_id: 42 }] }]) {
      f.set(bad);
      t += 31_000;
      expect(await pool.pick(d), JSON.stringify(bad)).toEqual(good);
    }
  });

  it('a custom staleMs is honoured on both sides of the boundary', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { ttlMs: 100, staleMs: 5_000, clock: () => t });
    const d = DIGESTS[2];
    const good = rendezvousPick(d, [L1, L2]);
    await pool.pick(d);
    f.set(ERR);
    t = 5_000;
    expect(await pool.pick(d)).toEqual(good);
    t = 5_001;
    expect(await pool.pick(d)).toBeNull();
  });

  it('the stale window counts from the last GOOD read, not from the last attempt', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const d = DIGESTS[4];
    await pool.pick(d);
    f.set(ERR);
    // Many failed retries along the way must not extend the window.
    for (t = 31_000; t <= POOL_STALE_MS; t += 31_000) await pool.pick(d);
    t = POOL_STALE_MS + 1;
    expect(await pool.pick(d)).toBeNull();
  });
});

describe('M064 pool: a good read of zero rows (AC-A7)', () => {
  it('zero rows -> null at once, not the older rows', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    expect(await pool.pick(DIGESTS[0])).not.toBeNull();
    f.set({ data: [] });
    t = 31_000;
    expect(await pool.pick(DIGESTS[0])).toBeNull();
    expect(await pool.pick(DIGESTS[1])).toBeNull();
  });

  it('an error after an empty good read does not resurrect the older rows', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    await pool.pick(DIGESTS[0]);
    f.set({ data: [] });
    t = 31_000;
    expect(await pool.pick(DIGESTS[0])).toBeNull();
    f.set(ERR);
    t = 62_000;
    expect(await pool.pick(DIGESTS[0])).toBeNull();
  });

  it('zero rows on the very first read -> null', async () => {
    const f = fakeClient({ data: [] });
    const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
    expect(await pool.pick(DIGESTS[0])).toBeNull();
  });

  it('a row whose trunk id only fails the pattern is skipped at pick time; the read is still good', async () => {
    const BAD = { id: 'line-bad-0000', trunkId: 'ST-dash' };
    const f = fakeClient({ data: [dbRow(L1), dbRow(BAD)] });
    const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
    for (const d of DIGESTS.slice(0, 40)) {
      expect(await pool.pick(d)).toEqual({ lineId: L1.id, trunkId: L1.trunkId });
    }
  });

  it('after a good read, a read whose only row has a pattern-failing trunk id is a good read (null at once, older rows not served)', async () => {
    const f = fakeClient(GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    expect(await pool.pick(DIGESTS[0])).not.toBeNull();
    f.set({ data: [dbRow({ id: L1.id, trunkId: 'bad id' })] });
    t = 31_000;
    expect(await pool.pick(DIGESTS[0])).toBeNull();
  });

  it('rows whose trunk ids are all invalid: a good read, nothing pickable -> null', async () => {
    const f = fakeClient({ data: [dbRow({ id: L1.id, trunkId: 'bad id' })] });
    const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
    expect(await pool.pick(DIGESTS[0])).toBeNull();
  });
});

// ── O1: the bounded read ────────────────────────────────────────────────
describe('M064 pool: each read is bounded (amendment O1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A client whose answers are queued per call; 'hang' never settles until released. */
  function scriptedClient(withAbort: boolean) {
    type Settle = (v: { data: unknown; error: unknown }) => void;
    const script: (Answer | 'hang')[] = [];
    const pending: Settle[] = [];
    const rpc = vi.fn((_name: string, _args?: unknown) => {
      const a = script.shift() ?? ERR;
      let p: Promise<{ data: unknown; error: unknown }>;
      if (a === 'hang') p = new Promise((resolve) => pending.push(resolve));
      else if (a === 'reject') p = Promise.reject(new Error('network'));
      else if (a === 'throw') throw new Error('client exploded');
      else p = Promise.resolve({ data: a.data ?? null, error: a.error ?? null });
      return withAbort ? Object.assign(p, { abortSignal: (_s: AbortSignal) => p }) : p;
    });
    return {
      client: { rpc } as never as SupabaseClient,
      rpc,
      next(...a: (Answer | 'hang')[]) {
        script.push(...a);
      },
      release(i: number, v: { data: unknown; error: unknown }) {
        pending[i](v);
      },
    };
  }
  async function microtasks(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  }

  it('POOL_READ_TIMEOUT_MS is 3 s', () => {
    expect(POOL_READ_TIMEOUT_MS).toBe(3000);
  });

  for (const withAbort of [true, false]) {
    const label = withAbort ? 'builder with abortSignal' : 'plain promise';
    it(`a first read that never settles: pick still pending at 2,999 ms, null at 3,000 ms (${label})`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const f = scriptedClient(withAbort);
      f.next('hang');
      const pool = createPhoneCallerLinePool(f.client, { clock: () => 0 });
      let out: PhoneCallerLinePick | null | 'pending' = 'pending';
      const p = pool.pick(DIGESTS[0]).then((v) => {
        out = v;
      });
      await microtasks();
      await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS - 1);
      expect(out).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(out).toBeNull();
    });
  }

  it('after a good read, a read that hangs at +31 s: the last good rows are served once the limit passes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = scriptedClient(true);
    f.next(GOOD_12, 'hang');
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const d = DIGESTS[5];
    const good = rendezvousPick(d, [L1, L2]);
    expect(await pool.pick(d)).toEqual(good);
    t = 31_000;
    const p = pool.pick(d);
    await microtasks();
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await expect(p).resolves.toEqual(good);
  });

  it('a custom readTimeoutMs bounds the read on both sides of the limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = scriptedClient(false);
    f.next('hang');
    const pool = createPhoneCallerLinePool(f.client, { readTimeoutMs: 250, clock: () => 0 });
    let settled = false;
    const p = pool.pick(DIGESTS[0]).then((v) => {
      settled = true;
      return v;
    });
    await microtasks();
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBeNull();
  });

  it('a timed-out read is a failed read: with no good read ever, picks inside the ttl stay null without waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = scriptedClient(true);
    f.next('hang', GOOD_12);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    const p = pool.pick(DIGESTS[0]);
    await microtasks();
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    expect(await p).toBeNull();
    t = 10_000; // inside ttlMs of that attempt: no new read is needed to answer
    expect(await pool.pick(DIGESTS[1])).toBeNull();
    t = 30_000; // ttlMs after the failed attempt: a new read, which is good
    expect(await pool.pick(DIGESTS[1])).toEqual(rendezvousPick(DIGESTS[1], [L1, L2]));
  });

  it('a late answer never replaces rows from a newer good read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = scriptedClient(true);
    f.next(GOOD_12, 'hang', GOOD_1);
    let t = 0;
    const pool = createPhoneCallerLinePool(f.client, { clock: () => t });
    await pool.pick(DIGESTS[0]); // good read: L1 + L2
    t = 31_000;
    const p = pool.pick(DIGESTS[0]); // hangs, then times out
    await microtasks();
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await p;
    t = 70_000;
    await pool.pick(DIGESTS[0]); // newer good read: L1 only
    // The hung request finally answers with L2 only.
    f.release(0, { data: [dbRow(L2)], error: null });
    await microtasks();
    await vi.advanceTimersByTimeAsync(0);
    t = 70_001; // inside the ttl: the cache answers
    for (const d of DIGESTS.slice(0, 40)) {
      expect(await pool.pick(d)).toEqual({ lineId: L1.id, trunkId: L1.trunkId });
    }
  });
});
