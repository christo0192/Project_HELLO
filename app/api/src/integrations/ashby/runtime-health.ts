/**
 * ashby/runtime-health.ts — the truthful liveness surface.
 *
 * Review finding M3: `GET …/mission-control/health` reported CONFIGURATION and
 * called it health. Its own comment named "the operation/queue backlog" as the
 * substitute liveness signal, but the response carried no backlog fields at
 * all; the runbook named `ashby_scheduler_tick` metrics, but the default metric
 * sink is a no-op with no production `setMetricSink` caller, so counters
 * reached only a debug log and gauges were dropped entirely; and
 * `no_progress_runs` — the chosen reconciliation-progress strategy — was
 * exposed by nothing. If the scheduler died, health still said `active: true`.
 *
 * This module fixes that with two independent signals:
 *
 *  1. **A real in-process heartbeat.** `index.ts` registers the live scheduler
 *     handle here; the router reads its actual tick bookkeeping. A loop that
 *     has not ticked within its own expected window is reported `stale`.
 *
 *  2. **Multi-machine-safe DB backlog.** The heartbeat is per-process and this
 *     deployment can run more than one machine (`auto_start_machines`), so a
 *     process that never registered a scheduler is NOT evidence that no
 *     scheduler exists anywhere. The durable signals — queue depth, DLQ depth,
 *     oldest pending age, operations awaiting delivery, and the reconciliation
 *     checkpoint's `no_progress_runs` — are read from the database and are
 *     correct regardless of which machine answers the request.
 *
 * Everything exposed is a boolean, a bounded integer, or a timestamp. No id,
 * URL, hostname, secret, token, or candidate field ever appears.
 */

import { CANDIDATE_QUESTIONS_QUEUE } from '../../lib/candidate-question-jobs.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AshbySchedulerHandle, SchedulerLoopHealth } from './scheduler.js';
import { isLoopStale } from '../../lib/scheduler.js';
import { ASHBY_SIGNAL_QUEUE, ASHBY_IMPORT_QUEUE } from './signal-worker.js';
import { ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE } from './profile-queue.js';
import { DEFAULT_CHECKPOINT_KEY, RECONCILE_STALL_NO_PROGRESS_RUNS, RECONCILE_WINDOW_LARGE_PAGES } from './reconciliation.js';
import { identifierCode } from './errors.js';
import {
  defaultSignatureFreshnessReader,
  type SignatureFreshnessReader,
} from '../../lib/clamav-signatures.js';
import {
  defaultScannerCapabilityReader,
  type ScannerCapabilityReader,
} from '../../lib/malware-scanner.js';
import {
  AV_UPDATER_HEALTH,
  avUpdaterFailing,
  readAvUpdaterStatusFile,
  upstreamEvidenceUsable,
  resolveAvUpdaterStatusFile,
  type AvUpdaterStatus,
} from '../../lib/av-updater.js';

/**
 * How many missed intervals before a loop is called `stale`. Three gives a
 * slow tick and one jittered backoff room to complete before we accuse a live
 * scheduler of being dead.
 */
export const STALE_TICK_MULTIPLIER = 3;

/** Absolute floor for the staleness window, so a fast poll is not flappy. */
export const MIN_STALE_WINDOW_MS = 30_000;

/** The Ashby queues whose depth is a liveness signal. */
export const ASHBY_QUEUE_NAMES: readonly string[] = [
  ASHBY_SIGNAL_QUEUE,
  ASHBY_IMPORT_QUEUE,
  ASHBY_INGESTION_QUEUE,
  // Phone parsing (ADR-0018). It runs on the main Ashby runner; without it
  // here, a profile job that exhausts its attempts would never reach the DLQ
  // depth this surface degrades on.
  ASHBY_PROFILE_QUEUE,
  // Generation runs on its OWN runner, but it is still a queue this worker
  // owns — and turning a feature on by default while its backlog and its
  // dead-letter depth are invisible is how a silently dead feature stays
  // silent. Without this, a generation queue that dead-letters every job
  // reports healthy: the loop is ticking, it just never succeeds.
  CANDIDATE_QUESTIONS_QUEUE,
];

// ── Process-local scheduler registry ─────────────────────────────────────────

let registered: { scheduler: AshbySchedulerHandle; intervals: Record<string, number> } | null = null;

/**
 * Register the live scheduler so the health route can read its real tick
 * bookkeeping. Called by `index.ts` when — and only when — a runtime was
 * actually constructed and started.
 */
export function registerAshbyScheduler(
  scheduler: AshbySchedulerHandle,
  intervals: Record<string, number>,
): void {
  registered = { scheduler, intervals };
}

/** Clear the registry (process shutdown, and test isolation). */
export function clearAshbySchedulerRegistration(): void {
  registered = null;
}

export interface LoopHealthView {
  name: string;
  running: boolean;
  lastTickAt: string | null;
  ticks: number;
  errors: number;
  consecutiveErrors: number;
  /** True when the loop has not ticked within its own expected window. */
  stale: boolean;
}

export interface SchedulerHealthView {
  /** Whether THIS process has a started scheduler. Never a fleet-wide claim. */
  registeredInThisProcess: boolean;
  running: boolean;
  loops: LoopHealthView[];
}

/**
 * Snapshot the in-process scheduler. `registeredInThisProcess: false` means
 * exactly that — this process has no scheduler — and NOT that the fleet has
 * none. The backlog fields below are the fleet-wide signal.
 */
