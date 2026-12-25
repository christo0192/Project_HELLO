/**
 * M064 independent tests (WP-T1): the dial stamp, `createPhoneDialStamp`
 * (`integrations/phone-caller-lines/pool.ts`).
 *
 * Written blind from design-v4 §2.2, §5.7 and §8 AC-A8:
 *   - `client.rpc('stamp_phone_attempt_dial', {p_attempt_id, p_lease_token,
 *     p_line_id, p_now}).abortSignal(AbortSignal.timeout(timeoutMs))`, raced
 *     against a timer of timeoutMs (default STAMP_TIMEOUT_MS = 1500);
 *   - on timeout, error or any answer other than 'stamped' it resolves and
 *     calls onAnswer('phone_dial_stamp_' + code), code in {timeout, error,
 *     fenced, invalid} (an unknown answer string counts as invalid);
 *   - the timer is cleared when the RPC settles first; it never throws.
 * Fake timers only; no network.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPhoneDialStamp, STAMP_TIMEOUT_MS } from '../integrations/phone-caller-lines/pool.js';

const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LEASE = 'cccccccc-dddd-4eee-8fff-000000000000';
const LINE = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-26T05:00:00.000Z');

type Outcome = { data?: unknown; error?: unknown } | 'never' | 'reject' | 'throw';

function fakeClient(outcome: Outcome) {
  const signals: unknown[] = [];
  let settle: ((v: { data: unknown; error: unknown }) => void) | null = null;
  const rpc = vi.fn((_name: string, _args: Record<string, unknown>) => {
    if (outcome === 'throw') throw new Error('client exploded');
    const p: Promise<{ data: unknown; error: unknown }> =
      outcome === 'never'
        ? new Promise((resolve) => {
            settle = resolve;
          })
        : outcome === 'reject'
          ? Promise.reject(new Error('socket hang up'))
          : Promise.resolve({ data: outcome.data ?? null, error: outcome.error ?? null });
    const builder = Object.assign(p, {
      abortSignal: vi.fn((signal: unknown) => {
        signals.push(signal);
        return builder;
      }),
    });
    return builder;
  });
  return {
    client: { rpc } as unknown as SupabaseClient,
    rpc,
    signals,
    /** Settle a 'never' call late (after the timeout). */
    late(v: { data: unknown; error: unknown }) {
      settle?.(v);
    },
  };
}

const INPUT = { attemptId: ATTEMPT, leaseToken: LEASE, lineId: LINE, now: NOW };

afterEach(() => {
  vi.useRealTimers();
});

