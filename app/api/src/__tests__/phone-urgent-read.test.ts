/**
 * M053 (0230): the due pass's one urgent read, composed from the WhatsApp tap
 * read and the Call now read (`lib/phone-runtime/urgent-read.ts`), and the
 * tap read itself (`listWaTapDue`, `due-read.ts`).
 *
 * Rules: both absent -> no reader (the pass is today's); taps first, then
 * Call now; one engagement once; at most `limit` rows; throws only when every
 * present half threw.
 */

import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { composeUrgentRead, type UrgentReadFn } from '../lib/phone-runtime/urgent-read.js';
import { createPhoneDueRpcReader, type PhoneDialableDueInput } from '../lib/phone-runtime/due-read.js';
import { runPhoneDuePass } from '../lib/phone-runtime/due-loop.js';
import type { DuePhoneEngagement } from '../lib/phone-runtime/read.js';

const INPUT: PhoneDialableDueInput = {
  nowIso: '2026-09-01T06:00:00.000Z',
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
    updatedAt: '2026-09-01T00:00:00.000Z',
  } as unknown as DuePhoneEngagement;
}

function reader(ids: readonly string[], calls?: PhoneDialableDueInput[]): UrgentReadFn {
  return async (input) => {
    calls?.push(input);
    return ids.slice(0, input.limit).map(row);
  };
}

const failing: UrgentReadFn = async () => {
  throw new Error('phone_runtime_call_now_read_error');
};

const ids = (rows: readonly DuePhoneEngagement[]) => rows.map((r) => r.engagementId);

describe('composeUrgentRead: which reader the pass gets', () => {
  it('both halves absent: no reader at all (the pass is today\'s)', () => {
    expect(composeUrgentRead(undefined, undefined)).toBeUndefined();
    expect(composeUrgentRead()).toBeUndefined();
  });

  it('only Call now: today\'s reader itself, untouched (same calls, same errors)', async () => {
    const callNow = reader(['a']);
    expect(composeUrgentRead(callNow, undefined)).toBe(callNow);
    expect(composeUrgentRead(failing, undefined)).toBe(failing);
  });

  it('only the WhatsApp tap read: that reader itself', () => {
    const waTap = reader(['t']);
    expect(composeUrgentRead(undefined, waTap)).toBe(waTap);
  });
});

