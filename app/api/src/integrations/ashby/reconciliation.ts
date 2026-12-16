/**
 * ashby/reconciliation.ts — incremental application.list reconciliation.
 *
 * Reconciliation is the safety net for dropped/undelivered webhooks. It pages
 * through `application.list` with the opaque incremental sync token and, for
 * every application it ADMITS, records a dedup-safe stage receipt using the
 * SAME stage-centric identity the webhook uses (extractors.stageDedupId). A
 * dropped webhook leaves no receipt, so reconciliation's insert RECOVERS the
 * signal; an application already covered by a webhook receipt converges to the
 * same row (duplicate, no new work).
 *
 * ADMISSION (the storm fix). Recording/enqueuing EVERY observed application is
 * what turned the first production run into 2,000 pending `ashby.signal` jobs
 * against a tenant whose only mapping was paused: the worker's mapping/stage
 * gate ran far too late, after a tenant-wide fan-out had already been durably
 * queued. Admission now happens BEFORE any receipt write or enqueue:
 *
 *   an application.list row is admitted ONLY when it positively exposes both a
 *   job id and a current stage id, that job id matches an ENABLED mapping, and
 *   that stage id equals the mapping's configured AI screening stage.
 *
 * An unmapped job, a paused/drifted mapping, an ambiguous index entry, and
 * another stage of a mapped job are all SKIPPED with a counter and touch
 * nothing. With no enabled mapping, a run over thousands of applications
 * writes zero receipts, enqueues zero jobs, and issues zero `application.info`
 * calls.
 *
 * UNCLASSIFIABLE rows fail CLOSED. A row carrying an application id but no
 * readable job or stage id cannot establish mapping scope, so it creates no
 * receipt or queue job. Such rows are counted separately and bounded:
 * exceeding `maxUnclassified` aborts the run WITHOUT advancing the cursor and
 * flags the stream `list_schema_unclassified`, making schema drift loud and
 * retryable rather than allowing an unscoped fan-out.
 *
 * A per-run ENQUEUE CIRCUIT BREAKER (`maxEnqueuePerRun`) caps how much durable
 * work one pass may create. Any future admission-logic error is then bounded at
 * N jobs and visible (the run stops on `enqueue_cap` and never advances, so
 * `no_progress_runs` climbs) instead of producing another 2,000-row incident.
 *
 * Admission is a CHEAP PRE-FILTER, not an authority: the enabled-mapping index
 * is built once per run from one bounded query (never cached across runs, so a
 * pause takes effect on the next pass), and the list row's own job/stage claims
 * are only ever used to DECLINE work. The signal worker still re-reads
 * `application.info` authoritatively and re-applies the mapping/stage gate
 * before anything is imported, so an admitted-but-stale row is still rejected
 * downstream. Admission can only ever produce LESS work, never more.
 *
 * PAGE-ANCHORED FULL-RESYNC CONTINUATION (0034). A forced full resync used to
 * have to drain in ONE run or the cursor never moved at all, because only the
 * final sync token was ever persisted. With `maxPages 50 x pageLimit 100` and
 * `maxItems 5000`, a tenant whose corpus exceeds ~5,000 applications ended
 * EVERY sweep on `page_cap`/`item_cap`, advanced nothing, and re-paged the
 * same prefix forever — reconciliation could never come up for it at all.
 *
 * A full resync now persists the opaque provider PAGE cursor after every page
 * whose every item was durably handled, and the next run RESUMES there:
 *
 *   handle every item on page N  ->  commit  ->  anchor page N+1's cursor
 *
 * That ordering is the whole correctness argument. A crash BEFORE the anchor
 * replays page N, which is dedup-safe (the receipt/outbox converges, creating
 * no duplicate work); a crash AFTER it resumes at page N+1, whose predecessor
 * is fully handled. There is no ordering in which an application is skipped.
 * A page that stopped MID-way (item cap, enqueue breaker, drift abort) is
 * never anchored, so it replays in full.
 *
 * The anchor is invalidated — cursor nulled, epoch bumped — by any
 * `mark_ashby_sync_full_resync`, including the one a mapping enable/repoint
 * performs in its own transaction. Every anchor write compare-and-sets that
 * epoch AND the live single-flight lease owner, so a run that was already
 * paging under the old epoch (or whose lease expired) fails closed instead of
 * resurrecting a stale anchor. The final drained page installs the sync token
 * and clears the continuation in ONE atomic statement.
 *
 * Bounds & safety (invariant 7):
 *  - Sync mode: incremental with the stored token, UNLESS the token is absent,
 *    the stream is flagged full_resync_required, or the token is older than the
 *    14-day provider expiry — any of which forces a safe full resync.
 *  - Bounded pages, items, and wall-clock runtime; a repeated cursor (loop) is
 *    detected and aborts.
 *  - The checkpoint (opaque sync token) is advanced ONLY after a fully drained,
 *    fully successful run. Any page fetch or receipt failure throws and the
 *    cursor is NOT advanced — the next run safely reprocesses (dedup makes it
 *    idempotent). A bounded stop still anchors the pages it fully handled.
 *
 * RECOVERY FROM A REFUSED LIST CALL (M045 S1). From 2026-12-01 Ashby answered
 * the first `application.list` call of every pass with HTTP 200 and
 * `success: false`; the pass rethrew and nothing changed for ten days. A refused
 * page fetch is now classified by Ashby's error code (see
 * {@link classifyListFailure}):
 *  - a token code (`sync_token_expired`, `sync_token_invalid`,
 *    `incremental_sync_too_large`) on a request that carried a token: Ashby's
 *    documented recovery, one full resync (stop `token_rejected`), at most once
 *    per {@link TOKEN_RESYNC_WINDOW_MS}; a second one inside the window BLOCKS;
 *  - a refused RESUMED cursor on the first page: the M1 path below, unchanged;
 *  - any other refusal (unknown code, permission, a permanent 4xx): the stream
 *    is BLOCKED with back-off (2, 4, 8, 16, 32, then 60 minutes; no Ashby call
 *    before `next_retry_at`) until an answer succeeds (stop `blocked`);
 *  - transient failures (5xx, 429, timeout, network) throw, as before.
 * THE HARD RECOVERY CAP. A token-code resync, or a full sweep forced by the
 * 14-day token age, opens a RECOVERY GENERATION on the checkpoint row. While it
 * is open, every row about to be handed to the receipt RPC first reserves one
 * unit (`reserve_ashby_recovery_enqueue`, atomic under the row lock, BEFORE the
 * enqueue, so it can only over-count). At {@link DEFAULT_RECOVERY_MAX_ENQUEUE}
 * (`ASHBY_RECONCILE_RECOVERY_MAX_ENQUEUE`) the reservation is refused, nothing
 * more is recorded and the stream HALTS (`recovery_enqueue_budget`). The count
 * is not tied to a page anchor, a sweep, a resync reason or a process, so
 * unsaved pages, replays, restarts, internal resyncs, blocks, deploys and other
 * machines cannot reset it. It ends only when a sweep DRAINS or an operator
 * forces a resync with the reason `operator_reviewed`. Every unhandled
 * application a recovery admits is imported and phoned; that is why it is hard.
 *
 * A stall (blocked, halted, or {@link RECONCILE_STALL_NO_PROGRESS_RUNS} runs not
 * advancing) is ONE durable episode: written, with one audit row, on entry, on a
 * change of cause and on exit only (`set_ashby_reconcile_stall`), and reported
 * through `onEpisode`.
 *
 * Admitted rows whose receipt is already terminal or whose signal job is still
 * live cost no history read and no receipt call (`ReceiptStore.states`), and the
 * activation fence has a per-row budget, so a page larger than one pass's budget
 * still completes over consecutive passes instead of replaying forever. Both are
 * on by default in BOTH modes; `ASHBY_RECONCILE_RECEIPT_LOOKUP=off` turns both
 * off and restores the pre-S1 page loop (the recovery reservation stays: it is a
 * guard, not an optimisation).
 *
 * `mode: 'probe_first'` (switch `ASHBY_RECONCILE_MODE`) makes an idle pass one
 * Ashby call with no lease and no database write.
 *
 * THE TOKEN RULE (switch `ASHBY_RECONCILE_TOKEN_RULE`, default `final`). Ashby's
 * pagination guide: during an incremental sync, "as long as `moreDataAvailable`
 * is `true`, the `syncToken` returned by the API will be the same as the
 * `syncToken` passed in the request"; the final page carries the new token. The
 * old rule banked the FIRST token a sweep saw, which on a multi-page incremental
 * sweep is the echo of the token it sent: the stored token never moved, every
 * pass re-paged everything since the freeze, and the stream ran into Ashby's
 * 14-day expiry or its 100-page limit. `final` banks only a token that DIFFERS
 * from the one the run sent, so an incremental sweep installs the final page's
 * new token; a full sweep sends none and is unchanged. `first_seen` is the old
 * rule exactly.
 *
 * SECURITY: sync tokens and cursors are opaque black boxes — never logged or
 * returned. Only opaque application/stage ids flow into receipts; no contact or
 * resume data is read. Every provider code that is stored, logged, audited or
 * shown passes the one identifier rule (`errors.ts` `identifierCode`), else it
 * is `unrecognized_code`: never a UUID, a dotted id or free text.
 */

import { counter } from '../../lib/metrics.js';
import { extractApplicationInfo, stageDedupId, CANDIDATE_STAGE_CHANGE_ACTION } from './extractors.js';
import { buildSignalEnqueueSpec, signalDedupKey } from './signal-worker.js';
import type {
  BlockOutcome,
  CheckpointStore,
  ReceiptState,
  ReceiptStore,
  EnabledMappingLoader,
  EnabledMappingRow,
  SyncCheckpoint,
} from './ports.js';
import type { AshbyResult, ApplicationListParams, OpaqueRecord } from './types.js';
import { admitStageAfterActivation } from './activation-admission.js';
import { buildColdLaneIndex, matchColdLane, type ColdLane } from './routing-lanes.js';
import { IDENTIFIER_CODE_RE, identifierCode } from './errors.js';
export { admitStageAfterActivation } from './activation-admission.js';
export type { ApplicationHistoryLister, HistoryAdmission } from './activation-admission.js';
import type { ApplicationHistoryLister } from './activation-admission.js';

/** 14-day provider sync-token expiry — an older token forces a full resync. */
export const SYNC_TOKEN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Default reconciliation stream key. */
export const DEFAULT_CHECKPOINT_KEY = 'application.list';

/** Narrow lister seam — satisfied by AshbyClient; injectable for tests. */
export interface ApplicationLister {
  applicationList<T = OpaqueRecord[]>(params?: ApplicationListParams): Promise<AshbyResult<T>>;
}

export interface ReconcileCaps {
  maxPages?: number;
  maxItems?: number;
  /** Wall-clock budget (ms) for the whole run. */
  deadlineMs?: number;
  /** Page size hint passed to application.list. */
  pageLimit?: number;
  /** Bound on the per-run enabled-mapping index load. */
  maxEnabledMappings?: number;
  /** Circuit breaker: most signal jobs one pass may enqueue. */
  maxEnqueuePerRun?: number;
  /** Bound on unclassifiable rows before the run aborts as schema drift. */
  maxUnclassified?: number;
  /** Pages ONE SWEEP may consume across all of its runs (0034). */
  sweepMaxPages?: number;
  /** Age at which a persisted page anchor is discarded and the sweep restarts. */
  anchorMaxAgeMs?: number;
  /** Kill switch: skip every anchor read/write (pre-0034 behaviour). */
  anchorDisabled?: boolean;
  /** Absolute jobs ONE SWEEP may create across its runs before halting. */
  sweepMaxEnqueue?: number;
  /** Sweep restarts allowed before halting (M2). */
  sweepMaxRestarts?: number;
  /**
   * M045 S1: the activation fence's budget for ONE row (ms). 0 = the whole
   * pass's budget, as before. A row that runs out of its own budget is left for
   * the next pass and the page continues; the page is not anchored.
   */
  historyRowMs?: number;
  /**
   * M045 S1: the HARD cap of a recovery generation: rows the reconcile may hand
   * to the receipt RPC between a token-code resync (or the 14-day token age) and
   * a drained sweep or an operator's `operator_reviewed` resync. Reaching it
   * HALTS the stream (`recovery_enqueue_budget`).
   */
  recoveryMaxEnqueue?: number;
  /**
   * M045 S1 kill switch (`ASHBY_RECONCILE_RECEIPT_LOOKUP`, default on). Off:
   * no receipt lookup and no per-row fence budget, i.e. the pre-S1 page loop.
   */
  receiptLookup?: boolean;
}