export function snapshotScheduler(nowMs: number = Date.now()): SchedulerHealthView {
  if (!registered) {
    return { registeredInThisProcess: false, running: false, loops: [] };
  }
  const health = registered.scheduler.health();
  return {
    registeredInThisProcess: true,
    running: health.running,
    loops: health.loops.map((loop: SchedulerLoopHealth): LoopHealthView => {
      // `startedAt` is INTERNAL: it feeds the liveness measurement below and is
      // deliberately kept out of the sanitized view, so the health payload
      // stays byte-compatible and OpenAPI needs no change.
      const { startedAt, ...view } = loop;
      const interval = registered!.intervals[loop.name] ?? 0;
      const window = Math.max(MIN_STALE_WINDOW_MS, interval * STALE_TICK_MULTIPLIER);

      // Measure from the last tick, or — when the loop has not ticked yet —
      // from the moment it was ARMED.
      //
      // `start()` staggers the first tick by up to one whole interval so the
      // loops (and multiple machines) do not all fire together on boot. For
      // `reconcile` that is up to ~15 minutes. Anchoring on `lastTickAt` alone
      // made every loop `stale` for the whole of that deliberate delay, which
      // reported `degraded` after every deploy and cold start — training
      // operators to ignore a channel that must stay meaningful.
      //
      // Anchoring on `startedAt` keeps the property that motivated the original
      // rule: a loop that never begins ticking IS still caught, one window
      // after start instead of instantly. The `!Number.isFinite` clause is
      // retained so a running loop with neither anchor is stale rather than
      // silently healthy.
      // The anchor is the MOST RECENT of the two, not a nullish fallback: a
      // loop that ticked before a stop restarts holding an old `lastTickAt`,
      // and falling back only when that is null would keep anchoring on it.
      // A stopped loop is not "stale" — it is stopped.
      const stale = isLoopStale(loop, { running: health.running, nowMs, windowMs: window });
      return { ...view, stale };
    }),
  };
}

// ── Process-local reconciliation-pass registry ───────────────────────────────
//
// Review finding M-1: the admission counters emitted by `runReconciliation` go
// to `lib/metrics.ts`, whose sink is a NO-OP in this deployment (there is no
// production `setMetricSink` caller). That made the runbook's re-activation
// gate — "confirm admitted = 0 and enqueued = 0 while every mapping is paused"
// — impossible to actually execute: the numbers existed only inside the worker
// process. Publishing the last pass here gives the Mission Control health route
// a real, sanitized consumer, so the gate can be checked over HTTP.
//
// Counts and a sanitized stop/mode code ONLY. No application, job, stage,
// candidate, mapping, or tenant identifier ever enters this structure — it is
// the same discipline as the rest of the health surface.

/** Per-reason skip counts for the last reconciliation pass. */
export interface ReconcileSkipView {
  noApplicationId: number;
  noEnabledMapping: number;
  stageNotAi: number;
  ambiguousMapping: number;
  preActivation?: number;
  /**
   * The activation fence could not answer. A non-zero count means intake is
   * DEGRADED — applications are being refused because the provider could not
   * be asked, not because they failed the age check. It is published because
   * the only other signal is `counter()`, whose sink is a no-op here: a
   * number nobody can read is not observability.
   */
  historyUnavailable?: number;
  /** An enabled mapping carries no usable activation instant (config fault). */
  activationUnknown?: number;
}

/**
 * The last completed reconciliation pass, as exposed on the health surface.
 * `observed === admitted + sum(skipped)` on any pass that reached a normal
 * stop; on an aborted pass (`enqueue_cap` / `unclassified_cap`) the row that
 * tripped the bound is observed but neither admitted nor skipped.
 */
export interface ReconcilePassView {
  stop: string;
  mode: string;
  observed: number;
  admitted: number;
  skipped: ReconcileSkipView;
  unclassified: number;
  enabledMappings: number;
  mappingIndexTruncated: boolean;
  recovered: number;
  duplicates: number;
  enqueued: number;
  advanced: boolean;
  /**
   * Page-anchored full-resync continuation (0034). Booleans and bounded
   * counts ONLY — the opaque page cursor never reaches this surface, exactly
   * like the sync token it sits beside.
   */
  resumed: boolean;
  continuationPending: boolean;
  pageAnchors: number;
  resyncPagesDone: number;
  resyncItemsDone: number;
  /** Why the run started at page 1 instead of resuming. Sanitized code. */
  restartReason: string;
  /** Times a sweep was abandoned and restarted. Climbing ⇒ resume not holding. */
  sweepRestarts: number;
  /**
   * Signal jobs the CURRENT sweep has created across ALL of its runs. This —
   * not `enqueued`, which is per-run — is the figure that bounds blast radius,
   * because the per-run breaker is page-aligned and a pass fires every few
   * seconds while a sweep is in flight. Climbing while `resyncPagesDone` is
   * flat is the signature of an admission bug.
   */
  sweepEnqueued: number;
  /**
   * Reconciliation has HALTED itself on this stream (per-sweep enqueue or
   * restart budget exhausted) and makes no provider call until an operator
   * clears it with a forced resync. Webhook delivery is unaffected.
   */
  halted: boolean;
  /**
   * Whether a drained run actually installed a sync token. A sweep can drain
   * with none (the provider returned no token in 1,200 probed pages), which
   * means the next pass is another full sweep — invisible from `advanced`.
   */
  tokenInstalled: boolean;
  /** ISO time this pass was published. Never a provider timestamp. */
  observedAt: string;
}

let lastPass: ReconcilePassView | null = null;

/** Bound an untrusted number into a safe non-negative integer for the surface. */
function safeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

/** Bound a sanitized code to a short identifier; anything else becomes 'unknown'. */
function safeCode(value: unknown): string {
  return typeof value === 'string' && /^[a-z_]{1,32}$/.test(value) ? value : 'unknown';
}

/**
 * Publish the last completed reconciliation pass. Called by the reconcile loop
 * on every non-`locked` pass. Defensive by construction: every field is
 * re-derived through the bounded helpers above, so nothing unexpected can reach
 * the health surface even if the caller changes.
 */