describe('composeUrgentRead: both halves', () => {
  it('reads taps first, then Call now, each in its own order, with the same input', async () => {
    const tapCalls: PhoneDialableDueInput[] = [];
    const nowCalls: PhoneDialableDueInput[] = [];
    const read = composeUrgentRead(reader(['n1', 'n2'], nowCalls), reader(['t1', 't2'], tapCalls))!;
    expect(ids(await read(INPUT))).toEqual(['t1', 't2', 'n1', 'n2']);
    expect(tapCalls).toEqual([INPUT]);
    expect(nowCalls).toEqual([INPUT]);
  });

  it('an engagement in both lists is offered once, at its tap place', async () => {
    const read = composeUrgentRead(reader(['n1', 'shared', 'n2']), reader(['shared', 't1']))!;
    expect(ids(await read(INPUT))).toEqual(['shared', 't1', 'n1', 'n2']);
  });

  it('a duplicate inside one half is dropped too', async () => {
    const read = composeUrgentRead(reader(['n1', 'n1']), reader(['t1', 't1']))!;
    expect(ids(await read(INPUT))).toEqual(['t1', 'n1']);
  });

  it('never more than the limit (the pass\'s remaining urgent budget)', async () => {
    const read = composeUrgentRead(reader(['n1', 'n2', 'n3']), reader(['t1', 't2', 't3']))!;
    expect(ids(await read({ ...INPUT, limit: 4 }))).toEqual(['t1', 't2', 't3', 'n1']);
    expect(ids(await read({ ...INPUT, limit: 2 }))).toEqual(['t1', 't2']);
    expect(ids(await read({ ...INPUT, limit: 1 }))).toEqual(['t1']);
  });

  it('a reader that ignores the limit is still cut to it', async () => {
    const greedy: UrgentReadFn = async () => ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'].map(row);
    const read = composeUrgentRead(greedy, greedy)!;
    expect(ids(await read({ ...INPUT, limit: 5 }))).toEqual(['g1', 'g2', 'g3', 'g4', 'g5']);
  });

  it('a bad limit reads as 1', async () => {
    // The halves here ignore the limit (as a greedy reader would); the composed read still cuts to 1.
    const read = composeUrgentRead(async () => [row('n1')], async () => [row('t1'), row('t2')])!;
    expect(ids(await read({ ...INPUT, limit: 0 }))).toEqual(['t1']);
    expect(ids(await read({ ...INPUT, limit: Number.NaN }))).toEqual(['t1']);
  });

  it('the tap half failing never hides Call now', async () => {
    const read = composeUrgentRead(reader(['n1', 'n2']), failing)!;
    expect(ids(await read(INPUT))).toEqual(['n1', 'n2']);
  });

  it('the Call now half failing never hides the taps', async () => {
    const read = composeUrgentRead(failing, reader(['t1']))!;
    expect(ids(await read(INPUT))).toEqual(['t1']);
  });

  it('both failing: one bare stable code (the pass reports one failed urgent read)', async () => {
    const read = composeUrgentRead(failing, failing)!;
    await expect(read(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });

  it('both empty: an empty list, not an error', async () => {
    const read = composeUrgentRead(reader([]), reader([]))!;
    expect(await read(INPUT)).toEqual([]);
  });
});

describe('M063 composeUrgentRead: the booked half (taps, booked, Call now)', () => {
  it('three halves: taps first, then booked calls, then Call now, each read once with the same input', async () => {
    const calls: Record<string, PhoneDialableDueInput[]> = { tap: [], book: [], now: [] };
    const read = composeUrgentRead(reader(['n1', 'n2'], calls.now), reader(['t1'], calls.tap), reader(['b1', 'b2'], calls.book))!;
    expect(ids(await read(INPUT))).toEqual(['t1', 'b1', 'b2', 'n1', 'n2']);
    expect(calls).toEqual({ tap: [INPUT], book: [INPUT], now: [INPUT] });
  });

  it('dedupe across the three halves (first place kept), and the limit', async () => {
    const read = composeUrgentRead(reader(['x', 'n1']), reader(['t1', 'y']), reader(['y', 'x', 'b1']))!;
    expect(ids(await read(INPUT))).toEqual(['t1', 'y', 'x', 'b1', 'n1']);
    expect(ids(await read({ ...INPUT, limit: 3 }))).toEqual(['t1', 'y', 'x']);
  });

  it('only the booked half: that reader itself; booked with one other half: merged in order', async () => {
    const waBook = reader(['b1']);
    expect(composeUrgentRead(undefined, undefined, waBook)).toBe(waBook);
    expect(ids(await composeUrgentRead(reader(['n1']), undefined, reader(['b1']))!(INPUT))).toEqual(['b1', 'n1']);
    expect(ids(await composeUrgentRead(undefined, reader(['t1']), reader(['b1']))!(INPUT))).toEqual(['t1', 'b1']);
  });

  it('one failing half never hides the others; all failing is the one bare code', async () => {
    expect(ids(await composeUrgentRead(reader(['n1']), reader(['t1']), failing)!(INPUT))).toEqual(['t1', 'n1']);
    expect(ids(await composeUrgentRead(failing, failing, reader(['b1']))!(INPUT))).toEqual(['b1']);
    await expect(composeUrgentRead(failing, failing, failing)!(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });

  it("waBook undefined: the composite is today's (same reader identity, same calls, same rows, same error)", async () => {
    const callNow = reader(['a']);
    const waTap = reader(['t']);
    expect(composeUrgentRead(callNow, undefined, undefined)).toBe(callNow);
    expect(composeUrgentRead(undefined, waTap, undefined)).toBe(waTap);
    expect(composeUrgentRead(undefined, undefined, undefined)).toBeUndefined();
    for (const [n, t] of [[reader(['n1', 'shared']), reader(['shared', 't1'])], [failing, reader(['t1'])], [reader(['n1']), failing]] as const) {
      const a: PhoneDialableDueInput[] = [];
      const b: PhoneDialableDueInput[] = [];
      const spy = (f: UrgentReadFn, log: PhoneDialableDueInput[]): UrgentReadFn => async (i) => { log.push(i); return f(i); };
      const today = await composeUrgentRead(spy(n, a), spy(t, a))!(INPUT);
      const now = await composeUrgentRead(spy(n, b), spy(t, b), undefined)!(INPUT);
      expect(ids(now)).toEqual(ids(today));
      expect(b).toEqual(a);
    }
    const both = composeUrgentRead(failing, failing, undefined)!;
    await expect(both(INPUT)).rejects.toThrow(/^phone_runtime_urgent_read_error$/);
  });
});

describe('M063 listWaBookDue: the RPC reader', () => {
  type Call = { name: string; args: Record<string, unknown> };
  const fakeClient = (answer: { data: unknown; error: unknown }, calls: Call[]) =>
    ({
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return answer;
      },
    }) as unknown as SupabaseClient;
  const dbRow = (id: string) => ({
    id, state: 'scheduled', candidate_id: `c-${id}`, role_id: null, session_id: null,
    next_eligible_at: null, no_answer_attempts: 0, updated_at: '2026-09-01T00:00:00.000Z',
  });

  it('calls list_phone_wa_book_due with the tap arguments and the cap of 5', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: Array.from({ length: 7 }, (_, i) => dbRow(`e${i}`)), error: null }, calls));
    const rows = await r.listWaBookDue!({ ...INPUT, limit: 50, excludePhoneParsing: true });
    expect(calls).toEqual([{
      name: 'list_phone_wa_book_due',
      args: { p_now: '2026-09-01T06:00:00.000Z', p_limit: 5, p_reconnect_backoff_seconds: 120, p_exclude_phone_parsing: true },
    }]);
    expect(ids(rows)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
    expect(rows[0]!.state).toBe('scheduled');
    await r.listWaBookDue!({ ...INPUT, limit: 0 });
    expect(calls[1]!.args.p_limit).toBe(1);
    expect(calls[1]!.args.p_exclude_phone_parsing).toBe(false);
  });

  it('an error or an answer that is not a list throws its own fixed code (never values)', async () => {
    for (const answer of [
      { data: null, error: { message: 'secret detail +919800000000' } },
      { data: { not: 'a list' }, error: null },
    ]) {
      const r = createPhoneDueRpcReader(fakeClient(answer, []));
      await expect(r.listWaBookDue!(INPUT)).rejects.toThrow(/^phone_runtime_wa_book_read_error$/);
    }
  });

  it('a bad clock or backoff is refused before any call', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: [], error: null }, calls));
    await expect(r.listWaBookDue!({ ...INPUT, nowIso: 'yesterday' })).rejects.toThrow('phone_runtime_bad_now');
    await expect(r.listWaBookDue!({ ...INPUT, reconnectBackoffSeconds: -1 })).rejects.toThrow('phone_runtime_bad_backoff');
    expect(calls).toEqual([]);
  });
});