/** Ashby's sync-token error codes: discard the token and run a full sync. */
export const TOKEN_REJECTION_CODES: ReadonlySet<string> = new Set([
  'sync_token_expired',
  'sync_token_invalid',
  'incremental_sync_too_large',
]);

/** Ashby's cursor error codes: discard the cursor, restart from page 1. */
export const CURSOR_REJECTION_CODES: ReadonlySet<string> = new Set([
  'cursor_invalid',
  'invalid_next_cursor',
  'next_cursor_expired',
]);

/** At most one token-code full resync per this window; a second one blocks. */
export const TOKEN_RESYNC_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * Switch `ASHBY_RECONCILE_TOKEN_RULE`: which page token a sweep banks.
 *  - `final` (default): the first token that DIFFERS from the one the run sent.
 *    An incremental sweep therefore installs the final page's new token.
 *  - `first_seen`: the first token seen at all (the rule before this switch).
 */
export type ReconcileTokenRule = 'final' | 'first_seen';

/**
 * A drained run that paged at least this many pages: the incremental window is
 * large (the frozen-token early warning). Shared with the health surface's
 * `reconciliation_window_large`, and with probe_first, which takes one leased
 * pass after such a run so `pages_last_run` reads true again.
 */
export const RECONCILE_WINDOW_LARGE_PAGES = 20;

/** probe_first: an idle pass refreshes the stored token once it is this old. */
export const TOKEN_REFRESH_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Consecutive non-advancing runs that make a stall episode. Shared with the
 * health surface's `reconciliation_not_advancing` threshold.
 */
export const RECONCILE_STALL_NO_PROGRESS_RUNS = 3;

/** Default per-row activation-fence budget (ms). */
export const DEFAULT_HISTORY_ROW_MS = 10_000;

/**
 * Default hard cap of a recovery generation. Evidence (design 1A): webhooks
 * carry the intake (about 24,000 receipts in ten weeks against 40 recovered by
 * reconcile), so a recovery that needs more than this is not the expected
 * handful of lost webhooks and a human should look before it goes on.
 */
export const DEFAULT_RECOVERY_MAX_ENQUEUE = 100;

/** Sanitized halt code of a recovery generation that reached its hard cap. */
export const HALT_RECOVERY_BUDGET = 'recovery_enqueue_budget';

/** Receipt statuses that mean the worker reached a decision (0030). */
const TERMINAL_RECEIPT_STATUSES: ReadonlySet<string> = new Set(['processed', 'ignored', 'failed']);

/** Start reason of a recovery generation opened by the 14-day token age. */
export const RECOVERY_AGE_REASON = 'sync_token_age';

/** A code we wrote ourselves or read back: the identifier rule, else null. */
function safeCode(value: unknown): string | null {
  return typeof value === 'string' && IDENTIFIER_CODE_RE.test(value) ? value : null;
}

/**
 * How a refused `application.list` call is handled. Structural, like
 * {@link isCursorRejection}, so the injectable lister stays testable.
 */
export type ListFailureClass =
  | { kind: 'token'; code: string }
  | { kind: 'cursor'; code: string }
  | { kind: 'block'; code: string }
  | { kind: 'transient' };

export function classifyListFailure(err: unknown): ListFailureClass {
  if (typeof err !== 'object' || err === null) return { kind: 'transient' };
  const e = err as { category?: unknown; retriable?: unknown; endpointCodes?: unknown; httpStatus?: unknown };
  const refusal = e.category === 'logical_failure'
    || (e.category === 'http_client_error' && e.retriable === false);
  if (!refusal) return { kind: 'transient' };
  const codes = Array.isArray(e.endpointCodes)
    ? e.endpointCodes.filter((c): c is string => typeof c === 'string')
    : [];
  const token = codes.find((c) => TOKEN_REJECTION_CODES.has(c));
  if (token) return { kind: 'token', code: token };
  const cursor = codes.find((c) => CURSOR_REJECTION_CODES.has(c));
  if (cursor) return { kind: 'cursor', code: cursor };
  // The first code, through the one identifier rule: a UUID, a dotted id or
  // any other non-identifier becomes `unrecognized_code`, never stored as is.
  if (codes.length > 0) return { kind: 'block', code: identifierCode(codes[0]) };
  return {
    kind: 'block',
    code: e.category === 'logical_failure'
      ? 'logical_failure'
      : `http_${typeof e.httpStatus === 'number' ? e.httpStatus : 'client_error'}`,
  };
}

/** A stall episode transition, as reported to the caller (M045 S1). */
export interface ReconcileEpisode {
  /** `changed`: the episode stays open but its cause changed (for example to `halted`). */
  kind: 'stalled' | 'changed' | 'recovered';
  /** `blocked`, `halted` or `not_advancing`; on recovery, the episode's reason. */
  reason: string | null;
  /** Sanitized code (the blocked code, the halt reason, or the last stop). */
  code: string | null;
}

/** The blocked state as one pass saw it (M045 S1). */
export interface ReconcileBlockView {
  code: string;
  /** `entered`, `retry_scheduled`, or `waiting` (no Ashby call: before the retry time). */
  status: string;
  nextRetryAt: string | null;
}

/**
 * Bound on the enabled-mapping index loaded per run. Far above any realistic
 * count of concurrently enabled Ashby jobs for one tenant; a tenant that
 * somehow exceeds it gets a truthful `mappingIndexTruncated` signal rather
 * than a silently partial admission set.
 */
export const DEFAULT_MAX_ENABLED_MAPPINGS = 2_000;
const HARD_MAX_ENABLED_MAPPINGS = 10_000;

/**
 * Circuit breaker: the most signal jobs ONE reconciliation pass may create.
 * Deliberately small — a healthy incremental pass creates a handful. Tripping
 * it means either a genuine backlog (a just-enabled mapping's first sweep, which
 * simply continues on the next pass) or an admission bug, and either way the
 * cursor does not advance and the stream becomes visibly stuck rather than
 * silently flooding the queue.
 */
export const DEFAULT_MAX_ENQUEUE_PER_RUN = 200;
const HARD_MAX_ENQUEUE_PER_RUN = 2_000;

/**
 * Bound on rows admitted as UNCLASSIFIED (application id present, job/stage id
 * unreadable) before the run aborts as probable provider-schema drift.
 */
export const DEFAULT_MAX_UNCLASSIFIED = 50;
const HARD_MAX_UNCLASSIFIED = 1_000;

/** Sanitized stream flag written when the unclassified bound is exceeded. */
export const UNCLASSIFIED_RESYNC_REASON = 'list_schema_unclassified';

const DEFAULT_MAX_PAGES = 50;
const DEFAULT_MAX_ITEMS = 5_000;
const DEFAULT_DEADLINE_MS = 60_000;
const HARD_MAX_PAGES = 1_000;
const HARD_MAX_ITEMS = 100_000;

export type ReconcileStop =
  | 'drained'
  | 'page_cap'
  | 'item_cap'
  | 'deadline'
  | 'locked'
  /** Circuit breaker tripped: this pass created its maximum durable work. */
  | 'enqueue_cap'
  /** Too many unclassifiable rows — probable provider-schema drift. */
  | 'unclassified_cap'
  /**
   * The activation fence could not answer for an application because the
   * PROVIDER could not be reached (or ran out of the run's budget mid-page).
   * The page is left UNANCHORED and nothing is advanced: a transient history
   * failure must not skip an application forever, because reconciliation is
   * the only thing that recovers a dropped webhook.
   */
  | 'history_unavailable'
  /**
   * The durable page anchor could not be written (0034): a forced resync
   * bumped the epoch mid-run, or this runner no longer holds the stream's
   * single-flight lease. Fail closed — nothing further is processed and
   * nothing is advanced.
   */
  | 'continuation_conflict'
  /**
   * The resumed anchor came straight back as the next cursor: a cursor loop
   * that spans runs, invisible to the per-run loop detector. The anchor is
   * dropped and the sweep restarts.
   */
  | 'cursor_invalid'
  /**
   * The sweep exceeded its cross-run page budget without draining. Abandon it
   * loudly rather than page a non-terminating cursor chain forever.
   */
  | 'sweep_budget'
  /**
   * Reconciliation is HALTED on this stream: a sweep exhausted its absolute
   * per-sweep enqueue budget or its restart budget. No provider call is made
   * until an operator clears it with a forced resync.
   */
  | 'halted'
  /**
   * M045 S1: Ashby refused the stored sync token (expired, invalid, or the
   * incremental sync was too large). A full resync was requested; the next pass
   * sweeps the tenant in full mode. Not a failure of the pass.
   */
  | 'token_rejected'
  /**
   * M045 S1: the stream is BLOCKED on a refusal Ashby keeps giving (or this
   * pass entered that state). No Ashby call is made before `next_retry_at`.
   */
  | 'blocked'
  /**
   * M045 S1, probe_first only: one Ashby call found nothing to admit; nothing
   * was written and no lease was taken.
   */
  | 'idle';

/**
 * Why an observed application.list row was NOT admitted. Counters only — no
 * ids, no PII, nothing tenant-identifying.
 */
export interface ReconcileSkipCounts {
  /** No usable application id on the row — nothing could be keyed off it. */
  noApplicationId: number;
  /** The job has no ENABLED mapping (unmapped, paused, or drifted). */
  noEnabledMapping: number;
  /** Mapped + enabled, but the row is at some other stage than the AI stage. */
  stageNotAi: number;
  /** The index held conflicting AI stages for that job id — refuse to guess. */
  ambiguousMapping: number;
  /** Application id exists but provider job/stage identity is unreadable. */
  unclassified?: number;
  /** Mapping matched, but complete stage history proves entry pre-dates activation. */
  preActivation?: number;
  /**
   * The activation fence could not answer for this application: the provider
   * failed, or its history was unusable. The application is NOT admitted. A
   * retryable failure also stops the run with `history_unavailable` and leaves
   * the page unanchored, so nothing is skipped silently; a determinate one is
   * skipped, because asking again cannot change the answer. A persistent
   * non-zero count is a signal to look at the provider, not at one candidate.
   */
  historyUnavailable?: number;
  /**
   * The application's job IS mapped and enabled, but that mapping carries no
   * usable activation instant — so there is nothing to compare a stage entry
   * against and the fence fails closed. This is a CONFIGURATION fault (0106
   * backfills every enabled mapping), deliberately counted apart from
   * `ambiguousMapping`, which means two mappings disagree about the stage.
   */
  activationUnknown?: number;
}

/**
 * Truthful, durable progress of a page-anchored FULL-resync continuation
 * (0034). Bounded counts and booleans only — the opaque page cursor itself
 * never appears here, so this is safe to log or surface to an operator.
 */
export interface PartialProgress {
  /** This run RESUMED from a persisted page anchor instead of page 1. */
  resumed: boolean;
  /** Page anchors durably written THIS run — each one a fully handled page. */
  checkpoints: number;
  /**
   * Pages fully handled across the WHOLE continuation, including the runs
   * that came before this one. Zero outside a continuation.
   */
  pagesDone: number;
  /** Applications fully handled across the whole continuation. */
  itemsDone: number;
  /**
   * This run ended still OWNING a durable page anchor, so the next run
   * resumes mid-sweep from it. False on a drained run (the continuation ended
   * atomically with the token install), false outside a full resync, and
   * false after a `continuation_conflict` — there the run provably lost
   * ownership of the continuation (a newer generation invalidated it, or
   * another runner holds the lease), so it may not claim one is pending on
   * its behalf. Read the checkpoint, not this flag, to see what a DIFFERENT
   * generation left behind.
   */
  continuationPending: boolean;
  /** Why this run started at page 1 rather than resuming. */
  restartReason: SweepRestartReason;
  /** Times a sweep has been abandoned and restarted, across runs. */
  sweepRestarts: number;
  /**
   * Signal jobs the CURRENT sweep has created across all of its runs. `enqueued`
   * is per-run; page-aligning the breaker and sweeping every few seconds made
   * the per-run figure a rate, so THIS is the number that bounds blast radius.
   */
  sweepEnqueued: number;
  /** Reconciliation is halted on this stream until an operator clears it. */
  halted: boolean;
  /**
   * True when the run drained AND an opaque sync token was actually installed.
   * A sweep can legitimately drain with NO token (production observed none in
   * 1,200 pages), which means the next pass is another full sweep — an
   * operator fact that `advanced: true` alone would hide.
   */
  tokenInstalled: boolean;
}

