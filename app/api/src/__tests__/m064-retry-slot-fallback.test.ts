/**
 * M064 (WP-C), design-v4 §3.4: the re-dial slot for the legacy due read used as the FALLBACK of a
 * failed dialable read (`lib/phone-runtime/retry-slot-fallback.ts`).
 *
 * The SQL side (`phone_retry_slot_held_ids`) is proven on real Postgres in
 * app/supabase/tests/m064_slot_assert.sql. The runtime wiring (one wrapper per runtime, built only in
 * dialable mode, the two throttled warnings, the `phone_due_read_fallback` warning still firing) is
 * WP-I's (R13) and is tested there.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createRetrySlotHeldRead,
  withRetrySlotFallback,
  type RetrySlotHeldAnswer,
  type RetrySlotHeldRead,
} from '../lib/phone-runtime/retry-slot-fallback.js';
import type { DuePhoneEngagement, PhoneRuntimeReader } from '../lib/phone-runtime/read.js';

type DueInput = Parameters<PhoneRuntimeReader['listDueEngagements']>[0];

const NOW = '2033-02-16T03:35:00.000Z';
const INPUT: DueInput = { nowIso: NOW, limit: 10, reconnectBackoffSeconds: 120 };

function row(id: string, state: DuePhoneEngagement['state']): DuePhoneEngagement {
  return {
    engagementId: id,
    state,
    candidateId: `cand-${id}`,
    roleId: null,
    sessionId: null,
    nextEligibleAt: null,
    noAnswerAttempts: state === 'eligible' ? 1 : 0,
    updatedAt: '2033-02-15T04:30:00.000Z',
  };
}

const RECONNECT = row('recon-1', 'reconnecting');
const SCHEDULED = row('sched-1', 'scheduled');
const REDIAL_A = row('redial-a', 'eligible');
const FIRST = row('first-1', 'eligible');
const REDIAL_B = row('redial-b', 'eligible');
const ROWS: readonly DuePhoneEngagement[] = [RECONNECT, REDIAL_A, SCHEDULED, FIRST, REDIAL_B];

/** A reader whose due read returns the given array (the same object every time) and has extras. */
function fakeReader(rows: readonly DuePhoneEngagement[] = ROWS) {
  const listDueEngagements = vi.fn(async (_input: DueInput) => rows);
  const reader = {
    listDueEngagements,
    marker: 'reader-own',
    listDialableNumbers: vi.fn(async function (this: unknown) { return this; }),
  };
  return reader;
}

