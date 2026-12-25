/**
 * M064 WP-A — the caller-line pool, the dial stamp, the two switches and the
 * one due-loop classification (design-v4 §2.1, §2.2, §2.3 hunk 2; AC-A2,
 * AC-A6, AC-A7, AC-A8, AC-A12, AC-A13).
 *
 * Every number here is BUILT: candidate digests are sha256 of made-up strings,
 * line ids are made-up uuids, trunk ids are made-up `ST_` values. No clock is
 * real: the pool reads an injected clock and the stamp's timer is faked.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  POOL_READ_TIMEOUT_MS,
  POOL_STALE_MS,
  STAMP_TIMEOUT_MS,
  createPhoneCallerLinePool,
  createPhoneDialStamp,
  rendezvousPick,
} from '../integrations/phone-caller-lines/pool.js';
import { loadPhoneDialConfig } from '../integrations/livekit-phone-dial/config.js';
import { PHONE_DIAL_REFUSALS } from '../integrations/livekit-phone-dial/dial.js';
import {
  PHONE_DUE_CODE_CLASS,
  PHONE_DUE_ROW_REFUSALS,
  phoneDueCodeClass,
} from '../lib/phone-runtime/due-loop.js';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
/** A built candidate digest — the digest of a made-up label, never of a number. */
const digest = (i: number): string => sha(`m064-built-candidate-${i}`);

const LINE_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const LINE_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const LINE_C = '0c0c0c0c-0000-4000-8000-00000000000c';
const LINES_AB = [
  { id: LINE_A, trunkId: 'ST_a' },
  { id: LINE_B, trunkId: 'ST_b' },
];

afterEach(() => {
  vi.useRealTimers();
});

// ═══════════════════════════════════════════════════════════════════════
// rendezvousPick (AC-A6)
// ═══════════════════════════════════════════════════════════════════════

