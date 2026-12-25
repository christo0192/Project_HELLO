/**
 * M064 independent tests (WP-T1): the re-dial fallback guard,
 * `lib/phone-runtime/retry-slot-fallback.ts`.
 *
 * Written blind from design-v4 §3.1 (answer shape of
 * `phone_retry_slot_held_ids`), §3.4 (steps 1-5 and the `lastOn` rule), §5.7,
 * §8 AC-C10, AC-C11, AC-C13, and the accepted amendment S6 (when nothing is
 * removed the wrapper returns the reader's own rows array).
 *
 *   withRetrySlotFallback(reader, held, report).listDueEngagements(input):
 *   1. rows = await reader.listDueEngagements(input)
 *   2. input.onlyEngagementId set -> rows unchanged
 *   3. ids = eligible rows' ids; none -> rows
 *   4. try held(...) -> lastOn = a.on, set = a.held
 *      catch -> onFailed(); if !lastOn return rows; set = all eligible ids
 *   5. nothing removed -> rows itself; else the filtered copy and
 *      onHeld(rows.length - out.length)
 *   lastOn is per wrapper, starts false. Everything else passes through,
 *   functions bound to the reader.
 */

import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createRetrySlotHeldRead,
  withRetrySlotFallback,
  type RetrySlotHeldAnswer,
  type RetrySlotHeldRead,
} from '../lib/phone-runtime/retry-slot-fallback.js';
import type { DuePhoneEngagement, PhoneDueState, PhoneRuntimeReader } from '../lib/phone-runtime/read.js';

const NOW_ISO = '2026-12-26T03:45:00.000Z'; // 09:15 IST
const INPUT = { nowIso: NOW_ISO, limit: 20, reconnectBackoffSeconds: 120 };

function row(id: string, state: PhoneDueState): DuePhoneEngagement {
  return {
    engagementId: id,
    state,
    candidateId: `c-${id}`,
    roleId: null,
    sessionId: null,
    nextEligibleAt: null,
    noAnswerAttempts: 1,
    updatedAt: '2026-12-25T05:00:00.000Z',
  };
}

/** A mixed legacy read: reconnects first, then ordinary rows. */
const ROWS: readonly DuePhoneEngagement[] = [
  row('r1', 'reconnecting'),
  row('e1', 'eligible'),
  row('s1', 'scheduled'),
  row('e2', 'eligible'),
  row('e3', 'eligible'),
  row('e4', 'eligible'),
];
const ELIGIBLE = ['e1', 'e2', 'e3', 'e4'];

type ListInput = Parameters<PhoneRuntimeReader['listDueEngagements']>[0];
type Reader = Pick<PhoneRuntimeReader, 'listDueEngagements'> & {
  tag: string;
  whoAmI(): string;
  other(x: number): number;
};

function makeReader(rows: readonly DuePhoneEngagement[] = ROWS) {
  const listDueEngagements = vi.fn(async (_input: ListInput) => rows);
  const other = vi.fn((x: number) => x * 2);
  const reader: Reader = {
    tag: 'inner',
    listDueEngagements,
    whoAmI() {
      return this.tag;
    },
    other,
  };
  return { reader, listDueEngagements, other };
}

function heldRead(answers: (RetrySlotHeldAnswer | Error)[]) {
  let i = 0;
  return vi.fn<RetrySlotHeldRead>(async () => {
    const a = answers[Math.min(i, answers.length - 1)];
    i += 1;
    if (a instanceof Error) throw a;
    return a;
  });
}
const on = (held: string[]): RetrySlotHeldAnswer => ({ on: true, held: new Set(held) });
const OFF: RetrySlotHeldAnswer = { on: false, held: new Set<string>() };
const FAIL = new Error('phone_runtime_retry_slot_read_error');

const ids = (rows: readonly DuePhoneEngagement[]) => rows.map((r) => r.engagementId);

