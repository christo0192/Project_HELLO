/**
 * M064 call-back line: the due pass's urgent read gains the call-back half as the FOURTH
 * argument of `composeUrgentRead(callNow?, waTap?, waBook?, callBack?)` (design §5.4 as
 * amended by attack round 3, N6), and the due reader gains `listCallbackDue`
 * (`list_phone_callback_due`, error `phone_runtime_callback_read_error`).
 *
 * AC-B40: the fourth argument undefined → main's function exactly (the existing
 * phone-urgent-read and phone-due-book-urgent tests stay unchanged and green).
 * AC-B41: four halves → order call-back, tap, booked, Call now; dedupe; limit; one failing
 * → the others; all failing → throws.
 */

import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { composeUrgentRead, type UrgentReadFn } from '../lib/phone-runtime/urgent-read.js';
import { createPhoneDueRpcReader, type PhoneDialableDueInput } from '../lib/phone-runtime/due-read.js';
import type { DuePhoneEngagement } from '../lib/phone-runtime/read.js';

const INPUT: PhoneDialableDueInput = {
  nowIso: '2026-12-26T06:00:00.000Z',
  limit: 5,
  reconnectBackoffSeconds: 120,
  excludePhoneParsing: false,
};

function row(id: string): DuePhoneEngagement {
  return {
    engagementId: id,
    state: 'eligible',
    candidateId: `c-${id}`,
    roleId: null,
    sessionId: null,
    nextEligibleAt: null,
    noAnswerAttempts: 0,
    updatedAt: '2026-12-26T00:00:00.000Z',
  } as unknown as DuePhoneEngagement;
}

function reader(ids: readonly string[], calls?: PhoneDialableDueInput[]): UrgentReadFn {
  return async (input) => {
    calls?.push(input);
    return ids.slice(0, input.limit).map(row);
  };
}

const failing: UrgentReadFn = async () => {
  throw new Error('phone_runtime_callback_read_error');
};

const ids = (rows: readonly DuePhoneEngagement[]) => rows.map((r) => r.engagementId);

describe('AC-B40 the call-back half absent: main\'s function exactly', () => {
  it('no half at all: no reader', () => {
    expect(composeUrgentRead(undefined, undefined, undefined, undefined)).toBeUndefined();
  });

  it('a single present half is passed through itself, with or without an explicit undefined fourth', () => {
    const callNow = reader(['n']);
    const waTap = reader(['t']);
    const waBook = reader(['b']);
    expect(composeUrgentRead(callNow, undefined, undefined, undefined)).toBe(callNow);
    expect(composeUrgentRead(undefined, waTap, undefined, undefined)).toBe(waTap);
    expect(composeUrgentRead(undefined, undefined, waBook, undefined)).toBe(waBook);
  });

  it('three halves with the fourth undefined read as the three-argument call (taps, booked, Call now)', async () => {
    const three = composeUrgentRead(reader(['n1', 'n2']), reader(['t1']), reader(['b1']))!;
    const four = composeUrgentRead(reader(['n1', 'n2']), reader(['t1']), reader(['b1']), undefined)!;
    expect(ids(await three(INPUT))).toEqual(['t1', 'b1', 'n1', 'n2']);
    expect(ids(await four(INPUT))).toEqual(['t1', 'b1', 'n1', 'n2']);
  });
});

