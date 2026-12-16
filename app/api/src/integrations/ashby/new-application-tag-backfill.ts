/**
 * ashby/new-application-tag-backfill.ts — clear the old Christy tag of people already waiting on a
 * newer application (0212).
 *
 * Owner decision (2026-12-16): "Keep tags and clear the old one ... backfill it up for the exiting
 * candidates as well as make it live going forward". The live path enqueues one `recommendation_tag`
 * operation when a newer application is admitted to calling (runtime-workers.ts). People who were
 * already waiting before 0212 never got one: migration 0212 LISTS them
 * (`ashby_new_application_tag_backfill_rows`, one row per person, the newest waiting application) and
 * this module counts them and runs each one, one at a time, through the SAME store seam the live path
 * uses (`enqueueNewApplicationTag`), so the backfill and the live trigger share one key per link and
 * converge on one operation. The operation is a trigger: the tag worker asks the person's verdict again
 * when it runs and takes every Christy tag off. Scorecards are never touched.
 *
 * Counts only leave this module: no link, application or candidate id, no name.
 */

import type { ScorecardEnqueueOptions } from './orchestration.js';

/** At most this many rows in one run; the route asks the list for one more to see "too many". */
export const NEW_APPLICATION_BACKFILL_MAX_ROWS = 200;

/** The old result a row's verdict superseded. */
export type SupersededResult = 'select' | 'borderline' | 'reject' | 'no_verdict' | 'not_interested';

/** One listed link, as 0212 returns it. The id never leaves the server. */
export interface NewApplicationBackfillRow {
  readonly applicationLinkId: string;
  readonly mappingStatus: 'enabled' | 'paused';
  readonly oldResult: SupersededResult;
  /** This link's `<link>:new_application` operation already exists (a repeat enqueues nothing). */
  readonly alreadyEnqueued: boolean;
}

/** What a run says: counts only. */
export interface NewApplicationBackfillCounts {
  readonly rows: number;
  readonly byMappingStatus: { readonly enabled: number; readonly paused: number };
  readonly byOldResult: {
    readonly select: number;
    readonly borderline: number;
    readonly reject: number;
    readonly no_verdict: number;
    readonly not_interested: number;
  };
  readonly alreadyEnqueued: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function oldResultOf(supersededStatus: unknown, recommendation: unknown): SupersededResult | null {
  if (supersededStatus === 'not_interested') return 'not_interested';
  if (supersededStatus !== 'ok') return null;
  if (recommendation === 'advance') return 'select';
  if (recommendation === 'hold') return 'borderline';
  if (recommendation === 'reject') return 'reject';
  if (recommendation === null || recommendation === undefined) return 'no_verdict';
  return null;
}

/** Narrow the RPC's answer; anything malformed throws a fixed code (never row content). */
export function parseNewApplicationBackfillRows(data: unknown): NewApplicationBackfillRow[] {
  if (!Array.isArray(data)) throw new Error('ashby_new_application_backfill_read_error');
  return data.map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const link = r.application_link_id;
    const status = r.mapping_status;
    const oldResult = oldResultOf(r.superseded_status, r.recommendation);
    if (
      typeof link !== 'string' || !UUID.test(link)
      || (status !== 'enabled' && status !== 'paused')
      || oldResult === null
    ) {
      throw new Error('ashby_new_application_backfill_read_error');
    }
    return {
      applicationLinkId: link,
      mappingStatus: status,
      oldResult,
      alreadyEnqueued: r.already_enqueued === true,
    };
  });
}

/** Minimal client surface — the service-role singleton satisfies it. */
export interface NewApplicationBackfillRpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/**
 * Read the list (0212). `includePaused` is the route's `scope: 'all'`. Any database error throws a
 * fixed code: the route answers a clean 500 and never echoes it (before 0212 is applied PostgREST
 * answers PGRST202, which must not reach the admin).
 */
