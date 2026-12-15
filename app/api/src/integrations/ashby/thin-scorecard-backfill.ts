/**
 * ashby/thin-scorecard-backfill.ts — the thin-call scorecard backfill (request 2A).
 *
 * Owner decision (2026-12-15): "also push the scorecard in ashby for the previously missed ones" and
 * "Write all 35" (those that answered 0 questions but carry a verdict included). No stage move.
 *
 * Migration 0204 LISTS the links (`ashby_thin_scorecard_backfill_rows`: newest assessment thin with
 * a verdict, never a card, none of the exclusions). This module counts them and runs each one, one at
 * a time, through the SAME store seam the live path uses (`enqueueScorecardWrite`), so a backfilled
 * card is built, marked as thin and refused exactly as a live one: one code path, one marker.
 *
 * Counts only leave this module: no link, session, application or candidate id, no name.
 */

import type { ScorecardEnqueueOptions } from './orchestration.js';

/** At most this many rows in one run; the route asks the list for one more to see "too many". */
export const THIN_BACKFILL_MAX_ROWS = 200;

const VERDICTS = ['advance', 'hold', 'reject'] as const;
type Verdict = (typeof VERDICTS)[number];

/** One listed link, as 0204 returns it. The ids never leave the server. */
export interface ThinBackfillRow {
  readonly applicationLinkId: string;
  readonly sessionId: string;
  readonly mappingStatus: 'enabled' | 'paused';
  readonly recommendation: Verdict;
  /** The application still sits in its job's AI screening stage (Hello Christy). */
  readonly inAiStage: boolean;
  /** The call answered none of its planned questions (a measured 0). */
  readonly answeredNone: boolean;
}

/** What a run says: counts only. */
export interface ThinBackfillCounts {
  readonly rows: number;
  readonly byMappingStatus: { readonly enabled: number; readonly paused: number };
  readonly byVerdict: { readonly advance: number; readonly hold: number; readonly reject: number };
  readonly inAiStage: number;
  readonly answeredNone: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Narrow the RPC's answer; anything malformed throws a fixed code (never row content). */
export function parseThinBackfillRows(data: unknown): ThinBackfillRow[] {
  if (!Array.isArray(data)) throw new Error('ashby_thin_backfill_read_error');
  return data.map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const link = r.application_link_id;
    const session = r.session_id;
    const status = r.mapping_status;
    const verdict = r.recommendation;
    if (
      typeof link !== 'string' || !UUID.test(link)
      || typeof session !== 'string' || !UUID.test(session)
      || (status !== 'enabled' && status !== 'paused')
      || !(VERDICTS as readonly unknown[]).includes(verdict)
    ) {
      throw new Error('ashby_thin_backfill_read_error');
    }
    return {
      applicationLinkId: link as string,
      sessionId: session as string,
      mappingStatus: status as 'enabled' | 'paused',
      recommendation: verdict as Verdict,
      inAiStage: r.in_ai_stage === true,
      answeredNone: r.answered_none === true,
    };
  });
}

/** Minimal client surface — the service-role singleton satisfies it. */
export interface ThinBackfillRpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/**
 * Read the list (0204). `includePaused` is the route's `scope: 'all'`. Any database error throws a
 * fixed code: the route answers a clean 500 and never echoes it (before 0204 is applied PostgREST
 * answers PGRST202, which must not reach the admin).
 */
export async function readThinBackfillRows(
  client: ThinBackfillRpcClient,
  includePaused: boolean,
  limit: number,
): Promise<ThinBackfillRow[]> {
  const { data, error } = await client.rpc('ashby_thin_scorecard_backfill_rows', {
    p_include_paused: includePaused,
    p_limit: limit,
  });
  if (error) throw new Error('ashby_thin_backfill_read_error');
  return parseThinBackfillRows(data);
}

/** Counts of the listed rows: by mapping status, by verdict, still in Hello Christy, answered none. */
export function countThinBackfillRows(rows: readonly ThinBackfillRow[]): ThinBackfillCounts {
  const n = (pred: (r: ThinBackfillRow) => boolean) => rows.filter(pred).length;
  return {
    rows: rows.length,
    byMappingStatus: { enabled: n((r) => r.mappingStatus === 'enabled'), paused: n((r) => r.mappingStatus === 'paused') },
    byVerdict: {
      advance: n((r) => r.recommendation === 'advance'),
      hold: n((r) => r.recommendation === 'hold'),
      reject: n((r) => r.recommendation === 'reject'),
    },
    inAiStage: n((r) => r.inAiStage),
    answeredNone: n((r) => r.answeredNone),
  };
}

/** The seam a run calls, per row: the live path's `enqueueScorecardWrite`. */
export type ThinBackfillEnqueue = (
  applicationLinkId: string,
  sessionId: string,
  opts: ScorecardEnqueueOptions,
) => Promise<{ status: string }>;

const STATUS_CODE = /^[a-z0-9_.:-]{1,64}$/;

/**
 * Run each row through the seam, ONE AT A TIME, in the listed order. Answers how many rows ended in
 * each status (`would_enqueue` on a dry run, `inserted` on a real one, or the seam's refusal code).
 * A throw on one row is counted as `enqueue_error` and the run goes on: every row is independent and
 * a repeat run lists only what still has no card.
 */
export async function runThinBackfill(
  rows: readonly ThinBackfillRow[],
  enqueue: ThinBackfillEnqueue,
  opts: { readonly dryRun: boolean; readonly allowPausedMapping: boolean },
): Promise<Record<string, number>> {
  const results: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const row of rows) {
    let status: string;
    try {
      const out = await enqueue(row.applicationLinkId, row.sessionId, {
        dryRun: opts.dryRun,
        allowPausedMapping: opts.allowPausedMapping,
      });
      status = typeof out?.status === 'string' && STATUS_CODE.test(out.status) ? out.status : 'unknown_status';
    } catch {
      status = 'enqueue_error';
    }
    results[status] = (results[status] ?? 0) + 1;
  }
  return results;
}