export interface ReconcileResult {
  mode: 'full' | 'incremental';
  pages: number;
  /** Applications OBSERVED on the pages read (the item-cap counter). */
  items: number;
  /** Alias of `items`, named for the observed/admitted/skipped health triple. */
  observed: number;
  /**
   * Applications that passed admission — a job+stage match against an enabled
   * mapping. Unclassified rows are counted separately and are not admitted.
   */
  admitted: number;
  /**
   * Per-reason skip counts. On any run that ran to a normal stop,
   * `observed === admitted + sum(skipped)`. On an ABORTED run
   * (`unclassified_cap` / `enqueue_cap`) the row that tripped the bound is
   * counted in `observed` — and, for the drift abort, in `unclassified` — but
   * is neither admitted nor skipped, because the run stopped before deciding
   * it. It is reconsidered by the next pass (the cursor did not advance).
   */
  skipped: ReconcileSkipCounts;
  /**
   * Rows whose job/stage id could not be read. They never create work; a
   * non-zero value means the provider list shape may have drifted. Exceeding
   * `maxUnclassified` aborts the run and flags the stream.
   */
  unclassified: number;
  /** Enabled mappings in this run's index (0 ⇒ nothing can be admitted). */
  mappingsLoaded: number;
  /** True when more enabled mappings exist than the per-run bound. */
  mappingIndexTruncated: boolean;
  /** Newly recovered (previously missing) stage receipts, admitted rows only. */
  recovered: number;
  /** Admitted applications whose receipt already existed. */
  duplicates: number;
  /** Signal jobs enqueued this run (recovered work re-driven into processing). */
  enqueued: number;
  stop: ReconcileStop;
  /** Whether the checkpoint token was advanced (only on a fully drained run). */
  advanced: boolean;
  /**
   * Durable page-anchored continuation progress (0034). A bounded run that
   * stopped on a page/item/deadline bound reports here exactly how much of
   * the sweep is now permanently behind it — the honest answer to "is this
   * stream progressing or stuck?", which `advanced` alone cannot give.
   */
  partialProgress: PartialProgress;
  /**
   * M045 S1: admitted rows whose receipt was already terminal or whose signal
   * job was still live: no history read, no receipt call. Included in
   * `admitted` and `duplicates`.
   */
  alreadyHandled?: number;
  /** M045 S1: the sanitized token code when `stop` is `token_rejected`. */
  tokenRejected?: string | null;
  /** M045 S1: the blocked state when `stop` is `blocked`. */
  blocked?: ReconcileBlockView | null;
  /** M045 S1: this pass cleared a blocked state (one successful Ashby answer). */
  unblocked?: boolean;
  /** M045 S1: a stall episode this pass opened or closed, if any. */
  episode?: ReconcileEpisode | null;
  /**
   * A drained INCREMENTAL sweep of more than one page installed the very token
   * it sent: the stored token did not move (the frozen-token symptom). Counted
   * as `ashby_reconcile_token_not_advanced`; the caller logs a warning.
   */
  tokenNotAdvanced?: boolean;
}

export interface ReconcileDeps {
  client: ApplicationLister;
  checkpoints: CheckpointStore;
  receipts: ReceiptStore;
  /**
   * REQUIRED admission source. Deliberately not optional: an absent loader
   * used to mean "admit everything", which is exactly the storm. Callers must
   * supply it, and a loader that returns no rows admits nothing.
   */
  mappings: EnabledMappingLoader;
  /**
   * THE ACTIVATION FENCE. Required, and it is the DECISION rather than the
   * transport.
   *
   * It was `history?: ApplicationHistoryLister`, consulted as
   * `if (verdict.classified && deps.history)` — so dropping one key from the
   * composition root silently restored the 2026-09-25 behaviour (a full sweep
   * of the corpus admitting every current stage-sitter with no age check),
   * and an existing test deliberately called this function without it and
   * asserted the import happened. A fence a one-line refactor can remove,
   * with a green suite, is not a fence.
   *
   * Production passes `historyAdmitter(client)`. Tests that are not about the
   * fence pass `async () => 'admit'` — explicitly, at the call site, where a
   * reader can see the fence was waived.
   */
  admitByHistory: HistoryAdmitter;
  checkpointKey?: string;
  caps?: ReconcileCaps;
  /** Monotonic clock in ms; inject for deterministic tests. */
  nowMs?: () => number;
  /** Opaque single-flight lease owner. Never a secret. Default 'reconciler'. */
  owner?: string;
  /**
   * M045 S1 switch (`ASHBY_RECONCILE_MODE`). `legacy` (default): every pass
   * takes the lease first, as before. `probe_first`: read the checkpoint and
   * fetch page 1 WITHOUT the lease; take it only when there is admitted work,
   * more data, an old token, or a stall to close.
   */
  mode?: 'legacy' | 'probe_first';
  /** M045 S1: called once per stall episode transition. Must not throw (it is guarded). */
  onEpisode?: (episode: ReconcileEpisode) => void;
  /**
   * Switch `ASHBY_RECONCILE_TOKEN_RULE` (see {@link ReconcileTokenRule}).
   * Absent or anything but `first_seen` = `final`.
   */
  tokenRule?: ReconcileTokenRule;
  /**
   * 0208: the COLD lanes (New Lead). Read once per pass beside the enabled
   * mappings; consulted only where today's admission says `stageNotAi` or
   * `noEnabledMapping`, so it can add work, never remove it. Both seams are
   * required for a cold lane to admit anything; absent, or a `null` read,
   * is byte for byte today's pass.
   */
  coldLanes?: { list(): Promise<ColdLane[] | null> };
  admitColdByHistory?: (input: {
    applicationId: string;
    stageId: string;
    fenceAt: string | null;
    deadlineAt: number;
    nowMs?: () => number;
  }) => Promise<HistoryAdmissionVerdict>;
}

/** A list row admitted through the cold lane: which lane, and whether by a test pass. */
export interface ColdAdmission {
  lane: ColdLane;
  viaTest: boolean;
}

/** {@link admitApplication} plus the cold lane. With an empty cold index it IS admitApplication. */
export function admitApplicationWithLanes(
  view: { applicationId?: string; jobId?: string; currentStageId?: string; candidateId?: string },
  index: ReadonlyMap<string, string | null>,
  coldIndex: ReadonlyMap<string, ColdLane>,
): AdmissionVerdict & { cold?: ColdAdmission } {
  const verdict = admitApplication(view, index);
  if (verdict.admit || coldIndex.size === 0) return verdict;
  if (verdict.reason !== 'stageNotAi' && verdict.reason !== 'noEnabledMapping') return verdict;
  if (!view.applicationId || !view.jobId || !view.currentStageId) return verdict;
  const lane = coldIndex.get(view.jobId);
  const match = matchColdLane(lane, view.currentStageId, view.candidateId);
  if (!lane || !match) return verdict;
  return {
    admit: true,
    classified: true,
    applicationId: view.applicationId,
    jobId: view.jobId,
    stageId: view.currentStageId,
    cold: { lane, viaTest: match.viaTest },
  };
}

/** One bounded read of the cold lanes; any failure is "no cold lane". */
async function loadColdIndex(deps: ReconcileDeps): Promise<Map<string, ColdLane>> {
  if (!deps.coldLanes || !deps.admitColdByHistory) return new Map();
  try {
    const lanes = await deps.coldLanes.list();
    return lanes ? buildColdLaneIndex(lanes) : new Map();
  } catch {
    return new Map();
  }
}

/**
 * Fence errors that are DETERMINATE for this application: asking again cannot
 * change the answer, because the provider answered and the answer is unusable.
 * Skipping such a row is the only way past it — the alternative is replaying
 * the same page until a human intervenes. Everything else (transport, 5xx,
 * rate limits, the run's own deadline) is RETRYABLE, and a retryable failure
 * must leave the page unanchored so the application is reconsidered.
 */
const DETERMINATE_HISTORY_ERRORS: ReadonlySet<string> = new Set([
  'ashby_history_ambiguous',
  'ashby_history_row_malformed',
  'ashby_history_results_malformed',
  'ashby_history_stage_malformed',
  'ashby_history_entry_time_malformed',
  'ashby_history_entry_time_invalid',
  'ashby_history_exit_time_malformed',
  'ashby_history_exit_time_invalid',
  'ashby_history_pagination_flag_missing',
  'ashby_history_cursor_invalid',
  'ashby_history_activation_time_invalid',
]);

function isDeterminateHistoryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return DETERMINATE_HISTORY_ERRORS.has(message);
}

/** One application's fence decision. Throws when it cannot be answered. */
type HistoryAdmissionVerdict = 'admit' | 'not_after_activation';

export type HistoryAdmitter = (input: {
  applicationId: string;
  stageId: string;
  activationAt: string;
  deadlineAt: number;
  nowMs?: () => number;
}) => Promise<HistoryAdmissionVerdict>;

/** The production fence: prove the stage interval against provider history. */
export function historyAdmitter(client: ApplicationHistoryLister): HistoryAdmitter {
  return (input) => admitStageAfterActivation(client, input);
}

function emptySkips(): ReconcileSkipCounts {
  return {
    noApplicationId: 0, noEnabledMapping: 0, stageNotAi: 0, ambiguousMapping: 0,
    unclassified: 0, preActivation: 0, historyUnavailable: 0, activationUnknown: 0,
  };
}

function noProgress(): PartialProgress {
  return {
    resumed: false, checkpoints: 0, pagesDone: 0, itemsDone: 0,
    continuationPending: false, restartReason: 'none', sweepRestarts: 0,
    sweepEnqueued: 0, halted: false, tokenInstalled: false,
  };
}

/**
 * Whether a page-fetch failure means the CURSOR was rejected rather than the
 * request being transiently unlucky (M1).
 *
 * Only a NON-retriable provider failure implicates the cursor: a logical
 * envelope failure, a permanent 4xx, a rejected request, or an unparseable
 * response. Rate limits, 5xx, timeouts, and socket errors say nothing about
 * the cursor and must never cost a good anchor.
 *
 * Structural rather than `instanceof`, so the injectable lister seam stays
 * testable, and deliberately conservative: anything unrecognised is treated as
 * transient, because throwing away a valid anchor restarts a ~119k-page sweep.
 */
export function isCursorRejection(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { retriable?: unknown; category?: unknown };
  if (e.retriable !== false) return false;
  return e.category === 'logical_failure'
    || e.category === 'http_client_error'
    || e.category === 'invalid_request'
    || e.category === 'malformed_response';
}

/** Coerce a stored continuation counter into a safe non-negative integer. */
function safeProgress(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function bounded(v: number | undefined, def: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) return def;
  return Math.min(Math.max(v, min), max);
}

/**
 * Decide whether an incremental run is possible, or a full resync is forced.
 * Exposed for unit testing the expiry / forced-resync logic in isolation.
 */
export function resolveSyncMode(
  checkpoint: { syncToken: string | null; status: string; tokenIssuedAt: string | null } | null,
  nowMs: number,
): { mode: 'full' | 'incremental'; syncToken?: string } {
  if (!checkpoint || !checkpoint.syncToken) return { mode: 'full' };
  if (checkpoint.status === 'full_resync_required') return { mode: 'full' };
  const issued = checkpoint.tokenIssuedAt ? Date.parse(checkpoint.tokenIssuedAt) : NaN;
  if (!Number.isFinite(issued) || nowMs - issued > SYNC_TOKEN_MAX_AGE_MS) return { mode: 'full' };
  return { mode: 'incremental', syncToken: checkpoint.syncToken };
}