describe('AC-B41 the call-back half present', () => {
  it('alone: the call-back reader itself', () => {
    const callBack = reader(['k']);
    expect(composeUrgentRead(undefined, undefined, undefined, callBack)).toBe(callBack);
  });

  it('four halves: call-back, tap, booked, Call now, each in its own order, all with the same input', async () => {
    const seen: PhoneDialableDueInput[][] = [[], [], [], []];
    const read = composeUrgentRead(
      reader(['n1', 'n2'], seen[3]),
      reader(['t1'], seen[1]),
      reader(['b1'], seen[2]),
      reader(['k1', 'k2'], seen[0]),
    )!;
    expect(ids(await read(INPUT))).toEqual(['k1', 'k2', 't1', 'b1', 'n1']);
    for (const calls of seen) expect(calls).toEqual([INPUT]);
  });

  it('with only some halves present the call-back half still leads', async () => {
    expect(ids(await composeUrgentRead(reader(['n1']), undefined, undefined, reader(['k1']))!(INPUT))).toEqual(['k1', 'n1']);
    expect(ids(await composeUrgentRead(undefined, reader(['t1']), undefined, reader(['k1']))!(INPUT))).toEqual(['k1', 't1']);
    expect(ids(await composeUrgentRead(undefined, undefined, reader(['b1']), reader(['k1']))!(INPUT))).toEqual(['k1', 'b1']);
  });

  it('one engagement once, at its first (call-back) place; duplicates inside a half dropped', async () => {
    const read = composeUrgentRead(reader(['n1', 'shared']), reader(['shared', 't1']), reader(['b1', 'shared']), reader(['shared', 'k1', 'k1']))!;
    expect(ids(await read(INPUT))).toEqual(['shared', 'k1', 't1', 'b1', 'n1']);
  });

  it('never more than the limit; a bad limit reads as 1', async () => {
    const greedy = (p: string): UrgentReadFn => async () => [1, 2, 3, 4, 5, 6].map((i) => row(`${p}${i}`));
    const read = composeUrgentRead(greedy('n'), greedy('t'), greedy('b'), greedy('k'))!;
    expect(ids(await read({ ...INPUT, limit: 7 }))).toEqual(['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 't1']);
    expect(ids(await read({ ...INPUT, limit: 2 }))).toEqual(['k1', 'k2']);
    expect(ids(await read({ ...INPUT, limit: 0 }))).toEqual(['k1']);
    expect(ids(await read({ ...INPUT, limit: Number.NaN }))).toEqual(['k1']);
  });

  it('the call-back half failing never hides the others, and a failing other never hides the call-back half', async () => {
    expect(ids(await composeUrgentRead(reader(['n1']), reader(['t1']), reader(['b1']), failing)!(INPUT))).toEqual(['t1', 'b1', 'n1']);
    expect(ids(await composeUrgentRead(failing, failing, failing, reader(['k1']))!(INPUT))).toEqual(['k1']);
    expect(ids(await composeUrgentRead(failing, undefined, undefined, reader(['k1']))!(INPUT))).toEqual(['k1']);
  });

  it('a half that throws synchronously counts as failed, not as a crash', async () => {
    const sync: UrgentReadFn = () => { throw new Error('phone_runtime_callback_read_error'); };
    expect(ids(await composeUrgentRead(reader(['n1']), undefined, undefined, sync)!(INPUT))).toEqual(['n1']);
  });

  it('every present half failing: the one bare stable code', async () => {
    await expect(composeUrgentRead(failing, failing, failing, failing)!(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
    await expect(composeUrgentRead(failing, undefined, undefined, failing)!(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });

  it('all empty: an empty list, not an error', async () => {
    expect(await composeUrgentRead(reader([]), reader([]), reader([]), reader([]))!(INPUT)).toEqual([]);
  });
});

describe('listCallbackDue: the RPC reader', () => {
  type Call = { name: string; args: Record<string, unknown> };
  const fakeClient = (answer: { data: unknown; error: unknown }, calls: Call[]) =>
    ({
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return answer;
      },
    }) as unknown as SupabaseClient;
  const dbRow = (id: string) => ({
    id, state: 'eligible', candidate_id: `c-${id}`, role_id: null, session_id: null,
    next_eligible_at: null, no_answer_attempts: 0, updated_at: '2026-12-26T00:00:00.000Z',
  });

  it('calls list_phone_callback_due with the booked read\'s arguments and the cap of 5', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(
      fakeClient({ data: Array.from({ length: 7 }, (_, i) => dbRow(`e${i}`)), error: null }, calls),
    );
    const rows = await r.listCallbackDue!({ ...INPUT, limit: 50, excludePhoneParsing: true });
    expect(calls).toEqual([{
      name: 'list_phone_callback_due',
      args: {
        p_now: '2026-12-26T06:00:00.000Z',
        p_limit: 5,
        p_reconnect_backoff_seconds: 120,
        p_exclude_phone_parsing: true,
      },
    }]);
    expect(ids(rows)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
  });

  it('limit below 1 reads 1; the backoff is floored; excludePhoneParsing defaults to false', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: [dbRow('a'), dbRow('b')], error: null }, calls));
    const rows = await r.listCallbackDue!({ nowIso: INPUT.nowIso, limit: 0, reconnectBackoffSeconds: 12.7 });
    expect(calls[0]!.args).toEqual({
      p_now: INPUT.nowIso, p_limit: 1, p_reconnect_backoff_seconds: 12, p_exclude_phone_parsing: false,
    });
    expect(ids(rows)).toEqual(['a']);
  });

  it('an error or an answer that is not a list throws its own fixed code (never values)', async () => {
    for (const answer of [
      { data: null, error: { message: `secret detail ${['+91', '9', '000000009'].join('')}` } },
      { data: { not: 'a list' }, error: null },
      { data: null, error: null },
    ]) {
      const r = createPhoneDueRpcReader(fakeClient(answer, []));
      await expect(r.listCallbackDue!(INPUT)).rejects.toThrow(/^phone_runtime_callback_read_error$/);
    }
  });

  it('a bad clock or backoff is refused before any call', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: [], error: null }, calls));
    await expect(r.listCallbackDue!({ ...INPUT, nowIso: 'yesterday' })).rejects.toThrow('phone_runtime_bad_now');
    await expect(r.listCallbackDue!({ ...INPUT, reconnectBackoffSeconds: -1 })).rejects.toThrow('phone_runtime_bad_backoff');
    expect(calls).toEqual([]);
  });

  it('the other urgent reads keep their own functions and error codes', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: null, error: { message: 'x' } }, calls));
    await expect(r.listWaTapDue!(INPUT)).rejects.toThrow(/^phone_runtime_wa_tap_read_error$/);
    await expect(r.listWaBookDue!(INPUT)).rejects.toThrow(/^phone_runtime_wa_book_read_error$/);
    await expect(r.listCallNowDue!(INPUT)).rejects.toThrow(/^phone_runtime_call_now_read_error$/);
    expect(calls.map((c) => c.name)).toEqual(['list_phone_wa_tap_due', 'list_phone_wa_book_due', 'list_phone_call_now_due']);
  });
});

describe('source placement (N6)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dueRead = readFileSync(path.resolve(here, '../lib/phone-runtime/due-read.ts'), 'utf8');
  const urgent = readFileSync(path.resolve(here, '../lib/phone-runtime/urgent-read.ts'), 'utf8');

  it('listCallbackDue sits after listWaBookDue in the interface and in the implementation', () => {
    const iBook = dueRead.indexOf('listWaBookDue?(input');
    const iCb = dueRead.indexOf('listCallbackDue?(input');
    expect(iBook).toBeGreaterThan(-1);
    expect(iCb).toBeGreaterThan(iBook);
    const mBook = dueRead.indexOf('async listWaBookDue(');
    const mCb = dueRead.indexOf('async listCallbackDue(');
    expect(mBook).toBeGreaterThan(-1);
    expect(mCb).toBeGreaterThan(mBook);
  });

  it('the one changed body line orders call-back, tap, booked, Call now', () => {
    expect(urgent).toContain('const halves = [callBack, waTap, waBook, callNow].filter(');
    expect(urgent).toMatch(/waBook\?: UrgentReadFn,\n\s+callBack\?: UrgentReadFn,\n\): UrgentReadFn \| undefined/);
  });
});
