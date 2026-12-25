/**
 * M064 independent tests (WP-T1): the call-back half of the due pass's urgent
 * read.
 *
 * Written blind from the accepted amendment N6 (design-attack-v3, replacing
 * design-v4 §5.4 bullets 1-2, the last paragraph of §5.7, AC-B40 and AC-B41):
 *
 *   - `PhoneDueRpcReader.listCallbackDue?(input)`: a copy of `listWaBookDue`
 *     with RPC `list_phone_callback_due` and error
 *     `phone_runtime_callback_read_error` (same argument mapping, same cap of
 *     `CALL_NOW_READ_MAX_ROWS` = 5).
 *   - `composeUrgentRead(callNow?, waTap?, waBook?, callBack?)`: the call-back
 *     half is the FOURTH argument; order when present: call-back, tap,
 *     booked, Call now; dedupe; limit; one failing -> the others; all failing
 *     -> throws `phone_runtime_urgent_read_error`. `callBack` undefined ->
 *     main's function exactly. Tests pass four arguments, `undefined` for an
 *     absent half.
 */

import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { composeUrgentRead, type UrgentReadFn } from '../lib/phone-runtime/urgent-read.js';
import { createPhoneDueRpcReader, type PhoneDialableDueInput } from '../lib/phone-runtime/due-read.js';
import type { DuePhoneEngagement } from '../lib/phone-runtime/read.js';

const NOW_ISO = '2026-12-26T04:30:00.000Z'; // 10:00 IST
const INPUT: PhoneDialableDueInput = { nowIso: NOW_ISO, limit: 5, reconnectBackoffSeconds: 90 };

function row(id: string): DuePhoneEngagement {
  return {
    engagementId: id,
    state: 'eligible',
    candidateId: `c-${id}`,
    roleId: null,
    sessionId: null,
    nextEligibleAt: null,
    noAnswerAttempts: 0,
    updatedAt: null,
  };
}

function half(ids: readonly string[]) {
  const calls: PhoneDialableDueInput[] = [];
  const fn = vi.fn<UrgentReadFn>(async (input) => {
    calls.push(input);
    return ids.map(row);
  });
  return { fn, calls };
}
function failing(code = 'phone_runtime_some_read_error') {
  return vi.fn<UrgentReadFn>(async () => {
    throw new Error(code);
  });
}
const ids = (rows: readonly DuePhoneEngagement[]) => rows.map((r) => r.engagementId);

// ═══════════════════════════════════════════════════════════════════════
describe('M064 composeUrgentRead: the call-back half absent is main\'s function (AC-B40)', () => {
  it('no half at all: no reader', () => {
    expect(composeUrgentRead(undefined, undefined, undefined, undefined)).toBeUndefined();
  });

  it('one half with the fourth argument undefined: that half itself (main passes a single half through)', () => {
    const cn = half(['n1']).fn;
    const tap = half(['t1']).fn;
    const book = half(['b1']).fn;
    expect(composeUrgentRead(cn, undefined, undefined, undefined)).toBe(cn);
    expect(composeUrgentRead(undefined, tap, undefined, undefined)).toBe(tap);
    expect(composeUrgentRead(undefined, undefined, book, undefined)).toBe(book);
  });

  it('three halves with the fourth undefined: the order stays tap, booked, Call now', async () => {
    const read = composeUrgentRead(half(['n1']).fn, half(['t1']).fn, half(['b1']).fn, undefined);
    expect(ids(await read!(INPUT))).toEqual(['t1', 'b1', 'n1']);
  });

  it('the same composite with and without an explicit undefined fourth argument', async () => {
    const mk = () => [half(['n1', 'x']).fn, half(['t1', 'x']).fn, half(['b1']).fn] as const;
    const [a1, a2, a3] = mk();
    const [b1, b2, b3] = mk();
    const withFour = await composeUrgentRead(a1, a2, a3, undefined)!(INPUT);
    const withThree = await composeUrgentRead(b1, b2, b3)!(INPUT);
    expect(ids(withFour)).toEqual(ids(withThree));
  });
});