export function publishReconcilePass(
  pass: {
    stop: string;
    mode: string;
    observed: number;
    admitted: number;
    skipped: ReconcileSkipView;
    unclassified: number;
    enabledMappings: number;
    mappingIndexTruncated: boolean;
    recovered: number;
    duplicates: number;
    enqueued: number;
    advanced: boolean;
    partialProgress?: {
      resumed: boolean;
      checkpoints: number;
      pagesDone: number;
      itemsDone: number;
      continuationPending: boolean;
      restartReason?: string;
      sweepRestarts?: number;
      sweepEnqueued?: number;
      halted?: boolean;
      tokenInstalled?: boolean;
    };
  },
  nowIso: string = new Date().toISOString(),
): void {
  lastPass = {
    stop: safeCode(pass.stop),
    mode: safeCode(pass.mode),
    observed: safeCount(pass.observed),
    admitted: safeCount(pass.admitted),
    skipped: {
      noApplicationId: safeCount(pass.skipped?.noApplicationId),
      noEnabledMapping: safeCount(pass.skipped?.noEnabledMapping),
      stageNotAi: safeCount(pass.skipped?.stageNotAi),
      ambiguousMapping: safeCount(pass.skipped?.ambiguousMapping),
      preActivation: safeCount(pass.skipped?.preActivation),
      historyUnavailable: safeCount(pass.skipped?.historyUnavailable),
      activationUnknown: safeCount(pass.skipped?.activationUnknown),
    },
    unclassified: safeCount(pass.unclassified),
    enabledMappings: safeCount(pass.enabledMappings),
    mappingIndexTruncated: pass.mappingIndexTruncated === true,
    recovered: safeCount(pass.recovered),
    duplicates: safeCount(pass.duplicates),
    enqueued: safeCount(pass.enqueued),
    advanced: pass.advanced === true,
    resumed: pass.partialProgress?.resumed === true,
    continuationPending: pass.partialProgress?.continuationPending === true,
    pageAnchors: safeCount(pass.partialProgress?.checkpoints),
    resyncPagesDone: safeCount(pass.partialProgress?.pagesDone),
    resyncItemsDone: safeCount(pass.partialProgress?.itemsDone),
    restartReason: safeCode(pass.partialProgress?.restartReason ?? 'none'),
    sweepRestarts: safeCount(pass.partialProgress?.sweepRestarts),
    sweepEnqueued: safeCount(pass.partialProgress?.sweepEnqueued),
    halted: pass.partialProgress?.halted === true,
    tokenInstalled: pass.partialProgress?.tokenInstalled === true,
    observedAt: nowIso,
  };
}

/**
 * The last pass observed BY THIS PROCESS, or null when this process has not run
 * one. Like `snapshotScheduler`, null is a statement about this process only —
 * never a fleet-wide claim, and never a claim that no reconciliation happened.
 */
export function snapshotReconcilePass(): ReconcilePassView | null {
  return lastPass;
}

/** Clear the registry (process shutdown, and test isolation). */
export function clearReconcilePassRegistration(): void {
  lastPass = null;
}

// ── Durable backlog (multi-machine safe) ─────────────────────────────────────

export interface BacklogView {
  /** Live (pending/active/delayed) Ashby jobs across all Ashby queues. */
  queuePending: number;
  /** Ashby jobs in the dead-letter queue. */
  dlqDepth: number;
  /** Age in seconds of the oldest live Ashby job, or null when the queue is empty. */
  oldestPendingAgeSec: number | null;
  /** Operations still runnable. */
  operationsPending: number;
  /** Operations failed and awaiting an admin decision. */
  operationsFailed: number;
  /** Manual invites minted but not yet handed to a recruiter. */
  operationsAwaitingDelivery: number;
  /** Applications parked awaiting manual result publication. */
  writebackPending: number;
  /**
   * Invite deliveries currently held back by an unmet prerequisite (mapping
   * paused, or a resume-backed link whose ingestion is not `ready`). This is
   * CORRECT behaviour — waiting, not broken — but it was previously
   * indistinguishable from `operationsPending`, so an operator had no way to
   * tell "the pipeline is idle" from "every invite is blocked".
   */
  operationsBlockedPrerequisite: number;
  /**
   * The SUBSET of `operationsBlockedPrerequisite` that cannot clear without a
   * human: a resume-backed link whose ingestion ended `failed_review`. The 0029
   * trigger lets that state go only to `queued` or `cancelled` and nothing in
   * the runtime does either, so the invite waits forever.
   *
   * This exists because the ordering repair traded a wrong-but-loud signal for
   * a right-but-quiet one: before it, such a link surfaced (incorrectly) as
   * `operationsFailed` within ~25 seconds. Being recoverable instead of
   * budget-burnt is the improvement; being SILENT would not be. Not subtracted
   * from the total above — a consumer wanting "transiently waiting" takes the
   * difference.
   */
  operationsBlockedFailedIngestion: number;
  /**
   * Invite deliveries already driven to `failed` on a prerequisite-deferral
   * code. Non-zero means `reopen_ashby_invite_delivery` is needed; after the
   * 0035 fix nothing new can enter this count.
   */
  operationsFailedPrerequisite: number;
  /**
   * Resume ingestions stranded in `queued` past the stuck window on a
   * resume-backed, non-terminal link — i.e. work that was enqueued and never
   * started. This signal did not exist before: a stranded ingestion was
   * invisible to /health by construction and discoverable only by direct
   * database inspection.
   */
  ingestionStuckQueued: number;
  /** Resume ingestions stranded in `fetching` past the stuck window. */
  ingestionStuckFetching: number;
  /**
   * Resume ingestions stranded in `scanning`, `extracting` or `structuring`
   * past the stuck window (0097).
   *
   * These three are the states a DEAD PROCESS leaves behind, and before 0097
   * they were the only ones with no counter — so the surface watched the two
   * states that self-heal (`queued`, `fetching`) and was blind to the three
   * that deadlock. Two résumés sat stuck in `scanning` on 2026-09-16 with
   * /health reporting an ordinary backlog and nobody paged.
   *
   * Counted separately rather than folded into one number: `scanning` is a
   * dead antivirus pass, `extracting` a dead parse, `structuring` a dead model
   * structurer, and which one is climbing says which stage is dying.
   */
  ingestionStuckScanning: number;
  ingestionStuckExtracting: number;
  ingestionStuckStructuring: number;
  /**
   * Resume ingestions rested in `failed_review` on a PARSE-class reason, on a
   * non-terminal link.
   *
   * Counted apart from every other failure class because it is the one with an
   * audited operator recovery (`recover_ashby_ingestion_parse`) and because
   * making a document visible as a candidate shell without making its blockage
   * visible to operations would trade one silence for another: the recruiter
   * would see a candidate that never progresses and nobody would be paged.
   *
   * A parse-class rest is not automatically wrong — a genuinely unparseable
   * document belongs here — so this counter is reported and NOT wired into the
   * degradation verdict. It answers "how many applications are waiting on a
   * human?", which is a queue an operator works, not an alarm.
   */
  ingestionFailedParse: number;
  /**
   * Ashby jobs currently DEFERRED on scanner readiness (0037): claimed, found
   * the malware scanner unable to screen, and returned to the queue with their
   * attempt refunded. This is correct behaviour and costs no failure budget —
   * but without a count it is indistinguishable from an idle queue, which is
   * exactly the reading an operator would take during a signature outage.
   */
  scannerDeferredJobs: number;
  /**
   * Age in seconds of the LONGEST-waiting scanner deferral, measured from the
   * start of its uninterrupted wait (not its most recent poll), or null when
   * nothing is waiting. Minutes are a cold boot; an hour is an updater that
   * never came back.
   */
  scannerDeferredOldestAgeSec: number | null;
  /** Consecutive reconciliation runs that did not advance the cursor. */
  reconcileNoProgressRuns: number;
  /** Last fully-drained reconciliation, or null. */
  reconcileLastSuccessAt: string | null;
  /**
   * Seconds since `reconcileLastSuccessAt` at the time of the read, or null when
   * there is none. Under probe_first an idle pass writes nothing and the leased
   * token refresh runs every 6 hours, so more than 7 hours means a dead loop
   * (`reconciliation_stale`).
   */
  reconcileLastSuccessAgeSec?: number | null;
  /** Pages the last drained run paged (`pages_last_run`). */
  reconcilePagesLastRun?: number;
  /**
   * Last drained FULL sweep, or null. The last run was incremental when this is
   * null or earlier than `reconcileLastSuccessAt` (a full sweep writes both).
   */
  reconcileLastFullSyncAt?: string | null;
  /**
   * M045 S1: the sanitized Ashby code the reconcile is BLOCKED on, or null.
   * No Ashby call is made before `reconcileNextRetryAt`.
   */
  reconcileBlockedCode?: string | null;
  reconcileBlockedSince?: string | null;
  reconcileNextRetryAt?: string | null;
  /** M045 S1: start of the current stall episode (blocked, halted, not advancing), or null. */
  reconcileStalledSince?: string | null;
  /** M045 S1: `blocked`, `halted` or `not_advancing`, or null. */
  reconcileStalledReason?: string | null;
  /**
   * M045 S1: the stream is HALTED (read straight from `sweep_halted_at`, not
   * from the episode, so it shows in every mode and after any order of events).
   * Reconciliation makes no Ashby call until an operator forces a resync.
   */
  reconcileHaltedAt?: string | null;
  /** M045 S1: why it halted (`recovery_enqueue_budget`, `sweep_enqueue_budget`, ...), an identifier. */
  reconcileHaltReason?: string | null;
  /** M045 S1: an open recovery generation and the units it has used of the hard cap. */
  reconcileRecoveryStartedAt?: string | null;
  reconcileRecoveryEnqueued?: number;
  /**
   * M045 S1: the reconcile has been stalled, blocked or halted for longer than
   * {@link RECONCILE_SYNC_DEGRADED_AFTER_SEC} (the earliest of the three
   * instants counts). The one boolean an admin banner needs; it reads durable
   * state, so it is true on every machine.
   */
  reconcileSyncDegraded?: boolean;
}