export async function readNewApplicationBackfillRows(
  client: NewApplicationBackfillRpcClient,
  includePaused: boolean,
  limit: number,
): Promise<NewApplicationBackfillRow[]> {
  const { data, error } = await client.rpc('ashby_new_application_tag_backfill_rows', {
    p_include_paused: includePaused,
    p_limit: limit,
  });
  if (error) throw new Error('ashby_new_application_backfill_read_error');
  return parseNewApplicationBackfillRows(data);
}

/** Counts of the listed rows: by mapping status, by the old result, already enqueued. */
export function countNewApplicationBackfillRows(
  rows: readonly NewApplicationBackfillRow[],
): NewApplicationBackfillCounts {
  const n = (pred: (r: NewApplicationBackfillRow) => boolean) => rows.filter(pred).length;
  return {
    rows: rows.length,
    byMappingStatus: { enabled: n((r) => r.mappingStatus === 'enabled'), paused: n((r) => r.mappingStatus === 'paused') },
    byOldResult: {
      select: n((r) => r.oldResult === 'select'),
      borderline: n((r) => r.oldResult === 'borderline'),
      reject: n((r) => r.oldResult === 'reject'),
      no_verdict: n((r) => r.oldResult === 'no_verdict'),
      not_interested: n((r) => r.oldResult === 'not_interested'),
    },
    alreadyEnqueued: n((r) => r.alreadyEnqueued),
  };
}

/** The seam a run calls, per row: the live path's `enqueueNewApplicationTag`. */
export type NewApplicationBackfillEnqueue = (
  applicationLinkId: string,
  opts: ScorecardEnqueueOptions,
) => Promise<{ status: string }>;

const STATUS_CODE = /^[a-z0-9_.:-]{1,64}$/;

/**
 * Run each row through the seam, ONE AT A TIME, in the listed order. Answers how many rows ended in
 * each status (`would_enqueue` or `duplicate` on a dry run, `inserted` or `duplicate` on a real one, or
 * the seam's refusal code). A throw on one row is counted as `enqueue_error` and the run goes on.
 */
