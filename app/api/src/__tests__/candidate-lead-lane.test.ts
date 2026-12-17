/**
 * lib/candidate-lead-lane.ts (0218): the legacy list's and the candidate page's lane read. One RPC per 500
 * candidates; any failed or malformed answer (a database before 0218 included) is null, never a guess.
 */
import { describe, expect, it, vi } from 'vitest';
import { isLeadLane, loadLeadLanes, type LeadLaneRpcClient } from '../lib/candidate-lead-lane.js';

const id = (n: number) => `0d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function client(answer: (ids: string[]) => { data: unknown; error: unknown }) {
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    expect(fn).toBe('candidate_lead_lanes');
    return answer(args.p_candidate_ids as string[]);
  });
  return { rpc } as LeadLaneRpcClient & { rpc: typeof rpc };
}

describe('loadLeadLanes', () => {
  it('maps each candidate with a lane; one call per 500 ids; none asked, none read', async () => {
    const c = client((ids) => ({ data: ids.filter((x) => x.endsWith('1')).map((x) => ({ candidate_id: x, lead_lane: x.endsWith('01') ? 'cold' : 'warm' })), error: null }));
    const ids = Array.from({ length: 501 }, (_, i) => id(i + 1));
    const lanes = await loadLeadLanes(c, [...ids, ids[0]!]);
    expect(c.rpc).toHaveBeenCalledTimes(2);
    expect(lanes!.get(id(1))).toBe('cold');
    expect(lanes!.get(id(11))).toBe('warm');
    expect(lanes!.has(id(2))).toBe(false);
    expect(await loadLeadLanes(c, [])).toEqual(new Map());
    expect(c.rpc).toHaveBeenCalledTimes(2);
  });

  it('a missing function (before 0218), an error, a non-array or a value outside warm / cold is null', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const answer of [
      { data: null, error: { code: 'PGRST202' } },
      { data: { candidate_id: id(1) }, error: null },
      { data: [{ candidate_id: id(1), lead_lane: 'legacy' }], error: null },
      { data: [{ candidate_id: id(1), lead_lane: 'cold' }, { candidate_id: id(2), lead_lane: 'cold' }], error: null },
    ]) {
      expect(await loadLeadLanes(client(() => answer), [id(1)])).toBeNull();
    }
    expect(await loadLeadLanes({ rpc: () => { throw new Error('boom'); } }, [id(1)])).toBeNull();
  });

  it('isLeadLane is the closed set', () => {
    expect(['warm', 'cold', 'legacy', null, 1].map(isLeadLane)).toEqual([true, true, false, false, false]);
  });
});