/**
 * How long a persisted page anchor may be trusted. A production probe resumed
 * a `nextCursor` from a DIFFERENT process 120 seconds later and got a normal
 * page back, so cursors do outlive a run — but the provider documents no
 * lifetime, so an anchor older than this is discarded and the sweep restarts
 * from page 1 rather than being replayed into an unknown failure. Generous by
 * design: with the sweep cadence below, a live sweep re-anchors every few
 * seconds, so this only ever fires on a sweep that was genuinely abandoned.
 */
export const ANCHOR_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Bound on how many pages ONE SWEEP may consume across all of its runs. The
 * per-run `maxPages` bounds a run; this bounds the sweep, so a provider whose
 * cursor chain never terminates (production paged 1,200 pages / 118,909 items
 * without draining) is abandoned loudly instead of paging forever. Exceeding
 * it forces a fresh full resync with a sanitized reason.
 */
export const DEFAULT_SWEEP_MAX_PAGES = 5_000;
const HARD_SWEEP_MAX_PAGES = 100_000;

/** Sanitized stream flag written when a sweep exceeds its page budget. */
export const SWEEP_BUDGET_RESYNC_REASON = 'sweep_page_budget';

/**
 * ABSOLUTE ceiling on the durable work ONE SWEEP may create, across all of its
 * runs — the compensating control for page-aligning the enqueue breaker.
 *
 * Page alignment makes the per-run breaker a RATE limit rather than a wedge
 * (it bounds a pass, and a pass now fires every few seconds while a sweep is
 * in flight). Without a sweep-level ceiling, a runaway admission bug would
 * create `maxEnqueuePerRun` jobs indefinitely instead of wedging after one
 * run. Exceeding this HALTS the stream until an operator clears it.
 *
 * Deliberately conservative: the production incident this subsystem exists to
 * prevent created 2,000 jobs, so the default budget would have caught it. With
 * PR64 admission in place a legitimate sweep enqueues a tiny fraction of the
 * corpus, so this should never be reached in normal operation — and when it is
 * reached, stopping is the right answer. A genuinely large first enable can
 * raise it via `ASHBY_RECONCILE_SWEEP_MAX_ENQUEUE`.
 */
export const DEFAULT_SWEEP_MAX_ENQUEUE = 2_000;
const HARD_SWEEP_MAX_ENQUEUE = 100_000;

/**
 * How many times one stream may restart a sweep from page 1 before halting. A
 * resume that never holds would otherwise re-page the entire corpus forever,
 * burning provider quota with nothing to show for it (M2).
 */
export const DEFAULT_SWEEP_MAX_RESTARTS = 5;
const HARD_SWEEP_MAX_RESTARTS = 1_000;

/** Sanitized halt codes. Never an id, token, or message. */
export const HALT_ENQUEUE_BUDGET = 'sweep_enqueue_budget';
export const HALT_RESTART_BUDGET = 'sweep_restart_budget';

/** Sanitized flag written when the provider REJECTED a resumed cursor (M1). */
export const CURSOR_REJECTED_RESYNC_REASON = 'resume_cursor_rejected';

/** Sanitized flag written when a resumed anchor proves to be a cursor loop. */
export const CURSOR_INVALID_RESYNC_REASON = 'resume_cursor_invalid';

/** Why a run started at page 1 instead of resuming a persisted anchor. */
export type SweepRestartReason =
  /** Nothing to resume — this is a fresh sweep. */
  | 'none'
  /** A forced resync bumped the epoch: the scanned prefix used a stale index. */
  | 'epoch_moved'
  /** The anchor belongs to the other sweep mode. */
  | 'mode_changed'
  /** The anchor is older than `ANCHOR_MAX_AGE_MS`. */
  | 'anchor_stale'
  /** Anchoring is switched off by configuration (kill switch). */
  | 'anchor_disabled';

/** The full resume decision for one run: mode, token, and where to start. */
export interface RunPlan {
  mode: 'full' | 'incremental';
  syncToken?: string;
  /** Opaque page cursor to resume from, or undefined to start at page 1. */
  resumeCursor?: string;
  restartReason: SweepRestartReason;
}

/**
 * Decide the sync mode AND whether a persisted page anchor may be resumed.
 *
 * An anchor is resumable only when EVERY binding holds: it exists, it was
 * written under the current `resyncEpoch` (a mapping enabled since then admits
 * rows the scanned prefix skipped), it belongs to the SAME sweep mode (a full
 * cursor is meaningless to an incremental request), and it is fresh. Any
 * failure starts at page 1 with a sanitized reason — never a silent restart,
 * because a restart every run is precisely the stall this design removes.
 */
export function resolveRunPlan(
  checkpoint:
    | (Parameters<typeof resolveSyncMode>[0] & {
        resyncEpoch?: number;
        resyncCursor?: string | null;
        resyncCursorEpoch?: number | null;
        resyncCursorAt?: string | null;
        sweepMode?: 'full' | 'incremental' | null;
      })
    | null,
  nowMs: number,
  opts: { anchorEnabled: boolean; anchorMaxAgeMs?: number } = { anchorEnabled: true },
): RunPlan {
  const decided = resolveSyncMode(checkpoint, nowMs);
  const base: RunPlan = { ...decided, restartReason: 'none' };
  if (!opts.anchorEnabled) return { ...base, restartReason: 'anchor_disabled' };

  const cursor = typeof checkpoint?.resyncCursor === 'string' && checkpoint.resyncCursor
    ? checkpoint.resyncCursor
    : null;
  if (!cursor) return base;

  const epoch = typeof checkpoint?.resyncEpoch === 'number' ? checkpoint.resyncEpoch : null;
  const anchorEpoch = typeof checkpoint?.resyncCursorEpoch === 'number'
    ? checkpoint.resyncCursorEpoch
    : null;
  if (epoch !== null && anchorEpoch !== epoch) return { ...base, restartReason: 'epoch_moved' };

  if (checkpoint?.sweepMode && checkpoint.sweepMode !== decided.mode) {
    return { ...base, restartReason: 'mode_changed' };
  }

  const maxAge = opts.anchorMaxAgeMs ?? ANCHOR_MAX_AGE_MS;
  const writtenAt = checkpoint?.resyncCursorAt ? Date.parse(checkpoint.resyncCursorAt) : NaN;
  if (!Number.isFinite(writtenAt) || nowMs - writtenAt > maxAge) {
    return { ...base, restartReason: 'anchor_stale' };
  }

  return { ...base, resumeCursor: cursor };
}

/**
 * Build the per-run admission index: opaque job id → its enabled mapping's AI
 * screening stage id, or `null` when the loader returned CONFLICTING stages
 * for one job id. A conflict is never resolved by guessing — the job is marked
 * ambiguous and every one of its applications is skipped.
 *
 * Rows missing either id are dropped: an enabled mapping cannot admit anything
 * without a concrete stage to match.
 */
export function buildEnabledStageIndex(rows: readonly EnabledMappingRow[]): Map<string, string | null> {
  const index = new Map<string, string | null>();
  for (const row of rows) {
    const jobId = typeof row?.externalJobId === 'string' ? row.externalJobId : '';
    const stageId = typeof row?.aiScreeningStageId === 'string' ? row.aiScreeningStageId : '';
    if (!jobId || !stageId) continue;
    if (!index.has(jobId)) { index.set(jobId, stageId); continue; }
    const existing = index.get(jobId);
    if (existing !== stageId) index.set(jobId, null); // conflicting → ambiguous
  }
  return index;
}

export interface EnabledMappingAdmission {
  stageId: string;
  activationAt: string;
  activationEpoch: number;
  configVersion: number;
}

/** The stricter index used by timestamp admission. Invalid rows are omitted. */
export function buildEnabledAdmissionIndex(rows: readonly EnabledMappingRow[]): Map<string, EnabledMappingAdmission | null> {
  const index = new Map<string, EnabledMappingAdmission | null>();
  for (const row of rows) {
    const jobId = typeof row?.externalJobId === 'string' ? row.externalJobId : '';
    const stageId = typeof row?.aiScreeningStageId === 'string' ? row.aiScreeningStageId : '';
    const activationAt = typeof row?.activationAt === 'string' ? row.activationAt : '';
    if (!jobId || !stageId || !activationAt || !Number.isFinite(Date.parse(activationAt))) continue;
    const value = {
      stageId,
      activationAt,
      activationEpoch: typeof row.activationEpoch === 'number' && Number.isSafeInteger(row.activationEpoch) ? row.activationEpoch : 0,
      configVersion: typeof row.configVersion === 'number' && Number.isSafeInteger(row.configVersion) ? row.configVersion : 0,
    };
    if (!index.has(jobId)) { index.set(jobId, value); continue; }
    const existing = index.get(jobId);
    if (!existing || existing.stageId !== value.stageId || existing.activationEpoch !== value.activationEpoch) index.set(jobId, null);
  }
  return index;
}

/** The admission verdict for one observed application.list row. */
export type AdmissionVerdict =
  /** Positively matched an enabled mapping's job + AI stage. */
  | { admit: true; classified: true; applicationId: string; jobId: string; stageId: string }
  /** Application id readable, job/stage not — fail-closed and counted. */
  | { admit: false; reason: 'unclassified'; applicationId: string; stageId?: string }
  | { admit: false; reason: keyof ReconcileSkipCounts };

/**
 * Decide whether one observed row may create durable work. Pure and total:
 * every path returns an admission or a single sanitized skip reason.
 *
 * The list row's own claims are used as a RESTRICTIVE HINT: they can decline
 * work, never authorise it. Unclassified rows are fail-closed and bounded;
 * they never create a receipt or queue job.
 */
export function admitApplication(
  view: { applicationId?: string; jobId?: string; currentStageId?: string },
  index: ReadonlyMap<string, string | null>,
): AdmissionVerdict {
  if (!view.applicationId) return { admit: false, reason: 'noApplicationId' };

  // Unreadable job/stage ⇒ provider shape drift. Never fail open through the
  // queue: an authoritative worker read cannot safely recover a row whose
  // mapping scope was never established.
  if (!view.jobId || !view.currentStageId) {
    return { admit: false, reason: 'unclassified', applicationId: view.applicationId, stageId: view.currentStageId };
  }

  if (!index.has(view.jobId)) return { admit: false, reason: 'noEnabledMapping' };
  const aiStageId = index.get(view.jobId);
  if (aiStageId === null || aiStageId === undefined) {
    return { admit: false, reason: 'ambiguousMapping' };
  }
  if (view.currentStageId !== aiStageId) return { admit: false, reason: 'stageNotAi' };
  return {
    admit: true,
    classified: true,
    applicationId: view.applicationId,
    jobId: view.jobId,
    stageId: view.currentStageId,
  };
}

/**
 * Run one bounded reconciliation pass. Recovers dropped webhook signals by
 * recording dedup-safe stage receipts, and advances the checkpoint ONLY after
 * a fully drained, fully successful run.
 */