export async function runNewApplicationBackfill(
  rows: readonly NewApplicationBackfillRow[],
  enqueue: NewApplicationBackfillEnqueue,
  opts: { readonly dryRun: boolean; readonly allowPausedMapping: boolean },
): Promise<Record<string, number>> {
  const results: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const row of rows) {
    let status: string;
    try {
      const out = await enqueue(row.applicationLinkId, {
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

// ── The duplicate holds the 0212 rule no longer imposes ──────────────────────
//
// Owner decision (2026-12-16, verbatim): "Clear tag and call them: The old tag comes off and Christy
// calls them for the new job, with the usual limit of 3 calls. Their new result becomes the tag. The 2
// archived people are not called." 0212 lists every current hold with the reason it must stay
// (`ashby_cross_job_hold_release_rows`); the null ones are released, one at a time, through 0114's
// `release_phone_identity_hold` (its release row and audit, under the admin's id), which re-runs the
// prerequisite evaluator on the SAME engagement: no second cycle, and every consent and number check
// still applies. The normal queue then calls them inside the calling window. A same-job hold is never
// released.

/** Why a hold stays (0212); null in a row means it may be released. */
export const HOLD_SKIP_REASONS = [
  'same_job_duplicate',
  'application_closed',
  'job_not_live',
  'not_active_in_hello_christy',
] as const;
export type HoldSkipReason = (typeof HOLD_SKIP_REASONS)[number];

/** One listed hold, as 0212 returns it. The ids never leave the server. */
export interface HoldReleaseRow {
  readonly engagementId: string;
  readonly applicationLinkId: string;
  readonly skipReason: HoldSkipReason | null;
}

export interface HoldReleaseCounts {
  readonly rows: number;
  readonly releasable: number;
  readonly skipped: Record<HoldSkipReason, number>;
}

/** Narrow the RPC's answer; anything malformed throws a fixed code (never row content). */
export function parseHoldReleaseRows(data: unknown): HoldReleaseRow[] {
  if (!Array.isArray(data)) throw new Error('ashby_hold_release_read_error');
  return data.map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const eng = r.engagement_id;
    const link = r.application_link_id;
    const reason = r.skip_reason;
    if (
      typeof eng !== 'string' || !UUID.test(eng)
      || typeof link !== 'string' || !UUID.test(link)
      || !(reason === null || reason === undefined || (HOLD_SKIP_REASONS as readonly unknown[]).includes(reason))
    ) {
      throw new Error('ashby_hold_release_read_error');
    }
    return { engagementId: eng, applicationLinkId: link, skipReason: (reason ?? null) as HoldSkipReason | null };
  });
}

/** Read the list (0212). Any database error throws a fixed code. */
export async function readHoldReleaseRows(
  client: NewApplicationBackfillRpcClient,
  limit: number,
): Promise<HoldReleaseRow[]> {
  const { data, error } = await client.rpc('ashby_cross_job_hold_release_rows', { p_limit: limit });
  if (error) throw new Error('ashby_hold_release_read_error');
  return parseHoldReleaseRows(data);
}

export function countHoldReleaseRows(rows: readonly HoldReleaseRow[]): HoldReleaseCounts {
  const skipped = Object.fromEntries(HOLD_SKIP_REASONS.map((r) => [r, 0])) as Record<HoldSkipReason, number>;
  let releasable = 0;
  for (const row of rows) {
    if (row.skipReason === null) releasable += 1;
    else skipped[row.skipReason] += 1;
  }
  return { rows: rows.length, releasable, skipped };
}

/** The release seam: 0114's RPC under the admin's id. */
export type HoldRelease = (engagementId: string) => Promise<{ status: string; prerequisiteStatus?: string | null }>;

/** 0114 release_phone_identity_hold through the service-role client. A database error throws a fixed code. */
export function releaseHoldThrough(client: NewApplicationBackfillRpcClient, actorId: string): HoldRelease {
  return async (engagementId) => {
    const { data, error } = await client.rpc('release_phone_identity_hold', {
      p_engagement_id: engagementId,
      p_actor_id: actorId,
      p_now: new Date().toISOString(),
    });
    if (error) throw new Error('ashby_hold_release_error');
    const row = (data ?? {}) as Record<string, unknown>;
    return {
      status: typeof row.status === 'string' ? row.status : 'unknown_status',
      prerequisiteStatus: typeof row.prerequisite_status === 'string' ? row.prerequisite_status : null,
    };
  };
}

/**
 * Release each releasable row, ONE AT A TIME, in the listed order. A dry run releases nothing and
 * answers `would_release` per row; `phoneScreeningOn` false releases nothing and answers
 * `phone_screening_off`. `results` counts the release RPC's statuses (`released` for its `ok`);
 * `afterRelease` counts what the prerequisite evaluator then said (eligible, scheduled_next_window,
 * or the prerequisite still missing). A throw on one row is `release_error` and the run goes on.
 */
export async function runHoldRelease(
  rows: readonly HoldReleaseRow[],
  release: HoldRelease,
  opts: { readonly dryRun: boolean; readonly phoneScreeningOn: boolean },
): Promise<{ results: Record<string, number>; afterRelease: Record<string, number> }> {
  const results: Record<string, number> = Object.create(null) as Record<string, number>;
  const afterRelease: Record<string, number> = Object.create(null) as Record<string, number>;
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  for (const row of rows) {
    if (row.skipReason !== null) continue;
    if (opts.dryRun) { bump(results, 'would_release'); continue; }
    if (!opts.phoneScreeningOn) { bump(results, 'phone_screening_off'); continue; }
    try {
      const out = await release(row.engagementId);
      const status = out.status === 'ok' ? 'released' : (STATUS_CODE.test(out.status) ? out.status : 'unknown_status');
      bump(results, status);
      if (status === 'released') {
        const p = out.prerequisiteStatus ?? 'unknown';
        bump(afterRelease, STATUS_CODE.test(p) ? p : 'unknown');
      }
    } catch {
      bump(results, 'release_error');
    }
  }
  return { results, afterRelease };
}
