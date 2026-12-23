/**
 * M058: the read side of the review priority: the legacy list's on-or-none field (taPriorityFields), the
 * batch read (loadListTaPriorities) and the readiness probe (taPriorityDbReady). The server-side list's shaping
 * and the 422 are pinned over HTTP in __tests__/candidate-list-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../supabase.js', () => ({
  supabase: { rpc: () => { throw new Error('the real client is never used in these tests'); } },
}));

import { taPriorityFields } from '../../candidate-list-enrichment.js';
import { loadListTaPriorities, resetTaPriorityDbReady, taPriorityDbReady, type ListTaPriority, type TaPriorityRpcClient } from '../rpc.js';
import type { TaDecision } from '../../candidate-ta-decision.js';

const C1 = '0b580000-0000-4000-8000-000000000001';
const C2 = '0b580000-0000-4000-8000-000000000002';
const A1 = '0b580001-0000-4000-8000-000000000001';
const A_OLD = '0b580001-0000-4000-8000-0000000000ff';

const bands = (entries: Array<[string, ListTaPriority]>) => new Map(entries);
const decisions = (entries: Array<[string, TaDecision | null]>) => new Map(entries);

describe('taPriorityFields (the legacy list row)', () => {
  const stored = bands([[C1, { assessment_id: A1, band: 'high' }]]);

  it('the band for a TA-pending, unblocked candidate banded on the assessment the row shows', () => {
    expect(taPriorityFields({ taPriorities: stored, taDecisions: decisions([[C1, 'pending']]) }, C1, false, A1)).toEqual({ ta_priority: 'high' });
  });

  it('null (present) when not pending, blocked, re-scored since, or never banded', () => {
    for (const d of ['accepted', 'rejected', null] as Array<TaDecision | null>) {
      expect(taPriorityFields({ taPriorities: stored, taDecisions: decisions([[C1, d]]) }, C1, false, A1), String(d)).toEqual({ ta_priority: null });
    }
    const pending = decisions([[C1, 'pending'], [C2, 'pending']]);
    expect(taPriorityFields({ taPriorities: stored, taDecisions: pending }, C1, true, A1)).toEqual({ ta_priority: null });
    expect(taPriorityFields({ taPriorities: stored, taDecisions: pending }, C1, false, A_OLD)).toEqual({ ta_priority: null });
    expect(taPriorityFields({ taPriorities: stored, taDecisions: pending }, C1, false, null)).toEqual({ ta_priority: null });
    expect(taPriorityFields({ taPriorities: stored, taDecisions: pending }, C2, false, A1)).toEqual({ ta_priority: null });
  });

  it('absent (no key) when either read was not made or failed: on every row or on none', () => {
    const pending = decisions([[C1, 'pending']]);
    for (const e of [
      { taPriorities: undefined, taDecisions: pending },
      { taPriorities: null, taDecisions: pending },
      { taPriorities: stored, taDecisions: undefined },
      { taPriorities: stored, taDecisions: null },
    ]) {
      const out = taPriorityFields(e, C1, false, A1);
      expect('ta_priority' in out).toBe(false);
    }
  });
});

describe('loadListTaPriorities (the batch read)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });

  const client = (answer: (ids: string[]) => { data: unknown; error: unknown }, calls: string[][] = []): TaPriorityRpcClient => ({
    rpc: async (fn, args) => {
      expect(fn).toBe('candidate_ta_priority_bands');
      calls.push(args.p_candidate_ids as string[]);
      return answer(args.p_candidate_ids as string[]);
    },
  });

  it('no ids: no call, an empty map', async () => {
    const calls: string[][] = [];
    expect(await loadListTaPriorities(client(() => ({ data: [], error: null }), calls), [])).toEqual(new Map());
    expect(calls).toEqual([]);
  });

  it('reads in batches of 500 and maps each candidate to its band and assessment', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `0b580000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const calls: string[][] = [];
    const out = await loadListTaPriorities(client((chunk) => ({ data: chunk.slice(0, 1).map((id) => ({ candidate_id: id, assessment_id: A1, band: 'medium' })), error: null }), calls), ids);
    expect(calls.map((c) => c.length)).toEqual([500, 500, 1]);
    expect(out!.size).toBe(3);
    expect(out!.get(ids[0]!)).toEqual({ assessment_id: A1, band: 'medium' });
  });

  it.each([
    ['an error', () => ({ data: null, error: { code: 'PGRST202' } })],
    ['not an array', () => ({ data: { rows: [] }, error: null })],
    ['more rows than ids', (ids: string[]) => ({ data: [...ids, ...ids].map((id) => ({ candidate_id: id, assessment_id: A1, band: 'low' })), error: null })],
    ['a duplicate candidate', (ids: string[]) => ({ data: [{ candidate_id: ids[0], assessment_id: A1, band: 'low' }, { candidate_id: ids[0], assessment_id: A1, band: 'high' }], error: null })],
    ['a band outside the three', (ids: string[]) => ({ data: [{ candidate_id: ids[0], assessment_id: A1, band: 'urgent' }], error: null })],
    ['no assessment', (ids: string[]) => ({ data: [{ candidate_id: ids[0], band: 'low' }], error: null })],
  ] as Array<[string, (ids: string[]) => { data: unknown; error: unknown }]>)('%s fails the whole read (null), logged with a fixed code', async (_label, answer) => {
    expect(await loadListTaPriorities(client(answer), [C1, C2])).toBeNull();
    const text = JSON.stringify(warn.mock.calls);
    expect(text).toContain('ta_priority_list_read');
    expect(text).not.toContain(C1);
  });
});

describe('taPriorityDbReady (the readiness probe)', () => {
  beforeEach(() => { resetTaPriorityDbReady(); });

  it('asks the batch read with an empty array; ready is kept 60 s, not ready 15 s', async () => {
    let t = 0;
    let answer: { data: unknown; error: unknown } = { data: null, error: { code: 'PGRST202' } };
    const calls: unknown[] = [];
    const c: TaPriorityRpcClient = { rpc: async (fn, args) => { calls.push([fn, args]); return answer; } };
    expect(await taPriorityDbReady(c, { now: () => t })).toBe(false);
    expect(calls).toEqual([['candidate_ta_priority_bands', { p_candidate_ids: [] }]]);
    answer = { data: [], error: null };
    t = 14_999;
    expect(await taPriorityDbReady(c, { now: () => t })).toBe(false);
    expect(calls).toHaveLength(1);
    t = 15_000;
    expect(await taPriorityDbReady(c, { now: () => t })).toBe(true);
    t = 15_000 + 59_999;
    answer = { data: null, error: { code: 'XX000' } };
    expect(await taPriorityDbReady(c, { now: () => t })).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('a thrown probe is not ready, never a rejection; concurrent callers share one probe', async () => {
    let n = 0;
    const c: TaPriorityRpcClient = { rpc: async () => { n += 1; throw new Error('down'); } };
    const results = await Promise.all([taPriorityDbReady(c), taPriorityDbReady(c), taPriorityDbReady(c)]);
    expect(results).toEqual([false, false, false]);
    expect(n).toBe(1);
  });
});