// ═══════════════════════════════════════════════════════════════════════
describe('M064 fallback: slot on, the held read answers (AC-C10)', () => {
  it('drops exactly the held re-dials; reconnects, scheduled rows and free first dials stay, in order', async () => {
    const { reader } = makeReader();
    const held = heldRead([on(['e2', 'e4'])]);
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(reader, held, { onHeld, onFailed }).listDueEngagements(INPUT);
    expect(ids(out)).toEqual(['r1', 'e1', 's1', 'e3']);
    expect(out[0]).toBe(ROWS[0]);
    expect(out[1]).toBe(ROWS[1]);
    expect(onHeld.mock.calls).toEqual([[2]]);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('asks the held read once, with the pass\'s clock and only the eligible ids in row order', async () => {
    const { reader, listDueEngagements } = makeReader();
    const held = heldRead([on([])]);
    await withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT);
    expect(held).toHaveBeenCalledTimes(1);
    expect(held.mock.calls[0][0]).toEqual({ nowIso: NOW_ISO, engagementIds: ELIGIBLE });
    // The inner read gets the input unchanged.
    expect(listDueEngagements).toHaveBeenCalledTimes(1);
    expect(listDueEngagements.mock.calls[0][0]).toEqual(INPUT);
  });

  it('held set empty: the reader\'s own rows array, onHeld not called', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([on([])]), { onHeld }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('a held id that is not among the rows is ignored', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([on(['zz', 'e3'])]), { onHeld }).listDueEngagements(INPUT);
    expect(ids(out)).toEqual(['r1', 'e1', 's1', 'e2', 'e4']);
    expect(onHeld.mock.calls).toEqual([[1]]);
  });

  it('held ids that are all outside the rows: nothing removed, the reader\'s own array', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([on(['zz', 'yy'])]), { onHeld }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('every eligible row held: only reconnects and scheduled rows are offered', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([on(ELIGIBLE)]), { onHeld }).listDueEngagements(INPUT);
    expect(ids(out)).toEqual(['r1', 's1']);
    expect(onHeld.mock.calls).toEqual([[4]]);
  });

  it('the wrapper never mutates the reader\'s rows array', async () => {
    const { reader } = makeReader();
    const snapshot = [...ROWS];
    await withRetrySlotFallback(reader, heldRead([on(['e1', 'e3'])]), {}).listDueEngagements(INPUT);
    expect(ROWS).toEqual(snapshot);
  });

  it('report callbacks are optional', async () => {
    const { reader } = makeReader();
    await expect(withRetrySlotFallback(reader, heldRead([on(['e1'])]), {}).listDueEngagements(INPUT)).resolves.toHaveLength(5);
    await expect(withRetrySlotFallback(reader, heldRead([FAIL]), {}).listDueEngagements(INPUT)).resolves.toHaveLength(6);
  });
});

describe('M064 fallback: reads that need no held read', () => {
  it('a test-gate read (onlyEngagementId) is returned unchanged and the held read is not called (AC-C11)', async () => {
    const { reader, listDueEngagements } = makeReader();
    const held = heldRead([on(ELIGIBLE)]);
    const onHeld = vi.fn();
    const gated = { ...INPUT, onlyEngagementId: 'e1' };
    const out = await withRetrySlotFallback(reader, held, { onHeld }).listDueEngagements(gated);
    expect(out).toBe(ROWS);
    expect(listDueEngagements.mock.calls[0][0]).toEqual(gated);
    expect(held).not.toHaveBeenCalled();
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('a test-gate read stays unchanged even after an on:true read and while the held read fails', async () => {
    const { reader } = makeReader();
    const held = heldRead([on([]), FAIL]);
    const w = withRetrySlotFallback(reader, held, {});
    await w.listDueEngagements(INPUT);
    const out = await w.listDueEngagements({ ...INPUT, onlyEngagementId: 'e2' });
    expect(out).toBe(ROWS);
    expect(held).toHaveBeenCalledTimes(1);
  });

  it('no eligible rows: no held read, the reader\'s own rows', async () => {
    const only = [row('r1', 'reconnecting'), row('s1', 'scheduled')];
    const { reader } = makeReader(only);
    const held = heldRead([on(['r1', 's1'])]);
    const out = await withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT);
    expect(out).toBe(only);
    expect(held).not.toHaveBeenCalled();
  });

  it('an empty legacy read: empty out, no held read', async () => {
    const { reader } = makeReader([]);
    const held = heldRead([on([])]);
    expect(await withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT)).toEqual([]);
    expect(held).not.toHaveBeenCalled();
  });

  it('the inner read failing propagates as is, and the held read is not called', async () => {
    const boom = new Error('phone_runtime_read_error');
    const reader: Pick<PhoneRuntimeReader, 'listDueEngagements'> = {
      listDueEngagements: vi.fn(async () => {
        throw boom;
      }),
    };
    const held = heldRead([on([])]);
    await expect(withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT)).rejects.toBe(boom);
    expect(held).not.toHaveBeenCalled();
  });
});