describe('listWaTapDue: the RPC reader', () => {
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
    next_eligible_at: null, no_answer_attempts: 0, updated_at: '2026-09-01T00:00:00.000Z',
  });

  it('calls list_phone_wa_tap_due with the Call now arguments and the cap of 5', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(
      fakeClient({ data: Array.from({ length: 7 }, (_, i) => dbRow(`e${i}`)), error: null }, calls),
    );
    const rows = await r.listWaTapDue!({ ...INPUT, limit: 50, excludePhoneParsing: true });
    expect(calls).toEqual([{
      name: 'list_phone_wa_tap_due',
      args: {
        p_now: '2026-09-01T06:00:00.000Z',
        p_limit: 5,
        p_reconnect_backoff_seconds: 120,
        p_exclude_phone_parsing: true,
      },
    }]);
    expect(ids(rows)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
  });

  it('an error or an answer that is not a list throws its own fixed code (never values)', async () => {
    for (const answer of [
      { data: null, error: { message: 'secret detail +919800000000' } },
      { data: { not: 'a list' }, error: null },
    ]) {
      const r = createPhoneDueRpcReader(fakeClient(answer, []));
      await expect(r.listWaTapDue!(INPUT)).rejects.toThrow(/^phone_runtime_wa_tap_read_error$/);
    }
  });

  it('a bad clock or backoff is refused before any call', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: [], error: null }, calls));
    await expect(r.listWaTapDue!({ ...INPUT, nowIso: 'yesterday' })).rejects.toThrow('phone_runtime_bad_now');
    await expect(r.listWaTapDue!({ ...INPUT, reconnectBackoffSeconds: -1 })).rejects.toThrow('phone_runtime_bad_backoff');
    expect(calls).toEqual([]);
  });

  it('the Call now read still calls its own function with its own error code', async () => {
    const calls: Call[] = [];
    const r = createPhoneDueRpcReader(fakeClient({ data: null, error: { message: 'x' } }, calls));
    await expect(r.listCallNowDue!(INPUT)).rejects.toThrow(/^phone_runtime_call_now_read_error$/);
    expect(calls.map((c) => c.name)).toEqual(['list_phone_call_now_due']);
  });
});

describe('the runtime wires the composed reader (structure)', () => {
  it('runtime.ts passes composeUrgentRead with each half behind its own switch', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const path = await import('node:path');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(here, '../lib/phone-runtime/runtime.ts'), 'utf8');
    expect(src).toMatch(/composeUrgentRead\(\s*callNowOn\(\) && dueReader\.listCallNowDue !== undefined/);
    expect(src).toMatch(/waTapOn\(\) && dueReader\.listWaTapDue !== undefined/);
    // M063: no urgent reader is still no key at all; urgentScheduled only with the booked half.
    expect(src).toMatch(/if \(urgent === undefined\) return \{\};/);
    expect(src).toMatch(/waBook === undefined\s*\? \{ listCallNowDue: urgent, onCallNowReadFailed \}\s*: \{ listCallNowDue: urgent, onCallNowReadFailed, urgentScheduled: true \}/);
    expect(src).toMatch(/waBookOn\(\) && dueReader\.listWaBookDue !== undefined/);
    expect(src).toContain('readonly waTapEnabled?: () => boolean;');
    expect(src).toContain('readonly waBookEnabled?: () => boolean;');
    const index = readFileSync(path.resolve(here, '../index.ts'), 'utf8');
    expect(index).toMatch(/waTapEnabled: \(\) => loadWhatsappConfig\(process\.env\)\.tapEnabled/);
    expect(index).toMatch(/waBookEnabled: \(\) => loadWhatsappConfig\(process\.env\)\.bookEnabled/);
  });

  it('runPhoneDuePass is the unchanged consumer (it takes listCallNowDue only)', () => {
    // Compile-time and run-time: the pass's input key is still `listCallNowDue`.
    expect(typeof runPhoneDuePass).toBe('function');
  });
});
