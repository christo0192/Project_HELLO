/**
 * lib/candidate-ta-decision.ts (0198): the switch, the chunked read of `candidate_ta_decisions`, and the
 * on-every-row-or-none contract of the list field. The rule itself is proved in SQL
 * (app/supabase/tests/candidate_ta_decision_assert.sql). Every id here is made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isTaDecisionEnabled,
  loadCandidateTaDecisions,
  loadTaDecisions,
  parseTaDecisionSwitch,
  taDecisionFields,
  TA_DECISION_BATCH_SIZE,
  type TaDecisionRpcClient,
} from '../lib/candidate-ta-decision.js';

const sid = (i: number) => `5e000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const cid = (i: number) => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

/** An RPC stub answering every asked session it knows, with the calls it saw. */
function client(known: Record<string, string>, override?: (chunk: string[]) => { data: unknown; error: unknown } | null) {
  const calls: Array<{ fn: string; ids: string[] }> = [];
  const c: TaDecisionRpcClient = {
    rpc: async (fn, args) => {
      const ids = (args.p_session_ids ?? []) as string[];
      calls.push({ fn, ids });
      const forced = override?.(ids);
      if (forced) return forced;
      return { data: ids.filter((id) => known[id]).map((id) => ({ session_id: id, ta_decision: known[id] })), error: null };
    },
  };
  return { c, calls };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the switch', () => {
  it('is on unless it says off (trimmed, any case)', () => {
    for (const raw of [undefined, '', 'on', 'true', '1', 'OFFF', 'of']) expect(parseTaDecisionSwitch(raw), String(raw)).toBe(true);
    for (const raw of ['off', 'OFF', ' Off ', '\toff\n']) expect(parseTaDecisionSwitch(raw), raw).toBe(false);
    vi.stubEnv('CANDIDATE_TA_DECISION', 'off');
    expect(isTaDecisionEnabled()).toBe(false);
    vi.stubEnv('CANDIDATE_TA_DECISION', '');
    expect(isTaDecisionEnabled()).toBe(true);
  });
});

describe('loadTaDecisions', () => {
  it('asks once per 500 sessions, in the body, each session once, and keys the answers by session', async () => {
    const ids = Array.from({ length: TA_DECISION_BATCH_SIZE + 3 }, (_, i) => sid(i));
    const { c, calls } = client({ [sid(0)]: 'accepted', [sid(501)]: 'rejected' });
    const out = await loadTaDecisions(c, [...ids, sid(0), '']);
    expect(calls.map((x) => x.fn)).toEqual(['candidate_ta_decisions', 'candidate_ta_decisions']);
    expect(calls.map((x) => x.ids.length)).toEqual([TA_DECISION_BATCH_SIZE, 3]);
    expect(out).toEqual(new Map([[sid(0), 'accepted'], [sid(501), 'rejected']]));
  });

  it('makes no call for no sessions', async () => {
    const { c, calls } = client({});
    expect(await loadTaDecisions(c, [])).toEqual(new Map());
    expect(calls).toEqual([]);
  });

  it('is null on an error, a non-array, more rows than asked, a value outside the three, or a throw; logs a fixed code only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: Array<(chunk: string[]) => { data: unknown; error: unknown }> = [
      () => ({ data: null, error: { message: 'driver said row 1234567890 failed' } }),
      () => ({ data: { not: 'an array' }, error: null }),
      (chunk) => ({ data: [...chunk, sid(99)].map((id) => ({ session_id: id, ta_decision: 'pending' })), error: null }),
      (chunk) => ({ data: chunk.map((id) => ({ session_id: id, ta_decision: 'archived' })), error: null }),
    ];
    for (const override of cases) {
      const { c } = client({}, override);
      expect(await loadTaDecisions(c, [sid(1), sid(2)])).toBeNull();
    }
    const throwing: TaDecisionRpcClient = { rpc: () => Promise.reject(new Error('boom https://example.test/x')) };
    expect(await loadTaDecisions(throwing, [sid(1)])).toBeNull();
    const printed = [...warn.mock.calls, ...log.mock.calls, ...err.mock.calls].map((args) => args.map(String).join(' ')).join('\n');
    expect(printed).not.toContain('1234567890');
    expect(printed).not.toContain('example.test');
    expect(printed).not.toContain(sid(1));
  });
});

describe('loadCandidateTaDecisions', () => {
  const latest = new Map([
    [cid(1), { session_id: sid(1), recommendation: 'advance' }],
    [cid(2), { session_id: sid(2), recommendation: 'hold' }],
    // Decision-use blocked: never asked, null on the row.
    [cid(3), { session_id: sid(3), recommendation: 'reject' }],
    // No recommendation shown: never asked.
    [cid(4), { session_id: sid(4), recommendation: null }],
    // A scorecard naming no session: never asked, null (not tracked).
    [cid(5), { session_id: null, recommendation: 'advance' }],
  ]);
  const rows = [1, 2, 3, 4, 5].map((i) => ({ id: cid(i), decision_use_blocked_at: i === 3 ? '2026-11-20T00:00:00.000Z' : null }));

  it('asks only for shown, unblocked recommendations with a session; untracked is null', async () => {
    const { c, calls } = client({ [sid(1)]: 'pending', [sid(3)]: 'rejected', [sid(4)]: 'accepted' });
    const out = await loadCandidateTaDecisions(c, latest, rows);
    expect(calls.flatMap((x) => x.ids).sort()).toEqual([sid(1), sid(2)]);
    expect(out).toEqual(new Map([[cid(1), 'pending'], [cid(2), null]]));
  });

  it('is null when the read fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { c } = client({}, () => ({ data: null, error: { message: 'x' } }));
    expect(await loadCandidateTaDecisions(c, latest, rows)).toBeNull();
  });
});

describe('taDecisionFields: on every row or on none', () => {
  const decisions = new Map<string, 'accepted' | null>([[cid(1), 'accepted'], [cid(2), null]]);

  it('carries the decision, null for an untracked or unknown candidate, null while blocked', () => {
    expect(taDecisionFields(decisions, cid(1), false)).toEqual({ ta_decision: 'accepted' });
    expect(taDecisionFields(decisions, cid(2), false)).toEqual({ ta_decision: null });
    expect(taDecisionFields(decisions, cid(9), false)).toEqual({ ta_decision: null });
    expect(taDecisionFields(decisions, cid(1), true)).toEqual({ ta_decision: null });
  });

  it('carries no key at all when switched off (undefined) or when the read failed (null)', () => {
    expect('ta_decision' in taDecisionFields(undefined, cid(1), false)).toBe(false);
    expect('ta_decision' in taDecisionFields(null, cid(1), false)).toBe(false);
  });
});