/** M045 S1: how long a reconcile stall lasts before `reconcileSyncDegraded` (15 minutes). */
export const RECONCILE_SYNC_DEGRADED_AFTER_SEC = 900;

const EMPTY_BACKLOG: BacklogView = {
  queuePending: 0, dlqDepth: 0, oldestPendingAgeSec: null,
  operationsPending: 0, operationsFailed: 0, operationsAwaitingDelivery: 0,
  operationsBlockedPrerequisite: 0, operationsBlockedFailedIngestion: 0,
  operationsFailedPrerequisite: 0,
  ingestionStuckQueued: 0, ingestionStuckFetching: 0,
  ingestionStuckScanning: 0, ingestionStuckExtracting: 0, ingestionStuckStructuring: 0,
  ingestionFailedParse: 0,
  scannerDeferredJobs: 0, scannerDeferredOldestAgeSec: null,
  writebackPending: 0, reconcileNoProgressRuns: 0, reconcileLastSuccessAt: null,
  reconcileBlockedCode: null, reconcileBlockedSince: null, reconcileNextRetryAt: null,
  reconcileStalledSince: null, reconcileStalledReason: null,
  reconcileHaltedAt: null, reconcileHaltReason: null,
  reconcileRecoveryStartedAt: null, reconcileRecoveryEnqueued: 0, reconcileSyncDegraded: false,
  reconcileLastSuccessAgeSec: null, reconcilePagesLastRun: 0, reconcileLastFullSyncAt: null,
};

/**
 * A stored reconcile code as the health surface shows it: the one identifier
 * rule (`errors.ts`), else `unrecognized_code`; null when absent.
 */
function reconcileCode(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return identifierCode(value);
}