describe('M064 stamp: the RPC', () => {
  it('calls stamp_phone_attempt_dial with exactly the four arguments and bounds it with an abort signal', async () => {
    const f = fakeClient({ data: 'stamped' });
    const onAnswer = vi.fn();
    await createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT);
    expect(f.rpc).toHaveBeenCalledTimes(1);
    const [name, args] = f.rpc.mock.calls[0];
    expect(name).toBe('stamp_phone_attempt_dial');
    expect(Object.keys(args).sort()).toEqual(['p_attempt_id', 'p_lease_token', 'p_line_id', 'p_now']);
    expect(args.p_attempt_id).toBe(ATTEMPT);
    expect(args.p_lease_token).toBe(LEASE);
    expect(args.p_line_id).toBe(LINE);
    expect(new Date(args.p_now as string | Date).toISOString()).toBe(NOW.toISOString());
    expect(f.signals).toHaveLength(1);
    expect(f.signals[0]).toBeInstanceOf(AbortSignal);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('a null lineId is sent as p_line_id: null', async () => {
    const f = fakeClient({ data: 'stamped' });
    await createPhoneDialStamp(f.client).stamp({ ...INPUT, lineId: null });
    expect(f.rpc.mock.calls[0][1].p_line_id).toBeNull();
  });
});

describe('M064 stamp: answers', () => {
  it('stamped -> resolves, onAnswer not called', async () => {
    const f = fakeClient({ data: 'stamped' });
    const onAnswer = vi.fn();
    await expect(createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT)).resolves.toBeUndefined();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('fenced -> phone_dial_stamp_fenced; invalid -> phone_dial_stamp_invalid', async () => {
    for (const code of ['fenced', 'invalid'] as const) {
      const f = fakeClient({ data: code });
      const onAnswer = vi.fn();
      await expect(createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT)).resolves.toBeUndefined();
      expect(onAnswer.mock.calls, code).toEqual([[`phone_dial_stamp_${code}`]]);
    }
  });

  it('an unknown answer string counts as invalid', async () => {
    for (const data of ['STAMPED', 'stamped ', 'ok', '', 'fenced\n']) {
      const f = fakeClient({ data });
      const onAnswer = vi.fn();
      await createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT);
      expect(onAnswer.mock.calls, JSON.stringify(data)).toEqual([['phone_dial_stamp_invalid']]);
    }
  });

  it('a non-string answer is reported once, as invalid or error, never as success', async () => {
    for (const data of [null, 1, { status: 'stamped' }, ['stamped'], true]) {
      const f = fakeClient({ data });
      const onAnswer = vi.fn();
      await createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT);
      expect(onAnswer, JSON.stringify(data)).toHaveBeenCalledTimes(1);
      expect(['phone_dial_stamp_invalid', 'phone_dial_stamp_error']).toContain(onAnswer.mock.calls[0][0]);
    }
  });

  it('an RPC error, a rejected call or a throwing client -> phone_dial_stamp_error, never a throw', async () => {
    for (const o of [{ error: { message: 'permission denied' } }, 'reject', 'throw'] as const) {
      const f = fakeClient(o);
      const onAnswer = vi.fn();
      await expect(createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT), JSON.stringify(o)).resolves.toBeUndefined();
      expect(onAnswer.mock.calls, JSON.stringify(o)).toEqual([['phone_dial_stamp_error']]);
    }
  });

  it('no onAnswer given: every failure still resolves quietly', async () => {
    for (const o of [{ data: 'fenced' }, { error: { message: 'x' } }, 'reject', 'throw'] as const) {
      const f = fakeClient(o);
      await expect(createPhoneDialStamp(f.client).stamp(INPUT)).resolves.toBeUndefined();
    }
  });

  it('an onAnswer that throws cannot make stamp() throw', async () => {
    const f = fakeClient({ data: 'fenced' });
    const onAnswer = vi.fn(() => {
      throw new Error('logger down');
    });
    await expect(createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT)).resolves.toBeUndefined();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});

/** Let pending promise hops run without moving the fake clock. */
async function microtasks(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

describe('M064 stamp: the 1,500 ms bound (AC-A8)', () => {
  it('an RPC that never settles: still pending at 1,499 ms, resolved at 1,500 ms with the timeout code', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fakeClient('never');
    const onAnswer = vi.fn();
    let done = false;
    const p = createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT).then(() => {
      done = true;
    });
    await microtasks();
    await vi.advanceTimersByTimeAsync(STAMP_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(onAnswer.mock.calls).toEqual([['phone_dial_stamp_timeout']]);
  });

  it('a custom timeoutMs bounds it the same way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fakeClient('never');
    const onAnswer = vi.fn();
    let done = false;
    const p = createPhoneDialStamp(f.client, { timeoutMs: 200, onAnswer }).stamp(INPUT).then(() => {
      done = true;
    });
    await microtasks();
    await vi.advanceTimersByTimeAsync(199);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(onAnswer.mock.calls).toEqual([['phone_dial_stamp_timeout']]);
  });

  it('an answer that arrives after the timeout is not reported a second time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fakeClient('never');
    const onAnswer = vi.fn();
    const p = createPhoneDialStamp(f.client, { onAnswer }).stamp(INPUT);
    await microtasks();
    await vi.advanceTimersByTimeAsync(STAMP_TIMEOUT_MS);
    await p;
    f.late({ data: 'fenced', error: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(onAnswer.mock.calls).toEqual([['phone_dial_stamp_timeout']]);
  });

  it('the timer is cleared when the RPC settles first (no timer left behind)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const o of [{ data: 'stamped' }, { data: 'fenced' }, { error: { message: 'x' } }] as const) {
      const f = fakeClient(o);
      await createPhoneDialStamp(f.client).stamp(INPUT);
      expect(vi.getTimerCount(), JSON.stringify(o)).toBe(0);
    }
  });

  it('a fast answer resolves without waiting for the timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fakeClient({ data: 'stamped' });
    let done = false;
    const p = createPhoneDialStamp(f.client).stamp(INPUT).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect(done).toBe(true);
  });
});
