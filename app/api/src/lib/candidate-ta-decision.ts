/**
 * lib/candidate-ta-decision.ts — the TA decision under a candidate's AI recommendation (migration 0198).
 *
 * WHAT IT SAYS
 * What the talent team did in Ashby with the application the recommendation was made for:
 *   rejected  the application is archived, at any stage (also after it moved forward);
 *   accepted  it is hired, or active at a stage past the job's Hello Christy stage;
 *   pending   anything else that is tracked (still at Christy or earlier, not placeable, not read yet).
 * No answer (null on the row) means the application is not tracked in Ashby: no covered link, a
 * restriction or erasure, a public booking import. The rule itself is SQL only
 * (screening_v2.candidate_ta_decisions), so the legacy list, the read model's refresher and the SQL
 * tests all ask the same function; this module only calls it.
 *
 * WHICH SESSION
 * The session of the recommendation the row shows: the latest non-R1 assessment's (the same helper and
 * order as the list). Asked only when that recommendation is shown (none, or a decision-use block,
 * gives null).
 *
 * THE SWITCH
 * CANDIDATE_TA_DECISION, read at use: on by default; `off` (trimmed, any case) is the kill switch. Off:
 * no read, the field is absent from every list row and from the facets, the `ta` filter is answered
 * 422 unsupported_filter, the refresher writes with apply_v2 (which clears the stored decision, so a
 * recommendation going to null can never trip the column's check), and the facts version takes its
 * "off" value, so turning it on again rebuilds every stored row.
 *
 * FAILURE
 * One RPC per 500 sessions (a POST body, not a URL). Any failed, malformed or oversized answer makes
 * the whole read null, and the caller degrades as the list's other additive fields do: the legacy list
 * leaves `ta_decision` off EVERY row (never a confident null), the refresher fails the batch and backs
 * it off (never a stored wrong null). A fixed code is logged; never a driver message or an id.
 */
import { chunkIds, mapChunks } from './id-batches.js';
import { createLogger } from './logger.js';

const logger = createLogger('candidate_ta_decision');

export const TA_DECISIONS = ['accepted', 'rejected', 'pending'] as const;
export type TaDecision = (typeof TA_DECISIONS)[number];

/** Sessions per RPC call: the ids travel in the POST body, so the URL limit does not apply. */
export const TA_DECISION_BATCH_SIZE = 500;

export interface TaDecisionRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/** The switch from a raw value: everything but `off` (trimmed, any case) is on. */
export function parseTaDecisionSwitch(raw: unknown): boolean {
  return !(typeof raw === 'string' && raw.trim().toLowerCase() === 'off');
}

/** Whether the TA decision is on, read from the environment at the moment of the call. */
export function isTaDecisionEnabled(): boolean {
  return parseTaDecisionSwitch(process.env.CANDIDATE_TA_DECISION);
}

export function isTaDecision(value: unknown): value is TaDecision {
  return typeof value === 'string' && (TA_DECISIONS as readonly string[]).includes(value);
}

type Failure = 'query_failed' | 'lookup_threw';

function logFailure(category: string, type: Failure): void {
  logger.warn('db_error', { error_category: category, error_type: type });
}

/**
 * The TA decision of each given session, keyed by session id (a session with no tracked application is
 * absent), or null when the read could not be completed. `category` names the reader in the log line.
 */
export async function loadTaDecisions(
  client: TaDecisionRpcClient,
  sessionIds: readonly string[],
  category = 'candidate_ta_decision_read',
): Promise<Map<string, TaDecision> | null> {
  const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id !== ''))];
  const out = new Map<string, TaDecision>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, TA_DECISION_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('candidate_ta_decisions', { p_session_ids: chunk });
      // One row per session at most: more than that is not an answer this read can trust.
      if (error || !Array.isArray(data) || data.length > chunk.length) return null;
      return data as Array<{ session_id?: unknown; ta_decision?: unknown }>;
    }, { stopWhen: (rows) => rows === null });
    if (batches.some((rows) => !rows)) {
      logFailure(category, 'query_failed');
      return null;
    }
    for (const rows of batches) {
      for (const row of rows ?? []) {
        if (typeof row.session_id !== 'string') continue;
        // A value outside the closed set is not an answer either (the column's check refuses it too).
        if (!isTaDecision(row.ta_decision)) {
          logFailure(category, 'query_failed');
          return null;
        }
        out.set(row.session_id, row.ta_decision);
      }
    }
    return out;
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    logFailure(category, 'lookup_threw');
    return null;
  }
}

/**
 * The TA decision of each candidate whose recommendation is shown, from the latest assessment's session:
 * keyed by candidate id, null for a candidate with a shown recommendation and no tracked application.
 * Candidates with no shown recommendation are absent (the row says null). Null when the read failed.
 */
export async function loadCandidateTaDecisions(
  client: TaDecisionRpcClient,
  latest: ReadonlyMap<string, { session_id: string | null; recommendation?: string | null }>,
  rows: ReadonlyArray<{ id: string; decision_use_blocked_at: string | null }>,
  category?: string,
): Promise<Map<string, TaDecision | null> | null> {
  const blocked = new Set(rows.filter((row) => row.decision_use_blocked_at != null).map((row) => row.id));
  const asked = [...latest.entries()].filter(([candidateId, la]) =>
    !blocked.has(candidateId) && la.recommendation != null && typeof la.session_id === 'string' && la.session_id !== '');
  const bySession = await loadTaDecisions(client, asked.map(([, la]) => la.session_id as string), category);
  if (bySession === null) return null;
  const out = new Map<string, TaDecision | null>();
  for (const [candidateId, la] of asked) out.set(candidateId, bySession.get(la.session_id as string) ?? null);
  return out;
}

/**
 * A list row's `ta_decision`: on every row (null when no recommendation is shown, or its application is
 * not tracked in Ashby) or on none (the switch is off, or the read failed: `decisions` undefined / null).
 */
export function taDecisionFields(
  decisions: ReadonlyMap<string, TaDecision | null> | null | undefined,
  candidateId: string,
  blocked: boolean,
): { ta_decision?: TaDecision | null } {
  if (decisions == null) return {};
  return { ta_decision: blocked ? null : decisions.get(candidateId) ?? null };
}