/** A stored instant as the health surface shows it: a parseable string or null. */
function reconcileInstant(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * M045 S1: whether a reconcile stall has lasted longer than
 * {@link RECONCILE_SYNC_DEGRADED_AFTER_SEC}. Pure; the clock is a parameter.
 */
export function isReconcileSyncDegraded(
  since: string | null | undefined | ReadonlyArray<string | null | undefined>,
  nowMs: number,
): boolean {
  const all = Array.isArray(since) ? since : [since];
  const instants = all
    .map((s) => (typeof s === 'string' ? Date.parse(s) : NaN))
    .filter((t) => Number.isFinite(t));
  if (instants.length === 0) return false;
  return nowMs - Math.min(...instants) > RECONCILE_SYNC_DEGRADED_AFTER_SEC * 1000;
}

/**
 * Minimal shape of the PostgREST count query we build. Declared explicitly so
 * the helpers below read as ordinary code instead of a wall of casts.
 */
interface CountQuery {
  eq(column: string, value: string): CountQuery;
  in(column: string, values: readonly string[]): CountQuery;
  like(column: string, pattern: string): CountQuery;
  then<T>(onOk: (r: { count: number | null; error: unknown }) => T): Promise<T>;
}

/** Count rows matching a filter without transferring any of them. */
async function countRows(
  client: SupabaseClient,
  table: string,
  filter: (q: CountQuery) => CountQuery,
): Promise<number> {
  const base = client.from(table).select('*', { count: 'exact', head: true }) as unknown as CountQuery;
  const { count, error } = await filter(base).then((r) => r);
  if (error) throw new Error('ashby_health_count_error');
  return typeof count === 'number' ? count : 0;
}

/** What the health answer says about the Ashby sync: the `reconcile*` part of {@link BacklogView}. */
export type ReconcileView = Pick<BacklogView, Extract<keyof BacklogView, `reconcile${string}`>>;

/** The Ashby sync's state, from its one checkpoint row. A failed read throws: never a healthy zero. */
export async function readReconcileView(client: SupabaseClient, nowMs: number = Date.now()): Promise<ReconcileView> {
  const { data: checkpoint, error } = await client
    .from('ashby_sync_checkpoints')
    .select('no_progress_runs, last_success_at, blocked_code, blocked_since, next_retry_at, stalled_since, stalled_reason, sweep_halted_at, sweep_halt_reason, recovery_started_at, recovery_enqueued, pages_last_run, last_full_sync_at')
    .eq('provider', 'ashby')
    .eq('checkpoint_key', DEFAULT_CHECKPOINT_KEY)
    .maybeSingle();
  if (error) throw new Error('ashby_health_count_error');
  const cp = checkpoint as {
    no_progress_runs?: number; last_success_at?: string | null;
    blocked_code?: string | null; blocked_since?: string | null; next_retry_at?: string | null;
    stalled_since?: string | null; stalled_reason?: string | null;
    sweep_halted_at?: string | null; sweep_halt_reason?: string | null;
    recovery_started_at?: string | null; recovery_enqueued?: number | null;
    pages_last_run?: number | null; last_full_sync_at?: string | null;
  } | null;
  const stalledSince = reconcileInstant(cp?.stalled_since);
  const haltedAt = reconcileInstant(cp?.sweep_halted_at);
  const blockedSince = reconcileInstant(cp?.blocked_since);
  const lastSuccessMs = typeof cp?.last_success_at === 'string' ? Date.parse(cp.last_success_at) : NaN;

  return {
    reconcileNoProgressRuns: typeof cp?.no_progress_runs === 'number' ? cp.no_progress_runs : 0,
    reconcileLastSuccessAt: cp?.last_success_at ?? null,
    reconcileLastSuccessAgeSec: Number.isFinite(lastSuccessMs)
      ? Math.max(0, Math.floor((nowMs - lastSuccessMs) / 1000))
      : null,
    reconcilePagesLastRun: typeof cp?.pages_last_run === 'number' && cp.pages_last_run >= 0
      ? Math.floor(cp.pages_last_run) : 0,
    reconcileLastFullSyncAt: reconcileInstant(cp?.last_full_sync_at),
    // M045 S1. Codes and instants only: never the token, a cursor or an id.
    reconcileBlockedCode: reconcileCode(cp?.blocked_code),
    reconcileBlockedSince: blockedSince,
    reconcileNextRetryAt: reconcileInstant(cp?.next_retry_at),
    reconcileStalledSince: stalledSince,
    reconcileStalledReason: reconcileCode(cp?.stalled_reason),
    reconcileHaltedAt: haltedAt,
    reconcileHaltReason: haltedAt ? (reconcileCode(cp?.sweep_halt_reason) ?? 'halted') : null,
    reconcileRecoveryStartedAt: reconcileInstant(cp?.recovery_started_at),
    reconcileRecoveryEnqueued: typeof cp?.recovery_enqueued === 'number' && cp.recovery_enqueued >= 0
      ? Math.floor(cp.recovery_enqueued) : 0,
    reconcileSyncDegraded: isReconcileSyncDegraded([stalledSince, haltedAt, blockedSince], nowMs),
  };
}

/**
 * Read the durable backlog. Correct on any machine, including one that never
 * started a scheduler.
 */
export async function readBacklog(
  client: SupabaseClient,
  nowMs: number = Date.now(),
): Promise<BacklogView> {
  const names = [...ASHBY_QUEUE_NAMES];
  const operationsInState = (state: string) =>
    countRows(client, 'ashby_operations', (q) => q.eq('state', state));

  const [
    queuePending, dlqDepth, scannerDeferredJobs,
    operationsPending, operationsFailed, operationsAwaitingDelivery,
    writebackPending,
    { data: oldest, error: oldestErr },
    { data: oldestDeferred, error: deferErr },
    reconcile,
    { data: prereq, error: prereqErr },
  ] = await Promise.all([
    countRows(client, 'job_queue', (q) => q.in('name', names)),
    countRows(client, 'job_dlq', (q) => q.in('name', names)),
    // Deferred-on-scanner jobs. `defer_reason` is a sanitized code written
    // only by `defer_job`, and every non-deferral outcome clears it, so a
    // delayed row carrying a `scanner*` reason is waiting on the scanner and
    // nothing else.
    countRows(client, 'job_queue', (q) =>
      q.in('name', names).eq('status', 'delayed').like('defer_reason', 'scanner%')),
    operationsInState('pending'),
    operationsInState('failed'),
    operationsInState('awaiting_manual_delivery'),
    countRows(client, 'ashby_application_links', (q) => q.eq('lifecycle', 'writeback_pending')),
    // Oldest live job — one row, scheduled_at only.
    client
      .from('job_queue')
      .select('scheduled_at')
      .in('name', names)
      .in('status', ['pending', 'active', 'delayed'])
      .order('scheduled_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
    // Longest-waiting scanner deferral — one row, `deferred_at` only, and no
    // identifier of any kind leaves the database.
    client
      .from('job_queue')
      .select('deferred_at')
      .in('name', names)
      .eq('status', 'delayed')
      .like('defer_reason', 'scanner%')
      .order('deferred_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
    readReconcileView(client, nowMs),
    // Prerequisite/stuck counters come from ONE service-role RPC: the predicates
    // need joins across operations, links, mappings and ingestions, which a
    // PostgREST count cannot express. Counters only — the RPC returns no
    // application, job, candidate or tenant identifier.
    client.rpc('ashby_prerequisite_backlog', {
      p_stuck_after_seconds: DEGRADE_THRESHOLDS.ingestionStuckAgeSec,
    }),
  ]);

  if (oldestErr) throw new Error('ashby_health_count_error');
  const oldestAt = (oldest as { scheduled_at?: string } | null)?.scheduled_at;
  const oldestPendingAgeSec = oldestAt
    ? Math.max(0, Math.round((nowMs - Date.parse(oldestAt)) / 1000))
    : null;

  if (deferErr) throw new Error('ashby_health_count_error');
  const deferredAt = (oldestDeferred as { deferred_at?: string | null } | null)?.deferred_at;
  const scannerDeferredOldestAgeSec = deferredAt
    ? Math.max(0, Math.round((nowMs - Date.parse(deferredAt)) / 1000))
    : null;

  if (prereqErr) throw new Error('ashby_health_count_error');
  const pq = (prereq ?? {}) as Record<string, unknown>;
  const counter = (key: string): number => {
    const v = pq[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };

  return {
    queuePending, dlqDepth, oldestPendingAgeSec,
    operationsPending, operationsFailed, operationsAwaitingDelivery, writebackPending,
    operationsBlockedPrerequisite: counter('pending_blocked'),
    operationsBlockedFailedIngestion: counter('pending_blocked_failed_ingestion'),
    operationsFailedPrerequisite: counter('failed_prerequisite'),
    ingestionStuckQueued: counter('ingestion_stuck_queued'),
    ingestionStuckFetching: counter('ingestion_stuck_fetching'),
    ingestionStuckScanning: counter('ingestion_stuck_scanning'),
    ingestionStuckExtracting: counter('ingestion_stuck_extracting'),
    ingestionStuckStructuring: counter('ingestion_stuck_structuring'),
    ingestionFailedParse: counter('ingestion_failed_parse'),
    scannerDeferredJobs, scannerDeferredOldestAgeSec,
    ...reconcile,
  };
}

// ── Malware scanner readiness ────────────────────────────────────────────────

/**
 * Sanitized view of the resume malware scanner.
 *
 * Stage 5 of the activation runbook turns on resume ingestion, and that stage
 * is only safe if the scanner is genuinely able to screen — which, for ClamAV,
 * means a signature database that exists and is current. `clamscan` exits 0 on
 * a clean file regardless of database age, so "the binary is installed" was
 * never evidence of readiness; this reports the thing that actually is.
 *
 * DISCLOSURE BOUNDARY: an enum, two booleans, two bounded integers and a stable
 * reason code. No path, no ClamAV or signature version, no mirror, no hostname,
 * no filename, nothing candidate-derived.
 */
export interface ScannerHealthView {
  /** Which scanner the configuration selects. */
  mode: 'clamav' | 'test' | 'fail-closed';
  /** True only with fresh signatures and production evidence, at most 3 hours old, that this scanner works. */
  ready: boolean;
  /** Age of the signature database in seconds; null when it could not be read. */
  signatureAgeSec: number | null;
  /** Age ceiling this verdict was measured against, in seconds. */
  maxAgeSec: number | null;
  /** Stable reason code when not ready; null when ready. */
  reason: string | null;
  /**
   * Present only when the database is past the normal ceiling and accepted
   * because it is at or above the version the publisher advertises. `maxAgeSec`
   * is then the hard limit that verdict was measured against.
   */
  upstreamConfirmed?: true;
  /**
   * 0114 (C10c). The signature updater's state, as the container supervisor
   * last published it (`AV_UPDATER_STATUS_FILE`). PRESENT only when a status
   * document was read and validated — absent on a machine with no supervisor
   * (local dev) or before the first attempt settles, never a fabricated zero.
   */
  updater?: ScannerUpdaterView;
  /**
   * 0114 (C10c). WARNING-ONLY reason codes: `scanner_updater_failing`,
   * `scanner_signatures_aging`, `scanner_upstream_late` and
   * `scanner_upstream_unverified`. They never degrade the verdict (the scanner
   * is already fail-closed on its own freshness rules); they exist to warn hours
   * BEFORE ingestion stops, that the publisher itself is late, or that a late
   * release WOULD stop ingestion because the upstream evidence is missing.
   * Present only when non-empty.
   */
  warnings?: string[];
}

/** The publishable part of the updater status. Counts, instants, an exit status. */
export interface ScannerUpdaterView {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastExitCode: number | null;
  lastReason: string | null;
}

/** The warning-only scanner reasons (0114, C10c). */
export const SCANNER_WARNING_REASONS = [
  'scanner_updater_failing',
  'scanner_signatures_aging',
  'scanner_upstream_late',
  'scanner_upstream_unverified',
] as const;
export type ScannerWarningReason = (typeof SCANNER_WARNING_REASONS)[number];

/** Reads the supervisor's updater status; null when there is none. */
export type ScannerUpdaterStatusReader = () => Promise<AvUpdaterStatus | null>;

/**
 * Whether the status document holds no usable upstream evidence. Same rule as the
 * gate for the evidence itself. It does not repeat the gate's file ownership check,
 * which logs `upstream_evidence_refused` when it refuses.
 */
function upstreamUnverified(status: AvUpdaterStatus, nowMs: number): boolean {
  return !status.upstream || !upstreamEvidenceUsable(status.upstream, nowMs);
}

/**
 * Attach the updater block and the warning-only reasons to a ClamAV view.
 * Pure: the clock is a parameter. Never removes or changes an existing field.
 */
export function withScannerUpdaterHealth(
  view: ScannerHealthView,
  status: AvUpdaterStatus | null,
  nowMs: number,
): ScannerHealthView {
  const warnings: ScannerWarningReason[] = [];
  if (status !== null && avUpdaterFailing(status, nowMs)) warnings.push('scanner_updater_failing');
  if (view.signatureAgeSec !== null && view.signatureAgeSec >= AV_UPDATER_HEALTH.agingSignatureSec) {
    warnings.push('scanner_signatures_aging');
  }
  if (view.upstreamConfirmed) warnings.push('scanner_upstream_late');
  // Without this the evidence could be dead for weeks with a green dashboard, and
  // the first anyone would learn of it is the next late release stopping ingestion.
  if (status !== null && upstreamUnverified(status, nowMs)) warnings.push('scanner_upstream_unverified');
  const out: ScannerHealthView = { ...view };
  if (status !== null) {
    out.updater = {
      consecutiveFailures: status.consecutive_failures,
      lastSuccessAt: status.last_success_at,
      lastAttemptAt: status.last_attempt_at,
      lastExitCode: status.last_exit_code,
      lastReason: status.last_reason,
    };
  }
  if (warnings.length > 0) out.warnings = warnings;
  return out;
}

/** Resolve the configured scanner mode without constructing a scanner. */
export function scannerMode(source: NodeJS.ProcessEnv): ScannerHealthView['mode'] {
  const setting = source.RESUME_SCANNER ?? '';
  if (setting === 'clamav') return 'clamav';
  // Mirrors `resolveScanner`: outside production an unset/`test` setting means
  // the built-in test scanner; everything else is the fail-closed stub.
  const isProduction = (source.NODE_ENV ?? 'development') === 'production';
  if (!isProduction && (setting === 'test' || setting === '')) return 'test';
  return 'fail-closed';
}

/**
 * Read scanner readiness. Never throws.
 *
 * Only ClamAV can ever be `ready: true`. The built-in test scanner accepts
 * everything that is not EICAR and is explicitly not production anti-malware
 * evidence, so reporting it as ready would be exactly the untruth this surface
 * exists to prevent.
 */
export async function readScannerHealth(
  source: NodeJS.ProcessEnv = process.env,
  freshness: SignatureFreshnessReader = defaultSignatureFreshnessReader(),
  capability: ScannerCapabilityReader = defaultScannerCapabilityReader,
  updaterStatus: ScannerUpdaterStatusReader =
    () => readAvUpdaterStatusFile(resolveAvUpdaterStatusFile(source)),
  now: () => number = Date.now,
): Promise<ScannerHealthView> {
  const view = await readScannerReadiness(source, freshness, capability);
  if (view.mode !== 'clamav') return view;
  // 0114 (C10c). Never throws: an unreadable status file is "no updater
  // block", and the readiness verdict above is untouched either way.
  let status: AvUpdaterStatus | null = null;
  try { status = await updaterStatus(); } catch { status = null; }
  return withScannerUpdaterHealth(view, status, now());
}

/** The pre-0114 readiness read, unchanged. */
async function readScannerReadiness(
  source: NodeJS.ProcessEnv,
  freshness: SignatureFreshnessReader,
  capability: ScannerCapabilityReader,
): Promise<ScannerHealthView> {
  const mode = scannerMode(source);
  if (mode !== 'clamav') {
    return {
      mode,
      ready: false,
      signatureAgeSec: null,
      maxAgeSec: null,
      reason: mode === 'test' ? 'test_scanner' : 'scanner_not_configured',
    };
  }
  try {
    const state = await freshness();
    if (!state.fresh) {
      return {
        mode,
        ready: false,
        signatureAgeSec: state.ageSec,
        maxAgeSec: state.maxAgeSec,
        reason: state.reason,
      };
    }
    const proof = await capability();
    return {
      mode,
      ready: proof.ready,
      signatureAgeSec: state.ageSec,
      maxAgeSec: state.maxAgeSec,
      reason: proof.ready ? null : proof.reason ?? 'capability_unverified',
      ...(state.upstreamConfirmed ? { upstreamConfirmed: true as const } : {}),
    };
  } catch {
    return {
      mode,
      ready: false,
      signatureAgeSec: null,
      maxAgeSec: null,
      reason: 'signatures_unreadable',
    };
  }
}

// ── Degradation verdict ──────────────────────────────────────────────────────

/** Thresholds beyond which the integration is reported degraded. */
export const DEGRADE_THRESHOLDS = {
  /** Oldest live job older than this means work is not being drained. */
  oldestPendingAgeSec: 900,
  /** Any dead-lettered Ashby job needs a human. */
  dlqDepth: 1,
  /** Consecutive non-advancing reconciliation runs (the reconcile's own stall threshold). */
  reconcileNoProgressRuns: RECONCILE_STALL_NO_PROGRESS_RUNS,
  /**
   * Pages the last drained INCREMENTAL run may page before the window is large
   * (`reconciliation_window_large`). A healthy incremental pass pages 1 to 3;
   * a frozen sync token makes every pass re-page everything since the freeze
   * (production 2026-12-15: 29 to 30 pages two minutes apart). Ashby refuses
   * an incremental sync at 100 pages.
   */
  reconcileWindowLargePages: RECONCILE_WINDOW_LARGE_PAGES,
  /**
   * Seconds since the last drained reconciliation after which the loop is dead
   * (`reconciliation_stale`): at least 7 hours. An idle probe_first pass writes
   * nothing, and its leased token refresh runs every 6 hours. A longer
   * reconcile interval raises it ({@link reconcileStaleAfterSec}).
   */
  reconcileStaleAfterSec: 7 * 60 * 60,
  /**
   * A resume ingestion sitting in `queued` or `fetching` longer than this is
   * stranded, not slow. Download + scan + parse of a real resume is a
   * seconds-to-low-minutes operation.
   */
  ingestionStuckAgeSec: 900,
  /** Any stranded ingestion needs a human — one is already a fault. */
  ingestionStuck: 1,
  /** Any invite killed by the prerequisite-ordering defect needs a reopen. */
  operationsFailedPrerequisite: 1,
  /**
   * A scanner deferral lasting longer than this is no longer a cold boot.
   * freshclam establishes a database in tens of seconds; fifteen minutes of
   * waiting means the updater is not winning and a human should look.
   */
  scannerDeferredAgeSec: 900,
  /**
   * Any invite blocked behind a failed_review ingestion needs a human — the
   * ingestion cannot requeue itself, so this never clears on its own.
   */
  operationsBlockedFailedIngestion: 1,
} as const;

export type HealthStatus = 'healthy' | 'degraded' | 'idle';

export interface DegradeVerdict {
  status: HealthStatus;
  /** Stable sanitized reason codes. Never free text. */
  reasons: string[];
}

/**
 * Decide whether the integration is degraded from signals that are true across
 * the fleet. Deliberately does NOT treat "no scheduler in this process" as
 * degraded — another machine may own the loops — but a stale loop in a process
 * that DOES have one is a real fault.
 */
/**
 * The `reconciliation_stale` threshold for a reconcile interval: the larger of
 * 7 hours and two intervals, so a slow `legacy` cadence (the interval may be up
 * to 24 hours) never reads stale between two of its own passes.
 */
export function reconcileStaleAfterSec(reconcileIntervalMs?: number): number {
  const twoIntervalsSec = typeof reconcileIntervalMs === 'number' && Number.isFinite(reconcileIntervalMs)
    ? Math.ceil((2 * Math.max(0, reconcileIntervalMs)) / 1000)
    : 0;
  return Math.max(DEGRADE_THRESHOLDS.reconcileStaleAfterSec, twoIntervalsSec);
}

/** The degrade reasons of the Ashby sync, in the order the health answer lists them. */
function reconcileReasons(view: ReconcileView, reconcileIntervalMs?: number): string[] {
  const reasons: string[] = [];
  if (view.reconcileNoProgressRuns >= DEGRADE_THRESHOLDS.reconcileNoProgressRuns) {
    reasons.push('reconciliation_not_advancing');
  }
  // M045 S1. Ashby keeps refusing the reconcile (the code is in
  // `backlog.reconcileBlockedCode`); and a HALTED stream, which under
  // probe_first no longer climbs the no-progress counter.
  if (view.reconcileBlockedCode) reasons.push('reconciliation_blocked');
  // Read from the checkpoint's own halt column (with the episode as a second
  // source), so a halt is visible even when no episode recorded it.
  if (view.reconcileHaltedAt || view.reconcileStalledReason === 'halted') {
    reasons.push('reconciliation_halted');
  }
  // The frozen-token early warning: the last drained run was INCREMENTAL (no
  // full sweep at or after its success) and still paged a large window. With a
  // healthy token an incremental window is a few pages; a frozen one grows until
  // Ashby refuses it (100 pages) or its 14 days run out.
  const lastSuccessMs = view.reconcileLastSuccessAt
    ? Date.parse(view.reconcileLastSuccessAt) : NaN;
  const lastFullMs = view.reconcileLastFullSyncAt
    ? Date.parse(view.reconcileLastFullSyncAt) : NaN;
  const lastRunIncremental = Number.isFinite(lastSuccessMs)
    && (!Number.isFinite(lastFullMs) || lastFullMs < lastSuccessMs);
  if (lastRunIncremental
      && (view.reconcilePagesLastRun ?? 0) >= DEGRADE_THRESHOLDS.reconcileWindowLargePages) {
    reasons.push('reconciliation_window_large');
  }
  // A dead loop: no drained reconciliation for longer than the loop's own
  // cadence allows (the probe's 6-hour refresh, or two reconcile intervals when
  // those are longer). Unknown (no success yet) is not stale.
  if ((view.reconcileLastSuccessAgeSec ?? 0) > reconcileStaleAfterSec(reconcileIntervalMs)) {
    reasons.push('reconciliation_stale');
  }
  return reasons;
}

/**
 * Whether candidates added in Ashby are really waiting: the sync is blocked, halted, not advancing or
 * stale. A large window alone is no delay, since such a pass still imports everything it reads: that early
 * warning stays on Mission Control's own line. The line on the Dashboard and Candidates pages asks this.
 */
export function intakeDelayed(view: ReconcileView, reconcileIntervalMs?: number): boolean {
  return ['not_advancing', 'blocked'].includes(view.reconcileStalledReason ?? '')
    || reconcileReasons(view, reconcileIntervalMs).some((reason) => reason !== 'reconciliation_window_large');
}

export function evaluateDegradation(input: {
  active: boolean;
  scheduler: SchedulerHealthView;
  backlog: BacklogView;
  /**
   * The effective reconcile interval (`ASHBY_RECONCILE_INTERVAL_MS`), which
   * scales the stale threshold. Omitted: the 7-hour floor.
   */
  reconcileIntervalMs?: number;
  /** Optional: omitted only by callers that do not own the resume path. */
  scanner?: ScannerHealthView;
}): DegradeVerdict {
  // Nothing is enabled: not healthy, not broken — idle by configuration.
  if (!input.active) return { status: 'idle', reasons: [] };

  const reasons: string[] = [];
  if (input.backlog.dlqDepth >= DEGRADE_THRESHOLDS.dlqDepth) reasons.push('dlq_non_empty');
  if ((input.backlog.oldestPendingAgeSec ?? 0) > DEGRADE_THRESHOLDS.oldestPendingAgeSec) {
    reasons.push('queue_not_draining');
  }
  reasons.push(...reconcileReasons(input.backlog, input.reconcileIntervalMs));
  // A stranded ingestion is the failure shape the live canary produced, and it
  // had no health signal at all: the durable row sat in `queued` forever while
  // /health reported a perfectly ordinary backlog.
  //
  // 0097 adds the three MID-FLIGHT states to this sum. They belong in the same
  // reason because the operator action is identical (a row is not moving), and
  // leaving them out would have reproduced the original defect one level up:
  // new counters that nothing ever degrades on are just a prettier silence.
  if (input.backlog.ingestionStuckQueued + input.backlog.ingestionStuckFetching
      + input.backlog.ingestionStuckScanning + input.backlog.ingestionStuckExtracting
      + input.backlog.ingestionStuckStructuring
      >= DEGRADE_THRESHOLDS.ingestionStuck) {
    reasons.push('ingestion_stuck');
  }
  // An invite blocked behind a failed_review ingestion is NOT transient: the
  // ingestion can only leave failed_review via an explicit requeue or a cancel,
  // neither of which the runtime performs. Degrading here is what keeps the
  // ordering repair from converting a loud wrong signal into a silent right
  // one — the invite is correctly not failed, but it is also going nowhere.
  if (input.backlog.operationsBlockedFailedIngestion
      >= DEGRADE_THRESHOLDS.operationsBlockedFailedIngestion) {
    reasons.push('invite_blocked_failed_ingestion');
  }
  // Invites killed by the ordering defect. Nothing new can enter this count
  // after 0035, so a non-zero value is a recovery backlog, not a live fault.
  if (input.backlog.operationsFailedPrerequisite
      >= DEGRADE_THRESHOLDS.operationsFailedPrerequisite) {
    reasons.push('invite_prerequisite_failed');
  }
  // A scanner deferral is CORRECT — no attempt burned, nothing failed — but a
  // long one is still work that is not happening, and it is fleet-wide
  // durable evidence where `input.scanner` only describes THIS machine. A
  // process with a healthy scanner must still report jobs stuck waiting on
  // another one, or the deferral becomes the silent failure the whole repair
  // exists to avoid.
  if ((input.backlog.scannerDeferredOldestAgeSec ?? 0) > DEGRADE_THRESHOLDS.scannerDeferredAgeSec) {
    reasons.push('scanner_deferral_stalled');
  }
  if (input.scheduler.registeredInThisProcess && input.scheduler.loops.some((l) => l.stale)) {
    reasons.push('scheduler_loop_stale');
  }
  if (input.scheduler.registeredInThisProcess && !input.scheduler.running) {
    reasons.push('scheduler_stopped');
  }
  // A live runtime whose scanner cannot screen means resume ingestion is
  // fail-closed. That is the correct behaviour, but it is NOT healthy, and an
  // operator who cannot see it here would read stalled ingestions as a bug.
  if (input.scanner && !input.scanner.ready) {
    reasons.push(`scanner_${input.scanner.reason ?? 'not_ready'}`);
  }
  return { status: reasons.length > 0 ? 'degraded' : 'healthy', reasons };
}
