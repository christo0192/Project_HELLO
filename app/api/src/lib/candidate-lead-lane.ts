/**
 * lib/candidate-lead-lane.ts — cold and warm leads (migration 0218, owner 2026-12-17).
 *
 * The lane of a candidate comes from the same Ashby application link the list row takes its job from:
 * `cold` when that link was imported from New Lead (call_lane cold, 0208), `warm` for any other screening
 * link (Hello Christy), none for no link or a public R1 booking. Never from the agent or its bot type. The
 * rule is SQL only (screening_v2.candidate_lead_lane); this module calls candidate_lead_lanes.
 *
 * FAILURE. One RPC per 500 candidates. Any failed or malformed answer (a database before 0218 included)
 * makes the whole read null: the legacy list then leaves `lead_lane` off every row and the candidate page
 * says null, so the page hides the lane rather than show a wrong one. A fixed code is logged, never an id.
 */
import { chunkIds, mapChunks } from './id-batches.js';
import { createLogger } from './logger.js';

const logger = createLogger('candidate_lead_lane');

export const LEAD_LANES = ['warm', 'cold'] as const;
export type LeadLane = (typeof LEAD_LANES)[number];

export const LEAD_LANE_BATCH_SIZE = 500;

export interface LeadLaneRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export function isLeadLane(value: unknown): value is LeadLane {
  return value === 'warm' || value === 'cold';
}

/** Each given candidate's lane (absent: none). Null when the read could not be completed. */
export async function loadLeadLanes(client: LeadLaneRpcClient, candidateIds: readonly string[]): Promise<Map<string, LeadLane> | null> {
  const ids = [...new Set(candidateIds.filter((id) => typeof id === 'string' && id !== ''))];
  const out = new Map<string, LeadLane>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, LEAD_LANE_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('candidate_lead_lanes', { p_candidate_ids: chunk });
      if (error || !Array.isArray(data) || data.length > chunk.length) return null;
      return data as Array<{ candidate_id?: unknown; lead_lane?: unknown }>;
    }, { stopWhen: (rows) => rows === null });
    for (const rows of batches) {
      if (!rows) throw new Error('lead_lane_read');
      for (const row of rows) {
        if (typeof row.candidate_id !== 'string' || !isLeadLane(row.lead_lane)) throw new Error('lead_lane_read');
        out.set(row.candidate_id, row.lead_lane);
      }
    }
    return out;
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    logger.warn('db_error', { error_category: 'candidate_lead_lane_read', error_type: 'query_failed' });
    return null;
  }
}
