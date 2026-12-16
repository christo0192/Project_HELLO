/**
 * Candidate groups (0207): the Ashby position read (lib/candidate-ashby-position.ts) and the list row's
 * group fields (candidate-list-enrichment.ts groupFields), the one function both the legacy list and the
 * read model's refresher use. The SQL rule itself is proven on Postgres (candidate_list_groups_assert.sql).
 */
import { describe, expect, it, vi } from 'vitest';
import { ASHBY_POSITION_BATCH_SIZE, loadAshbyPositions } from '../lib/candidate-ashby-position.js';
import { groupFields, type LatestAssessment } from '../lib/candidate-list-enrichment.js';

vi.mock('../lib/supabase.js', () => ({ supabase: {}, RESUME_BUCKET: 'resumes_v2' }));

const id = (n: number): string => `0d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function client(answer: (ids: string[]) => { data: unknown; error: unknown }) {
  const calls: string[][] = [];
  return {
    calls,
    rpc: async (fn: string, args: Record<string, unknown>) => {
      expect(fn).toBe('candidate_ashby_positions');
      const ids = args.p_candidate_ids as string[];
      calls.push(ids);
      return answer(ids);
    },
  };
}

describe('loadAshbyPositions', () => {
  it('one call per 500 candidates; absent with no tracked application; null kept as null', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => id(i));
    const c = client((chunk) => ({
      data: chunk.filter((x) => x.endsWith('1')).map((x) => ({ candidate_id: x, ashby_position: x.endsWith('11') ? null : 'hired' })),
      error: null,
    }));
    const out = await loadAshbyPositions(c, [...ids, ids[0]!, '']);
    expect(c.calls.map((x) => x.length)).toEqual([ASHBY_POSITION_BATCH_SIZE, ASHBY_POSITION_BATCH_SIZE, 1]);
    expect(out!.get(id(1))).toBe('hired');
    expect(out!.has(id(11))).toBe(true);
    expect(out!.get(id(11))).toBeNull();
    expect(out!.has(id(2))).toBe(false);
  });

  it('no ids: no call', async () => {
    const c = client(() => ({ data: [], error: null }));
    expect((await loadAshbyPositions(c, []))!.size).toBe(0);
    expect(c.calls).toEqual([]);
  });

  it('an error, a non-array, too many rows, an unknown value or a throw: the whole read is null (never a guess)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ids = [id(1), id(2)];
    for (const answer of [
      () => ({ data: null, error: { message: 'x' } }),
      () => ({ data: { not: 'an array' }, error: null }),
      () => ({ data: [{ candidate_id: id(1), ashby_position: 'hired' }, { candidate_id: id(2), ashby_position: 'hired' }, { candidate_id: id(3), ashby_position: 'hired' }], error: null }),
      () => ({ data: [{ candidate_id: id(1), ashby_position: 'offer' }], error: null }),
      () => { throw new Error('boom'); },
    ]) {
      expect(await loadAshbyPositions(client(answer), ids)).toBeNull();
    }
    vi.restoreAllMocks();
  });
});

describe('groupFields: the row\'s group from its own status key', () => {
  const la: LatestAssessment = { overall_score: 70, recommendation: 'advance', session_id: 's', assessment_id: 'a', created_at: '2026-12-16T05:00:00+00:00' };
  const hungUp = { id: id(1), status: 'queued', phone_state: 'abandoned_no_answer', phone_state_reason: 'pre_consent_hangup_limit', latest_recommendation: null };

  it('staff see the hung-up sub-status; a viewer row (reason withheld) reads No response', () => {
    expect(groupFields(new Map(), hungUp, undefined)).toEqual({ group: 'disconnected', group_sub: 'abandoned_hung_up', scorecard_at: null });
    expect(groupFields(new Map(), { ...hungUp, phone_state_reason: null }, undefined)).toEqual({ group: 'no_response', group_sub: null, scorecard_at: null });
  });

  it('the position decides first; archived goes back to Christy\'s result', () => {
    const scored = { id: id(2), status: 'screened', phone_state: 'completed', phone_state_reason: null, latest_recommendation: 'advance' };
    expect(groupFields(new Map([[id(2), 'hired' as const]]), scored, la).group).toBe('hired');
    expect(groupFields(new Map([[id(2), 'advanced' as const]]), scored, la).group).toBe('advanced');
    expect(groupFields(new Map([[id(2), 'archived' as const]]), scored, la).group).toBe('select');
  });

  it('scorecard_at is the shown recommendation\'s assessment time, null when none is shown (a decision block)', () => {
    const scored = { id: id(2), status: 'screened', phone_state: null, phone_state_reason: null, latest_recommendation: 'advance' };
    expect(groupFields(new Map(), scored, la).scorecard_at).toBe('2026-12-16T05:00:00+00:00');
    expect(groupFields(new Map(), { ...scored, latest_recommendation: null }, la).scorecard_at).toBeNull();
  });

  it('positions unread (null) or not read (undefined): no group fields, the scorecard date still', () => {
    const scored = { id: id(2), status: 'screened', phone_state: null, phone_state_reason: null, latest_recommendation: 'advance' };
    expect(groupFields(null, scored, la)).toEqual({ scorecard_at: '2026-12-16T05:00:00+00:00' });
    expect(groupFields(undefined, scored, la)).toEqual({ scorecard_at: '2026-12-16T05:00:00+00:00' });
  });
});