describe('M064 composeUrgentRead: four halves (AC-B41)', () => {
  it('order: call-back, tap, booked, Call now', async () => {
    const read = composeUrgentRead(half(['n1']).fn, half(['t1']).fn, half(['b1']).fn, half(['k1']).fn);
    expect(ids(await read!({ ...INPUT, limit: 10 }))).toEqual(['k1', 't1', 'b1', 'n1']);
  });

  it('each half keeps its own order inside its place', async () => {
    const read = composeUrgentRead(half(['n1', 'n2']).fn, half(['t1', 't2']).fn, half(['b1', 'b2']).fn, half(['k1', 'k2']).fn);
    expect(ids(await read!({ ...INPUT, limit: 20 }))).toEqual(['k1', 'k2', 't1', 't2', 'b1', 'b2', 'n1', 'n2']);
  });

  it('the call-back half alone with others absent: first, and with only Call now beside it', async () => {
    const read = composeUrgentRead(half(['n1']).fn, undefined, undefined, half(['k1']).fn);
    expect(ids(await read!(INPUT))).toEqual(['k1', 'n1']);
    const read2 = composeUrgentRead(undefined, half(['t1']).fn, undefined, half(['k1']).fn);
    expect(ids(await read2!(INPUT))).toEqual(['k1', 't1']);
    const read3 = composeUrgentRead(undefined, undefined, half(['b1']).fn, half(['k1']).fn);
    expect(ids(await read3!(INPUT))).toEqual(['k1', 'b1']);
  });

  it('only the call-back half present: it is the reader (single half passed through)', async () => {
    const k = half(['k1', 'k2']).fn;
    const read = composeUrgentRead(undefined, undefined, undefined, k);
    expect(read).toBe(k);
  });

  it('every present half reads once with the same input', async () => {
    const n = half(['n1']);
    const t = half(['t1']);
    const b = half(['b1']);
    const k = half(['k1']);
    const input = { ...INPUT, limit: 4, excludePhoneParsing: true };
    await composeUrgentRead(n.fn, t.fn, b.fn, k.fn)!(input);
    for (const h of [n, t, b, k]) {
      expect(h.fn).toHaveBeenCalledTimes(1);
      expect(h.calls[0]).toEqual(input);
    }
  });

  it('dedupe: an engagement in several halves is kept once, at its first place', async () => {
    const read = composeUrgentRead(half(['x', 'n1']).fn, half(['t1', 'x']).fn, half(['x']).fn, half(['k1', 'x']).fn);
    const out = await read!({ ...INPUT, limit: 10 });
    expect(ids(out)).toEqual(['k1', 'x', 't1', 'n1']);
  });

  it('limit: at most input.limit rows, taken in order', async () => {
    const read = composeUrgentRead(half(['n1', 'n2']).fn, half(['t1', 't2']).fn, half(['b1']).fn, half(['k1', 'k2']).fn);
    expect(ids(await read!({ ...INPUT, limit: 3 }))).toEqual(['k1', 'k2', 't1']);
    expect(ids(await read!({ ...INPUT, limit: 1 }))).toEqual(['k1']);
    expect(ids(await read!({ ...INPUT, limit: 7 }))).toEqual(['k1', 'k2', 't1', 't2', 'b1', 'n1', 'n2']);
  });

  it('the call-back half failing: the other three still answer, in their order', async () => {
    const read = composeUrgentRead(half(['n1']).fn, half(['t1']).fn, half(['b1']).fn, failing('phone_runtime_callback_read_error'));
    expect(ids(await read!(INPUT))).toEqual(['t1', 'b1', 'n1']);
  });

  it('every other half failing: the call-back rows alone', async () => {
    const read = composeUrgentRead(failing(), failing(), failing(), half(['k1', 'k2']).fn);
    expect(ids(await read!(INPUT))).toEqual(['k1', 'k2']);
  });

  it('a half that throws synchronously counts as failing, not as a crash', async () => {
    const sync = vi.fn<UrgentReadFn>(() => {
      throw new Error('sync');
    });
    const read = composeUrgentRead(half(['n1']).fn, undefined, undefined, sync);
    expect(ids(await read!(INPUT))).toEqual(['n1']);
  });

  it('all four failing: throws the bare code', async () => {
    const read = composeUrgentRead(failing('a'), failing('b'), failing('c'), failing('phone_runtime_callback_read_error'));
    await expect(read!(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });

  it('two present (call-back and Call now) both failing: throws the bare code', async () => {
    const read = composeUrgentRead(failing(), undefined, undefined, failing());
    await expect(read!(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });

  it('empty halves are not failures: four empty answers give []', async () => {
    const read = composeUrgentRead(half([]).fn, half([]).fn, half([]).fn, half([]).fn);
    expect(await read!(INPUT)).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('M064 listCallbackDue: the RPC reader (copy of listWaBookDue)', () => {
  function client(result: { data?: unknown; error?: unknown }) {
    const rpc = vi.fn((_name: string, _args?: Record<string, unknown>) => {
      const p = Promise.resolve({ data: result.data === undefined ? null : result.data, error: result.error ?? null });
      return Object.assign(p, { abortSignal: () => p });
    });
    return { rpc, client: { rpc } as never as SupabaseClient };
  }
  const DB_ROWS = [
    { id: 'e-1', state: 'eligible', candidate_id: 'c-1', role_id: null, session_id: null, next_eligible_at: null, no_answer_attempts: 0, updated_at: null },
    { id: 'e-2', state: 'eligible', candidate_id: 'c-2', role_id: 'r-2', session_id: null, next_eligible_at: null, no_answer_attempts: 1, updated_at: null },
  ];

  it('the reader has the method', () => {
    const c = client({ data: [] });
    expect(typeof createPhoneDueRpcReader(c.client).listCallbackDue).toBe('function');
  });

  it('calls list_phone_callback_due with the booked read\'s argument mapping and the cap of 5', async () => {
    const c = client({ data: DB_ROWS });
    const r = createPhoneDueRpcReader(c.client);
    const rows = await r.listCallbackDue!({ ...INPUT, limit: 50, reconnectBackoffSeconds: 90.7, excludePhoneParsing: true });
    expect(c.rpc).toHaveBeenCalledTimes(1);
    expect(c.rpc.mock.calls[0][0]).toBe('list_phone_callback_due');
    expect(c.rpc.mock.calls[0][1]).toEqual({
      p_now: NOW_ISO,
      p_limit: 5,
      p_reconnect_backoff_seconds: 90,
      p_exclude_phone_parsing: true,
    });
    expect(rows.map((x) => x.engagementId)).toEqual(['e-1', 'e-2']);
    expect(rows[1].roleId).toBe('r-2');
  });

  it('limit boundaries: 0 -> 1, 4 -> 4, 5 -> 5, 6 -> 5; excludePhoneParsing absent -> false', async () => {
    const seen: unknown[] = [];
    for (const limit of [0, 4, 5, 6]) {
      const c = client({ data: [] });
      await createPhoneDueRpcReader(c.client).listCallbackDue!({ ...INPUT, limit });
      const args = c.rpc.mock.calls[0][1] as { p_limit: number; p_exclude_phone_parsing: boolean };
      seen.push(args.p_limit);
      expect(args.p_exclude_phone_parsing).toBe(false);
    }
    expect(seen).toEqual([1, 4, 5, 5]);
  });

  it('never returns more than 5 rows even if the database sends more', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...DB_ROWS[0], id: `e-${i}`, candidate_id: `c-${i}` }));
    const c = client({ data: many });
    const rows = await createPhoneDueRpcReader(c.client).listCallbackDue!({ ...INPUT, limit: 50 });
    expect(rows).toHaveLength(5);
  });

  it('an RPC error or a non-array answer throws its own bare code', async () => {
    for (const r of [{ error: { message: 'relation does not exist 9' + '8'.repeat(9) } }, { data: { rows: [] } }, { data: 'x' }, { data: null }]) {
      const c = client(r);
      await expect(createPhoneDueRpcReader(c.client).listCallbackDue!(INPUT), JSON.stringify(r))
        .rejects.toThrow(/^phone_runtime_callback_read_error$/);
    }
  });

  it('bad clock or bad backoff are refused before any RPC, with the shared codes', async () => {
    const c = client({ data: [] });
    const r = createPhoneDueRpcReader(c.client);
    await expect(r.listCallbackDue!({ ...INPUT, nowIso: 'yesterday' })).rejects.toThrow('phone_runtime_bad_now');
    await expect(r.listCallbackDue!({ ...INPUT, reconnectBackoffSeconds: -1 })).rejects.toThrow('phone_runtime_bad_backoff');
    await expect(r.listCallbackDue!({ ...INPUT, reconnectBackoffSeconds: Number.NaN })).rejects.toThrow('phone_runtime_bad_backoff');
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('the booked read is untouched: it still calls its own function with its own error code', async () => {
    const c = client({ error: { message: 'x' } });
    const r = createPhoneDueRpcReader(c.client);
    await expect(r.listWaBookDue!(INPUT)).rejects.toThrow(/^phone_runtime_wa_book_read_error$/);
    expect(c.rpc.mock.calls[0][0]).toBe('list_phone_wa_book_due');
  });

  it('end to end: the real call-back reader as the fourth half comes first', async () => {
    const c = client({ data: [DB_ROWS[0]] });
    const r = createPhoneDueRpcReader(c.client);
    const read = composeUrgentRead(half(['n1']).fn, half(['t1']).fn, undefined, r.listCallbackDue!.bind(r));
    expect(ids(await read!(INPUT))).toEqual(['e-1', 't1', 'n1']);
  });
});