/** A held read that answers each call in turn (an Error entry throws). */
function heldSequence(...answers: Array<RetrySlotHeldAnswer | Error>): RetrySlotHeldRead & ReturnType<typeof vi.fn> {
  let i = 0;
  return vi.fn(async () => {
    const a = answers[Math.min(i, answers.length - 1)]!;
    i += 1;
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as RetrySlotHeldRead & ReturnType<typeof vi.fn>;
}

const on = (...held: string[]): RetrySlotHeldAnswer => ({ on: true, held: new Set(held) });
const off = (): RetrySlotHeldAnswer => ({ on: false, held: new Set() });
const boom = (): Error => new Error('phone_runtime_retry_slot_read_error');

describe('withRetrySlotFallback: the held read succeeds', () => {
  it('switch on: drops exactly the held re-dials, keeps reconnects, scheduled and first dials in order; onHeld(count)', async () => {
    const reader = fakeReader();
    const held = heldSequence(on('redial-a', 'redial-b'));
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const wrapped = withRetrySlotFallback(reader, held, { onHeld, onFailed });
    const out = await wrapped.listDueEngagements(INPUT);
    expect(out).toEqual([RECONNECT, SCHEDULED, FIRST]);
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(onHeld).toHaveBeenCalledWith(2);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('asks only about the eligible rows, with the pass\'s nowIso, and passes the input to the reader unchanged', async () => {
    const reader = fakeReader();
    const held = heldSequence(on());
    await withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT);
    expect(reader.listDueEngagements).toHaveBeenCalledTimes(1);
    expect(reader.listDueEngagements.mock.calls[0]![0]).toBe(INPUT);
    expect(held).toHaveBeenCalledTimes(1);
    expect(held.mock.calls[0]![0]).toEqual({ nowIso: NOW, engagementIds: ['redial-a', 'first-1', 'redial-b'] });
  });

  it('switch off (held []): the reader\'s own array is returned (same object), no onHeld, no onFailed', async () => {
    const reader = fakeReader();
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(reader, heldSequence(off()), { onHeld, onFailed }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onHeld).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('switch on but nothing held among the rows: the same array object, no onHeld', async () => {
    const reader = fakeReader();
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(reader, heldSequence(on('someone-else')), { onHeld }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('no eligible row: the rows unchanged and no held read at all', async () => {
    const rows = [RECONNECT, SCHEDULED];
    const held = heldSequence(on('recon-1'));
    const out = await withRetrySlotFallback(fakeReader(rows), held, {}).listDueEngagements(INPUT);
    expect(out).toBe(rows);
    expect(held).not.toHaveBeenCalled();
  });

  it('step 5 filters every row by the held set as answered (the SQL only answers ids it was sent: eligible ones)', async () => {
    // A held set naming a reconnect never comes from the SQL (only eligible ids are sent, and the
    // function returns a subset of p_ids); §3.4 step 5 filters all rows by the set, as here.
    const out = await withRetrySlotFallback(fakeReader(), heldSequence(on('recon-1', 'sched-1', 'redial-a')), {})
      .listDueEngagements(INPUT);
    expect(out.map((r) => r.engagementId)).toEqual(['first-1', 'redial-b']);
  });

  it('a test-gate read (onlyEngagementId) is returned unchanged and the held read is not made', async () => {
    const held = heldSequence(on('redial-a'));
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(fakeReader(), held, { onHeld })
      .listDueEngagements({ ...INPUT, onlyEngagementId: 'redial-a' });
    expect(out).toBe(ROWS);
    expect(held).not.toHaveBeenCalled();
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('an empty read: no held read', async () => {
    const rows: DuePhoneEngagement[] = [];
    const held = heldSequence(on());
    expect(await withRetrySlotFallback(fakeReader(rows), held, {}).listDueEngagements(INPUT)).toBe(rows);
    expect(held).not.toHaveBeenCalled();
  });

  it('a failing reader read propagates (the wrapper adds no catch around it)', async () => {
    const reader = fakeReader();
    reader.listDueEngagements.mockRejectedValueOnce(new Error('phone_runtime_due_read_error'));
    const held = heldSequence(on());
    await expect(withRetrySlotFallback(reader, held, {}).listDueEngagements(INPUT))
      .rejects.toThrow('phone_runtime_due_read_error');
    expect(held).not.toHaveBeenCalled();
  });
});

describe('withRetrySlotFallback: the held read fails (the lastOn rule)', () => {
  it('never read before (lastOn false): the same rows object, onFailed called, no onHeld', async () => {
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(fakeReader(), heldSequence(boom()), { onHeld, onFailed })
      .listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it('after a read answered on: true, a failure drops every eligible row (fail safe) and keeps reconnects and scheduled', async () => {
    const onHeld = vi.fn();
    const onFailed = vi.fn();
    const wrapped = withRetrySlotFallback(fakeReader(), heldSequence(on('redial-a'), boom()), { onHeld, onFailed });
    await wrapped.listDueEngagements(INPUT);
    onHeld.mockClear();
    const out = await wrapped.listDueEngagements(INPUT);
    expect(out).toEqual([RECONNECT, SCHEDULED]);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onHeld).toHaveBeenCalledWith(3);
  });

  it('after a read answered on: false, a failure returns the same rows object', async () => {
    const onFailed = vi.fn();
    const wrapped = withRetrySlotFallback(fakeReader(), heldSequence(off(), boom()), { onFailed });
    await wrapped.listDueEngagements(INPUT);
    expect(await wrapped.listDueEngagements(INPUT)).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('on: true then on: false then a failure: the same rows object (the switch turned off is remembered)', async () => {
    const onFailed = vi.fn();
    const wrapped = withRetrySlotFallback(fakeReader(), heldSequence(on('redial-a'), off(), boom()), { onFailed });
    await wrapped.listDueEngagements(INPUT);
    expect(await wrapped.listDueEngagements(INPUT)).toBe(ROWS);
    expect(await wrapped.listDueEngagements(INPUT)).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('on: true, then two failures in a row: both fail safe (a failure does not reset lastOn)', async () => {
    const wrapped = withRetrySlotFallback(fakeReader(), heldSequence(on(), boom(), boom()), {});
    expect(await wrapped.listDueEngagements(INPUT)).toBe(ROWS);
    expect(await wrapped.listDueEngagements(INPUT)).toEqual([RECONNECT, SCHEDULED]);
    expect(await wrapped.listDueEngagements(INPUT)).toEqual([RECONNECT, SCHEDULED]);
  });

  it('lastOn belongs to one wrapper: a second wrapper over the same reader starts at false', async () => {
    const reader = fakeReader();
    const first = withRetrySlotFallback(reader, heldSequence(on(), boom()), {});
    await first.listDueEngagements(INPUT);
    expect(await first.listDueEngagements(INPUT)).toEqual([RECONNECT, SCHEDULED]);
    const second = withRetrySlotFallback(reader, heldSequence(boom()), {});
    expect(await second.listDueEngagements(INPUT)).toBe(ROWS);
  });

  it('works without callbacks (both optional)', async () => {
    const wrapped = withRetrySlotFallback(fakeReader(), heldSequence(on('redial-a'), boom()), {});
    expect((await wrapped.listDueEngagements(INPUT)).length).toBe(4);
    expect((await wrapped.listDueEngagements(INPUT)).length).toBe(2);
  });
});

describe('withRetrySlotFallback: every other property passes through', () => {
  it('a non-function property is the reader\'s; a method is bound to the reader', async () => {
    const reader = fakeReader();
    const wrapped = withRetrySlotFallback(reader, heldSequence(on()), {});
    expect(wrapped.marker).toBe('reader-own');
    const detached = wrapped.listDialableNumbers;
    expect(await detached()).toBe(reader);
    expect(reader.listDialableNumbers).toHaveBeenCalledTimes(1);
  });

  it('a reader built on a prototype (as the runtime\'s probe wrapper is) keeps its inherited methods', async () => {
    const base = fakeReader();
    const derived = Object.assign(Object.create(base) as typeof base, { marker: 'derived' });
    const wrapped = withRetrySlotFallback(derived, heldSequence(off()), {});
    expect(wrapped.marker).toBe('derived');
    expect(await wrapped.listDueEngagements(INPUT)).toBe(ROWS);
    expect(base.listDueEngagements).toHaveBeenCalledTimes(1);
  });
});

describe('createRetrySlotHeldRead', () => {
  function client(answer: { data: unknown; error: unknown }) {
    const rpc = vi.fn(async (_name: string, _args: unknown) => answer);
    return { rpc, client: { rpc } as unknown as SupabaseClient };
  }

  it('calls phone_retry_slot_held_ids with p_now (the ISO string) and p_ids, and returns { on, held: Set }', async () => {
    const c = client({ data: { on: true, held: ['redial-a', 'redial-b'] }, error: null });
    const ids = ['redial-a', 'first-1', 'redial-b'] as const;
    const a = await createRetrySlotHeldRead(c.client)({ nowIso: NOW, engagementIds: ids });
    expect(c.rpc).toHaveBeenCalledWith('phone_retry_slot_held_ids', { p_now: NOW, p_ids: ['redial-a', 'first-1', 'redial-b'] });
    expect(a.on).toBe(true);
    expect(a.held).toBeInstanceOf(Set);
    expect([...a.held]).toEqual(['redial-a', 'redial-b']);
  });

  it('switch off: { on: false, held: empty Set }', async () => {
    const a = await createRetrySlotHeldRead(client({ data: { on: false, held: [] }, error: null }).client)(
      { nowIso: NOW, engagementIds: ['x'] });
    expect(a.on).toBe(false);
    expect(a.held.size).toBe(0);
  });

  it.each([
    ['an RPC error', { data: null, error: { message: 'boom', code: '22023' } }],
    ['an RPC error with data', { data: { on: false, held: [] }, error: { message: 'boom' } }],
    ['a null answer', { data: null, error: null }],
    ['an array answer', { data: [{ on: true, held: [] }], error: null }],
    ['a string answer', { data: 'ok', error: null }],
    ['no on', { data: { held: [] }, error: null }],
    ['a non-boolean on', { data: { on: 'true', held: [] }, error: null }],
    ['no held', { data: { on: true }, error: null }],
    ['held not an array', { data: { on: true, held: 'a' }, error: null }],
    ['held with a non-string', { data: { on: true, held: ['a', 7] }, error: null }],
    ['held with null', { data: { on: true, held: [null] }, error: null }],
  ])('%s throws phone_runtime_retry_slot_read_error (and only that message)', async (_label, answer) => {
    await expect(createRetrySlotHeldRead(client(answer).client)({ nowIso: NOW, engagementIds: ['x'] }))
      .rejects.toThrow(/^phone_runtime_retry_slot_read_error$/);
  });

  it('a throwing client surfaces as a rejection the wrapper treats as a failed held read', async () => {
    const rpc = vi.fn(async () => { throw new Error('network'); });
    const read = createRetrySlotHeldRead({ rpc } as unknown as SupabaseClient);
    const onFailed = vi.fn();
    const out = await withRetrySlotFallback(fakeReader(), read, { onFailed }).listDueEngagements(INPUT);
    expect(out).toBe(ROWS);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('end to end with the real reader of the answer: held ids leave the fallback rows', async () => {
    const c = client({ data: { on: true, held: ['redial-b'] }, error: null });
    const onHeld = vi.fn();
    const out = await withRetrySlotFallback(fakeReader(), createRetrySlotHeldRead(c.client), { onHeld })
      .listDueEngagements(INPUT);
    expect(out.map((r) => r.engagementId)).toEqual(['recon-1', 'redial-a', 'sched-1', 'first-1']);
    expect(onHeld).toHaveBeenCalledWith(1);
  });
});