export async function runReconciliation(deps: ReconcileDeps): Promise<ReconcileResult> {
  const checkpointKey = deps.checkpointKey ?? DEFAULT_CHECKPOINT_KEY;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxPages = bounded(deps.caps?.maxPages, DEFAULT_MAX_PAGES, 1, HARD_MAX_PAGES);
  const maxItems = bounded(deps.caps?.maxItems, DEFAULT_MAX_ITEMS, 1, HARD_MAX_ITEMS);
  const deadlineMs = bounded(deps.caps?.deadlineMs, DEFAULT_DEADLINE_MS, 1_000, 30 * 60_000);
  const pageLimit = bounded(deps.caps?.pageLimit, 100, 1, 500);
  const maxEnabledMappings = bounded(
    deps.caps?.maxEnabledMappings, DEFAULT_MAX_ENABLED_MAPPINGS, 1, HARD_MAX_ENABLED_MAPPINGS,
  );
  const maxEnqueuePerRun = bounded(
    deps.caps?.maxEnqueuePerRun, DEFAULT_MAX_ENQUEUE_PER_RUN, 1, HARD_MAX_ENQUEUE_PER_RUN,
  );
  const maxUnclassified = bounded(
    deps.caps?.maxUnclassified, DEFAULT_MAX_UNCLASSIFIED, 1, HARD_MAX_UNCLASSIFIED,
  );
  const sweepMaxPages = bounded(
    deps.caps?.sweepMaxPages, DEFAULT_SWEEP_MAX_PAGES, 1, HARD_SWEEP_MAX_PAGES,
  );
  const anchorEnabled = deps.caps?.anchorDisabled !== true;
  const sweepMaxEnqueue = bounded(
    deps.caps?.sweepMaxEnqueue, DEFAULT_SWEEP_MAX_ENQUEUE, 1, HARD_SWEEP_MAX_ENQUEUE,
  );
  const sweepMaxRestarts = bounded(
    deps.caps?.sweepMaxRestarts, DEFAULT_SWEEP_MAX_RESTARTS, 1, HARD_SWEEP_MAX_RESTARTS,
  );

  // M045 S1 kill switch: off = no receipt lookup and no per-row fence budget,
  // the pre-S1 page loop. The recovery reservation is not affected.
  const receiptLookup = deps.caps?.receiptLookup !== false;
  // M045 S1: 0 keeps the pre-S1 behaviour (the fence shares the pass budget).
  const historyRowMs = receiptLookup
    ? bounded(deps.caps?.historyRowMs, DEFAULT_HISTORY_ROW_MS, 0, 30 * 60_000)
    : 0;
  const recoveryMaxEnqueue = bounded(
    deps.caps?.recoveryMaxEnqueue, DEFAULT_RECOVERY_MAX_ENQUEUE, 1, HARD_SWEEP_MAX_ENQUEUE,
  );
  // Switch ASHBY_RECONCILE_TOKEN_RULE: only the literal `first_seen` restores the old rule.
  const tokenRule: ReconcileTokenRule = deps.tokenRule === 'first_seen' ? 'first_seen' : 'final';

  const startedAt = nowMs();
  const owner = deps.owner ?? 'reconciler';

  // ── What this pass learned about the stream's state (M045 S1) ───────────
  // Read by `settleEpisode` after the pass, including after a throw.
  let seen: SyncCheckpoint | null = null;
  let blockedCodeNow: string | null = null;
  let haltReasonNow: string | null = null;
  let unblockTried = false;
  let unblocked = false;

  let advanced = false;
  // Durable progress of ANY kind — a token install OR at least one page
  // anchor. `endRun` resets the no-progress counter on this, not on
  // `advanced`, so a multi-run sweep that is genuinely eating through the
  // corpus one bounded run at a time does not look like a stuck stream.
  let progressed = false;

  if (deps.mode === 'probe_first') {
    const probed = await probeFirst();
    if (probed) return probed;
  }
  return leasedRun();

  /** Note what a checkpoint read says about the stream's blocked / halted state. */
  function observe(checkpoint: SyncCheckpoint | null): void {
    seen = checkpoint;
    blockedCodeNow = safeCode(checkpoint?.blockedCode) ?? (checkpoint?.blockedCode ? 'blocked' : null);
    haltReasonNow = checkpoint?.sweepHaltedAt ? (safeCode(checkpoint.sweepHaltReason) ?? 'halted') : null;
  }

  /** True when a blocked stream may call Ashby again. */
  function retryDue(checkpoint: SyncCheckpoint | null): boolean {
    const at = checkpoint?.nextRetryAt ? Date.parse(checkpoint.nextRetryAt) : NaN;
    return !Number.isFinite(at) || at <= nowMs();
  }

  /** A result for a pass that made no provider call, or stopped before paging. */
  function bareResult(mode: 'full' | 'incremental', stop: ReconcileStop): ReconcileResult {
    return {
      mode, pages: 0, items: 0, observed: 0, admitted: 0,
      skipped: emptySkips(), unclassified: 0, mappingsLoaded: 0,
      mappingIndexTruncated: false, recovered: 0, duplicates: 0, enqueued: 0,
      stop, advanced: false, partialProgress: noProgress(),
    };
  }

  /** One successful Ashby answer clears a blocked state (one write). */
  async function clearBlockOnSuccess(): Promise<void> {
    if (unblockTried || !blockedCodeNow) return;
    unblockTried = true;
    if (!deps.checkpoints.unblock) { blockedCodeNow = null; return; }
    try {
      const r = await deps.checkpoints.unblock(checkpointKey);
      if (r.status === 'cleared' || r.status === 'not_blocked') {
        unblocked = r.status === 'cleared';
        blockedCodeNow = null;
        if (unblocked) counter('ashby_reconcile_unblocked', 1);
      }
    } catch { /* the next pass retries the clear; the answer itself succeeded */ }
  }

  /** Enter (or extend) the blocked state. A store failure throws, like any write. */
  async function enterBlock(code: string): Promise<ReconcileBlockView> {
    blockedCodeNow = code;
    counter('ashby_reconcile_blocked', 1, { code });
    if (!deps.checkpoints.block) return { code, status: 'entered', nextRetryAt: null };
    const outcome: BlockOutcome = await deps.checkpoints.block({ checkpointKey, code });
    return { code, status: outcome.status, nextRetryAt: outcome.nextRetryAt };
  }

  /**
   * Handle a refused `application.list` call the documented way. Returns null
   * for a failure this does not handle (the caller rethrows, as before).
   */
  async function recoverFromListFailure(
    err: unknown,
    sentToken: boolean,
    checkpoint: SyncCheckpoint | null,
  ): Promise<{ stop: 'token_rejected'; code: string } | { stop: 'blocked'; block: ReconcileBlockView } | null> {
    const failure = classifyListFailure(err);
    if (failure.kind === 'transient') return null;
    if (failure.kind === 'token' && sentToken) {
      const last = checkpoint?.tokenResyncAt ? Date.parse(checkpoint.tokenResyncAt) : NaN;
      const recent = Number.isFinite(last) && nowMs() - last < TOKEN_RESYNC_WINDOW_MS;
      if (!recent) {
        let status = 'requested';
        if (deps.checkpoints.requestTokenResync) {
          status = (await deps.checkpoints.requestTokenResync({
            checkpointKey, code: failure.code, windowSeconds: TOKEN_RESYNC_WINDOW_MS / 1000,
          })).status;
        } else {
          await deps.checkpoints.requireFullResync(checkpointKey, failure.code);
        }
        if (status === 'requested') {
          counter('ashby_reconcile_token_rejected', 1, { code: failure.code });
          return { stop: 'token_rejected', code: failure.code };
        }
        if (status !== 'suppressed') throw new Error('ashby_token_resync_refused');
      }
      // The full sync this code asked for has already run (or was asked for)
      // inside the window, and its token was refused again: asking once more
      // would loop. Block and back off instead.
      counter('ashby_reconcile_token_resync_suppressed', 1, { code: failure.code });
    }
    // A token code on a request that carried no token (a provider fault), a
    // cursor code anywhere but a resumed first page (that is M1, handled by the
    // caller), any other refusal, a permanent 4xx: block with back-off.
    return { stop: 'blocked', block: await enterBlock(failure.code) };
  }

  /**
   * Open or close the stall episode (M045 S1): durable, one write and one audit
   * row per transition, nothing while the state is unchanged. Never throws.
   */
  async function settleEpisode(input: {
    noProgressRuns: number | null;
    stopCode: string;
    progressed: boolean;
  }): Promise<ReconcileEpisode | null> {
    if (!deps.checkpoints.setStall) return null;
    const cause: { reason: 'blocked' | 'halted' | 'not_advancing'; code: string | null } | null =
      blockedCodeNow ? { reason: 'blocked', code: blockedCodeNow }
        : haltReasonNow ? { reason: 'halted', code: haltReasonNow }
          : input.noProgressRuns !== null && input.noProgressRuns >= RECONCILE_STALL_NO_PROGRESS_RUNS
            ? { reason: 'not_advancing', code: safeCode(input.stopCode) }
            : null;
    const checkpoint = seen as SyncCheckpoint | null;
    // Unknown (no checkpoint read) is treated as "not stalled" for entry, which
    // the RPC makes idempotent, and as "nothing to close" for exit.
    const wasStalled = Boolean(checkpoint?.stalledSince);
    // A change of CAUSE inside an open episode is written too (once: the RPC
    // compares the reason), so a stale `not_advancing` cannot hide a halt.
    const causeChanged = Boolean(cause && wasStalled && checkpoint?.stalledReason !== cause.reason);
    let episode: ReconcileEpisode | null = null;
    try {
      if (cause && (!wasStalled || causeChanged)) {
        const r = await deps.checkpoints.setStall({
          checkpointKey, stalled: true, reason: cause.reason, code: cause.code,
        });
        if (r.status === 'entered') episode = { kind: 'stalled', reason: cause.reason, code: cause.code };
        if (r.status === 'changed') episode = { kind: 'changed', reason: cause.reason, code: cause.code };
      } else if (!cause && wasStalled && input.progressed) {
        const r = await deps.checkpoints.setStall({ checkpointKey, stalled: false });
        if (r.status === 'cleared') {
          episode = { kind: 'recovered', reason: safeCode(checkpoint?.stalledReason), code: null };
        }
      }
    } catch { /* observability must never change the pass */ }
    if (episode) {
      counter(episode.kind === 'recovered' ? 'ashby_reconcile_recovered' : 'ashby_reconcile_stalled', 1);
      try { deps.onEpisode?.(episode); } catch { /* a logger must never change the pass */ }
    }
    return episode;
  }

  /** The sanitized stop code of a pass that threw. */
  function thrownCode(err: unknown): string {
    const category = (err as { category?: unknown } | null)?.category;
    return safeCode(category) ?? 'pass_failed';
  }

  // ── probe_first (M045 S1, switch ASHBY_RECONCILE_MODE) ──────────────────
  // An idle pass is ONE checkpoint read and ONE Ashby call: no lease, no
  // write. The leased pass below runs only when there is something to do: an
  // admitted or unclassifiable row, more data, a full sweep or continuation, a
  // token older than TOKEN_REFRESH_AGE_MS to refresh, or a stall to close.
  async function probeFirst(): Promise<ReconcileResult | null> {
    const checkpoint = await deps.checkpoints.get(checkpointKey);
    observe(checkpoint);
    const plan = resolveRunPlan(checkpoint, startedAt, {
      anchorEnabled,
      anchorMaxAgeMs: deps.caps?.anchorMaxAgeMs,
    });

    if (checkpoint?.sweepHaltedAt) {
      counter('ashby_reconcile_halted', 1);
      const r = bareResult(plan.mode, 'halted');
      r.partialProgress = {
        ...noProgress(),
        sweepRestarts: safeProgress(checkpoint.sweepRestarts),
        sweepEnqueued: safeProgress(checkpoint.sweepEnqueued),
        halted: true,
      };
      r.episode = await settleEpisode({ noProgressRuns: null, stopCode: 'halted', progressed: false });
      return r;
    }
    if (blockedCodeNow && !retryDue(checkpoint)) {
      counter('ashby_reconcile_blocked_wait', 1);
      const r = bareResult(plan.mode, 'blocked');
      r.blocked = { code: blockedCodeNow, status: 'waiting', nextRetryAt: checkpoint?.nextRetryAt ?? null };
      r.episode = await settleEpisode({ noProgressRuns: null, stopCode: 'blocked', progressed: false });
      return r;
    }

    // Only a plain incremental pass can be probed. A full sweep, a resumed
    // continuation and a forced resync are work by definition.
    if (plan.mode !== 'incremental' || plan.resumeCursor || checkpoint?.status === 'full_resync_required') {
      return null;
    }

    let page: AshbyResult<OpaqueRecord[]>;
    try {
      page = await deps.client.applicationList<OpaqueRecord[]>({ syncToken: plan.syncToken, limit: pageLimit });
    } catch (err) {
      const recovery = await recoverFromListFailure(err, true, checkpoint);
      if (!recovery) throw err;
      const r = bareResult('incremental', recovery.stop);
      if (recovery.stop === 'token_rejected') r.tokenRejected = recovery.code;
      else r.blocked = recovery.block;
      r.episode = await settleEpisode({ noProgressRuns: null, stopCode: recovery.stop, progressed: false });
      return r;
    }
    await clearBlockOnSuccess();

    const rows = Array.isArray(page.results) ? page.results : [];
    const issued = checkpoint?.tokenIssuedAt ? Date.parse(checkpoint.tokenIssuedAt) : NaN;
    let needsLease = page.moreDataAvailable === true
      || !Number.isFinite(issued) || nowMs() - issued > TOKEN_REFRESH_AGE_MS
      || safeProgress(checkpoint?.noProgressRuns) > 0
      || Boolean(checkpoint?.stalledSince)
      // An open recovery generation closes only on a drained LEASED pass.
      || Boolean(checkpoint?.recoveryStartedAt)
      // The last drained run paged a large window (for example the first pass
      // after the token rule fix drained the backlog since the freeze). One
      // leased pass rewrites `pages_last_run`, so the health surface does not
      // keep warning for hours about a window that is already small. The old
      // rule keeps today's probe exactly.
      || (tokenRule === 'final' && safeProgress(checkpoint?.pagesLastRun) >= RECONCILE_WINDOW_LARGE_PAGES);
    const skipped = emptySkips();
    let mappingsLoaded = 0;
    if (!needsLease && rows.length > 0) {
      const loaded = await deps.mappings.listEnabled(maxEnabledMappings);
      const index = buildEnabledStageIndex(loaded.rows ?? []);
      // 0208: a row the cold lane would admit needs the leased pass too.
      const coldIndex = await loadColdIndex(deps);
      mappingsLoaded = index.size;
      // A truncated index could skip a row a full index would admit: let the
      // leased pass decide and report it, as it always has.
      if (loaded.truncated === true) needsLease = true;
      for (const raw of rows) {
        if (needsLease) break;
        const verdict = admitApplicationWithLanes(extractApplicationInfo(raw), index, coldIndex);
        if (verdict.admit || verdict.reason === 'unclassified') { needsLease = true; break; }
        skipped[verdict.reason] += 1;
      }
    }
    if (needsLease) return null;

    counter('ashby_reconcile_probe_idle', 1);
    return {
      mode: 'incremental', pages: 1, items: rows.length, observed: rows.length, admitted: 0,
      skipped, unclassified: 0, mappingsLoaded, mappingIndexTruncated: false,
      recovered: 0, duplicates: 0, enqueued: 0, stop: 'idle', advanced: false,
      partialProgress: noProgress(), alreadyHandled: 0, unblocked,
    };
  }

  // ── The leased pass ─────────────────────────────────────────────────────
  async function leasedRun(): Promise<ReconcileResult> {
  // ── Single-flight (0032) ────────────────────────────────────────────────
  // Acquire the stream lease before ANY provider call. Two schedulers (or a
  // slow run overlapping the next tick) must never both page and both advance.
  // The lease is released after the pass, also when it throws, so a throw
  // cannot strand the stream.
  let leaseHeld = false;
  if (deps.checkpoints.beginRun) {
    const begun = await deps.checkpoints.beginRun({
      checkpointKey,
      owner,
      // Margin over the run's own deadline. 120 s (not 60) so a run that
      // overruns slightly still holds a LIVE lease when it anchors or
      // advances — both of which now refuse on an expired lease, and a refused
      // advance discards a completed sweep's token.
      leaseSeconds: Math.max(1, Math.ceil(deadlineMs / 1000) + 120),
    });
    if (begun.status === 'locked') {
      return bareResult('incremental', 'locked');
    }
    leaseHeld = true;
  }

  let result: ReconcileResult | undefined;
  let threw = false;
  let thrown: unknown;
  try {
    result = await drain();
  } catch (err) {
    threw = true;
    thrown = err;
  }
  let noProgressRuns: number | null = null;
  if (leaseHeld && deps.checkpoints.endRun) {
    // Best-effort release: a failure here must not mask the run's own error,
    // and the lease expires on its own deadline regardless.
    try {
      const ended = await deps.checkpoints.endRun({ checkpointKey, owner, advanced: advanced || progressed });
      noProgressRuns = typeof ended?.noProgressRuns === 'number' ? ended.noProgressRuns : null;
    } catch { /* lease self-expires; never mask the primary outcome */ }
  }
  const episode = await settleEpisode({
    noProgressRuns,
    stopCode: threw ? thrownCode(thrown) : (result as ReconcileResult).stop,
    progressed: advanced || progressed,
  });
  if (threw) throw thrown;
  const done = result as ReconcileResult;
  if (episode) done.episode = episode;
  return done;
  }

  async function drain(): Promise<ReconcileResult> {
  const checkpoint = await deps.checkpoints.get(checkpointKey);
  observe(checkpoint);
  const decided = resolveRunPlan(checkpoint, startedAt, {
    anchorEnabled,
    anchorMaxAgeMs: deps.caps?.anchorMaxAgeMs,
  });
  // Captured BEFORE any paging: `advance` hands it back so a forced resync
  // requested mid-run (a mapping enabled while we page) is not cleared by this
  // run's completion. `undefined` when the store predates 0033.
  const resyncEpoch = typeof checkpoint?.resyncEpoch === 'number' ? checkpoint.resyncEpoch : null;

  // ONE bounded load per run — never cached across runs, so a pause, a drift
  // auto-pause, or a stage-id edit is honoured on the very next pass.
  const loaded = await deps.mappings.listEnabled(maxEnabledMappings);
  const index = buildEnabledStageIndex(loaded.rows ?? []);
  const admissionIndex = buildEnabledAdmissionIndex(loaded.rows ?? []);
  // 0208: the cold lanes, read once per pass like the mappings. Empty = today.
  const coldIndex = await loadColdIndex(deps);
  const mappingsLoaded = index.size;
  const mappingIndexTruncated = loaded.truncated === true;

  // ── Page-anchored continuation (0034) ──────────────────────────────────
  // A continuation is only meaningful for a FULL resync (an incremental run
  // is already anchored by its sync token) and only when the store can
  // durably persist an anchor. Absent either, this is exactly the pre-0034
  // one-run-or-nothing behaviour.
  // Both sweep modes anchor: the production corpus does not drain in one run
  // in EITHER mode, and an incremental sweep large enough to hit the page
  // bound would stall exactly as the full one did.
  const canAnchor = anchorEnabled && typeof deps.checkpoints.saveResyncCursor === 'function';
  const resumeFrom = canAnchor ? (decided.resumeCursor ?? null) : null;
  const restartReason: SweepRestartReason = canAnchor ? decided.restartReason : 'anchor_disabled';
  const basePagesDone = resumeFrom ? safeProgress(checkpoint?.resyncPagesDone) : 0;
  const baseItemsDone = resumeFrom ? safeProgress(checkpoint?.resyncItemsDone) : 0;
  const sweepRestarts = safeProgress(checkpoint?.sweepRestarts);
  // N3: gated on `resumeFrom` exactly like the page/item totals. A run that
  // starts a NEW sweep must not inherit the previous sweep's durable-work
  // total — it would burn the budget it never spent and halt early.
  const baseSweepEnqueued = resumeFrom ? safeProgress(checkpoint?.sweepEnqueued) : 0;
  /** Jobs this SWEEP has created, this run included. */
  let sweepEnqueued = baseSweepEnqueued;
  let halted = false;

  /** Stop the run, durably halting the stream until an operator clears it. */
  async function haltStream(reason: string): Promise<void> {
    halted = true;
    haltReasonNow = reason;
    if (!deps.checkpoints.haltSweep) return;   // fake store: the run still stops
    try {
      await deps.checkpoints.haltSweep({ checkpointKey, owner, reason });
    } catch { /* the run stops regardless; never mask the primary outcome */ }
  }

  // ── HALTED (H-8) ───────────────────────────────────────────────────────
  // Checked before ANY provider call: while halted, reconciliation on this
  // stream does nothing at all. This is what stops a page-aligned breaker from
  // becoming an unbounded rate — it restores the wedge at sweep granularity.
  if (checkpoint?.sweepHaltedAt) {
    counter('ashby_reconcile_halted', 1);
    return {
      mode: decided.mode, pages: 0, items: 0, observed: 0, admitted: 0,
      skipped: emptySkips(), unclassified: 0, mappingsLoaded,
      mappingIndexTruncated, recovered: 0, duplicates: 0, enqueued: 0,
      stop: 'halted', advanced: false,
      partialProgress: {
        ...noProgress(),
        sweepRestarts,
        sweepEnqueued: baseSweepEnqueued,
        halted: true,
      },
    };
  }

  // ── BLOCKED (M045 S1) ──────────────────────────────────────────────────
  // Ashby keeps refusing this stream for a reason no automatic action fixes:
  // no Ashby call until the back-off's retry time.
  if (blockedCodeNow && !retryDue(checkpoint)) {
    counter('ashby_reconcile_blocked_wait', 1);
    return {
      mode: decided.mode, pages: 0, items: 0, observed: 0, admitted: 0,
      skipped: emptySkips(), unclassified: 0, mappingsLoaded,
      mappingIndexTruncated, recovered: 0, duplicates: 0, enqueued: 0,
      stop: 'blocked', advanced: false, partialProgress: noProgress(),
      blocked: { code: blockedCodeNow, status: 'waiting', nextRetryAt: checkpoint?.nextRetryAt ?? null },
    };
  }

  // ── The hard recovery cap (M045 S1) ───────────────────────────────────
  // A full sweep forced by the 14-day token age (a token is still stored and
  // no resync was requested) is a recovery like a token-code resync: open the
  // generation NOW, before anything is paged, so no later internal resync
  // (a rejected cursor, an abandoned sweep, schema drift) can take the sweep
  // out of it. A token-code resync opened it already (request_ashby_token_resync).
  const fullResyncReason = checkpoint?.fullResyncReason ?? null;
  const ageRecoveryStart = decided.mode === 'full' && fullResyncReason === null
    && checkpoint?.status !== 'full_resync_required' && Boolean(checkpoint?.syncToken)
    ? RECOVERY_AGE_REASON
    : null;
  let recoveryOpen = Boolean(checkpoint?.recoveryStartedAt);
  if (ageRecoveryStart && !recoveryOpen && deps.checkpoints.reserveRecoveryEnqueue) {
    const opened = await deps.checkpoints.reserveRecoveryEnqueue({
      checkpointKey, cap: recoveryMaxEnqueue, startReason: ageRecoveryStart, units: 0,
    });
    recoveryOpen = opened.status === 'opened' || opened.status === 'open' || opened.status === 'exhausted';
  }
  let recoveryCapHit = false;

  // ── Restart budget (M2) ────────────────────────────────────────────────
  // A resume that never holds re-pages the whole corpus every run forever.
  // `sweep_restarts` was previously reported and gated nothing.
  if (canAnchor && decided.restartReason !== 'none' && sweepRestarts >= sweepMaxRestarts) {
    await haltStream(HALT_RESTART_BUDGET);
    counter('ashby_reconcile_halted', 1, { reason: HALT_RESTART_BUDGET });
    return {
      mode: decided.mode, pages: 0, items: 0, observed: 0, admitted: 0,
      skipped: emptySkips(), unclassified: 0, mappingsLoaded,
      mappingIndexTruncated, recovered: 0, duplicates: 0, enqueued: 0,
      stop: 'halted', advanced: false,
      partialProgress: {
        ...noProgress(),
        restartReason: decided.restartReason,
        sweepRestarts,
        sweepEnqueued: baseSweepEnqueued,
        halted: true,
      },
    };
  }
  /**
   * The EARLIEST opaque token this sweep banked. Banked on the anchor so it
   * survives across runs, and installed — not the last one — on completion.
   * Under the `final` rule a token equal to {@link sentSyncToken} is never
   * banked (it is Ashby's echo on a non-final incremental page).
   */
  let sweepToken: string | null = null;
  /**
   * The token this run SENT: the stored token of an incremental plan (a resumed
   * incremental run sends the same stored token with its cursor), null for a
   * full sweep, which sends none.
   */
  const sentSyncToken: string | null = decided.mode === 'incremental' && decided.syncToken
    ? decided.syncToken
    : null;
  /** Pages fully handled BY THIS RUN (every item on them durably recorded). */
  let handledPages = 0;
  /** Applications fully handled by this run, on those complete pages. */
  let handledItems = 0;
  /** Page anchors durably written by this run. */
  let anchors = 0;

  let cursor: string | undefined = resumeFrom ?? undefined;
  let syncToken: string | undefined = decided.mode === 'incremental' ? decided.syncToken : undefined;
  const seenCursors = new Set<string>();
  // Seed the loop detector with the cursor we resumed from, so a provider
  // that hands back the same cursor is caught on the very first page instead
  // of re-anchoring it forever.
  if (resumeFrom) seenCursors.add(resumeFrom);
  let pages = 0;
  let items = 0;
  let admitted = 0;
  let unclassified = 0;
  let recovered = 0;
  let duplicates = 0;
  let enqueued = 0;
  const skipped = emptySkips();
  let stop: ReconcileStop = 'drained';
  let unclassifiedAbort = false;
  // Set when the fence could not be answered for a RETRYABLE reason. Like the
  // other mid-page stops it suppresses the page anchor, so nothing is skipped.
  let historyUnavailableStop = false;
  let enqueueCapHit = false;
  let anchorConflict = false;
  let sweepAbandoned = false;
  // M045 S1.
  let alreadyHandled = 0;
  let tokenRejected: string | null = null;
  let blockedView: ReconcileBlockView | null = null;

  for (;;) {
    if (pages >= maxPages) { stop = 'page_cap'; break; }
    if (nowMs() - startedAt > deadlineMs) { stop = 'deadline'; break; }
    // Under a continuation the item bound is evaluated PER PAGE, not per
    // item. A page is the unit that can be anchored, so a bound that stops
    // mid-page would discard that page's work every run and — if it always
    // struck on the first page — the sweep could never anchor anything at
    // all. Checking here keeps the run bounded (it overshoots by at most one
    // page, itself bounded by `pageLimit`) while guaranteeing liveness.
    if (canAnchor && items >= maxItems) { stop = 'item_cap'; break; }
    // Page-aligned too (D-4): checking the breaker mid-page leaves a
    // half-decided page that can never be anchored. Evaluated here it is a
    // rate limit rather than a wall, overshooting by at most one page — a
    // deliberate, bounded weakening of the storm guard (200 becomes <=300 at
    // the default page size) in exchange for atomic, anchorable pages.
    if (canAnchor && enqueued >= maxEnqueuePerRun) { stop = 'enqueue_cap'; break; }
    // Cross-run budget: `maxPages` bounds a RUN, this bounds the SWEEP, so a
    // cursor chain that never terminates is abandoned instead of paged forever.
    if (canAnchor && basePagesDone + handledPages >= sweepMaxPages) {
      stop = 'sweep_budget';
      sweepAbandoned = true;
      break;
    }
    // H-8: the ABSOLUTE ceiling on durable work for this sweep. The per-run
    // breaker only bounds a pass, and a pass fires every few seconds while a
    // sweep is in flight — so without this the guard is a rate, not a limit.
    // Exhausting it HALTS the stream rather than merely ending the run.
    if (canAnchor && sweepEnqueued >= sweepMaxEnqueue) {
      stop = 'halted';
      await haltStream(HALT_ENQUEUE_BUDGET);
      break;
    }

    // A page fetch or receipt failure throws — the cursor is NOT advanced.
    // M045 S1: a REFUSAL (not a transient failure) no longer throws; it is
    // recovered the documented way or blocks the stream (see the header).
    let page;
    const sentToken = syncToken !== undefined;
    try {
      page = await deps.client.applicationList<OpaqueRecord[]>({
        cursor,
        syncToken,
        limit: pageLimit,
      });
    } catch (err) {
      // M1: the provider REJECTED the cursor we resumed from. Left standing,
      // every subsequent run would resume the same dead cursor and throw
      // again until the freshness bound eventually expired it — hours of the
      // dropped-webhook safety net being down. Invalidate it now so the very
      // next run sweeps from page 1. Only ever on the FIRST page of a resumed
      // run, and only for a non-retriable failure: a transient error must not
      // cost a valid anchor. (M045 S1: Ashby's cursor codes take this path
      // too; a TOKEN code on a request that carried a token does not, because
      // the token, not the cursor, is what Ashby refused.)
      const failure = classifyListFailure(err);
      if (resumeFrom !== null && pages === 0 && isCursorRejection(err)
          && !(failure.kind === 'token' && sentToken)) {
        counter('ashby_reconcile_cursor_rejected', 1);
        try {
          await deps.checkpoints.requireFullResync(checkpointKey, CURSOR_REJECTED_RESYNC_REASON);
        } catch { /* the throw already prevents advancing; never mask it */ }
        throw err;
      }
      const recovery = await recoverFromListFailure(err, sentToken, checkpoint);
      if (!recovery) throw err;
      stop = recovery.stop;
      if (recovery.stop === 'token_rejected') tokenRejected = recovery.code;
      else blockedView = recovery.block;
      break;
    }
    pages += 1;
    // One successful answer clears a blocked state (one write, first page only).
    await clearBlockOnSuccess();

    const pageItems = Array.isArray(page.results) ? page.results : [];
    let itemCapHit = false;
    /** Applications on THIS page that reached a durable decision. */
    let pageHandled = 0;
    /**
     * M045 S1: a row whose own history budget ran out while the pass still had
     * time. The rest of the page goes on; the page is not anchored.
     */
    let rowDeferred = false;
    // M045 S1: one read for the page's admitted rows. A row whose receipt is
    // terminal or whose signal job is live needs no history read and no
    // receipt call. An unavailable lookup changes nothing: every row then goes
    // through the fence and `record` exactly as before.
    let pageStates: Map<string, ReceiptState> | null = null;
    if (receiptLookup && deps.receipts.states) {
      const lookup: Array<{ webhookActionId: string; dedupKey: string }> = [];
      for (const raw of pageItems) {
        const v = admitApplicationWithLanes(extractApplicationInfo(raw), index, coldIndex);
        if (!v.admit) continue;
        const id = stageDedupId(v.applicationId, v.stageId);
        lookup.push({ webhookActionId: id, dedupKey: signalDedupKey(CANDIDATE_STAGE_CHANGE_ACTION, id) });
      }
      if (lookup.length > 0) {
        try {
          pageStates = await deps.receipts.states({ action: CANDIDATE_STAGE_CHANGE_ACTION, items: lookup });
        } catch {
          pageStates = null;
          counter('ashby_reconcile_receipt_lookup_failed', 1);
        }
      }
    }
    for (const raw of pageItems) {
      if (!canAnchor && items >= maxItems) { itemCapHit = true; break; }
      items += 1;
      // ADMISSION FIRST — before ANY receipt write or enqueue. A skipped row
      // costs one map lookup and leaves no durable trace whatsoever.
      const verdict = admitApplicationWithLanes(extractApplicationInfo(raw), index, coldIndex);
      if (!verdict.admit) {
        if (verdict.reason === 'unclassified') {
          unclassified += 1;
          if (unclassified > maxUnclassified) {
            unclassifiedAbort = true;
            stop = 'unclassified_cap';
            break;
          }
          skipped.unclassified = (skipped.unclassified ?? 0) + 1;
          pageHandled += 1;
          continue;
        }
        skipped[verdict.reason] += 1;
        pageHandled += 1;
        continue;
      }

      // Circuit breaker. Without anchoring it stays a strict per-item ceiling
      // (pre-0034 behaviour); with anchoring it is evaluated at the page
      // boundary above so the page stays atomic.
      if (!canAnchor && enqueued >= maxEnqueuePerRun) {
        stop = 'enqueue_cap'; enqueueCapHit = true; break;
      }

      admitted += 1;
      const cold = verdict.admit ? verdict.cold : undefined;
      // 0208: a cold-lane row is fenced by its lane ("newly added to New Lead
      // since the cold switch went on"; no fence for a test pass), never by
      // the Hello Christy activation time.
      const admission = cold
        ? (cold.viaTest || cold.lane.fenceAt
          ? { stageId: verdict.admit ? verdict.stageId : '', activationAt: cold.lane.fenceAt ?? '', activationEpoch: cold.lane.activationEpoch, configVersion: cold.lane.configVersion }
          : undefined)
        : verdict.classified ? admissionIndex.get(verdict.jobId) : undefined;
      if (verdict.classified) {
        if (!admission) {
          // SCOPED TO THIS MAPPING, NOT THE RUN. This used to throw, so one
          // enabled mapping with a NULL/unparseable `activation_at` aborted
          // the entire reconcile tick for every other mapping — and the same
          // condition is handled per-application in both of the other two
          // paths. Fail closed for the offending job, keep sweeping.
          admitted -= 1;
          pageHandled += 1;
          skipped.activationUnknown = (skipped.activationUnknown ?? 0) + 1;
          counter('ashby_reconcile_activation_unknown', 1);
          continue;
        }
        // M045 S1: work already done or already queued. `record` would create
        // nothing for it (0030's re-drive rule, mirrored by the lookup), so
        // neither the history read nor the receipt call is needed. A receipt
        // that does not exist yet is never "handled", even with a live job:
        // `record` still writes it, as before.
        const state = pageStates?.get(stageDedupId(verdict.applicationId, verdict.stageId));
        if (state && state.status !== null && (TERMINAL_RECEIPT_STATUSES.has(state.status) || state.liveJob)) {
          duplicates += 1;
          alreadyHandled += 1;
          pageHandled += 1;
          counter('ashby_reconcile_already_handled', 1);
          continue;
        }
        let historyVerdict: HistoryAdmissionVerdict;
        const passDeadline = startedAt + deadlineMs;
        try {
          // M045 S1: a per-row budget, so one slow history cannot take the
          // whole pass's time (0 = the pass budget, as before).
          const rowDeadline = historyRowMs > 0 ? Math.min(nowMs() + historyRowMs, passDeadline) : passDeadline;
          historyVerdict = cold && deps.admitColdByHistory
            ? await deps.admitColdByHistory({
                applicationId: verdict.applicationId,
                stageId: verdict.stageId,
                fenceAt: cold.viaTest ? null : cold.lane.fenceAt,
                deadlineAt: rowDeadline,
                nowMs,
              })
            : await deps.admitByHistory({
                applicationId: verdict.applicationId,
                stageId: verdict.stageId,
                activationAt: admission.activationAt,
                deadlineAt: rowDeadline,
                nowMs,
              });
        } catch (error) {
          // ONE BAD ROW MUST NOT WEDGE THE TENANT — AND MUST NOT BE LOST.
          //
          // This call used to sit inline with no try/catch, so one unanswerable
          // application failed the whole tick and the next tick replayed the
          // same page forever. But catching everything and carrying on is the
          // opposite mistake: `pageHandled` is what makes a page ANCHORABLE, so
          // a transient 5xx would advance the cursor past an application whose
          // webhook may have been dropped — silent, permanent loss from the one
          // mechanism that exists to recover it.
          //
          // So the two cases are separated. A DETERMINATE answer (the provider
          // replied and the reply is unusable) is skipped and counted: asking
          // again cannot help. Anything else — transport, 5xx, rate limit, or
          // the run's own deadline landing mid-page — leaves this page
          // unanchored and stops the run, which is retried on the next tick at
          // no cost but a little latency.
          admitted -= 1;
          skipped.historyUnavailable = (skipped.historyUnavailable ?? 0) + 1;
          counter('ashby_reconcile_history_unavailable', 1);
          if (isDeterminateHistoryError(error)) {
            pageHandled += 1;
            continue;
          }
          // M045 S1: this row ran out of ITS OWN budget while the pass still
          // has time: leave it for the next pass and decide the page's other
          // rows (their receipts make them "already handled" next time). The
          // page is not anchored, exactly as for a stop.
          if (historyRowMs > 0 && isHistoryTimeout(error) && nowMs() < passDeadline) {
            rowDeferred = true;
            continue;
          }
          historyUnavailableStop = true;
          break;
        }
        if (historyVerdict !== 'admit') {
          admitted -= 1;
          pageHandled += 1;
          skipped.preActivation = (skipped.preActivation ?? 0) + 1;
          counter('ashby_reconcile_pre_activation', 1);
          continue;
        }
      }
      const dedupId = stageDedupId(verdict.applicationId, verdict.stageId);
      // Recover the signal INTO PROCESSING via the transactional outbox: record
      // the receipt AND ensure a live signal job exists (re-drive). A dropped
      // webhook is thus imported; an already-covered application converges (the
      // outbox creates no duplicate job) so a later webhook still results in
      // exactly one scheduled import. The worker re-reads `application.info`
      // authoritatively and re-applies the mapping/stage gate, so admission
      // here is a pre-filter that can only ever reduce work, never widen it.
      // ── THE HARD RECOVERY CAP (M045 S1) ──────────────────────────────────
      // One unit is reserved, durably and atomically, BEFORE this row can
      // enqueue anything. Exhausted: record nothing more, halt the stream. A
      // store failure throws (nothing recorded). Counted whether or not
      // `record` then enqueues, so the count can only be too high, never too low.
      if (deps.checkpoints.reserveRecoveryEnqueue) {
        const reservation = await deps.checkpoints.reserveRecoveryEnqueue({
          checkpointKey, cap: recoveryMaxEnqueue, startReason: ageRecoveryStart,
        });
        if (reservation.status === 'exhausted') {
          admitted -= 1;
          recoveryCapHit = true;
          break;
        }
        if (reservation.status === 'reserved') recoveryOpen = true;
        else if (reservation.status === 'not_in_recovery' || reservation.status === 'operator_cleared') recoveryOpen = false;
        else throw new Error('ashby_recovery_reserve_refused');
      }
      const outcome = await deps.receipts.record({
        webhookActionId: dedupId,
        action: CANDIDATE_STAGE_CHANGE_ACTION,
        metadata: { source: 'reconcile' },
        enqueue: buildSignalEnqueueSpec({
          webhookActionId: dedupId,
          action: CANDIDATE_STAGE_CHANGE_ACTION,
          externalApplicationId: verdict.applicationId,
          source: 'reconcile',
        }),
      });
      if (outcome.status === 'inserted') recovered += 1; else duplicates += 1;
      if (outcome.enqueued) { enqueued += 1; sweepEnqueued += 1; }
      // Durably handled: the receipt (and any re-driven job) is committed.
      // Only now may this row count towards anchoring the page.
      pageHandled += 1;
    }

    // Bank the EARLIEST NEW token, never the last (H-6). If the provider ever
    // issues a fresh token per page, the earliest one anchors "changes since"
    // at the sweep's start, so a change that landed on an already-scanned page
    // is re-delivered rather than permanently hidden.
    //
    // "New" is the token rule. Ashby's pagination guide: during an incremental
    // sync, "as long as `moreDataAvailable` is `true`, the `syncToken` returned
    // by the API will be the same as the `syncToken` passed in the request";
    // only the final page carries the new one. Banking the first token SEEN
    // (`first_seen`, the old rule) therefore banked the echo of the token this
    // run sent, and every multi-page incremental sweep re-installed the old
    // token: the window never shrank again (production, 2026-12-15: 30 pages a
    // pass, two minutes apart, the same token). Under `final` an echo is never
    // banked, so an incremental sweep installs the final page's token; a full
    // sweep sends no token, so for it nothing changes. H-6 holds: a token that
    // differs from the one sent is still banked first-wins, on any page.
    if (typeof page.syncToken === 'string' && page.syncToken && sweepToken === null
        && (tokenRule === 'first_seen' || page.syncToken !== sentSyncToken)) {
      sweepToken = page.syncToken;
    }
    if (page.syncToken !== undefined) syncToken = page.syncToken;

    // A page counts as fully handled only when the item loop ran to
    // completion. Any mid-page stop leaves it UNANCHORED, so the next run
    // replays it whole — dedup-safe, and the only ordering in which no
    // application can be skipped.
    const pageComplete = !unclassifiedAbort && !enqueueCapHit && !itemCapHit
      && !historyUnavailableStop && !rowDeferred && !recoveryCapHit;
    if (pageComplete) {
      handledPages += 1;
      handledItems += pageHandled;
    }

    if (recoveryCapHit) {
      // The page stops mid-way and is not anchored; the halt drops the anchor.
      stop = 'halted';
      counter('ashby_reconcile_recovery_cap', 1);
      await haltStream(HALT_RECOVERY_BUDGET);
      break;
    }
    if (historyUnavailableStop || rowDeferred) { stop = 'history_unavailable'; break; }
    if (unclassifiedAbort || enqueueCapHit) break;
    if (itemCapHit) { stop = 'item_cap'; break; }
    if (!page.moreDataAvailable || !page.nextCursor) { stop = 'drained'; break; }
    // A cursor loop that spans RUNS is invisible to `seenCursors`, which is
    // per-run: a resumed anchor that hands itself straight back would be
    // re-anchored forever, and `no_progress_runs` would never climb because
    // each run "made progress". Detect it and drop the anchor.
    if (resumeFrom !== null && page.nextCursor === resumeFrom && pages === 1) {
      stop = 'cursor_invalid';
      sweepAbandoned = true;
      break;
    }
    if (seenCursors.has(page.nextCursor)) {
      // Provider cursor loop within this run — abort without advancing.
      throw new Error('ashby_reconcile_cursor_loop');
    }

    // ── The page anchor (0034) ───────────────────────────────────────────
    // Everything on this page is durably handled and there is more to come:
    // persist where to resume. The store compare-and-sets the epoch and the
    // lease owner, so a forced resync raised mid-run — or a lost lease —
    // refuses the write and this run stops here having advanced nothing.
    if (canAnchor && deps.checkpoints.saveResyncCursor) {
      const saved = await deps.checkpoints.saveResyncCursor({
        checkpointKey,
        cursor: page.nextCursor,
        owner,
        pagesDone: basePagesDone + handledPages,
        itemsDone: baseItemsDone + handledItems,
        resyncEpoch,
        mode: decided.mode,
        sweepToken,
        // H-8: the sweep's durable-work total travels with the anchor, so the
        // budget survives across runs instead of resetting every pass.
        enqueued: sweepEnqueued,
        // The first anchor of a run that did NOT resume starts a new sweep:
        // it resets the sweep counters and banked token, and counts a restart
        // if an abandoned anchor was still standing.
        first: resumeFrom === null && anchors === 0,
      });
      if (saved.status !== 'ok') {
        anchorConflict = true;
        stop = 'continuation_conflict';
        break;
      }
      anchors += 1;
      progressed = true;
    }

    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  // Schema drift is a stream-level condition, not a per-item one: flag it so
  // the next pass is a full sweep and the reason is visible to an operator.
  // Best-effort — a failure here must not mask the abort itself.
  if (unclassifiedAbort) {
    try {
      await deps.checkpoints.requireFullResync(checkpointKey, UNCLASSIFIED_RESYNC_REASON);
    } catch { /* the abort already prevents advancing; never mask it */ }
  }

  // An abandoned sweep must not leave its anchor standing: the next run would
  // resume the very cursor chain that could not terminate. Forcing a resync
  // nulls the anchor, bumps the epoch, and records a sanitized reason.
  if (sweepAbandoned) {
    try {
      await deps.checkpoints.requireFullResync(
        checkpointKey,
        stop === 'sweep_budget' ? SWEEP_BUDGET_RESYNC_REASON : CURSOR_INVALID_RESYNC_REASON,
      );
    } catch { /* the abort already prevents advancing; never mask it */ }
  }

  // Advance the checkpoint ONLY on a fully drained, successful run. A run that
  // stopped on a page/item cap or the deadline is partial and must NOT advance
  // the cursor past unprocessed work (dedup makes the next full run idempotent).
  let tokenNotAdvanced = false;
  // The token a drained run installs. An empty final-page token is "no new
  // token": it is never installed (the RPC refuses '' and every pass would
  // fail), so an incremental sweep keeps the token it sent, exactly as when the
  // final page carries none.
  const installToken = sweepToken ?? (syncToken || sentSyncToken || null);
  if (stop === 'drained') {
    await deps.checkpoints.advance({
      checkpointKey,
      // Earliest-wins within this run too; the store coalesces with any token
      // banked by an earlier run of the same sweep.
      syncToken: installToken,
      pages,
      items,
      full: decided.mode === 'full',
      resyncEpoch,
      owner,
    });
    advanced = true;
    progressed = true;
    // The frozen-token symptom, under either rule: a drained incremental sweep
    // of more than one page (this run's, or resumed from an earlier run's
    // anchor) installed the very token it sent. One page is exempt: a pass with
    // nothing new may legitimately hand the same token back.
    if (decided.mode === 'incremental' && (pages > 1 || resumeFrom !== null)
        && installToken !== null && installToken === sentSyncToken) {
      tokenNotAdvanced = true;
      counter('ashby_reconcile_token_not_advanced', 1);
    }
    // M045 S1: a sweep DRAINED, so the recovery generation is over. A failure
    // leaves it open (the safe direction) and the next drained pass retries.
    if (recoveryOpen && deps.checkpoints.endRecovery) {
      try {
        const ended = await deps.checkpoints.endRecovery(checkpointKey);
        if (ended.status === 'cleared') counter('ashby_reconcile_recovery_ended', 1);
      } catch { /* stays open: over-limiting is the safe direction */ }
    }
  }

  // Admission counters (review L1). Nothing here would have alarmed on "one
  // run enqueued 2,000 jobs"; these are that signal. Counters and a sanitized
  // stop code only — never an application, job, stage, or tenant id.
  counter('ashby_reconcile_observed', items, { stop });
  counter('ashby_reconcile_admitted', admitted, { stop });
  counter('ashby_reconcile_enqueued', enqueued);
  counter('ashby_reconcile_unclassified', unclassified);
  counter('ashby_reconcile_skipped_mapping', skipped.noEnabledMapping);
  counter('ashby_reconcile_skipped_stage', skipped.stageNotAi);
  counter('ashby_reconcile_skipped_ambiguous', skipped.ambiguousMapping);
  counter('ashby_reconcile_skipped_no_application', skipped.noApplicationId);
  counter('ashby_reconcile_skipped_unclassified', skipped.unclassified ?? 0);
  if (mappingIndexTruncated) counter('ashby_reconcile_mapping_index_truncated', 1);
  if (canAnchor) {
    counter('ashby_reconcile_page_anchors', anchors, { stop });
    if (anchorConflict) counter('ashby_reconcile_continuation_conflict', 1);
    if (sweepAbandoned) counter('ashby_reconcile_sweep_abandoned', 1, { stop });
    counter('ashby_reconcile_sweep_enqueued', sweepEnqueued, { stop });
    if (halted) counter('ashby_reconcile_halted', 1, { reason: haltReasonNow ?? HALT_ENQUEUE_BUDGET });
    if (restartReason !== 'none') {
      counter('ashby_reconcile_sweep_restart', 1, { reason: restartReason });
    }
  }

  const tokenInstalled = advanced && installToken !== null;
  const partialProgress: PartialProgress = {
    resumed: resumeFrom !== null,
    checkpoints: anchors,
    // On a drained run the continuation is over, so the honest totals are the
    // whole sweep's; on any other stop they are what is durably behind us.
    // Outside a continuation there is nothing durable to report, so these stay
    // zero rather than describing work this run alone happened to do.
    pagesDone: canAnchor ? basePagesDone + handledPages : 0,
    itemsDone: canAnchor ? baseItemsDone + handledItems : 0,
    // An anchor outlives this run unless the run drained (which clears it
    // atomically with the token install). A run that never anchored and never
    // resumed leaves nothing behind.
    // The drift abort calls requireFullResync, which NULLS the anchor and
    // starts a new generation — so this run leaves no continuation behind
    // either, exactly like the conflict case.
    // M045 S1: a token recovery forced a resync, which also nulls the anchor.
    continuationPending:
      stop !== 'drained' && (anchors > 0 || resumeFrom !== null)
      && !anchorConflict && !unclassifiedAbort && !sweepAbandoned
      && stop !== 'token_rejected',
    restartReason,
    sweepRestarts,
    sweepEnqueued,
    halted,
    tokenInstalled,
  };

  return {
    mode: decided.mode, pages, items, observed: items, admitted, skipped,
    unclassified, mappingsLoaded, mappingIndexTruncated, recovered, duplicates,
    enqueued, stop, advanced, partialProgress,
    alreadyHandled, tokenRejected, blocked: blockedView, unblocked,
    ...(tokenNotAdvanced ? { tokenNotAdvanced: true } : {}),
  };
  }
}

/**
 * A history read that ran out of time (its own row budget or the client's
 * deadline), as opposed to a provider that answered badly or failed.
 */
function isHistoryTimeout(error: unknown): boolean {
  if (error instanceof Error && error.message === 'ashby_history_deadline') return true;
  const category = (error as { category?: unknown } | null)?.category;
  return category === 'timeout';
}