describe('rendezvousPick', () => {
  it('scores each line as sha256(`${digest}:${id}`) and the highest wins', () => {
    const d = digest(1);
    const pick = rendezvousPick(d, LINES_AB);
    const scoreA = sha(`${d}:${LINE_A}`);
    const scoreB = sha(`${d}:${LINE_B}`);
    const expected = scoreA > scoreB ? { lineId: LINE_A, trunkId: 'ST_a' } : { lineId: LINE_B, trunkId: 'ST_b' };
    expect(pick).toEqual(expected);
  });

  it('is deterministic and does not depend on the order of the lines', () => {
    for (let i = 0; i < 200; i += 1) {
      const d = digest(i);
      const first = rendezvousPick(d, LINES_AB);
      expect(rendezvousPick(d, LINES_AB)).toEqual(first);
      expect(rendezvousPick(d, [...LINES_AB].reverse())).toEqual(first);
    }
  });

  it('spreads 1,000 built digests over 2 lines within 40–60% each', () => {
    let a = 0;
    for (let i = 0; i < 1000; i += 1) {
      const pick = rendezvousPick(digest(i), LINES_AB);
      expect(pick).not.toBeNull();
      if (pick!.lineId === LINE_A) a += 1;
    }
    expect(a).toBeGreaterThanOrEqual(400);
    expect(a).toBeLessThanOrEqual(600);
  });

  it('removing a line moves only the digests that had it', () => {
    const three = [...LINES_AB, { id: LINE_C, trunkId: 'ST_c' }];
    let moved = 0;
    for (let i = 0; i < 1000; i += 1) {
      const before = rendezvousPick(digest(i), three)!;
      const after = rendezvousPick(digest(i), LINES_AB)!;
      if (before.lineId === LINE_C) {
        moved += 1;
        expect([LINE_A, LINE_B]).toContain(after.lineId);
      } else {
        expect(after).toEqual(before);
      }
    }
    // Non-vacuity: the removed line did hold some digests.
    expect(moved).toBeGreaterThan(0);
  });

  it('never picks a line whose trunk id fails the trunk class', () => {
    const lines = [
      { id: LINE_A, trunkId: 'bad id' },
      { id: LINE_B, trunkId: 'ST_b' },
      { id: LINE_C, trunkId: 'ST-dash' },
    ];
    for (let i = 0; i < 300; i += 1) {
      expect(rendezvousPick(digest(i), lines)).toEqual({ lineId: LINE_B, trunkId: 'ST_b' });
    }
    expect(rendezvousPick(digest(1), [{ id: LINE_A, trunkId: 'bad id' }])).toBeNull();
    expect(rendezvousPick(digest(1), [{ id: LINE_A, trunkId: 'x'.repeat(129) }])).toBeNull();
    expect(rendezvousPick(digest(1), [{ id: LINE_A, trunkId: '' }])).toBeNull();
  });

  it('empty → null', () => {
    expect(rendezvousPick(digest(1), [])).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// createPhoneCallerLinePool (AC-A7)
// ═══════════════════════════════════════════════════════════════════════

type RpcAnswer = { data: unknown; error: unknown } | Error;

function poolClient(answers: RpcAnswer[]) {
  const queue = [...answers];
  const rpc = vi.fn(async (_name: string, _args?: unknown) => {
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
  return { rpc, client: { rpc } as unknown as SupabaseClient };
}

const ROWS_AB = [
  { id: LINE_A, livekit_trunk_id: 'ST_a', number_sha256: 'a'.repeat(64) },
  { id: LINE_B, livekit_trunk_id: 'ST_b', number_sha256: 'b'.repeat(64) },
];
const GOOD = { data: ROWS_AB, error: null };
const RPC_ERROR = { data: null, error: { message: 'boom' } };

describe('createPhoneCallerLinePool', () => {
  it('calls list_phone_caller_lines and picks by rendezvous over the rows', async () => {
    const { rpc, client } = poolClient([GOOD]);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    const d = digest(7);
    expect(await pool.pick(d)).toEqual(rendezvousPick(d, LINES_AB));
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][0]).toBe('list_phone_caller_lines');
  });

  it('two picks within 30 s → one RPC; a pick at 30 s reads again', async () => {
    let now = 1_000_000;
    const { rpc, client } = poolClient([GOOD]);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    await pool.pick(digest(1));
    now += 29_999;
    await pool.pick(digest(2));
    expect(rpc).toHaveBeenCalledTimes(1);
    now += 1;
    await pool.pick(digest(3));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('RPC error with no earlier good read → null, and no re-read before the TTL', async () => {
    let now = 0;
    const { rpc, client } = poolClient([RPC_ERROR, GOOD]);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    expect(await pool.pick(digest(1))).toBeNull();
    now = 10_000;
    expect(await pool.pick(digest(1))).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
    now = 30_000;
    expect(await pool.pick(digest(1))).not.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a thrown RPC with no earlier good read → null (never throws)', async () => {
    const { client } = poolClient([new Error('network')]);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    await expect(pool.pick(digest(1))).resolves.toBeNull();
  });

  for (const [label, bad] of [
    ['an RPC error', RPC_ERROR],
    ['a thrown RPC', new Error('network')],
    ['a non-array answer', { data: { id: LINE_A }, error: null }],
    ['a null answer', { data: null, error: null }],
    ['a row without an id', { data: [{ livekit_trunk_id: 'ST_a' }], error: null }],
    ['a row with a numeric trunk id', { data: [{ id: LINE_A, livekit_trunk_id: 7 }], error: null }],
  ] as const) {
    it(`after a good read, ${label} serves the last good rows up to POOL_STALE_MS, then null`, async () => {
      let now = 5_000;
      const { rpc, client } = poolClient([GOOD, bad as RpcAnswer]);
      const pool = createPhoneCallerLinePool(client, { clock: () => now });
      const d = digest(11);
      const expected = rendezvousPick(d, LINES_AB);
      expect(await pool.pick(d)).toEqual(expected);

      now = 5_000 + 31_000;
      expect(await pool.pick(d)).toEqual(expected);
      expect(rpc).toHaveBeenCalledTimes(2);

      now = 5_000 + POOL_STALE_MS;
      expect(await pool.pick(d)).toEqual(expected);

      now = 5_000 + POOL_STALE_MS + 1;
      expect(await pool.pick(d)).toBeNull();
    });
  }

  it('a later good read restores picks after the stale bound', async () => {
    let now = 0;
    const { client } = poolClient([GOOD, RPC_ERROR, RPC_ERROR, GOOD]);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    const d = digest(12);
    expect(await pool.pick(d)).not.toBeNull(); // good at 0
    now = 31_000;
    expect(await pool.pick(d)).not.toBeNull(); // error, last good
    now = POOL_STALE_MS + 1;
    expect(await pool.pick(d)).toBeNull(); // error, stale
    now = POOL_STALE_MS + 1 + 30_000;
    expect(await pool.pick(d)).toEqual(rendezvousPick(d, LINES_AB)); // good again
  });

  it('a good read of zero rows → null at once, not the older rows', async () => {
    let now = 0;
    const { client } = poolClient([GOOD, { data: [], error: null }]);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    expect(await pool.pick(digest(1))).not.toBeNull();
    now = 30_000;
    expect(await pool.pick(digest(1))).toBeNull();
  });

  it('honours ttlMs and staleMs options', async () => {
    let now = 0;
    const { rpc, client } = poolClient([GOOD, RPC_ERROR]);
    const pool = createPhoneCallerLinePool(client, { clock: () => now, ttlMs: 1_000, staleMs: 5_000 });
    await pool.pick(digest(1));
    now = 1_000;
    expect(await pool.pick(digest(1))).not.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    now = 5_000;
    expect(await pool.pick(digest(1))).not.toBeNull();
    now = 5_001;
    expect(await pool.pick(digest(1))).toBeNull();
  });

  it('skips a row whose trunk id fails the class, keeping the rest', async () => {
    const { client } = poolClient([{
      data: [
        { id: LINE_A, livekit_trunk_id: 'bad id', number_sha256: 'a'.repeat(64) },
        { id: LINE_B, livekit_trunk_id: 'ST_b', number_sha256: 'b'.repeat(64) },
      ],
      error: null,
    }]);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    expect(await pool.pick(digest(3))).toEqual({ lineId: LINE_B, trunkId: 'ST_b' });
  });

  it('concurrent picks share one read', async () => {
    const { rpc, client } = poolClient([GOOD]);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    const [x, y] = await Promise.all([pool.pick(digest(1)), pool.pick(digest(2))]);
    expect(x).not.toBeNull();
    expect(y).not.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The pool read is bounded (orchestrator review: a hung read must not hold
// every dial at Gate 1c)
// ═══════════════════════════════════════════════════════════════════════

type Answer = { data: unknown; error: unknown };

/**
 * A scripted client: each read takes the next step. `hang` never settles;
 * `held` settles when the test calls its release; an answer settles at once.
 * `withAbort` wraps the request in a builder with an `abortSignal` method.
 */
function scriptedClient(steps: Array<'hang' | Answer | { held: true }>, withAbort = false) {
  const releases: Array<{ resolve: (a: Answer) => void; reject: (e: Error) => void }> = [];
  const abortSignal = vi.fn();
  let i = 0;
  const rpc = vi.fn((_name: string, _args?: unknown) => {
    const step = steps[Math.min(i, steps.length - 1)];
    i += 1;
    let p: Promise<Answer>;
    if (step === 'hang') p = new Promise<Answer>(() => undefined);
    else if ('held' in step) p = new Promise<Answer>((resolve, reject) => { releases.push({ resolve, reject }); });
    else p = Promise.resolve(step);
    if (!withAbort) return p;
    return { abortSignal: (signal: AbortSignal) => { abortSignal(signal); return p; } };
  });
  return { rpc, abortSignal, releases, client: { rpc } as unknown as SupabaseClient };
}

const ROWS_C = [{ id: LINE_C, livekit_trunk_id: 'ST_c', number_sha256: 'c'.repeat(64) }];
const ROWS_B = [{ id: LINE_B, livekit_trunk_id: 'ST_b', number_sha256: 'b'.repeat(64) }];

describe('createPhoneCallerLinePool: the read is bounded', () => {
  it('exports POOL_READ_TIMEOUT_MS = 3000', () => {
    expect(POOL_READ_TIMEOUT_MS).toBe(3000);
  });

  for (const withAbort of [false, true]) {
    it(`a read that never settles, no earlier good read → null once the limit passes (abortSignal ${withAbort ? 'offered' : 'absent'})`, async () => {
      vi.useFakeTimers();
      const { rpc, abortSignal, client } = scriptedClient(['hang'], withAbort);
      const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
      let out: unknown = 'pending';
      const p = pool.pick(digest(1)).then((v) => { out = v; });
      await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS - 1);
      expect(out).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(out).toBeNull();
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      if (withAbort) {
        expect(abortSignal).toHaveBeenCalledTimes(1);
        expect(abortSignal.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
      }
    });
  }

  it('after a good read, a hung read serves the last good rows; concurrent picks all resolve on one request', async () => {
    vi.useFakeTimers();
    let now = 0;
    const { rpc, client } = scriptedClient([GOOD, 'hang'], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    expect(await pool.pick(digest(1))).toEqual(rendezvousPick(digest(1), LINES_AB));

    now = 31_000;
    const picks = Promise.all([pool.pick(digest(1)), pool.pick(digest(2)), pool.pick(digest(3))]);
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    const got = await picks;
    expect(got).toEqual([1, 2, 3].map((n) => rendezvousPick(digest(n), LINES_AB)));
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a timed-out read is not repeated until ttlMs after that attempt', async () => {
    vi.useFakeTimers();
    let now = 0;
    const { rpc, client } = scriptedClient([GOOD, 'hang', GOOD], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    await pool.pick(digest(1));
    now = 31_000;
    const p = pool.pick(digest(1));
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await p;
    expect(rpc).toHaveBeenCalledTimes(2);
    now = 31_000 + 29_999;
    expect(await pool.pick(digest(1))).not.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    now = 31_000 + 30_000;
    expect(await pool.pick(digest(1))).not.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it('timed-out reads past the stale bound → null; pick never throws', async () => {
    vi.useFakeTimers();
    let now = 0;
    const { client } = scriptedClient([GOOD, 'hang'], false);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    await pool.pick(digest(1));
    now = POOL_STALE_MS + 1;
    const p = pool.pick(digest(1));
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await expect(p).resolves.toBeNull();
  });

  it('a late answer after a NEWER good read does not replace it', async () => {
    vi.useFakeTimers();
    let now = 0;
    const { releases, client } = scriptedClient([GOOD, { held: true }, { data: ROWS_B, error: null }], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    await pool.pick(digest(1)); // good AB at 0

    now = 31_000; // held read, times out
    const p = pool.pick(digest(1));
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await p;

    now = 61_000; // newer good read: B only
    expect(await pool.pick(digest(1))).toEqual({ lineId: LINE_B, trunkId: 'ST_b' });

    releases[0].resolve({ data: ROWS_C, error: null }); // the late answer from 31 s
    await vi.advanceTimersByTimeAsync(0);
    expect(await pool.pick(digest(1))).toEqual({ lineId: LINE_B, trunkId: 'ST_b' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a late answer with no newer good read is stored, aged from its own attempt', async () => {
    vi.useFakeTimers();
    let now = 0;
    const { releases, client } = scriptedClient([GOOD, { held: true }, RPC_ERROR], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => now });
    await pool.pick(digest(1)); // good AB at 0

    now = 31_000;
    const p = pool.pick(digest(1));
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    expect(await p).toEqual(rendezvousPick(digest(1), LINES_AB)); // timed out: last good
    releases[0].resolve({ data: ROWS_C, error: null });
    await vi.advanceTimersByTimeAsync(0);

    now = 40_000; // within ttl of 31 s: no read, the late rows serve
    expect(await pool.pick(digest(1))).toEqual({ lineId: LINE_C, trunkId: 'ST_c' });
    now = 31_000 + POOL_STALE_MS; // reads fail from here; aged from 31 s → still served
    expect(await pool.pick(digest(1))).toEqual({ lineId: LINE_C, trunkId: 'ST_c' });
    now = 31_000 + POOL_STALE_MS + 1;
    expect(await pool.pick(digest(1))).toBeNull();
  });

  it('a late REJECTION after the timeout is handled (no unhandled rejection)', async () => {
    vi.useFakeTimers();
    const { releases, client } = scriptedClient([{ held: true }], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    const p = pool.pick(digest(1));
    await vi.advanceTimersByTimeAsync(POOL_READ_TIMEOUT_MS);
    await expect(p).resolves.toBeNull();
    releases[0].reject(new Error('aborted'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours readTimeoutMs', async () => {
    vi.useFakeTimers();
    const { client } = scriptedClient(['hang']);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0, readTimeoutMs: 50 });
    let out: unknown = 'pending';
    const p = pool.pick(digest(1)).then((v) => { out = v; });
    await vi.advanceTimersByTimeAsync(49);
    expect(out).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(out).toBeNull();
  });

  it('a read that answers in time leaves no timer pending', async () => {
    vi.useFakeTimers();
    const { client } = scriptedClient([GOOD], true);
    const pool = createPhoneCallerLinePool(client, { clock: () => 0 });
    expect(await pool.pick(digest(1))).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// createPhoneDialStamp (AC-A8 unit half)
// ═══════════════════════════════════════════════════════════════════════

const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LEASE = 'cccccccc-dddd-4eee-8fff-000000000001';
const STAMP_NOW = new Date('2026-12-26T05:00:00.000Z');

function stampClient(settle: () => Promise<{ data: unknown; error: unknown }>) {
  const abortSignal = vi.fn((_signal: AbortSignal) => settle());
  const rpc = vi.fn((_name: string, _args: unknown) => ({ abortSignal }));
  return { rpc, abortSignal, client: { rpc } as unknown as SupabaseClient };
}

const stampInput = (lineId: string | null = LINE_A) =>
  ({ attemptId: ATTEMPT, leaseToken: LEASE, lineId, now: STAMP_NOW });

describe('createPhoneDialStamp', () => {
  it('exports the two bounds the design names', () => {
    expect(STAMP_TIMEOUT_MS).toBe(1500);
    expect(POOL_STALE_MS).toBe(600_000);
  });

  it("calls stamp_phone_attempt_dial with the four arguments and an abort signal; 'stamped' reports nothing", async () => {
    vi.useFakeTimers();
    const { rpc, abortSignal, client } = stampClient(async () => ({ data: 'stamped', error: null }));
    const onAnswer = vi.fn();
    await createPhoneDialStamp(client, { onAnswer }).stamp(stampInput());
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('stamp_phone_attempt_dial', {
      p_attempt_id: ATTEMPT,
      p_lease_token: LEASE,
      p_line_id: LINE_A,
      p_now: STAMP_NOW.toISOString(),
    });
    expect(abortSignal).toHaveBeenCalledTimes(1);
    expect(abortSignal.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
    expect(onAnswer).not.toHaveBeenCalled();
    // The race timer is cleared when the RPC settles first.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes a null line id through', async () => {
    const { rpc, client } = stampClient(async () => ({ data: 'stamped', error: null }));
    await createPhoneDialStamp(client).stamp(stampInput(null));
    expect((rpc.mock.calls[0][1] as { p_line_id: unknown }).p_line_id).toBeNull();
  });

  for (const [answer, code] of [
    [{ data: 'fenced', error: null }, 'phone_dial_stamp_fenced'],
    [{ data: 'invalid', error: null }, 'phone_dial_stamp_invalid'],
    [{ data: 'something_else', error: null }, 'phone_dial_stamp_invalid'],
    [{ data: null, error: null }, 'phone_dial_stamp_invalid'],
    [{ data: null, error: { message: 'permission denied' } }, 'phone_dial_stamp_error'],
  ] as const) {
    it(`answer ${JSON.stringify(answer)} → onAnswer('${code}'), resolves`, async () => {
      const { client } = stampClient(async () => answer as { data: unknown; error: unknown });
      const onAnswer = vi.fn();
      await expect(createPhoneDialStamp(client, { onAnswer }).stamp(stampInput())).resolves.toBeUndefined();
      expect(onAnswer).toHaveBeenCalledTimes(1);
      expect(onAnswer).toHaveBeenCalledWith(code);
    });
  }

  it('a rejected RPC → phone_dial_stamp_error, never throws', async () => {
    const { client } = stampClient(async () => {
      throw new Error('socket hang up');
    });
    const onAnswer = vi.fn();
    await expect(createPhoneDialStamp(client, { onAnswer }).stamp(stampInput())).resolves.toBeUndefined();
    expect(onAnswer).toHaveBeenCalledWith('phone_dial_stamp_error');
  });

  it('an rpc() that throws synchronously → phone_dial_stamp_error, never throws', async () => {
    const client = { rpc: () => { throw new Error('client broken'); } } as unknown as SupabaseClient;
    const onAnswer = vi.fn();
    await expect(createPhoneDialStamp(client, { onAnswer }).stamp(stampInput())).resolves.toBeUndefined();
    expect(onAnswer).toHaveBeenCalledWith('phone_dial_stamp_error');
  });

  it('an RPC that never settles resolves at STAMP_TIMEOUT_MS with phone_dial_stamp_timeout', async () => {
    vi.useFakeTimers();
    const { client } = stampClient(() => new Promise(() => undefined));
    const onAnswer = vi.fn();
    let done = false;
    const pending = createPhoneDialStamp(client, { onAnswer }).stamp(stampInput()).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(STAMP_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toBe(true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('phone_dial_stamp_timeout');
  });

  it('a late answer after the timeout reports nothing more', async () => {
    vi.useFakeTimers();
    let release: (v: { data: unknown; error: unknown }) => void = () => undefined;
    const { client } = stampClient(() => new Promise((r) => { release = r; }));
    const onAnswer = vi.fn();
    const pending = createPhoneDialStamp(client, { onAnswer, timeoutMs: 100 }).stamp(stampInput());
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    release({ data: 'fenced', error: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('phone_dial_stamp_timeout');
  });

  it('a throwing onAnswer never escapes', async () => {
    const { client } = stampClient(async () => ({ data: 'fenced', error: null }));
    const onAnswer = vi.fn(() => {
      throw new Error('sink broke');
    });
    await expect(createPhoneDialStamp(client, { onAnswer }).stamp(stampInput())).resolves.toBeUndefined();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The two switches (AC-A2)
// ═══════════════════════════════════════════════════════════════════════

describe('PHONE_DIAL_STAMP / PHONE_CALLER_POOL', () => {
  const load = (env: Record<string, string>) => loadPhoneDialConfig(env as NodeJS.ProcessEnv);

  it('both unset → both off', () => {
    const c = load({});
    expect(c.dialStampEnabled).toBe(false);
    expect(c.callerPoolEnabled).toBe(false);
  });

  it('only exactly `on` arms the stamp', () => {
    for (const v of ['', 'true', 'ON', 'On', ' on', '1', 'yes']) {
      expect(load({ PHONE_DIAL_STAMP: v }).dialStampEnabled).toBe(false);
    }
    expect(load({ PHONE_DIAL_STAMP: 'on' }).dialStampEnabled).toBe(true);
  });

  it('pool on with the stamp unset → pool off', () => {
    expect(load({ PHONE_CALLER_POOL: 'on' }).callerPoolEnabled).toBe(false);
  });

  it('pool on, stamp on, bounce on → pool off', () => {
    expect(load({ PHONE_CALLER_POOL: 'on', PHONE_DIAL_STAMP: 'on', PHONE_BOUNCE_MODE: 'true' }).callerPoolEnabled)
      .toBe(false);
  });

  it('pool on and stamp on with bounce off → pool on', () => {
    const c = load({ PHONE_CALLER_POOL: 'on', PHONE_DIAL_STAMP: 'on' });
    expect(c.callerPoolEnabled).toBe(true);
    expect(c.dialStampEnabled).toBe(true);
  });

  it('pool `true` (not `on`) with the stamp on → pool off', () => {
    expect(load({ PHONE_CALLER_POOL: 'true', PHONE_DIAL_STAMP: 'on' }).callerPoolEnabled).toBe(false);
  });

  it('the stamp alone does not arm the pool', () => {
    const c = load({ PHONE_DIAL_STAMP: 'on' });
    expect(c.dialStampEnabled).toBe(true);
    expect(c.callerPoolEnabled).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The refusal and its due-loop class (AC-A13)
// ═══════════════════════════════════════════════════════════════════════

describe('no_caller_line', () => {
  it('is a dial refusal, classed starving, and not a row refusal', () => {
    expect(PHONE_DIAL_REFUSALS).toContain('no_caller_line');
    expect(PHONE_DUE_CODE_CLASS.no_caller_line).toBe('starving');
    expect(phoneDueCodeClass('no_caller_line')).toBe('starving');
    expect(PHONE_DUE_ROW_REFUSALS.has('no_caller_line')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The pool module's own boundaries (design §2.2 last bullet)
// ═══════════════════════════════════════════════════════════════════════

describe('pool.ts boundaries', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../integrations/phone-caller-lines/pool.ts', import.meta.url)),
    'utf8',
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);

  it('imports only node:crypto and the supabase type', () => {
    expect(imports.sort()).toEqual(['@supabase/supabase-js', 'node:crypto']);
    expect(code).toMatch(/import type \{ SupabaseClient \} from '@supabase\/supabase-js';/);
  });

  it('names nothing from lib/phone-screening or livekit-phone-dial, and holds no logger', () => {
    expect(code).not.toMatch(/phone-screening|livekit-phone-dial/);
    expect(code).not.toMatch(/\blog(ger)?\s*\.\s*[a-z]+\s*\(/);
    expect(code).not.toMatch(/\bconsole\s*\./);
    expect(code).not.toMatch(/createLogger/);
  });
});