describe('M064 fallback: the held read fails (AC-C11, AC-C13)', () => {
  it('never read before: the reader\'s own rows, onFailed called, onHeld not', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([FAIL]), { onHeld, onFailed }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('after an earlier on:true read: every eligible row is dropped, reconnects and scheduled kept, onFailed called', async () => {
    const { reader } = makeReader();
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const w = withRetrySlotFallback(reader, heldRead([on(['e1']), FAIL]), { onHeld, onFailed });
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1', 'e2', 'e3', 'e4']);
    const out = await w.listDueEngagements(INPUT);
    expect(ids(out)).toEqual(['r1', 's1']);
    expect(out[0]).toBe(ROWS[0]);
    expect(out[1]).toBe(ROWS[2]);
    expect(onFailed).toHaveBeenCalledTimes(1);
    // Step 5 reports what step 4 dropped.
    expect(onHeld.mock.calls).toEqual([[1], [4]]);
  });

  it('after an on:true read that held nothing: a failure still fails safe (the switch is what counts)', async () => {
    const { reader } = makeReader();
    const w = withRetrySlotFallback(reader, heldRead([on([]), FAIL]), {});
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1']);
  });

  it('after an earlier on:false read: the reader\'s own rows, onFailed called', async () => {
    const { reader } = makeReader();
    const onFailed = vi.fn();
    const w = withRetrySlotFallback(reader, heldRead([OFF, FAIL]), { onFailed });
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('on:true, then on:false, then a failure: rows unchanged (the last successful on wins)', async () => {
    const { reader } = makeReader();
    const onFailed = vi.fn();
    const onHeld = vi.fn();
    const w = withRetrySlotFallback(reader, heldRead([on(['e3']), OFF, FAIL]), { onFailed, onHeld });
    await w.listDueEngagements(INPUT);
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onHeld.mock.calls).toEqual([[1]]);
  });

  it('a failure does not change the remembered switch: on:true, fail, fail -> both fail safe', async () => {
    const { reader } = makeReader();
    const w = withRetrySlotFallback(reader, heldRead([on([]), FAIL, FAIL]), {});
    await w.listDueEngagements(INPUT);
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1']);
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1']);
  });

  it('off, fail, fail -> both unchanged', async () => {
    const { reader } = makeReader();
    const w = withRetrySlotFallback(reader, heldRead([OFF, FAIL, FAIL]), {});
    await w.listDueEngagements(INPUT);
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
    expect(await w.listDueEngagements(INPUT)).toBe(ROWS);
  });

  it('on:true then a failure with only reconnects and scheduled rows: nothing to drop, no held read', async () => {
    const only = [row('r1', 'reconnecting'), row('s1', 'scheduled')];
    let rows: readonly DuePhoneEngagement[] = ROWS;
    const reader: Pick<PhoneRuntimeReader, 'listDueEngagements'> = { listDueEngagements: vi.fn(async () => rows) };
    const held = heldRead([on([]), FAIL]);
    const w = withRetrySlotFallback(reader, held, {});
    await w.listDueEngagements(INPUT);
    rows = only;
    expect(await w.listDueEngagements(INPUT)).toBe(only);
    expect(held).toHaveBeenCalledTimes(1);
  });

  it('a held read that rejects with a non-Error is still a failure, not a crash', async () => {
    const { reader } = makeReader();
    const held = vi.fn<RetrySlotHeldRead>(() => Promise.reject('string reason'));
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(reader, held, { onFailed }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('the slot switched off: an on:false read with held [] gives exactly the unwrapped reader\'s rows', async () => {
    const { reader } = makeReader();
    const unwrapped = await reader.listDueEngagements(INPUT);
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldRead([OFF]), { onHeld }).listDueEngagements(INPUT);
    expect(out).toBe(unwrapped);
    expect(onHeld).not.toHaveBeenCalled();
  });
});

describe('M064 fallback: state is per wrapper, the rest passes through', () => {
  it('two wrappers do not share lastOn', async () => {
    const a = withRetrySlotFallback(makeReader().reader, heldRead([on([]), FAIL]), {});
    const b = withRetrySlotFallback(makeReader().reader, heldRead([FAIL]), {});
    await a.listDueEngagements(INPUT);
    expect(ids(await a.listDueEngagements(INPUT))).toEqual(['r1', 's1']);
    expect(await b.listDueEngagements(INPUT)).toBe(ROWS);
  });

  it('one wrapper remembers on:true across passes (built once per runtime)', async () => {
    const { reader } = makeReader();
    const w = withRetrySlotFallback(reader, heldRead([on([]), FAIL]), {});
    await w.listDueEngagements(INPUT); // pass 1
    const pass2 = await w.listDueEngagements({ ...INPUT, nowIso: '2026-12-26T03:46:00.000Z' }); // pass 2
    expect(ids(pass2)).toEqual(['r1', 's1']);
  });

  it('other properties and methods pass through, methods bound to the reader', () => {
    const { reader, other } = makeReader();
    const w = withRetrySlotFallback(reader, heldRead([OFF]), {});
    expect(w.tag).toBe('inner');
    expect(w.whoAmI()).toBe('inner');
    const detached = w.whoAmI;
    expect(detached()).toBe('inner');
    expect(w.other(21)).toBe(42);
    expect(other).toHaveBeenCalledWith(21);
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('M064 createRetrySlotHeldRead (AC-C13)', () => {
  function client(result: { data?: unknown; error?: unknown }) {
    const rpc = vi.fn((_name: string, _args?: Record<string, unknown>) => {
      const p = Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
      return Object.assign(p, { abortSignal: () => p });
    });
    return { rpc, client: { rpc } as never as SupabaseClient };
  }

  it('calls phone_retry_slot_held_ids with { p_now, p_ids } exactly', async () => {
    const c = client({ data: { on: true, held: ['e2'] } });
    await createRetrySlotHeldRead(c.client)({ nowIso: NOW_ISO, engagementIds: ['e1', 'e2'] });
    expect(c.rpc).toHaveBeenCalledTimes(1);
    expect(c.rpc.mock.calls[0][0]).toBe('phone_retry_slot_held_ids');
    expect(c.rpc.mock.calls[0][1]).toEqual({ p_now: NOW_ISO, p_ids: ['e1', 'e2'] });
  });

  it('a good answer becomes { on, held: Set }', async () => {
    const c1 = client({ data: { on: true, held: ['e2', 'e4'] } });
    const a1 = await createRetrySlotHeldRead(c1.client)({ nowIso: NOW_ISO, engagementIds: ['e2', 'e4'] });
    expect(a1.on).toBe(true);
    expect(a1.held).toBeInstanceOf(Set);
    expect([...a1.held].sort()).toEqual(['e2', 'e4']);
    const c2 = client({ data: { on: false, held: [] } });
    const a2 = await createRetrySlotHeldRead(c2.client)({ nowIso: NOW_ISO, engagementIds: ['e1'] });
    expect(a2.on).toBe(false);
    expect(a2.held.size).toBe(0);
  });

  it('an RPC error, a null answer, no boolean on, or held not an array of strings -> throws the fixed code', async () => {
    const cases: { data?: unknown; error?: unknown }[] = [
      { error: { message: 'function does not exist' } },
      { data: null },
      { data: 'on' },
      { data: [] },
      { data: [{ on: true, held: [] }] },
      { data: { held: [] } },
      { data: { on: 'true', held: [] } },
      { data: { on: 1, held: [] } },
      { data: { on: null, held: [] } },
      { data: { on: true } },
      { data: { on: true, held: null } },
      { data: { on: true, held: 'e1' } },
      { data: { on: true, held: [1, 2] } },
      { data: { on: true, held: ['e1', null] } },
      { data: { on: true, held: [{ id: 'e1' }] } },
    ];
    for (const r of cases) {
      const c = client(r);
      await expect(
        createRetrySlotHeldRead(c.client)({ nowIso: NOW_ISO, engagementIds: ['e1'] }),
        JSON.stringify(r),
      ).rejects.toThrow(/^phone_runtime_retry_slot_read_error$/);
    }
  });

  it('the thrown error never carries the database message', async () => {
    const c = client({ error: { message: 'secret detail 9' + '1'.repeat(11) } });
    let message = '';
    try {
      await createRetrySlotHeldRead(c.client)({ nowIso: NOW_ISO, engagementIds: ['e1'] });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe('phone_runtime_retry_slot_read_error');
  });

  it('end to end: the real held read inside the wrapper, a database error after on:true fails safe', async () => {
    let answer: { data?: unknown; error?: unknown } = { data: { on: true, held: ['e1'] } };
    const rpc = vi.fn(() => {
      const p = Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null });
      return Object.assign(p, { abortSignal: () => p });
    });
    const read = createRetrySlotHeldRead({ rpc } as never as SupabaseClient);
    const onFailed = vi.fn();
    const w = withRetrySlotFallback(makeReader().reader, read, { onFailed });
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1', 'e2', 'e3', 'e4']);
    answer = { error: { message: 'down' } };
    expect(ids(await w.listDueEngagements(INPUT))).toEqual(['r1', 's1']);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});
