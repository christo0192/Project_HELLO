/**
 * lib/candidate-facts/store.ts — the read model's database calls (migration 0188), behind one
 * narrow interface so the refresher, the read repair, the drift loop and the shadow comparison
 * are tested against fakes. Every write goes through a SECURITY DEFINER RPC: the service role may
 * only SELECT the three tables.
 *
 * Every method throws on an error answer; callers catch, log a fixed code and back off. No error
 * text is ever logged (it can carry a driver message).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds, mapChunks } from '../id-batches.js';
import { FACTS_COLUMNS, type StampedFactsRow, type StoredFactsRow } from './facts.js';

export interface ClaimedCandidate {
  candidate_id: string;
  /** The source stamp when the mark was claimed; null when the candidate no longer exists. */
  source_stamp: string | null;
  /** The stamp and version of the stored facts row; null when there is none. */
  stored_stamp: string | null;
  stored_version: number | null;
}

export interface Claim {
  token: string;
  claimed_at: string;
  candidates: ClaimedCandidate[];
}

export interface ApplyResult {
  written: number;
  removed: number;
  marks_cleared: number;
}

export interface DriftResult {
  checked: number;
  drifted: number;
  drifted_unmarked: number;
  marked: number;
  next_after: string | null;
}

export interface CandidateFactsStore {
  /** Null when nothing was claimable. */
  claim(limit: number, leaseSeconds: number, ownerId?: string | null): Promise<Claim | null>;
  /**
   * Writes the rows that changed, removes the facts of `missing` candidates, and clears this claim's
   * marks of exactly the candidates in rows, missing and unchanged.
   */
  apply(
    claim: Pick<Claim, 'token' | 'claimed_at'>,
    version: number,
    rows: StampedFactsRow[],
    missing: string[],
    unchanged: string[],
  ): Promise<ApplyResult>;
  /** Releases this claim's marks (all, or only these candidates') with a growing back-off. */
  release(token: string, candidates?: string[] | null): Promise<number>;
  markDirty(ids: string[]): Promise<number>;
  dirtyCount(ownerId?: string | null): Promise<number>;
  drift(after: string | null, limit: number, version: number): Promise<DriftResult>;
  cubeRebuild(): Promise<number>;
  health(version: number): Promise<Record<string, number | null>>;
  /** The stored rows of these candidates (absent ones are simply not in the map). */
  readFacts(ids: readonly string[]): Promise<Map<string, StoredFactsRow>>;
  /** Which of these candidates hold a mark (claimed or not). */
  readDirty(ids: readonly string[]): Promise<Set<string>>;
}

class RpcError extends Error {
  constructor(name: string) {
    super(`candidate_facts_rpc_failed:${name}`);
  }
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? 0) || 0);

export function createCandidateFactsStore(client: SupabaseClient): CandidateFactsStore {
  const rpc = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const { data, error } = await client.rpc(name, args);
    if (error) throw new RpcError(name);
    return data;
  };

  return {
    async claim(limit, leaseSeconds, ownerId = null) {
      const data = (await rpc('candidate_list_claim_dirty', {
        p_limit: limit, p_lease_seconds: leaseSeconds, p_owner_id: ownerId,
      })) as { token?: unknown; claimed_at?: unknown; candidates?: unknown } | null;
      if (!data || typeof data.token !== 'string' || typeof data.claimed_at !== 'string') return null;
      const candidates = (Array.isArray(data.candidates) ? data.candidates : [])
        .map((c) => c as { candidate_id?: unknown; source_stamp?: unknown; stored_stamp?: unknown; stored_version?: unknown })
        .filter((c): c is { candidate_id: string; source_stamp?: unknown; stored_stamp?: unknown; stored_version?: unknown } =>
          typeof c.candidate_id === 'string')
        .map((c) => ({
          candidate_id: c.candidate_id,
          source_stamp: typeof c.source_stamp === 'string' ? c.source_stamp : null,
          stored_stamp: typeof c.stored_stamp === 'string' ? c.stored_stamp : null,
          stored_version: typeof c.stored_version === 'number' ? c.stored_version : null,
        }));
      return { token: data.token, claimed_at: data.claimed_at, candidates };
    },
    async apply(claim, version, rows, missing, unchanged) {
      // 0207's apply_v4 (it stores the candidate group and the scorecard date, on top of 0194's `rubric` and
      // 0198's `ta_decision`), under a new name: before that migration the call fails and nothing is
      // written, so these rows can never be stored without their groups. With CANDIDATE_TA_DECISION off the
      // rows hold `ta_decision` null, so v4 clears that column as v2 did (v2 and v3 stay for older APIs).
      const data = (await rpc('candidate_list_apply_v4', {
        p_token: claim.token, p_claimed_at: claim.claimed_at, p_version: version, p_rows: rows, p_missing: missing,
        p_unchanged: unchanged,
      })) as Record<string, unknown> | null;
      return { written: int(data?.written), removed: int(data?.removed), marks_cleared: int(data?.marks_cleared) };
    },
    async release(token, candidates = null) {
      return int(await rpc('candidate_list_release', { p_token: token, p_candidates: candidates }));
    },
    async markDirty(ids) {
      if (ids.length === 0) return 0;
      return int(await rpc('candidate_list_mark_dirty', { p_ids: ids }));
    },
    async dirtyCount(ownerId = null) {
      return int(await rpc('candidate_list_dirty_count', { p_owner_id: ownerId }));
    },
    async drift(after, limit, version) {
      const data = (await rpc('candidate_list_drift', { p_after: after, p_limit: limit, p_version: version })) as Record<string, unknown> | null;
      return {
        checked: int(data?.checked),
        drifted: int(data?.drifted),
        drifted_unmarked: int(data?.drifted_unmarked),
        marked: int(data?.marked),
        next_after: typeof data?.next_after === 'string' ? data.next_after : null,
      };
    },
    async cubeRebuild() {
      return int(await rpc('candidate_list_cube_rebuild', {}));
    },
    async health(version) {
      const data = (await rpc('candidate_list_facts_health', { p_version: version })) as Record<string, unknown> | null;
      const out: Record<string, number | null> = {};
      for (const [k, v] of Object.entries(data ?? {})) out[k] = v === null ? null : int(v);
      return out;
    },
    async readFacts(ids) {
      const out = new Map<string, StoredFactsRow>();
      const batches = await mapChunks(chunkIds([...new Set(ids)]), async (chunk) => {
        // One row per candidate (the primary key): a batch of 100 answers at most 100 rows.
        const { data, error } = await client.from('candidate_list_facts').select(FACTS_COLUMNS).in('candidate_id', chunk);
        if (error || !Array.isArray(data)) throw new RpcError('read_facts');
        return data as unknown as StoredFactsRow[];
      });
      for (const b of batches) for (const row of b ?? []) out.set(row.candidate_id, row);
      return out;
    },
    async readDirty(ids) {
      const out = new Set<string>();
      const batches = await mapChunks(chunkIds([...new Set(ids)]), async (chunk) => {
        // Marks are bounded by the candidates (one unclaimed mark each, a claimed one beside it at
        // most), so a batch of 100 ids answers far under the row cap.
        const { data, error } = await client.from('candidate_list_dirty').select('candidate_id').in('candidate_id', chunk);
        if (error || !Array.isArray(data)) throw new RpcError('read_dirty');
        return data as Array<{ candidate_id: string }>;
      });
      for (const b of batches) for (const row of b ?? []) out.add(row.candidate_id);
      return out;
    },
  };
}
