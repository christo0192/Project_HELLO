/**
 * lib/candidate-ashby-position.ts — where each candidate's application stands in Ashby (migration 0207),
 * the one input of the candidate group (candidate-facts/candidate-group.ts) the list rows do not carry.
 *
 * WHAT IT SAYS, per candidate with a tracked Ashby application (screening_v2.candidate_ashby_positions):
 *   christy_or_before  in or before Hello Christy (or a stage that cannot be placed);
 *   advanced           past Hello Christy and before Reference Check;
 *   hired              status Hired, or Reference Check itself or any later stage (Document Submission,
 *                      Offer, Hired): owner, 2026-12-16, "reference check and further is hired";
 *   archived           archived in Ashby.
 * A candidate with no tracked application is absent (its position is null). The application is the one the
 * row shows: the latest phone assessment's (as the TA decision, 0198), else the newest Ashby link (as the
 * job). The rule is SQL only, so the legacy list, the read model's refresher and the SQL tests all ask the
 * same function; this module only calls it.
 *
 * FAILURE. One RPC per 500 candidates (a POST body). Any failed, malformed or oversized answer makes the
 * whole read null: the legacy list then leaves `group` / `group_sub` off EVERY row (the page works them
 * out itself, never from a confident wrong position), the refresher fails the batch and backs it off
 * (never a stored wrong group). A fixed code is logged; never a driver message or an id.
 */
import { chunkIds, mapChunks } from './id-batches.js';
import { createLogger } from './logger.js';
import type { AshbyPosition } from './candidate-facts/candidate-group.js';

const logger = createLogger('candidate_ashby_position');

export const ASHBY_POSITIONS = ['christy_or_before', 'advanced', 'hired', 'archived'] as const;
export type KnownAshbyPosition = (typeof ASHBY_POSITIONS)[number];

/** Candidates per RPC call: the ids travel in the POST body, so the URL limit does not apply. */
export const ASHBY_POSITION_BATCH_SIZE = 500;

export interface AshbyPositionRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export function isAshbyPosition(value: unknown): value is KnownAshbyPosition {
  return typeof value === 'string' && (ASHBY_POSITIONS as readonly string[]).includes(value);
}

function logFailure(category: string, type: 'query_failed' | 'lookup_threw'): void {
  logger.warn('db_error', { error_category: category, error_type: type });
}

/**
 * The position of each given candidate, keyed by candidate id: absent with no tracked application, null
 * when the application cannot be placed (no status read yet). Null when the read could not be completed.
 */
export async function loadAshbyPositions(
  client: AshbyPositionRpcClient,
  candidateIds: readonly string[],
  category = 'candidate_ashby_position_read',
): Promise<Map<string, AshbyPosition> | null> {
  const ids = [...new Set(candidateIds.filter((id) => typeof id === 'string' && id !== ''))];
  const out = new Map<string, AshbyPosition>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, ASHBY_POSITION_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('candidate_ashby_positions', { p_candidate_ids: chunk });
      // One row per candidate at most: more than that is not an answer this read can trust.
      if (error || !Array.isArray(data) || data.length > chunk.length) return null;
      return data as Array<{ candidate_id?: unknown; ashby_position?: unknown }>;
    }, { stopWhen: (rows) => rows === null });
    if (batches.some((rows) => !rows)) {
      logFailure(category, 'query_failed');
      return null;
    }
    for (const rows of batches) {
      for (const row of rows ?? []) {
        if (typeof row.candidate_id !== 'string') continue;
        // A value outside the closed set is not an answer either.
        if (row.ashby_position !== null && !isAshbyPosition(row.ashby_position)) {
          logFailure(category, 'query_failed');
          return null;
        }
        out.set(row.candidate_id, row.ashby_position as AshbyPosition);
      }
    }
    return out;
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    logFailure(category, 'lookup_threw');
    return null;
  }
}
