/**
 * ashby/runtime-workers.ts — binds the merged domain seams to the live queue,
 * the operation outbox, and the scheduler.
 *
 * This file deliberately contains NO domain logic. Every decision still comes
 * from the merged, tested modules (`processAshbySignal`, `runImport`,
 * `runIngestionJob`, `runReconciliation`, `materializeInvite`); this is only
 * the composition that lets them run. Copying a decision down into this layer
 * would fork the tested logic — don't.
 *
 * THE CHAIN, and where each hop used to break:
 *
 *   webhook → receipt+outbox        (worked already)
 *   ashby.signal  → processAshbySignal
 *                   BROKE: no consumer existed. Now claimed by the runner.
 *   import_eligible → ashby.import
 *                   BROKE: the verdict was returned to a test and discarded.
 *                   Now enqueued through `onImportEligible`, dedup-keyed by
 *                   APPLICATION so webhook redelivery + reconciliation
 *                   recovery converge to exactly one import.
 *   ashby.import  → runImport → link + invite_delivery ops + ingestion seed
 *   ashby.ingestion → runIngestionJob
 *                   BROKE: `runImport` set the ingestion row to 'queued' and
 *                   enqueued no work item for it, and there is no ingestion
 *                   member in the `operation_type` CHECK. Now a leased queue
 *                   job, dedup-keyed by link — no migration to that CHECK.
 *   invite_delivery op → materializeInvite
 *                   BROKE: `runInviteDelivery` is decision-only and nothing
 *                   created a candidate/session/invite.
 */

import { createLogger } from '../../lib/logger.js';
import { legacyBrowserScreeningEnabled } from '../../lib/legacy-browser-screening.js';
import {
  CANDIDATE_QUESTIONS_QUEUE,
  CANDIDATE_QUESTIONS_MAX_JOB_ATTEMPTS,
  runCandidateQuestionsJob,
  type CandidateQuestionsStore,
} from '../../lib/candidate-question-jobs.js';
import { createCandidateQuestionStore } from '../../lib/candidate-question-store.js';
import {
  QUESTION_PARTS_QUEUE,
  asQuestionPartsPayload,
  questionPartsEnabled,
  questionPartsModel,
  runQuestionPartsJob,
  scheduleEngagementQuestionParts,
  scheduleQuestionParts,
  scheduleQuestionPartsBackfill,
  type QuestionPartsStore,
} from '../../lib/question-parts-jobs.js';
import { createQuestionPartsStore } from '../../lib/question-parts-store.js';
import { withPartsCache } from '../../lib/question-parts-cache.js';
import { supabase } from '../../lib/supabase.js';
import { env } from '../../lib/env.js';
import { deriveAshbyProfilePhone, deriveCandidatePhone } from '../../lib/candidate-phone.js';
import {
  createQueueRunner,
  claimLagBucket,
  queueDrainMinGapMs,
  queueDrainMode,
  type QueueDeferDirective,
  type QueueHandler,
} from '../../lib/queue/runner.js';
import { loopWakeMode, queueWakeKey, wake, type WakeKey } from '../../lib/wake-bus.js';
// M045 S4: the work probe (ASHBY_PROBE, default off).
import { ASHBY_PROBE_LOOPS, ashbyProbeWork, probeGateFor, type ProbeGate } from '../../lib/work-probe/index.js';
import { runInAshbyLane } from './request-lane.js';
import type { SchedulerLoopConfig } from '../../lib/scheduler.js';
import { createAshbyScheduler, queueRunnerTick, type AshbySchedulerHandle } from './scheduler.js';
import {
  processAshbySignal,
  ASHBY_SIGNAL_QUEUE,
  ASHBY_IMPORT_QUEUE,
  importDedupKey,
} from './signal-worker.js';
import { runImport, runIngestionJob } from './orchestration.js';
import { admitStageAfterActivation } from './activation-admission.js';
import { stageDedupId, CANDIDATE_STAGE_CHANGE_ACTION, extractApplicationInfo } from './extractors.js';
import { decideImport } from './workflow.js';
import {
  admitColdByHistory,
  detectStageConflict,
  type AshbyRoutingPorts,
} from './routing-lanes.js';
import type { ImportRouting } from './orchestration.js';
import { extractAshbyApplicationStatus, extractAshbyCandidateProfile } from './candidate-profile.js';
import { publishReconcilePass } from './runtime-health.js';
import {
  checkScannerReadiness,
  scannerDeferReason,
  type ScannerGateVerdict,
} from './scanner-readiness.js';
import {
  runReconciliation,
  historyAdmitter,
  DEFAULT_CHECKPOINT_KEY,
  DEFAULT_MAX_ENABLED_MAPPINGS,
} from './reconciliation.js';
import type { ReconcileResult, ReconcileSkipCounts, ReconcileStop } from './reconciliation.js';
import { LEGACY_INVITE_SKIPPED_EVENT, runAshbyOperationPass } from './operation-worker.js';
import { createChristyTagResolver, recommendationTagsEnabled } from './recommendation-tags.js';
import { runProgressPass, type ProgressPassResult } from './progress-worker.js';
import { createProgressNudge } from './progress-nudge.js';
import {
  LEXY_AUTO_INTERVAL_MS,
  LEXY_AUTO_LOOP,
  createLexyAutoStore,
  createLexyAutoTick,
  createLexyImporter,
  createLexyStageNudge,
  createLexySwitchReader,
  type LexyAutoStore,
} from '../whatsapp/lexy-auto.js';
import { loadAshbyDrainConfig, loadAshbyProgressConfig, loadAshbyTaFeedbackConfig } from './config.js';
import { runTaFeedbackPass, type TaFeedbackPassResult } from './ta-feedback-worker.js';
import { probeFeedbackFormDefinition, type FormDefinitionReader, type ProbeFeedbackForm } from './probe.js';

/**
 * How long a form definition read is reused before it is fetched again. Long
 * enough that a burst of scorecards costs one provider read; short enough that
 * a recruiter who adds a metric field to the form sees it bind within minutes.
 */
export const FORM_DEFINITION_CACHE_MS = 5 * 60_000;

const formDefinitionCache = new Map<string, { at: number; form: ProbeFeedbackForm | null }>();

/**
 * Cached, read-only form STRUCTURE for the scorecard auto-binder. A failed or
 * empty read is NOT cached: the worker retries the operation later, and the
 * next attempt must reach the provider again rather than replay the miss.
 */
export async function readFormDefinitionCached(
  formDefinitionId: string,
  reader: FormDefinitionReader,
  nowMs: () => number = () => Date.now(),
  fresh = false,
): Promise<ProbeFeedbackForm | null> {
  const hit = fresh ? undefined : formDefinitionCache.get(formDefinitionId);
  if (hit && nowMs() - hit.at < FORM_DEFINITION_CACHE_MS) return hit.form;
  const form = await probeFeedbackFormDefinition(formDefinitionId, reader);
  // An ARCHIVED definition is never cached either: archiving is reversible in
  // the Ashby UI, and caching it would keep failing scorecard writes closed for
  // the whole TTL after the form is restored.
  if (form && form.schemaAvailable && form.archived !== true) {
    formDefinitionCache.set(formDefinitionId, { at: nowMs(), form });
  }
  return form;
}

/** TEST SEAM: forget every cached definition. */
export function __resetFormDefinitionCacheForTest(): void {
  formDefinitionCache.clear();
}
import {
  materializeCandidate,
  materializeCandidateShell,
  populateExistingCandidate,
} from './materialize.js';
import { extractFileUrl, type AshbyRuntime } from './runtime.js';
import { isUnreadableResumeReason, MATERIALIZE_FAILED_REASON } from './resume-ingestion.js';
import type { PersistOutcome, StructuredResume } from './resume-ingestion.js';
import type {
  AshbyProfileOutcome,
  AshbyProfileSkipReason,
  AshbyScreeningIntakeType,
  WorkflowLinkRow,
} from './orchestration.js';
import { MAX_FILE_HANDLE_LEN } from './client.js';
import { isAshbyError, type AshbyErrorCategory } from './errors.js';
import type { AshbySignalPayload, EnabledMappingLoader } from './ports.js';
import {
  ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE, PROFILE_MAX_JOB_ATTEMPTS, profileDedupKey,
} from './profile-queue.js';

export { ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE, profileDedupKey } from './profile-queue.js';

/**
 * How long after import an application with no resume waits before the
 * profile job classifies it.
 *
 * A resume that lands inside the window is bound by a re-import and follows
 * today's path, and the job re-reads Ashby before deciding anything. The
 * window also covers the API/worker deploy skew: nothing is classified, and
 * so nothing is dialled without a resume, until it has passed. The same
 * delay applies after a resume rests in `failed_review` (B3), for that reason.
 */
export const PROFILE_CLASSIFY_DELAY_MS = 15 * 60_000;

/** Base cadence of the `profile_sweep` loop (see the loop for what it bounds). */
const PROFILE_SWEEP_INTERVAL_MS = 600_000;

/** Links one sweep tick may claim. */
const PROFILE_SWEEP_LIMIT = 25;

/** The M031 progress worker's loop name (plan section 5). */
export const ASHBY_PROGRESS_LOOP = 'ashby-progress';
/** The TA feedback worker's loop name (0205, bot calibration). */
export const ASHBY_TA_FEEDBACK_LOOP = 'ashby-ta-feedback';

/**
 * Should a candidate admitted to phone screening get questions written about
 * their own résumé?
 *
 * STILL A KILL SWITCH, but no longer a canary the owner has to justify.
 *
 * It shipped DEFAULT OFF for one reason: `candidate.questions` shared the
 * Ashby runner's budget of `concurrency: 2`, and that runner frees a slot only
 * when a job SETTLES — so two generation jobs in flight stopped
 * `ashby.signal`, `ashby.import` and `ashby.ingestion` claiming anything for
 * the length of a provider call. That is now fixed at the root: the queue has
 * its OWN runner with its own budget of 1 (see `createAshbyWorkers`), and the
 * Ashby drain is unaffected by construction rather than by arithmetic.
 *
 * What the switch is for now is COST. At present volume that is about eight
 * extra provider calls a day — `0094`'s own note is "4 dials on the busiest
 * day" — and it is bounded above by the fleet cap of 50 dials per IST day. That
 * number, not the runner split, is why ON is the right default.
 *
 * IT DOES NOT FAIL OPEN ON A TYPO, and getting that right took a second pass.
 * The first version was `!== 'false'`, which INVERTED the safe direction: under
 * the old `=== 'true'` every mistake — `TRUE`, `1`, a trailing newline — meant
 * OFF, and under `!== 'false'` the values an operator actually types when they
 * want it off (`FALSE`, `0`, `off`, `no`, `false\n`) all meant ON. This is the
 * switch someone reaches for during a cost or quality incident; it must not
 * need them to remember an exact lowercase spelling under pressure.
 *
 * WHAT IT DOES NOT DO, said plainly because the first draft of this comment
 * claimed otherwise: it stops new ENQUEUES only. The handler stays registered
 * and the runner keeps claiming, so jobs already on the queue still run, lease
 * and bill after the flip. There is no in-flight cancellation here.
 */
const DISABLED_VALUES = new Set(['false', '0', 'no', 'off']);

/**
 * How long the dial is held so generation can finish, in seconds.
 *
 * WHAT IT COVERS, STATED HONESTLY. Generation is a claim (≤5s at the poll
 * interval), a provider call bounded at 60s by `CANDIDATE_QUESTIONS_TIMEOUT_MS`,
 * and a 45s judge — 110s worst case on the path that does not retry, against
 * 20-65s typical.
 *
 * IT DOES NOT COVER A RETRIED GENERATION. A second attempt plus the judge is a
 * 170s ceiling, and 150 is deliberately under it. That path is only reached
 * when the first attempt's questions all fail a gate, and buying it would cost
 * EVERY candidate another minute of dial latency for a case that already ends
 * on the role template about as often as not.
 *
 * WHAT IT DOES NOT ACCOUNT FOR: queue depth. The generation runner is
 * `concurrency: 1`, so on a bulk import the Nth job starts after the N-1
 * before it, while its grace was fixed at enqueue time. The grace makes one
 * candidate's race reliable, not a backlog's — and a backlog still degrades to
 * the role template, which is the same outcome as before this existed.
 *
 * It buys reliability with dial latency, and that trade is the point: a
 * candidate called 150 seconds later is not waiting by the phone, while a
 * generation that lands one second after the plan is snapshotted is never used
 * for that conversation at all — `on conflict (session_id) do nothing`, and an
 * engagement binds exactly one session.
 */
export const CANDIDATE_QUESTIONS_DIAL_GRACE_SECONDS = 150;

function candidateQuestionsEnabled(): boolean {
  const raw = (process.env.CANDIDATE_QUESTIONS_ENABLED ?? '').trim().toLowerCase();
  return !DISABLED_VALUES.has(raw);
}

/**
 * How long the stage-interest set is trusted before a re-read. Deliberately
 * short: enabling a mapping must begin admitting its stage promptly, and the
 * refresh is ONE bounded indexed query — never a provider call.
 */
export const STAGE_INTEREST_CACHE_MS = 60_000;

/**
 * Bound for the stage-interest read. DERIVED from reconciliation's bound, never
 * a second literal: a filter bound BELOW it would report `truncated` for every
 * read on a tenant reconciliation handles fine, and a permanently truncated
 * read fails open AND refuses to cache — turning this optimisation into one
 * extra uncached query per signal, i.e. a pure regression under exactly the
 * storm it exists to absorb.
 */
export const STAGE_INTEREST_MAX_MAPPINGS = DEFAULT_MAX_ENABLED_MAPPINGS;

/**
 * Bound on the stage-interest read. Without it a stalled query would sit at the
 * HEAD of the signal handler, ahead of the provider call, while the runner's
 * heartbeat keeps renewing the job's lease — parking a concurrency slot with no
 * reclaim, no DLQ and no event. Two of those take the whole runner down,
 * including the queues the fairness fix in this same change protects.
 */
export const STAGE_INTEREST_READ_TIMEOUT_MS = 3_000;

/**
 * How long a FAILED read is remembered before another is attempted. Without
 * this, a mapping-table outage makes every signal issue its own failing query
 * on top of the provider read it then falls open to — amplification during the
 * one incident where that is least affordable.
 */
export const STAGE_INTEREST_FAILURE_BACKOFF_MS = 5_000;

/**
 * Build the local pre-filter that answers "could any enabled mapping ever
 * import an application sitting at this stage?" for {@link processAshbySignal}.
 *
 * Reconciliation already refuses to enqueue applications outside the enabled
 * mappings — the comment on its `mappings` dep calls that omission "the
 * tenant-wide signal storm this loop exists to avoid". The WEBHOOK path never
 * got the same admission check, so an external bulk stage-move through an
 * unmapped stage still bought one `application.info` round-trip per event.
 * This closes that asymmetry using the same bounded loader.
 *
 * FAIL-OPEN IS THE WHOLE CONTRACT. Every uncertain condition — a read that
 * throws, a truncated read, an empty set — answers `true`, which means "do the
 * authoritative read anyway". A wrong `true` costs one provider call; a wrong
 * `false` would skip a real candidate, so `false` is returned ONLY from a
 * complete, untruncated, non-empty set that genuinely lacks the stage.
 */
/**
 * 0208: the stage pre-filter must never skip a New Lead stage that a cold
 * lane names. Fail-open like the filter itself: a cold-lane read that fails
 * or is unavailable adds nothing, and the legacy filter answers as before.
 */
export function withColdStages(
  filter: (stageId: string) => Promise<boolean> | boolean,
  routing: AshbyRoutingPorts | undefined,
): (stageId: string) => Promise<boolean> | boolean {
  if (!routing) return filter;
  return async (stageId) => {
    try {
      const lanes = await routing.coldLanes.list();
      if (lanes?.some((lane) => lane.stageIds.includes(stageId))) return true;
    } catch { /* the legacy filter decides */ }
    return filter(stageId);
  };
}

/** The import's routing seams (orchestration.ts `ImportRouting`) over the runtime. */
export function importRoutingFor(runtime: Pick<AshbyRuntime, 'client' | 'routing'>): ImportRouting {
  const routing = runtime.routing!;
  return {
    coldLane: (jobId) => routing.coldLanes.forJob(jobId),
    control: () => routing.control(),
    admitCold: (input) => admitColdByHistory(runtime.client, input),
    detectConflict: (input) => detectStageConflict(runtime.client, input),
    readLinkRouting: (linkId) => routing.links.read(linkId),
    blockLink: (linkId) => routing.links.block(linkId),
  };
}

/**
 * 0208 profile-job lane rule. `null` = no opinion (a legacy link, or the
 * routing columns unreadable): today's Hello Christy rule decides. A blocked
 * link is always profiled (its name is shown with "Not called"); a cold link
 * only while it sits in a New Lead stage.
 */
export function profileLaneAllows(input: {
  linkLane: 'cold' | null;
  blocked: boolean;
  currentStageId: string | null;
  newLeadStageIds: readonly string[];
  routingKnown: boolean;
}): boolean | null {
  if (!input.routingKnown) return null;
  if (input.blocked) return true;
  if (input.linkLane === 'cold') {
    return input.currentStageId !== null && input.newLeadStageIds.includes(input.currentStageId);
  }
  return null;
}

export function createStageInterestFilter(deps: {
  mappings: EnabledMappingLoader;
  nowMs?: () => number;
  cacheMs?: number;
  maxMappings?: number;
  timeoutMs?: number;
  failureBackoffMs?: number;
}): (stageId: string) => Promise<boolean> {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const cacheMs = deps.cacheMs ?? STAGE_INTEREST_CACHE_MS;
  const maxMappings = deps.maxMappings ?? STAGE_INTEREST_MAX_MAPPINGS;
  const timeoutMs = deps.timeoutMs ?? STAGE_INTEREST_READ_TIMEOUT_MS;
  const backoffMs = deps.failureBackoffMs ?? STAGE_INTEREST_FAILURE_BACKOFF_MS;

  let cached: { stages: Set<string>; readAtMs: number } | null = null;
  let failedUntilMs = 0;
  // Single-flight: a burst of signals must not stampede the same refresh.
  let inFlight: Promise<Set<string> | null> | null = null;

  async function readStages(): Promise<Set<string> | null> {
    // Bounded: an unbounded read here parks a concurrency slot (see
    // STAGE_INTEREST_READ_TIMEOUT_MS). Losing the race fails open like any
    // other unanswerable read.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      const loaded = await Promise.race([deps.mappings.listEnabled(maxMappings), timeout]);
      // Timed out — indeterminate, not empty.
      if (loaded === null) return null;
      // A truncated read is a PARTIAL view: a stage missing from it may simply
      // be in the unread remainder. Never cache it, never answer from it.
      if (loaded.truncated) return null;
      const stages = new Set<string>();
      // `rows` absent is a malformed loader response, not an empty mapping set.
      for (const row of loaded.rows ?? []) {
        // A NULL/blank stage id must never enter the set: `has(undefined)` on a
        // poisoned set would answer `false` for real stages.
        if (typeof row?.aiScreeningStageId === 'string' && row.aiScreeningStageId.length > 0) {
          stages.add(row.aiScreeningStageId);
        }
      }
      // An empty set would make EVERY stage uninteresting on the strength of a
      // read that may simply have raced a migration or a transient failure.
      // Refuse to conclude anything from it.
      if (stages.size === 0) return null;
      return stages;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return async function isStageOfInterest(stageId: string): Promise<boolean> {
    const now = nowMs();
    if (cached && now - cached.readAtMs < cacheMs) {
      return cached.stages.has(stageId);
    }
    // A recent failure is remembered just long enough to stop every signal in a
    // storm from re-issuing the same failing query.
    if (now < failedUntilMs) return true;

    if (!inFlight) {
      // Stamp the time the read STARTED, so a slow read cannot extend trust in
      // pre-read data by its own duration.
      const startedAtMs = now;
      inFlight = readStages()
        .then((stages) => {
          if (stages === null) failedUntilMs = nowMs() + backoffMs;
          else cached = { stages, readAtMs: startedAtMs };
          return stages;
        })
        .catch(() => { failedUntilMs = nowMs() + backoffMs; return null; })
        .finally(() => { inFlight = null; });
    }
    const stages = await inFlight;
    // Could not build a trustworthy set — fail open.
    if (stages === null) return true;
    return stages.has(stageId);
  };
}

/**
 * Ingestion states the GENERIC pipeline treats as settled: it must never
 * re-enter fetch/scan/parse for a link resting in one of them —
 * re-downloading a candidate's resume is both a PII cost and a provider cost.
 *
 * "Terminal" is deliberately the GENERIC-path claim, not an absolute one:
 * since 0084, `ready` has one audited exit (`recover_ashby_model_degraded`,
 * the model-degraded re-drive), which moves the row to `queued` inside its
 * own RPC — at which point the state is no longer in this set and the
 * ordinary pipeline runs it like any fresh ingestion. Both membership checks
 * below remain exactly right: they gate the generic import/requeue paths,
 * which must go on refusing settled rows (`advance_ashby_ingestion` enforces
 * the same refusal DB-side with `model_degraded_recovery_only`). An earlier
 * revision of this comment said "no further work is possible", which
 * overstated it.
 */
export const TERMINAL_INGESTION_STATES: ReadonlySet<string> = new Set(['ready', 'cancelled']);

/**
 * The states a DEAD PROCESS can strand a row in that are SAFE to re-drive
 * (RCA 2026-09-16, 0097).
 *
 * A run killed between `onState('scanning')` and its verdict — a deploy, a
 * restart, an OOM — leaves the durable row mid-flight. None of those states
 * can reach `fetching`, which is the handler's only entry transition, so
 * before 0097 every subsequent retry died on `invalid_transition` and returned
 * bare: the JOB was marked completed and the ROW was left with no failure
 * reason and no health counter.
 *
 * NOT "frozen for ever" — `runImport` calls `advanceIngestion(linkId,'queued')`
 * unconditionally on every re-import and `advance_ashby_ingestion` does not
 * refuse `scanning`, so a redelivered signal recovers a `scanning` strand. It
 * is `extracting` that was genuinely unreachable by every door (the generic
 * path refuses it `parse_defer_only`, `defer_ashby_ingestion_parse` takes only
 * two parse-availability reasons, and the operator recovery demands
 * `failed_review`). The honest claim is "stalled until a re-observation that
 * may never come" — the incident's own rows sat 2h42m because none came.
 *
 * `structuring` is a mid-flight state and is deliberately NOT here. It is
 * POST-PERSIST: `resume-ingestion.ts` runs `onState('structuring')` ->
 * `persist()` -> `onState('ready')`, and `updateCandidateFromParse` is
 * CAS-guarded on `.is('resume_id', null)`. Re-driving a row whose persist
 * already bound the candidate discards the second parse and leaves it outside
 * `recover_ashby_model_degraded` for ever — the 0084 trap. It is COUNTED on
 * the health surface instead (`ingestion_stuck_structuring`), so the one
 * strand left to a human is visible rather than silent. Its real residency is
 * sub-second: the model structurer runs inside `extracting`, not here.
 *
 * `queued` and `fetching` are absent for the opposite reason — they already
 * self-heal (`queued -> fetching` is legal, `fetching -> fetching` is an
 * idempotent no-op) — which is exactly why the pre-0097 health surface, which
 * counted only those two, was blind to every row that could actually deadlock.
 */
export const MIDFLIGHT_INGESTION_STATES: ReadonlySet<string> = new Set([
  'scanning', 'extracting',
]);

/**
 * Mid-flight states that must be LEFT EXACTLY WHERE THEY ARE.
 *
 * `structuring` is stranded by the same dead process as the two above, but it
 * is post-persist, so re-driving it walks into the 0084 CAS trap (see
 * `MIDFLIGHT_INGESTION_STATES`). The design answer is to make it VISIBLE
 * instead of fixing it automatically — `ingestion_stuck_structuring` counts it
 * and degrades /health, and a human decides.
 *
 * SCOPE, stated honestly: in the PR as it now stands nothing writes on the
 * entry-refusal path either, so a `structuring` row stays put with or without
 * this guard. Its only observable effect is skipping one scanner probe and one
 * refused transition — which is exactly what its test asserts
 * (`entryRefusals === 0`), because "the row survived" would prove nothing.
 *
 * It is kept because the WIDER version of this PR — which did rest the row
 * here — demonstrated what happens without it: the row left `structuring`
 * within one lease (~60-120s), roughly 780s BEFORE its 900s stuck window could
 * open, so the counter built to make it visible could never fire. The guard is
 * the thing that makes "count it, never touch it" true by construction rather
 * than by the accident of no other path writing.
 */
export const UNRESCUABLE_MIDFLIGHT_STATES: ReadonlySet<string> = new Set([
  'structuring',
]);

/**
 * How long to wait when the rescue refuses because the row was touched
 * recently — i.e. a live run may still own it.
 *
 * This is a WAIT, not a failure: the job comes back and asks again. Matched to
 * the scanner deferral so a strand costs the same cheap poll cadence.
 */
export const DEFAULT_MIDFLIGHT_RECHECK_SECONDS = 45;

/** Reason passed to the audited mid-flight resume RPC. Never PII. */
export const MIDFLIGHT_RESUME_REASON = 'ingestion_midflight_restart';

/**
 * Deferral code when the rescue refuses because a live run may still own the
 * row. Distinct from every failure code: this is a WAIT, and conflating the
 * two is how a healthy in-flight ingestion would get written off.
 */
export const MIDFLIGHT_RECENTLY_ACTIVE_REASON = 'ingestion_midflight_recently_active';

// ── DELIBERATELY NOT HERE: durable rest codes for every refused exit ─────────
//
// An earlier revision of this PR also made every silent exit in the ingestion
// handler record a reason — the entry-transition refusal, the scanner-deferral
// requeue refusal, `link_missing`, `no_resume`, and each way the rescue itself
// can fail. Three review rounds killed it, and the same defect was found at
// four separate sites: writing `failed_review` on a row that is ALREADY
// `failed_review` is a same-state no-op the trigger waves through, and
// `advance_ashby_ingestion` rewrites `failed_reason` UNCONDITIONALLY — so a
// row resting on `scan_infected` had its verdict replaced by a machine-class
// code, after which the RPC's verdict refusal no longer matched and the
// pipeline would re-download and re-scan a file already judged infected.
//
// "Record every exit" and "never overwrite a verdict" are in direct tension,
// and this PR lost that collision four times. The rows those paths would have
// rested are now VISIBLE instead, through the three `ingestion_stuck_*`
// counters below — which is most of what the loud exits were reaching for, at
// none of the risk. Making the exits loud is legitimate follow-up work, but it
// needs its own change designed around the verdict invariant from the start
// rather than bolted onto this one under review pressure.

/**
 * Default wait between scanner-readiness deferrals.
 *
 * freshclam's first successful update after a cold boot is a matter of tens of
 * seconds, so this is short enough that a ready scanner is picked up promptly
 * and long enough that an hour-long outage costs ~80 cheap DB polls rather
 * than a hot loop. Every deferral refunds its claim's attempt, so the count of
 * polls has no bearing on the job's failure budget.
 */
export const DEFAULT_SCANNER_DEFER_SECONDS = 45;

/**
 * Delay applied to a POST-SCAN deferral, by class.
 *
 * `transient` (busy / timeout / a mid-run error) clears in seconds — another
 * scan finishing, a retry of a wedged run — so a short delay is right.
 * `availability` (no database, a stale one, no scanner configured) is measured
 * in minutes at best: a cold freshclam download is minutes, so polling it
 * every minute is pure noise.
 */
export const DEFER_SECONDS_BY_CLASS = { transient: 60, availability: 300 } as const;

/**
 * Sanitized reason recorded when a deferral outlives its wall-clock deadline.
 * This is the deferral's BOUND, and it is deliberately wall-clock rather than
 * a defer counter: a counter that gates a control needs a reset lifecycle or
 * it becomes a one-way latch (the PR #65 lesson), while a deadline derived
 * from the job's own creation resets naturally with every new enqueue.
 */
export const DEFER_DEADLINE_REASON = 'scan_unavailable_deadline';

/** Fallback deadline when no tuning block is supplied (8 hours). */
export const DEFAULT_SCANNER_DEFER_DEADLINE_MS = 28_800_000;

/** Sanitized reason recorded when the bounded ingestion requeue ceiling is hit. */
export const DEFER_EXHAUSTED_REASON = 'scan_deferral_exhausted';

/**
 * Delay between PARSE deferrals.
 *
 * The two deferrable parse codes are `parse_timeout` (the child was killed on
 * a contended CPU) and `parse_overload` (the bounded pool refused). Both clear
 * on the order of one document's worth of work, so this is short — but not as
 * short as the scanner's transient class, because a parse retry re-downloads
 * the file and therefore costs a provider call each time.
 */
export const DEFAULT_PARSE_DEFER_SECONDS = 120;

/**
 * Wall-clock bound on how long one job may keep deferring on the parser.
 *
 * SHIPPED IN THE SAME CHANGE AS THE DEFERRAL, deliberately. A deferral is a
 * weakening of a terminal bound, and a weakening whose mitigation lands later
 * is a weakening that ships alone. Eight hours, the scanner's own bound: the
 * parser waits its turn in the scanner's line, and the clock starts when the
 * job is created, so with one hour a single unlucky wait late in an import of
 * several hours failed a candidate for good. A parser that is broken is still
 * reported much sooner, by the five attempts of `defer_ashby_ingestion_parse`.
 *
 * Wall clock rather than a defer counter, for the same reason the scanner's
 * bound is: a counter that gates a control needs a reset lifecycle or it
 * becomes a one-way latch. A deadline derived from the job's own creation
 * resets with every new enqueue and needs no lifecycle at all.
 */
export const DEFAULT_PARSE_DEFER_DEADLINE_MS = 28_800_000;

/** Sanitized reason recorded when a parse deferral outlives its deadline. */
export const PARSE_DEFER_DEADLINE_REASON = 'parse_defer_deadline';

/** Sanitized reason recorded when parse requeues hit the bounded ceiling. */
export const PARSE_DEFER_EXHAUSTED_REASON = 'parse_defer_exhausted';

/**
 * Sanitized reason recorded when the parse-deferral SEAM is unavailable.
 *
 * Fail-loud rather than fail-silent: a runtime that cannot record a wait must
 * not take one. Resting the row in `failed_review` with its own code keeps the
 * condition visible and recoverable through the audited admin path, instead of
 * dropping the job on the floor.
 */
export const PARSE_DEFER_UNAVAILABLE_REASON = 'parse_defer_unavailable';

/**
 * Sanitized reason recorded when the queue job's own `createdAt` cannot be
 * parsed, so the wall-clock bound is not computable.
 *
 * A distinct code rather than reusing the deadline reason: the deferral did
 * not outlive a measured bound, it lost the ability to measure one, and an
 * operator reading the row should be told which happened.
 */
export const PARSE_DEFER_CLOCK_REASON = 'parse_defer_clock_invalid';

/**
 * Sanitized reason recorded when the parse SUCCEEDED but the approved
 * candidate/resume rows could not be written.
 *
 * Re-exported from the domain module so the worker and the durable vocabulary
 * cannot drift apart.
 */
export { MATERIALIZE_FAILED_REASON } from './resume-ingestion.js';

/** Deterministic dedup key for one link's ingestion. */
export function ingestionDedupKey(applicationLinkId: string): string {
  return `ashby:ingestion:${applicationLinkId}`;
}

/**
 * Enqueue one link's profile job. The payload is the link id and NOTHING
 * else: the job re-reads every fact it needs, so no contact value ever sits
 * in the queue table. One definition for the import, both triggers and the
 * sweep, so the dedup key and the attempt bound cannot drift between them.
 */
function enqueueAshbyProfileJob(
  queue: AshbyRuntime['queue'],
  applicationLinkId: string,
  delayMs: number,
  nowMs: () => number,
) {
  return queue.enqueue(
    ASHBY_PROFILE_QUEUE,
    { applicationLinkId },
    {
      dedupKey: profileDedupKey(applicationLinkId),
      maxAttempts: PROFILE_MAX_JOB_ATTEMPTS,
      ...(delayMs > 0 ? { scheduledAt: new Date(nowMs() + delayMs).toISOString() } : {}),
    },
  );
}

/** Site-relative recruiter reissue path for an Ashby application. */
export function reissuePathFor(externalApplicationId: string): string {
  return `/ashby-mission-control?application=${encodeURIComponent(externalApplicationId)}`;
}

export interface AshbyWorkersOptions {
  runtime: AshbyRuntime;
  /** Opaque worker identity used as the lease owner. Never a secret. */
  owner?: string;
  /** Test seams for the scheduler's timers/jitter/clock. */
  scheduler?: Parameters<typeof createAshbyScheduler>[0] extends infer _T
    ? Partial<Pick<Parameters<typeof createAshbyScheduler>[0], 'setTimer' | 'clearTimer' | 'random' | 'now'>>
    : never;
  /**
   * Lexy on WhatsApp, the automatic trigger (M052, integrations/whatsapp/lexy-auto.ts). Default: the
   * store over the service-role client. `false` leaves the signal nudge and the loop out (tests). The
   * switch itself is `lexy_auto` in whatsapp_control, off at release: while it is off the nudge and
   * the loop make no call beyond one cached read of that row every 30 seconds.
   */
  lexyAuto?: LexyAutoStore | false;
}

/**
 * Operator-facing summary of the last completed reconciliation pass. Counters
 * and sanitized codes ONLY — no application, job, stage, candidate, or tenant
 * identifier ever appears here, so it is safe to log or surface in an admin
 * diagnostic. `observed === admitted + sum(skipped)` always holds.
 */
export interface ReconcilePassSummary {
  stop: ReconcileStop;
  mode: ReconcileResult['mode'];
  /** Applications seen on the pages read. */
  observed: number;
  /** Applications that passed admission and could create durable work. */
  admitted: number;
  /** Why the rest were declined, by reason. */
  skipped: ReconcileSkipCounts;
  /** Admitted fail-open because the row's job/stage id was unreadable. */
  unclassified: number;
  /** Enabled mappings in this pass's index; 0 ⇒ nothing can be admitted. */
  enabledMappings: number;
  /** True when more enabled mappings exist than the per-run bound (fail-loud). */
  mappingIndexTruncated: boolean;
  recovered: number;
  duplicates: number;
  enqueued: number;
  advanced: boolean;
  /**
   * Durable page-anchored continuation progress (0034). `advanced` alone
   * cannot distinguish "stuck, re-paging the same prefix forever" from
   * "eating through a >5,000 corpus one bounded run at a time" — this can.
   */
  partialProgress: ReconcileResult['partialProgress'];
}

/**
 * Ashby error categories that are DETERMINISTICALLY permanent for a queue job.
 *
 * `buildIngestionPorts` calls `client.fileInfo`, and a throw from there used to
 * propagate untouched into the queue's generic failure path, which treats any
 * thrown handler error as retryable. The canary therefore burned all five
 * ingestion attempts on `invalid_request/id_too_long` — an error whose outcome
 * was identical every single time — and dead-lettered. An `AshbyError` already
 * carries a sanitized category and a `retriable` flag; the handler just has to
 * read them.
 *
 * `retry_exhausted` is deliberately NOT here: the client already spent its own
 * bounded attempts on a transient class, and a fresh queue attempt (minutes
 * later, not milliseconds) is a genuinely different try.
 */
export const PERMANENT_ASHBY_CATEGORIES: ReadonlySet<AshbyErrorCategory> = new Set([
  'invalid_request',
  'http_client_error',
  'logical_failure',
  'malformed_response',
  'output_limit',
]);

/** True when this error can only ever fail the same way again. */
export function isPermanentAshbyFailure(err: unknown): boolean {
  if (!isAshbyError(err)) return false;
  if (err.retriable) return false;
  return PERMANENT_ASHBY_CATEGORIES.has(err.category);
}

/**
 * Delay for a post-scan deferral, chosen from the scan status' class.
 * An unclassifiable status takes the longer (availability) delay: guessing
 * "this will clear in a second" about something we do not understand is the
 * guess that hot-loops.
 */
export function deferSecondsFor(scanStatus: string): number {
  // Matched against KNOWN transient statuses rather than against the
  // classifier's verdict alone: `classifyScanStatus` deliberately falls back
  // to 'transient' for an unrecognised status (defer, never condemn), and
  // inheriting that fallback here would give an unknown condition the SHORT
  // delay — the fastest possible poll for the thing we understand least.
  const KNOWN_TRANSIENT = new Set(['scanner_busy', 'scanner_timeout', 'scanner_error']);
  return KNOWN_TRANSIENT.has(scanStatus)
    ? DEFER_SECONDS_BY_CLASS.transient
    : DEFER_SECONDS_BY_CLASS.availability;
}

/** Sanitized, bounded durable reason for a failed ingestion. Never PII. */
export function ingestionFailureReason(err: unknown): string {
  if (!isAshbyError(err)) return 'fetch_provider_error';
  return `fetch_${err.category}_${err.code}`.slice(0, 200);
}

export interface AshbyWorkers {
  scheduler: AshbySchedulerHandle;
  /**
   * Last completed reconciliation pass, or null before the first one. The
   * truthful observed/admitted/skipped triple for operators; in-process only.
   */
  lastReconcilePass(): ReconcilePassSummary | null;
  /**
   * Per-loop base interval (ms), keyed by loop name. The health surface needs
   * these to decide whether a loop's last tick is stale for ITS own cadence.
   */
  loopIntervalsMs: Record<string, number>;
  /** Drive one pass of every loop directly (tests; no timers involved). */
  tickAll(): Promise<void>;
  stop(): Promise<void>;
  /**
   * M045 S4. The work-probe gate of these loops, or null with ASHBY_PROBE off (every loop exactly
   * as before). `index.ts` hands it to the probe runner.
   */
  probeGate?: ProbeGate | null;
}

/** Injectable seams for the handler map (tests drive these directly). */
export interface AshbyHandlerDeps {
  /**
   * Proof that the resume malware scanner can screen right now. Shares the
   * Mission Control health evidence; see `scanner-readiness.ts`.
   */
  scannerGate?: () => Promise<ScannerGateVerdict>;
  /** Delay applied to a scanner-readiness deferral (clamped by the queue). */
  scannerDeferSeconds?: number;
  /** Wall-clock bound on how long one job may keep deferring on the scanner. */
  scannerDeferDeadlineMs?: number;
  /** Delay applied to a parse deferral (clamped by the queue). */
  parseDeferSeconds?: number;
  /** Wall-clock bound on how long one job may keep deferring on the parser. */
  parseDeferDeadlineMs?: number;
  /** Delay before re-checking a row the rescue called `recently_active`. */
  midflightRecheckSeconds?: number;
  /** Injectable clock for the deadline (tests). */
  nowMs?: () => number;
  /**
   * The per-candidate question store. Production builds one over the runtime's
   * service-role client; a test drives a fake and nothing here reaches a
   * database by accident.
   */
  candidateQuestionStore?: CandidateQuestionsStore;
  /** The question-parts store (tests drive a fake). */
  questionPartsStore?: QuestionPartsStore;
  /**
   * Override the local stage pre-filter handed to {@link processAshbySignal}.
   * Injected by tests; production builds one from the runtime's enabled-mapping
   * loader. Leaving it undefined AND having no loader disables the fast path,
   * which restores the exact pre-filter behaviour.
   */
  stageInterest?: (stageId: string) => Promise<boolean> | boolean;
  /** Override the opt-in skip gate (tests). Production reads the env flag. */
  stagePrefilterEnabled?: boolean;
  /**
   * Override the phone-parsing kill switch (tests). Production reads
   * `ASHBY_PHONE_PARSING_ENABLED` through the runtime config.
   */
  phoneParsingEnabled?: boolean;
  /**
   * Override the progress worker's switch for the webhook nudge (tests).
   * Production reads `ASHBY_PROGRESS_ENABLED` through the runtime config.
   */
  progressEnabled?: boolean;
  /**
   * Override the webhook nudge handed to {@link processAshbySignal} (tests).
   * Production builds one guarded nudge over `runtime.progressNudge`. Either
   * way it is wired only while the progress switch is on.
   */
  progressNudge?: (input: { applicationId: string }) => Promise<unknown> | unknown;
  /**
   * The Lexy stage nudge handed to {@link processAshbySignal} (M052). Absent: no nudge, the signal
   * path byte-identical to before. createAshbyWorkers passes the production one.
   */
  lexyStageNudge?: (input: { applicationId: string; hintedStageId: string; receivedAt?: string }) => Promise<unknown> | unknown;
}

/**
 * Build the queue handler map. Exported so tests can drive each handler in
 * isolation with an in-memory queue and fake stores.
 */
export function buildAshbyHandlers(
  runtime: AshbyRuntime,
  deps: AshbyHandlerDeps = {},
): Record<string, QueueHandler> {
  // Optional-chained throughout: `buildAshbyHandlers` is exported so tests can
  // drive one handler against a minimal runtime stub, and a handler map must
  // not require a fully-populated tuning block to be constructed.
  const rc = runtime.runtimeConfig as Partial<AshbyRuntime['runtimeConfig']> | undefined;
  // Same channel the runtime loop logs on, so a prefilter skip and a queue
  // event sit side by side in one stream.
  const logger = createLogger('ashby-runtime');
  // Built ONCE per handler map so its 60s cache is shared across every signal
  // job. Built per-job it would re-read on each one and defeat its own point.
  // Omitted entirely when the runtime has no enabled-mapping loader (a
  // minimal test stub), which leaves the pre-filter unwired and the signal
  // path byte-identical to its previous behaviour.
  // Built whenever a loader exists, because the MISMATCH OBSERVER needs it even
  // while the skip itself is disabled — that is how the evidence for enabling
  // the flag is gathered.
  const stageInterest = deps.stageInterest
    ?? (runtime.enabledMappings
      ? createStageInterestFilter({ mappings: runtime.enabledMappings })
      : undefined);
  // The SKIP is opt-in and runtime-flippable; the observer is not gated.
  const stagePrefilterEnabled = deps.stagePrefilterEnabled ?? rc?.stagePrefilterEnabled === true;
  // Phone parsing (ADR-0018). OFF stops every profile ENQUEUE and turns a
  // queued profile job into a no-op; the always-on guards below (the
  // ingestion's phone-parsing return, the late-resume refusal) do not read it.
  const phoneParsingEnabled = deps.phoneParsingEnabled ?? rc?.phoneParsingEnabled === true;
  // The webhook nudge (M031 S4): a stage change for an imported application
  // marks its progress row due now. Wired only while ASHBY_PROGRESS_ENABLED is
  // on, so off means no call and no write. Built ONCE per handler map so its
  // failure backoff is shared by every signal job on this machine. Bounded
  // and never throwing (progress-nudge.ts); a failure logs a code only.
  const progressEnabled = deps.progressEnabled ?? rc?.progress?.enabled === true;
  const nudgeProgress = !progressEnabled
    ? undefined
    : deps.progressNudge
      ?? (runtime.progressNudge
        ? createProgressNudge({
            store: runtime.progressNudge,
            onFailure: (code) => logger.warn('unknown_event', {
              error_category: 'ashby_progress_nudge',
              error_type: code,
            }),
          })
        : undefined);
  const scannerGate = deps.scannerGate
    ?? (() => checkScannerReadiness({ timeoutMs: rc?.scannerReadinessTimeoutMs }));
  const scannerDeferSeconds = deps.scannerDeferSeconds
    ?? rc?.scannerDeferSeconds
    ?? DEFAULT_SCANNER_DEFER_SECONDS;
  const scannerDeferDeadlineMs = deps.scannerDeferDeadlineMs
    ?? rc?.scannerDeferDeadlineMs
    ?? DEFAULT_SCANNER_DEFER_DEADLINE_MS;
  const parseDeferSeconds = deps.parseDeferSeconds ?? DEFAULT_PARSE_DEFER_SECONDS;
  const parseDeferDeadlineMs = deps.parseDeferDeadlineMs ?? DEFAULT_PARSE_DEFER_DEADLINE_MS;
  const midflightRecheckSeconds =
    deps.midflightRecheckSeconds ?? DEFAULT_MIDFLIGHT_RECHECK_SECONDS;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const gates = {
    enabled: true,
    // The email channel stays provider-gated until an approved provider AND a
    // verified sending domain exist. Both false here means zero sends.
    email: { providerApproved: false, domainVerified: false },
  };

  /** Enqueue one link's profile job; see {@link enqueueAshbyProfileJob}. */
  const enqueueProfileJob = (applicationLinkId: string, delayMs: number) =>
    enqueueAshbyProfileJob(runtime.queue, applicationLinkId, delayMs, nowMs);

  /** Enqueue one link's ingestion, exactly as the import does. */
  const enqueueIngestionJob = (applicationLinkId: string) =>
    runtime.queue.enqueue(
      ASHBY_INGESTION_QUEUE,
      { provider: 'ashby', applicationLinkId },
      { dedupKey: ingestionDedupKey(applicationLinkId), maxAttempts: 5 },
    );

  return {
    // ── 1. Signal: re-read authoritative state, gate, and schedule an import ──
    [ASHBY_SIGNAL_QUEUE]: async (job) => {
      const payload = job.payload as AshbySignalPayload;
      const signalResult = await processAshbySignal(payload, {
        client: runtime.client,
        mappings: runtime.mappings,
        // The concrete runtime always supplies this authorizer. Minimal unit
        // runtimes predating 0106 omit it and retain decision-only behavior;
        // production composition cannot reach this branch without the seam.
        enforceActivationFence: true,
        isExplicitImportAuthorized: runtime.isExplicitImportAuthorized!,
        isSnapshotApplicationAuthorized: runtime.isSnapshotApplicationAuthorized,
        history: runtime.client,
        receipts: runtime.receipts,
        // candidateDelete stays capability-gated OFF until a tenant probe.
        candidateDeleteEnabled: false,
        // Local, fail-open pre-filter: spend no provider round-trip on a stage
        // no enabled mapping names. Undefined here simply means no fast path.
        ...(stageInterest && stagePrefilterEnabled
          ? { isStageOfInterest: withColdStages(stageInterest, runtime.routing) }
          : {}),
        // 0208: the cold lane (New Lead), consulted only where today's answer
        // is `stage_not_ai`. Absent (switch off, hand-built runtime) = today.
        ...(runtime.routing
          ? {
              coldLane: (jobId: string) => runtime.routing!.coldLanes.forJob(jobId),
              admitColdByHistory: (input: { applicationId: string; stageId: string; fenceAt: string | null; deadlineAt?: number }) =>
                admitColdByHistory(runtime.client, input),
            }
          : {}),
        // Freshness for the progress worker, ahead of the pre-filter. Never a
        // decision: absent (switch off) the path is byte-identical.
        ...(nudgeProgress ? { nudgeProgress } : {}),
        // M052: the Lexy stage nudge, the same rules as the progress nudge. Absent = today.
        ...(deps.lexyStageNudge ? { lexyStageNudge: deps.lexyStageNudge } : {}),
        onImportEligible: async ({ applicationId, jobId, stageId, source, explicitImportRunId }) => {
          // Dedup by APPLICATION: a duplicate webhook, a redelivery, and a
          // reconciliation recovery all collapse onto one live import job.
          await runtime.queue.enqueue(
            ASHBY_IMPORT_QUEUE,
            { provider: 'ashby', externalApplicationId: applicationId, jobId, stageId, source, explicitImportRunId },
            { dedupKey: importDedupKey(applicationId), maxAttempts: 5 },
          );
        },
        // The ONLY place the hint is checked against authoritative truth. It
        // runs only where the provider read was already paid for, so it is
        // free — and without it a systematically wrong hint would be
        // undetectable at any volume, forever, because the skip path never
        // reads. A non-zero count here is the signal to defuse the fast path.
        onStageHintObserved: ({ hintedStageId, authoritativeStageId }) => {
          if (hintedStageId === authoritativeStageId) return;
          // A bare hint≠authoritative comparison is NOISE, not evidence: any
          // application that moved stages between webhook emission and job
          // execution mismatches, and during a backlog — the state this whole
          // change exists for — that is the COMMON case. A warn that fires
          // constantly for benign reasons is not a tripwire.
          //
          // Only one mismatch class is dangerous: the authoritative stage IS
          // one an enabled mapping names, so had the skip been taken on this
          // hint it would have dropped a real, screenable candidate. Narrowing
          // to that makes a non-zero count actionable. The lookup is the same
          // cached set the filter uses, so it costs nothing.
          if (!stageInterest || typeof authoritativeStageId !== 'string') return;
          // BOTH halves are required, and asking only the second is the bug
          // this replaced: a skip happens iff the HINT is unmapped, so without
          // that half the warn fires hardest while the filter is failing open
          // (the 5s backoff window answers `true` for everything) — precisely
          // when no skip was possible and nothing could have been dropped.
          // `stageInterest` is wrapped in the promise chain, not called as an
          // argument, so a synchronous throw from a sync seam is caught here
          // rather than escaping to the caller.
          void Promise.resolve()
            .then(async () => {
              const hintWouldSkip = (await stageInterest(hintedStageId)) === false;
              if (!hintWouldSkip) return;
              const authoritativeIsMapped = (await stageInterest(authoritativeStageId)) === true;
              if (!authoritativeIsMapped) return;
              logger.warn('unknown_event', {
                error_category: 'ashby_stage_hint_would_have_skipped',
                error_type: 'signal_prefilter',
              });
            })
            .catch(() => { /* observation must never fail a signal */ });
        },
      }, { createdAt: job.createdAt });
      // Metadata only — a sanitized decision code, never an identifier. The
      // incident this change fixes was invisible precisely because a queue can
      // complete jobs while doing nothing useful; a skip that logs nothing
      // would repeat that.
      if (signalResult.decision === 'stage_not_of_interest') {
        logger.info('unknown_event', {
          error_category: 'ashby_signal_prefilter_skipped',
          error_type: signalResult.decision,
        });
      }
    },

    // ── 2. Import: link + invite operations + ingestion work item ────────────
    [ASHBY_IMPORT_QUEUE]: async (job) => {
      const payload = job.payload as {
        externalApplicationId?: string;
        jobId?: string;
        stageId?: string;
        source?: 'webhook' | 'reconcile' | 'explicit_backlog';
        explicitImportRunId?: string;
      };
      const appId = payload?.externalApplicationId;
      if (typeof appId !== 'string' || appId.length === 0) {
        throw new Error('malformed_import_payload');
      }
      const result = await runImport(appId, {
        gates,
        client: runtime.client,
        stores: runtime.stores,
        resolveMapping: (jobId) => runtime.resolveMappingByJobId(jobId),
        // PR-L: a retired legacy lane withholds the browser invite.
        legacyBrowserScreeningEnabled,
        admitIntake: async ({ applicationId, jobId, stageId }) => {
          if (runtime.isSnapshotApplicationAuthorized && await runtime.isSnapshotApplicationAuthorized({ applicationId, jobId, stageId })) return true;
          if (payload.source === 'explicit_backlog' && payload.explicitImportRunId
              && await runtime.isExplicitImportAuthorized!({ runId: payload.explicitImportRunId, applicationId, jobId, stageId })) return true;
          const mapping = await runtime.resolveMappingByJobId(jobId);
          if (mapping.status !== 'enabled' || !mapping.activationAt) return false;
          // The signal receipt may already be processed. Completing an import
          // job on a transient history failure would strand that application:
          // receipt dedup would then refuse recovery. Let the queue retry it.
          return (await admitStageAfterActivation(runtime.client, {
            applicationId, stageId, activationAt: mapping.activationAt,
          })) === 'admit';
        },
        readResumeFileHandle: (info) => extractResumeHandle(info),
        // 0208: the cold lane and the New Lead / Hello Christy conflict rule.
        ...(runtime.routing ? { routing: importRoutingFor(runtime) } : {}),
        // The shell seam. Ownership is resolved HERE, through the same
        // `resolveMappingForLink` the ready path already uses, so there is one
        // answer to "who owns rows created for this link" and not two.
        materializeShell: async (applicationLinkId) => {
          const link = await runtime.stores.readLink(applicationLinkId);
          // A terminal application gains no candidate. Not a failure.
          if (!link || link.terminalState) {
            return { status: 'skipped', reason: 'blocked_terminal' };
          }
          const mapping = await runtime.resolveMappingForLink(applicationLinkId);
          // Only an ENABLED mapping may create rows (a pause landing between
          // the import decision and this write). Nothing to own ⇒ no shell,
          // and no retry loop against a mapping that is off on purpose.
          if (!mapping) return { status: 'skipped', reason: 'no_mapping' };
          return materializeCandidateShell(applicationLinkId, {
            store: runtime.materialization,
            mapping,
            isTerminal: false,
            existingCandidateId: link.candidateId,
          });
        },
      });
      // The shell could not be bound. Throwing is the point: the durable
      // import job must NOT complete while the row that makes this application
      // visible does not exist. Every step of `runImport` is idempotent, so
      // the queue's ordinary bounded retry re-runs it safely, and a job that
      // exhausts its attempts dead-letters LOUDLY instead of leaving an
      // invisible candidate behind.
      if (result.status === 'shell_unbound') throw new Error('ashby_import_shell_unbound');
      // 0144: the M035 public booking import owns this application, so the
      // import did nothing at all: no resume ingestion, no profile step and
      // never a Christy call, for good (the intake never changes). A stage
      // webhook or reconciliation reaches this when HR moves such an
      // application into the AI-screening stage, which HR may expect to start
      // Christy, so it is a WARNING (S12 fix round F2; runbook
      // ashby-runtime-activation.md §12). Metadata only, no identifier.
      if (result.status === 'skipped' && result.reason === 'r1_public_booking') {
        logger.warn('unknown_event', {
          error_category: 'ashby_import_skipped',
          error_type: 'r1_public_booking',
        });
        return;
      }
      if (result.status === 'imported' && result.legacyInviteSkipped) {
        // Metadata only, no identifier: the skip must be visible in the logs.
        logger.info('unknown_event', {
          error_category: 'ashby_legacy_browser_invite_skipped',
          error_type: 'browser_screening_retired',
        });
      }
      if (result.status === 'skipped'
          && (result.reason === 'mapping_inactive' || result.reason === 'stage_not_ai')
          && typeof payload.stageId === 'string'
          && !(await runtime.stores.findLinkByApplicationId(appId))) {
        // A pause/re-enable may invalidate the signal's already-processed
        // handoff before import executes. Keep that conditional receipt
        // recoverable for a later genuine transition or confirmed snapshot.
        if (!runtime.receipts.markStatus) throw new Error('ashby_receipt_reopen_unavailable');
        await runtime.receipts.markStatus({
          webhookActionId: stageDedupId(appId, payload.stageId),
          action: CANDIDATE_STAGE_CHANGE_ACTION,
          status: 'received',
        });
      }
      if (result.status !== 'imported') return;

      // ── 0208: a link blocked at import (moved between New Lead and Hello
      // Christy) gets its cycle closed now, as cancelled / stage_conflict, so
      // the list shows "Not called" rather than "In process". ensure creates
      // and closes it in one call and mints no consent. A failure throws: the
      // import is idempotent and the queue retries it.
      if (result.routingBlocked && runtime.stores.ensurePhoneEngagement) {
        await runtime.stores.ensurePhoneEngagement(result.applicationLinkId);
      }
      // 0212: a person entering Hello Christy on a NEW job (one none of the
      // person's other applications is on) loses the old Christy tag at once;
      // the RPC enqueues only then. A re-application to a job already applied
      // to waits for admission to calling (admitCalledCandidate). A first
      // import or a routing block asks; a re-import of a known link does not.
      // Best effort: a tag never fails an import.
      if (result.routingBlocked || !result.reused) {
        await enqueueNewApplicationTag(runtime, logger, result.applicationLinkId,
          result.routingBlocked ? 'routing_blocked' : 'import');
      }

      // ── Phone parsing (ADR-0018): classify a no-resume application LATER ──
      // Only while the switch is on, so with it off this handler is exactly
      // what it was. Delayed by PROFILE_CLASSIFY_DELAY_MS: a resume that lands
      // inside the window is bound by a re-import and follows today's path,
      // and the job re-reads Ashby before it decides anything.
      //
      // BEST EFFORT. The profile sweep is the backstop, so a failure here must
      // not fail an import that is otherwise complete — and it must not skip
      // the ingestion enqueue below, which is unchanged (and a no-op for a
      // link with no handle).
      if (phoneParsingEnabled) {
        try {
          const link = await runtime.stores.readLink(result.applicationLinkId);
          // 0144: never for a public booking import (unreachable: `runImport`
          // skips such a link; explicit so the rule holds on its own).
          if (link && !link.externalResumeFileHandle && link.intakeType !== 'phone_parsing'
              && link.intakeType !== 'r1_public_booking'
              && result.decision.action === 'import') {
            const mapping = await runtime.resolveMappingByJobId(result.decision.jobId);
            if (mapping.screeningMode === 'phone_primary') {
              await enqueueProfileJob(result.applicationLinkId, PROFILE_CLASSIFY_DELAY_MS);
            }
          }
        } catch {
          // Sanitized code only, like every other best-effort enqueue here.
          logger.warn('unknown_event', {
            error_category: 'ashby_profile_enqueue_failed',
            error_type: 'import',
          });
        }
      }

      // Seed the ephemeral ingestion as durable work — but ONLY when there is
      // ingestion work left to do. `ready` and `cancelled` are terminal states
      // in the 0029 state machine, so a redelivered signal against an
      // already-ingested link must not re-enqueue: doing so re-resolved a
      // presigned URL and re-downloaded, re-scanned and re-parsed the
      // candidate's resume while the durable row still read `ready`
      // (review finding M2).
      const existingIngestion = await runtime.stores.readIngestion(result.applicationLinkId);
      if (existingIngestion && TERMINAL_INGESTION_STATES.has(existingIngestion.state)) return;

      await runtime.queue.enqueue(
        ASHBY_INGESTION_QUEUE,
        { provider: 'ashby', applicationLinkId: result.applicationLinkId },
        { dedupKey: ingestionDedupKey(result.applicationLinkId), maxAttempts: 5 },
      );
    },

    // ── 3. Ingestion: ephemeral fetch → scan → parse → candidate ─────────────
    // `buildIngestionPorts` is async (it resolves a short-lived presigned URL),
    // but `runIngestionJob` takes a sync factory — so the ports are awaited
    // here and handed over as a thunk.
    [ASHBY_INGESTION_QUEUE]: async (job) => {
      const payload = job.payload as { applicationLinkId?: string };
      const linkId = payload?.applicationLinkId;
      if (typeof linkId !== 'string' || linkId.length === 0) {
        throw new Error('malformed_ingestion_payload');
      }

      const link = await runtime.stores.readLink(linkId);
      // A terminal application is not an error — there is simply no work.
      if (!link || link.terminalState) return;

      // Second guard, at execution time: the ingestion may have reached a
      // terminal state between enqueue and claim. Checked BEFORE anything
      // resolves the short-lived presigned URL — so a redundant job costs zero
      // provider calls and zero resume bytes.
      const current = await runtime.stores.readIngestion(linkId);
      if (current && TERMINAL_INGESTION_STATES.has(current.state)) return;

      // ── The M035 public booking import owns this application (0144) ─────
      // It never gets a resume ingestion (0144 §3 refuses the row), so a job
      // that reached it anyway is a quiet, logged no-op: nothing resolves a
      // URL, scans, parses or asks the profile job. Always on.
      if (link.intakeType === 'r1_public_booking') {
        logger.info('unknown_event', {
          error_category: 'ashby_ingestion_skipped',
          error_type: 'r1_public_booking',
        });
        return;
      }

      // ── Phone parsing owns this application (ADR-0018) ──────────────────
      // The Ashby profile was applied, so the resume pipeline must never parse
      // over it: a resume that arrives later stays unread (owner decision Q1),
      // and is logged so it is visible. Always on, whatever the kill switch
      // says — it protects data the profile job already wrote.
      if (link.intakeType === 'phone_parsing') {
        if (link.externalResumeFileHandle) {
          logger.info('unknown_event', {
            error_category: 'ashby_late_resume_ignored',
            error_type: 'ingestion',
          });
          // A stamped link with a handle is a B3 fallback, whose ingestion
          // rests in `failed_review` on a document verdict that neither a
          // re-import nor an operator recovery requeues. Any other state
          // means something requeued it anyway; this handler will never read
          // it, so say so loudly rather than let it sit in `queued` unseen.
          if (current && current.state !== 'failed_review') {
            logger.warn('unknown_event', {
              error_category: 'ashby_phone_parsing_ingestion_requeued',
              error_type: current.state,
            });
          }
        }
        return;
      }

      // An application that carried no resume handle has nothing to ingest.
      // This is decided from the LINK — the fact itself — and never from
      // "does an ingestion row exist", because `runImport` seeds an ingestion
      // row for every link including this one.
      if (!link.externalResumeFileHandle) return;

      // ── B3: AN UNREADABLE RESUME FALLS BACK TO PHONE PARSING (ADR-0018) ──
      // Once this link's ingestion rests in `failed_review` on a verdict about
      // the DOCUMENT (`isUnreadableResumeReason`), ask the profile job to
      // screen the candidate from the Ashby profile instead. A machine-class
      // reason (an outage, a deadline, a failed persist) never asks: the
      // resume may be fine and a requeue re-runs it. The job and its RPC
      // decide whether it may (reason, switch, mapping, engagement); this
      // only asks, and only for a phone_primary mapping, so a browser link's
      // failure never costs an Ashby read.
      //
      // DELAYED like the import's classification, because this IS a
      // classification: nothing is dialled without a resume until the window
      // that covers the API/worker deploy skew has passed (Addendum B1).
      //
      // BEST EFFORT, AND ITS OWN catch: the sweep's arm C is the backstop,
      // and a failed enqueue must not fail an ingestion that already rested.
      const requestPhoneParsingFallback = async (reason: string): Promise<void> => {
        if (!phoneParsingEnabled || !isUnreadableResumeReason(reason)) return;
        try {
          if (!link.externalJobId) return;
          const mapping = await runtime.resolveMappingByJobId(link.externalJobId);
          if (mapping.screeningMode !== 'phone_primary') return;
          await enqueueProfileJob(linkId, PROFILE_CLASSIFY_DELAY_MS);
        } catch {
          logger.warn('unknown_event', {
            error_category: 'ashby_profile_enqueue_failed',
            error_type: 'ingestion_failed_review',
          });
        }
      };

      /**
       * Record a durable, sanitized ingestion failure. Best effort. A write
       * that landed asks for the phone-parsing fallback (B3) — which every
       * reason this handler writes itself, all machine-class, declines.
       */
      const failIngestion = async (reason: string): Promise<void> => {
        let rested = false;
        try {
          const outcome = await runtime.stores.advanceIngestion(linkId, 'failed_review', { failedReason: reason });
          rested = outcome.status === 'ok';
        } catch { /* the queue outcome below is the authoritative signal */ }
        if (rested) await requestPhoneParsingFallback(reason);
      };

      // ── Mid-flight rescue: a previous run of THIS job died in place ──────
      // Placed before the scanner gate so the row is back at `queued` by the
      // time the gate can defer — the gate's contract ("the ingestion row stays
      // `queued`") is only true if we got it there first.
      //
      // LIVENESS IS THE RPC'S JOB, NOT OURS. An earlier revision asserted here
      // that "this job holds the only lease for this link, so the owning
      // process is gone". That is false: the lease is not the process. The
      // runner observes a lost heartbeat and deliberately keeps running the
      // handler, and `reclaim_expired_jobs` requeues with no liveness proof, so
      // a second worker can be here while the first is still downloading. The
      // RPC decides on `updated_at` age under the row lock and answers
      // `recently_active` when a live run may still own the row — which is a
      // WAIT, never a failure.
      // LEAVE IT. `structuring` is stranded but unsafe to re-drive, and the
      // health counter is the whole signal — which only works if the row stays
      // put. Returning here also spares a pointless scanner-gate call and the
      // refused entry transition below.
      if (current && UNRESCUABLE_MIDFLIGHT_STATES.has(current.state)) return;

      if (current && MIDFLIGHT_INGESTION_STATES.has(current.state)) {
        // No seam ⇒ no rescue. The row stays mid-flight and the counters see
        // it; this branch is test-only in practice (the production store
        // always provides the seam).
        if (!runtime.stores.resumeIngestionMidflight) return;
        // A transport failure leaves the row exactly as it is and completes
        // the job. That is WEAKER than throwing (which would retry inside the
        // job's budget and surface via `dlqDepth >= 1`) and it is a deliberate
        // choice, not an oversight: the row is still mid-flight, so the new
        // `ingestion_stuck_scanning`/`_extracting` counters see it, and the
        // alternative this PR tried — writing a reason — is what overwrote
        // real verdicts at four separate sites across three review rounds.
        // Revisit when the loud-exit work lands with the verdict invariant
        // designed in.
        //
        // (An earlier revision of this comment claimed the code retried and
        // recorded the reason on the last attempt. It did neither — a comment
        // describing a policy the code does not implement is worse than no
        // comment, because it stops the next reader checking.)
        let resumed: { status: string };
        try {
          resumed = await runtime.stores.resumeIngestionMidflight(
            linkId, MIDFLIGHT_RESUME_REASON,
          );
        } catch {
          // The rescue could not be ASKED. Leave the row exactly as it is and
          // let the queue retry: it is still mid-flight, so the
          // `ingestion_stuck_scanning`/`_extracting` counters see it, and
          // writing a reason here is what laundered verdicts three rounds
          // running.
          return;
        }
        if (resumed.status !== 'ok') {
          // `recently_active` means a live run may still own this row. Waiting
          // is the CORRECT outcome — resting it would kill a healthy
          // ingestion, and re-driving it would re-download the same résumé
          // under the worker that is already holding it.
          //
          // This wait is SELF-TERMINATING and needs no wall clock of its own:
          // the RPC's refusal is `updated_at`-based, and a dead owner stops
          // touching the row, so the age crosses `p_min_stale_seconds` (900s)
          // and the very next poll rescues it. If something IS still touching
          // it, the row is genuinely live and waiting is right. An earlier
          // revision added a deadline anchored on `job.createdAt` — which
          // `defer_job` never resets and which is shared with the scanner's
          // 8-hour budget — so a backlogged job wrote off a live row on its
          // FIRST check, having waited zero seconds.
          if (resumed.status === 'recently_active') {
            return {
              outcome: 'defer',
              reasonCode: MIDFLIGHT_RECENTLY_ACTIVE_REASON,
              delaySeconds: midflightRecheckSeconds,
            } satisfies QueueDeferDirective;
          }
          // EVERY OTHER REFUSAL LEAVES THE ROW ALONE — `blocked_terminal`
          // (the application was withdrawn), `retry_exhausted` (the row burned
          // its 0032 budget dying mid-flight), `invalid_state` (it moved out
          // from under us, possibly to a VERDICT another worker just wrote).
          // The row stays mid-flight and the health counters report it; a
          // human decides. That is deliberately less than "record why" — see
          // the note beside the rest codes above for why this PR stops here.
          return;
        }
      }

      // ── Scanner readiness: the LAST free moment to decide not to start ──
      // Checked here, while the durable row is still `queued` and before ANY
      // provider call, because this is the only point at which "not yet" is
      // free: one transition later the row is `fetching` and the only ways
      // out of it are forward or `failed_review`.
      //
      // A negative verdict is a DEFERRAL, not a failure — the queue refunds
      // the attempt the claim charged, the ingestion row stays `queued`, and
      // nothing is downloaded, scanned, or dead-lettered. The canary's cold
      // boot burned an attempt and stranded a resume in `failed_review`
      // precisely because this question was asked after the download instead
      // of before it.
      //
      // BOUNDED RACE, stated rather than pretended away: the scanner is
      // proven ready HERE, and the bytes are scanned a bounded moment later
      // (one `file.info` call plus one download, each transport-bounded).
      // freshclam can only make the database newer and installs by atomic
      // rename, so the realistic direction of change inside that window is
      // safe. If the scanner genuinely degrades mid-flight the scan still
      // fails closed exactly as before, landing `failed_review` with a
      // transient `scan_scanner_*` reason — recoverable by the documented
      // requeue, not by silently trusting a stale verdict.
      const gate = await scannerGate();
      if (gate.action === 'defer') {
        return {
          outcome: 'defer',
          reasonCode: gate.reasonCode,
          delaySeconds: scannerDeferSeconds,
        } satisfies QueueDeferDirective;
      }

      // ── Leave `queued` BEFORE talking to the provider ──────────────────
      // The 0029 trigger allows `queued -> {fetching, cancelled}` only, so
      // `failed_review` is not reachable from `queued` at all. Every provider
      // failure below therefore used to leave the row stranded in `queued`
      // forever with no signal anywhere — the canary's durable symptom. One
      // transition first makes the existing failure path reachable, needs no
      // migration, and preserves the state machine's meaning (`fetching` =
      // "we have started talking to the provider"). The presigned URL is
      // still resolved at the last possible moment relative to the DOWNLOAD,
      // so the security rationale for late resolution is untouched.
      const started = await runtime.stores.advanceIngestion(linkId, 'fetching');
      if (started.status !== 'ok') {
        // THE LINE THE RCA BLAMES, and it stays as it was. Two résumés were
        // lost because the row was `scanning`, this transition was refused as
        // `invalid_transition`, and the handler returned here while the job
        // reported success.
        //
        // The CAUSE is fixed above — a mid-flight row is walked back to
        // `queued` before we ever get here — and what remains stranded is now
        // COUNTED (`ingestion_stuck_scanning`/`_extracting`/`_structuring`),
        // so it is no longer invisible. Recording a reason here as well was
        // tried and reverted: `failed_review -> failed_review` is a same-state
        // no-op and the RPC rewrites `failed_reason` unconditionally, so this
        // line overwrote real verdicts — including `scan_infected` — and made
        // a known-infected résumé re-downloadable. Three review rounds found
        // that defect at four sites. Visibility without a write is the
        // trade this PR deliberately takes.
        return;
      }

      let built;
      try {
        built = await runtime.buildIngestionPorts({
          applicationLinkId: linkId,
          onState: async (state, provenance) => {
            // The 0029 trigger rejects an illegal transition and the RPC
            // returns `invalid_transition` rather than throwing. Ignoring that
            // status let the in-memory pipeline keep running against a durable
            // row that no longer described reality; abort instead so the bytes
            // are wiped on the ingestion's own terminal path.
            const outcome = await runtime.stores.advanceIngestion(linkId, state, provenance);
            if (outcome.status !== 'ok') {
              throw new Error(`ashby_ingestion_${outcome.status}`);
            }
          },
        });
      } catch (err) {
        if (isPermanentAshbyFailure(err)) {
          // Deterministically permanent: fail the job ONCE with the durable
          // reason recorded, instead of five identical attempts into the DLQ.
          await failIngestion(ingestionFailureReason(err));
          return;
        }
        // Transient. Retry — but on the LAST attempt record the durable
        // failure too, so a dead-lettered job can never leave the ingestion
        // row stranded mid-flight.
        if (job.attempts >= job.maxAttempts) await failIngestion(ingestionFailureReason(err));
        throw err;
      }

      // KNOWN GAP, LEFT AS IT WAS. Both of these return with the row already
      // `fetching`, and `fetching` is a bad state to be stranded in — no
      // audited RPC accepts it. `link_missing` is also not proof the link is
      // gone: `runtime.ts` returns it for `error || !data`, so a transient
      // blip reads identically to a deletion.
      //
      // Resting them machine-class was tried and reverted with the rest of the
      // loud-exit work: `failIngestion` here can overwrite a verdict another
      // worker just wrote, which is the defect this PR spent three review
      // rounds failing to contain. Fixing these two properly means solving
      // "record without overwriting" once, for every exit — which is the
      // follow-up, not this change. Noted here so the next reader finds the
      // gap deliberately marked rather than silently present.
      if (built.status === 'link_missing') return;
      if (built.status === 'no_resume') {
        // The link claimed a handle a moment ago and now reports none. Not a
        // provider failure; nothing to ingest.
        return;
      }
      if (built.status === 'url_unresolved') {
        // A real provider failure that used to be reported as job SUCCESS.
        await failIngestion('fetch_url_unresolved');
        return;
      }
      const ports = built.ports;

      const result = await runIngestionJob(linkId, {
        gates,
        stores: runtime.stores,
        // The ports gain the pre-`ready` persistence seam. Built here, in the
        // composition root, because ownership resolution lives here — the
        // pure ingestion knows nothing about mappings or candidates.
        buildIngestionPorts: () => ({
          ...ports,
          persist: (structured, provenance) =>
            persistParsedCandidate(runtime, linkId, link, structured, provenance.structurerVersion),
        }),
        isCancelled: async () => {
          const l = await runtime.stores.readLink(linkId);
          return l?.terminalState != null;
        },
      });

      // ── Post-scan deferral: the scanner never produced a verdict ────────
      // The file WAS downloaded (the readiness gate was satisfied when this
      // job started) but the scanner could not screen it — it went busy, timed
      // out, or lost its database mid-flight. That is not a statement about
      // the resume, so the row must not be written off. It returns to `queued`
      // (0037 retry edge) and the queue job defers with its attempt refunded.
      // ── Post-parse deferral: the PARSER never produced a verdict ────────
      // The document was fetched and screened safe; the parser child was then
      // killed by its wall-clock timeout, or the bounded pool refused the
      // submission. Neither is a statement about the document, so neither may
      // rest the row in `failed_review` — the same conflation PR #69 removed
      // from the scanner and PR #66 removed from the invite budget.
      //
      // The durable row is `extracting` here, NOT `queued`: the guard/parse
      // step transitions first so it is observable. `extracting -> queued` is
      // therefore the edge that has to exist, and migration 0039 makes it
      // legal ONLY through this guarded, reason-allowlisted, attempt-charging
      // RPC — `advance_ashby_ingestion` still refuses it.
      if (
        result.status === 'done'
        && result.outcome.state === 'deferred'
        && result.outcome.deferSource === 'parse'
      ) {
        const parseCode = result.outcome.reason;

        // BOUND, shipped with the weakening it bounds. Derived from the job's
        // own creation so it resets with every enqueue and needs no counter.
        //
        // FAIL CLOSED on an unusable clock. `Date.parse` answers NaN for a
        // malformed timestamp, and the previous `Number.isFinite(waitedMs)`
        // guard then skipped the deadline check entirely — so the one input
        // that makes the bound uncomputable was also the one that switched it
        // off. A wait we cannot prove is inside its bound is treated exactly
        // like a wait that has outlived it: stop waiting, and say so with its
        // own code rather than pretending a deadline was measured.
        const createdAtMs = Date.parse(job.createdAt);
        if (!Number.isFinite(createdAtMs)) {
          await failIngestion(PARSE_DEFER_CLOCK_REASON);
          return;
        }
        const waitedMs = Math.max(0, nowMs() - createdAtMs);
        if (waitedMs > parseDeferDeadlineMs) {
          await failIngestion(PARSE_DEFER_DEADLINE_REASON);
          return;
        }

        // No seam ⇒ no way to record the wait ⇒ do not take one.
        if (!runtime.stores.deferIngestionParse) {
          await failIngestion(PARSE_DEFER_UNAVAILABLE_REASON);
          return;
        }
        const requeued = await runtime.stores.deferIngestionParse(linkId, parseCode);
        if (requeued.status !== 'ok') {
          // `retry_exhausted` (the unchanged 0032 ceiling) or a concurrent
          // cancel. The row cannot go back, so rest it loudly rather than
          // defer a job whose durable state can never advance again.
          if (requeued.status === 'retry_exhausted') {
            await failIngestion(PARSE_DEFER_EXHAUSTED_REASON);
          } else {
            await failIngestion(parseCode);
          }
          return;
        }
        return {
          outcome: 'defer',
          reasonCode: parseCode,
          delaySeconds: parseDeferSeconds,
        } satisfies QueueDeferDirective;
      }

      if (result.status === 'done' && result.outcome.state === 'deferred') {
        // Normalised through the SAME minting function the readiness gate
        // uses, so both deferral classes land in one durable vocabulary and
        // the `scanner%` health filter sees all of them. Minting a reason
        // locally here is exactly how the post-scan class became invisible to
        // the counter added for it.
        const reason = scannerDeferReason(result.outcome.scanStatus);

        // BOUND. Derived from the job's own creation, so it resets with every
        // new enqueue and needs no counter with a reset lifecycle. Past it,
        // waiting stops being correct and becomes a hidden backlog, so the
        // outcome becomes a real, loud, human-visible failure.
        const waitedMs = Math.max(0, nowMs() - Date.parse(job.createdAt));
        if (Number.isFinite(waitedMs) && waitedMs > scannerDeferDeadlineMs) {
          await failIngestion(DEFER_DEADLINE_REASON);
          return;
        }

        const requeued = await runtime.stores.advanceIngestion(linkId, 'queued');
        if (requeued.status !== 'ok') {
          // `retry_exhausted` (the 0032 ceiling) or a concurrent cancel. The
          // row cannot go back, so resting it loudly beats deferring a job
          // whose durable state can never advance again.
          if (requeued.status === 'retry_exhausted') await failIngestion(DEFER_EXHAUSTED_REASON);
          // Any OTHER refusal leaves the row parked in `scanning` — now
          // COUNTED by `ingestion_stuck_scanning` rather than invisible.
          // Recording a reason here belongs with the rest of the loud-exit
          // work; see the note beside the rest codes at the top of this file.
          return;
        }
        return {
          outcome: 'defer',
          reasonCode: reason,
          delaySeconds: deferSecondsFor(result.outcome.scanStatus),
        } satisfies QueueDeferDirective;
      }

      // The pipeline's own verdict (B3). Only a document verdict asks;
      // `materialize_failed` from the persistence seam and `unexpected_error`
      // are machine-class and do not. `onState` throws on a refused write, so
      // the row says `failed_review`. The profile job re-reads the state and
      // reason before it acts, so a write that did not land costs one read.
      if (result.status === 'done' && result.outcome.state === 'failed_review') {
        await requestPhoneParsingFallback(result.outcome.reason);
        return;
      }

      // Nothing is materialized HERE any more. Persistence runs INSIDE the
      // ingestion, through the `persist` port wired above, strictly BEFORE the
      // durable `ready` transition — see `persistParsedCandidate` below and
      // the port's own documentation. Reaching this point with
      // `outcome.state === 'ready'` therefore means the candidate is already
      // populated, and a persistence failure has already parked the row in
      // `failed_review / materialize_failed` instead of marking it done.
      //
      // Phone-primary materialization is deliberately AFTER `ready`: the
      // database RPC re-checks that terminal state under lock, creates at most
      // one engagement per application, and leaves missing prerequisites as a
      // visible pending row. It does not dial; admit_phone_attempt remains the
      // only billable authority. Older injected stores omit this optional seam.
      if (result.status === 'done'
        && result.outcome.state === 'ready'
        && runtime.stores.ensurePhoneEngagement) {
        const engagement = await runtime.stores.ensurePhoneEngagement(linkId);
        // M045 S3: an engagement may now be dialable; the due pass need not
        // wait for its timer. No-op unless LOOP_WAKE_MODE=on AND
        // PHONE_WAKE_MODE=on; at most one per 7.5 s (the due loop's own
        // shortest cadence), so an import never runs it more often.
        if (engagement?.engagementId) wake('phone:due', 'engagement_ensured');

        // ── D3: THE RESUME CARRIED NO DIALABLE NUMBER (ADR-0018) ─────────
        // Ask the profile job for the candidate's Ashby number now, rather
        // than leave the engagement parked until the sweep reaches it. The job
        // and its RPC decide whether a number may be applied; this only asks.
        //
        // BEST EFFORT, AND ITS OWN catch: the sweep's arm A is the backstop,
        // and a failed enqueue must not fail an ingestion that is finished.
        if (phoneParsingEnabled && engagement?.status === 'phone_invalid') {
          try {
            await enqueueProfileJob(linkId, 0);
          } catch {
            logger.warn('unknown_event', {
              error_category: 'ashby_profile_enqueue_failed',
              error_type: 'ingestion_ready',
            });
          }
        }

        // ── AND ASK FOR THIS CANDIDATE'S OWN QUESTIONS ──────────────────
        // HERE, because this is the first moment we know the person will
        // actually be called.
        //
        // THE DEADLINE IS NOT THE DIAL, and an earlier version of this comment
        // said it was. `start_phone_assessment` snapshots the plan BEHIND the
        // consent gate — it refuses until the engagement reaches `in_call` —
        // so the real deadline is disclosure delivered on the first answered
        // call, which is later and more forgiving. What is unforgiving is that
        // the snapshot is `on conflict (session_id) do nothing` and an
        // engagement binds exactly one session, so a set that arrives after
        // that moment never reaches THAT conversation. Doing it at import
        // would pay a provider call for every résumé that lands, most of
        // which never reach a phone screen.
        //
        // The enqueue, the hold and every log line they write live in
        // `admitCalledCandidate`, so any other path that admits a called
        // candidate behaves exactly like this one.
        await admitCalledCandidate(runtime, logger, linkId, engagement, {
          generateQuestions: candidateQuestionsEnabled(),
          origin: 'ingestion_ready',
        });
      }
    },

    // ── 4. Write this candidate's own profile-relevance and stability
    //       questions, from their résumé ───────────────────────────────────
    // The handler is a thin adapter: every decision — regenerate or not,
    // retry or record — lives in `runCandidateQuestionsJob`, against an
    // injectable store, so none of it needs a queue or a database to test.
    //
    // THE ONLY THROW IS A PROVIDER FAULT, which is the only failure the
    // queue's retry can do anything about. A résumé this model cannot write a
    // speakable question about fails the same way every time, so it is
    // RECORDED and the job completes; re-running it would pay for the same
    // answer twice and leave a job churning attempts over a call that is
    // already correct.
    [CANDIDATE_QUESTIONS_QUEUE]: async (job) => {
      const payload = job.payload as { applicationLinkId?: string };
      const linkId = payload?.applicationLinkId;
      if (typeof linkId !== 'string' || linkId.length === 0) return;
      // The SERVICE-ROLE client, not `runtime.client` — that one talks to
      // Ashby. Reached through the process singleton the way every other store
      // in this package does, with the seam above for tests.
      const store = deps.candidateQuestionStore ?? createCandidateQuestionStore(supabase);
      const outcome = await runCandidateQuestionsJob(
        { applicationLinkId: linkId },
        {
          store,
          model: env.deepseekScoringModel,
          // Its rewritten questions get their parts worked out too (dark
          // unless QUESTION_PARTS_AUTO=on; never changes this job's outcome).
          afterWrite: scheduleEngagementQuestionParts,
        },
      );
      logger.info('unknown_event', {
        error_category: 'candidate_questions_job',
        error_type: outcome,
      });
    },

    // ── 4b. The parts of each saved question (the phone bot's auto question
    //        parts; dark unless QUESTION_PARTS_AUTO=on) ─────────────────────
    // Registered ALWAYS and independent of `CANDIDATE_QUESTIONS_ENABLED` and of
    // the résumé scanner: it runs on the `questions` runner, which has no
    // `shouldClaim`. With the switch off the handler completes the job without
    // reading anything, so a job queued before a flip-off costs nothing.
    // Only a provider fault throws (the queue retries once); every other
    // outcome is settled and logged as a content-free code.
    [QUESTION_PARTS_QUEUE]: async (job) => {
      if (!questionPartsEnabled()) return;
      const payload = asQuestionPartsPayload(job.payload);
      if (!payload) return;
      const outcome = await runQuestionPartsJob(payload, {
        // Wrapped so the job's reads and writes fill the call-start cache (G1).
        store: withPartsCache(deps.questionPartsStore ?? createQuestionPartsStore(supabase)),
        model: questionPartsModel(),
        schedule: scheduleQuestionParts,
      });
      logger.info('unknown_event', {
        error_category: 'question_parts_job',
        error_type: outcome,
      });
    },

    // ── 5. Profile: phone parsing, and the Ashby number for D3 ─────────────
    // (M017, ADR-0018.) Three kinds of link reach this job:
    //   - a link with NO resume handle: classify it from `candidate.info`, and
    //     screen it by phone from the Ashby profile when it truly has no
    //     resume ("phone parsing");
    //   - a link whose resume could not be read (ingestion `failed_review`,
    //     B3): phone parsing too, with no classification to make;
    //   - a `resume_parsing` link whose resume was parsed but carried no
    //     dialable number (D3): fetch the Ashby number for it.
    // All end in `apply_ashby_candidate_profile`, which re-checks every gate
    // under its locks. What this job sees is a hint; the RPC decides.
    //
    // EVERY EXIT RECORDS AN OUTCOME on the link — the RPC records its own —
    // except a throw, a switch-off (or missing-seam) return and a link that
    // no longer exists.
    // The outcome is what the dashboard shows and what the sweep backs off on.
    //
    // PII: the payload is the link id and nothing else. The profile and the
    // number live in locals that are handed to the RPC and nowhere else; every
    // log line is a fixed category and a code, and every throw a fixed code.
    [ASHBY_PROFILE_QUEUE]: async (job) => {
      const payload = job.payload as { applicationLinkId?: string; numberSaved?: boolean };
      const linkId = payload?.applicationLinkId;
      if (typeof linkId !== 'string' || linkId.length === 0) {
        throw new Error('malformed_profile_payload');
      }
      // OFF turns a job already on the queue into a no-op. Nothing is lost:
      // the sweep claims the link again once the switch is back on.
      if (!phoneParsingEnabled) return;
      if (!runtime.stores.applyAshbyCandidateProfile) {
        // Test-only in practice: the production store always has the seam.
        logger.warn('unknown_event', {
          error_category: 'ashby_profile_skipped',
          error_type: 'store_unavailable',
        });
        return;
      }

      /** Record a decision this job made before the RPC could make one. */
      const recordOutcome = async (outcome: AshbyProfileOutcome): Promise<void> => {
        await runtime.stores.recordAshbyProfileOutcome?.(linkId, outcome);
        logger.info('unknown_event', {
          error_category: 'ashby_profile_outcome',
          error_type: outcome,
        });
      };
      /**
       * One Ashby read. A failure is recorded as `ashby_unavailable`, best
       * effort, and rethrown so the queue retries it: the error is an
       * `AshbyError`, whose message is a fixed category.
       */
      const readAshby = async <T>(read: () => Promise<T>): Promise<T> => {
        try {
          return await read();
        } catch (err) {
          await recordOutcome('ashby_unavailable').catch(() => undefined);
          throw err;
        }
      };

      // ── The link ─────────────────────────────────────────────────────────
      const link = await runtime.stores.readLink(linkId);
      if (!link) return;
      if (link.terminalState) {
        await recordOutcome('application_terminal');
        return;
      }
      if (!link.candidateId) {
        await recordOutcome('candidate_missing');
        return;
      }
      // ── The M035 public booking import is never profiled (0144) ──────────
      // The 0144 claim never returns such a link and its intake never
      // changes, so a job that reached it anyway stops here: no Ashby read,
      // no outcome write, no RPC. Metadata only, no identifier.
      if (link.intakeType === 'r1_public_booking') {
        logger.info('unknown_event', {
          error_category: 'ashby_profile_skipped',
          error_type: 'r1_public_booking',
        });
        return;
      }

      // ── An unreadable resume falls back to phone parsing (B3) ────────────
      // A link with a handle whose ingestion rests in `failed_review` ("Resume
      // needs review") on a verdict about the document is screened from the
      // Ashby profile, exactly like a link with no resume. A machine-class
      // reason is not unreadable: the resume pipeline still owns that link
      // (a requeue re-runs it), so it takes the M9 path below. Read for a
      // stamped link too, so a retry of the fallback is not mistaken for a
      // late resume.
      const hasHandle = Boolean(link.externalResumeFileHandle);
      const ingestion = hasHandle ? await runtime.stores.readIngestion(linkId) : null;
      const resumeUnreadable = ingestion?.state === 'failed_review'
        && isUnreadableResumeReason(ingestion.failedReason);

      // ── A resume link is D3 only once its resume is parsed ───────────────
      // A link that gained a handle after import (a re-import bound it) is
      // the resume pipeline's: make sure its ingestion is queued and leave it.
      // Without the enqueue, a lost race between the import and this job
      // would strand a resume nobody ingests (critique M9).
      const resumeLink = link.intakeType !== 'phone_parsing' && hasHandle && !resumeUnreadable;
      if (resumeLink && ingestion?.state !== 'ready') {
        if (!ingestion || !TERMINAL_INGESTION_STATES.has(ingestion.state)) {
          await enqueueIngestionJob(linkId);
        }
        await recordOutcome('resume_found');
        return;
      }
      const intake: AshbyScreeningIntakeType = resumeLink ? 'resume_parsing' : 'phone_parsing';

      // ── Re-read the application: decide on Ashby's state NOW ─────────────
      const info = await readAshby(() => runtime.client.applicationInfo(link.externalApplicationId));
      const view = extractApplicationInfo(info.results);
      // Still at the AI stage of THIS link's mapping, and that mapping is an
      // enabled phone_primary one. A candidate moved on by a recruiter, or a
      // mapping paused or switched away from phone, is not profiled.
      const mapping = view.jobId ? await runtime.resolveMappingByJobId(view.jobId) : null;
      let decision = mapping ? decideImport(view, mapping, null) : null;
      let newLead = false;
      // 0208: a link is profiled while the application sits in ITS OWN lane's
      // stage (New Lead for a cold link), or at any stage once the link is
      // blocked, so a "Not called" person still gets a name on the dashboard.
      // No routing (switch off, database before 0208) = today's rule.
      if (mapping && decision && runtime.routing && mapping.status === 'enabled') {
        const [routed, control] = await Promise.all([
          runtime.routing.links.read(linkId),
          runtime.routing.control(),
        ]);
        const allowed = profileLaneAllows({
          linkLane: routed?.callLane ?? null,
          blocked: Boolean(routed?.routingBlock),
          currentStageId: view.currentStageId ?? null,
          newLeadStageIds: control?.newLeadStageIds ?? [],
          routingKnown: routed !== null,
        });
        newLead = allowed === true;
        if (allowed === true && view.jobId) {
          decision = { action: 'import', applicationId: view.applicationId ?? link.externalApplicationId, jobId: view.jobId, stageId: view.currentStageId ?? '' };
        } else if (allowed === false) {
          decision = { action: 'skip', reason: 'stage_not_ai' };
        }
      }
      if (!mapping || !decision || decision.action !== 'import') {
        await recordOutcome(decision?.action === 'skip' && decision.reason === 'stage_not_ai'
          ? 'stage_moved'
          : 'mapping_inactive');
        return;
      }
      if (mapping.screeningMode !== 'phone_primary' || mapping.id !== link.jobMappingId) {
        await recordOutcome('mapping_inactive');
        return;
      }
      // Archived, hired or anything else that is not `Active`. An absent
      // status is not a reason to stop: older payloads do not carry it.
      // Ashby gives an application in New Lead the status `Lead`, so a link
      // routing allows above (cold, or blocked) may carry it too.
      const status = extractAshbyApplicationStatus(info.results);
      if (status !== null && status !== 'Active' && !(newLead && status === 'Lead')) {
        await recordOutcome('application_inactive');
        return;
      }

      // ── Does the candidate have a resume? ────────────────────────────────
      let candidateResults: unknown;
      if (resumeUnreadable) {
        // B3: the link HAS a resume, so there is nothing to classify — only
        // the Ashby profile to read, from both sources as phone parsing does.
        if (view.candidateId) {
          const candidateId = view.candidateId;
          candidateResults = (await readAshby(() => runtime.client.candidateInfo(candidateId))).results;
        }
      } else if (!resumeLink) {
        // A link with no handle: unstamped, or a sweep retry of a stamped
        // one. Only a STRICT "no resume" answer classifies it; anything the
        // job cannot read with certainty leaves it alone.
        //
        // `application.info` first, as the import reads it: a resume visible
        // there must never be classified as "no resume", and needs no second
        // read to find.
        let handle = extractResumeHandle(info.results);
        if (!handle) {
          if (!view.candidateId) {
            logger.info('unknown_event', {
              error_category: 'ashby_resume_shape_unknown',
              error_type: 'no_candidate_id',
            });
            await recordOutcome('resume_shape_unknown');
            return;
          }
          const candidateId = view.candidateId;
          candidateResults = (await readAshby(() => runtime.client.candidateInfo(candidateId))).results;
          handle = extractResumeHandle(candidateResults);
          // With no handle found, the answer is `absent` or `unknown`.
          if (!handle && classifyResumePresence(candidateResults) !== 'absent') {
            // Which shape Ashby sent, as fixed codes only (no values), so an
            // unclassified applicant can be diagnosed from the logs.
            logger.info('unknown_event', {
              error_category: 'ashby_resume_shape_unknown',
              error_type: describeResumeShape(candidateResults),
            });
            // Failing closed only matters BEFORE classification. A link
            // already stamped phone parsing stays that way (owner decision
            // Q1), so a sweep retry still re-applies its profile: a number HR
            // corrected in Ashby must not be blocked by an attached file.
            if (link.intakeType !== 'phone_parsing') {
              await recordOutcome('resume_shape_unknown');
              return;
            }
          }
        }
        if (handle) {
          if (link.intakeType !== 'phone_parsing') {
            // Today's resume path: bind it, ingest it, done. The store binds
            // only onto a `resume_parsing` link with no handle yet.
            await runtime.stores.bindLinkResumeHandle?.(linkId, handle);
            await enqueueIngestionJob(linkId);
            await recordOutcome('resume_found');
            return;
          }
          // Already phone parsing: it stays that way (owner decision Q1).
          logger.info('unknown_event', {
            error_category: 'ashby_late_resume_ignored',
            error_type: 'profile',
          });
        }
      } else if (
        view.candidateId
        && extractAshbyCandidateProfile(info.results).primaryNumber === null
      ) {
        // D3: `candidate.info` only when the application carries no primary.
        const candidateId = view.candidateId;
        candidateResults = (await readAshby(() => runtime.client.candidateInfo(candidateId))).results;
      }

      // ── The profile and the number ───────────────────────────────────────
      // Phone parsing sends the name and email too; D3 sends the number only.
      // With no usable name, phone parsing sends no number at all: the
      // identity check the call opens with could not catch the wrong person.
      const profile = extractAshbyCandidateProfile(info.results, candidateResults);
      const ashbyNumber = deriveAshbyProfilePhone({
        primary: profile.primaryNumber,
        others: profile.otherNumbers,
      });
      let skipReason: AshbyProfileSkipReason | null = null;
      if (intake === 'phone_parsing' && profile.name === null) skipReason = 'name_missing';
      else if (ashbyNumber.verdict === 'placeholder') skipReason = 'number_placeholder';
      else if (ashbyNumber.verdict !== 'dialable') skipReason = 'number_invalid';
      const applied = await runtime.stores.applyAshbyCandidateProfile({
        applicationLinkId: linkId,
        intake,
        ...(intake === 'phone_parsing' ? { name: profile.name, email: profile.email } : {}),
        phoneRaw: skipReason === 'name_missing' ? null : ashbyNumber.raw,
        phoneE164: skipReason === null ? ashbyNumber.e164 : null,
        skipReason,
      });

      // Codes only. `ashby_profile_classified` is the shape-drift canary: a
      // sudden rise of `no_resume` means Ashby may have stopped sending the
      // resume field; `resume_unreadable` counts the B3 fallbacks apart.
      logger.info('unknown_event', {
        error_category: 'ashby_profile_applied',
        error_type: applied.profileOutcome ?? applied.status,
      });
      if (applied.intakeStamped) {
        logger.info('unknown_event', {
          error_category: 'ashby_profile_classified',
          error_type: resumeUnreadable ? 'resume_unreadable' : 'no_resume',
        });
      }

      // ── A number made the candidate callable: admit them like the ready path
      // Only when a number was applied NOW (by Ashby here, or by an administrator
      // just before this job), so a re-run never pushes an already-held dial
      // later (critique m2). Phone parsing has no resume to
      // write questions from, so it generates none.
      if ((applied.numberApplied || payload.numberSaved === true)
          && (applied.status === 'eligible' || applied.status === 'scheduled_next_window')) {
        await admitCalledCandidate(runtime, logger, linkId, applied, {
          generateQuestions: intake === 'resume_parsing' && candidateQuestionsEnabled(),
          origin: 'profile_applied',
        });
      }
    },
  };
}

/**
 * 0212 (owner decisions 2026-12-16, "keep tags and clear the old one" and
 * "clear tag and call them"): ask for ONE `recommendation_tag` operation for an
 * application that was just imported or blocked by routing (a job none of the
 * person's other applications is on supersedes the older result at once) or
 * admitted to calling (a job already applied to supersedes it only then). The RPC enqueues only when the person's
 * verdict is now `superseded_by_new_application`; its key is one per link, so a
 * redelivery, a retried ingestion or a later trigger is a duplicate. The switches
 * (ASHBY_RECOMMENDATION_TAGS_ENABLED, ASHBY_TAG_CLEAR_ON_NEW_APPLICATION) are
 * read in the store: off, nothing is called.
 *
 * BEST EFFORT, ITS OWN catch: a tag must never fail an import or an ingestion.
 * The admin backfill (POST .../tags/new-application-backfill) sweeps anything
 * missed. Logs are codes only.
 */
async function enqueueNewApplicationTag(
  runtime: AshbyRuntime,
  logger: ReturnType<typeof createLogger>,
  linkId: string,
  origin: AdmitCalledCandidateOrigin | 'routing_blocked' | 'import',
): Promise<void> {
  if (!runtime.stores.enqueueNewApplicationTag) return;
  try {
    const out = await runtime.stores.enqueueNewApplicationTag(linkId);
    if (out.status === 'inserted') {
      logger.info('unknown_event', {
        error_category: 'ashby_tag_new_application_enqueued',
        error_type: origin,
      });
    }
  } catch {
    logger.warn('unknown_event', {
      error_category: 'ashby_tag_new_application_enqueue_failed',
      error_type: origin,
    });
  }
}

/**
 * Which path admitted the candidate. It is the `error_type` of a failed
 * enqueue, the one line that would otherwise not say where the job was lost.
 */
type AdmitCalledCandidateOrigin = 'ingestion_ready' | 'profile_applied';

/**
 * Ask for a called candidate's own questions, then hold their dial while
 * generation runs. One helper, so every path that admits a candidate (the
 * ingestion's `ready` path first) enqueues, holds and logs identically.
 * Whether to generate at all is the caller's decision.
 *
 * ENQUEUED, NOT RUN. Generation is one call of up to two minutes; running it
 * inline would hold the caller's lease for that long on a drain that is
 * tick-rate bound and has a starvation history. The queue owns the lease, the
 * retry and the crash recovery.
 *
 * BEST EFFORT, AND SILENT ON FAILURE. Every outcome of this enqueue —
 * including not happening at all — leaves the call running the role's own
 * template. Letting an enqueue fault fail the CALLER would trade a working
 * import for a nicer question, which is the wrong way round.
 */
async function admitCalledCandidate(
  runtime: AshbyRuntime,
  logger: ReturnType<typeof createLogger>,
  linkId: string,
  engagement: { status: string; engagementId?: string },
  { generateQuestions, origin }: {
    generateQuestions: boolean;
    origin: AdmitCalledCandidateOrigin;
  },
): Promise<void> {
  // ── ONLY FOR A CANDIDATE WHO WILL ACTUALLY BE CALLED ────────────
  // `ensure_ashby_phone_engagement` INSERTS the `pending_prereqs` row
  // BEFORE it checks any prerequisite, then reports `phone_invalid`,
  // `consent_evidence_missing`, `mapping_not_enabled` and the rest. So an
  // engagement row exists, and is NOT terminal, for candidates with an
  // unusable number or no consent evidence — and this module's whole cost
  // argument ("the first moment we know the person will actually be
  // called") was false while the status was discarded. Undialable rows
  // are a material fraction of imports here.
  //
  // THE STATUS STRINGS ARE `0057`'s, READ FROM THE MIGRATION. The first
  // draft of this guessed `ok`/`engagement_ready`/`already_exists`, none
  // of which that function has ever returned — which would have left the
  // enqueue unreachable and the whole feature quietly dead.
  //   `eligible`              — admitted, due now
  //   `scheduled_next_window` — admitted, due at the next calling window
  //   `engagement_active`     — one already exists and is non-terminal.
  //                             USUALLY a redelivery for a candidate who
  //                             passed these same checks earlier, but
  //                             `0057` returns it for ANY state that is
  //                             not `pending_prereqs`/`eligible` — so it
  //                             also covers a candidate who is dialing,
  //                             on the phone right now, or reconnecting.
  //                             `0104` refuses to move the dial for all
  //                             of those; the grace only applies to an
  //                             engagement still waiting for its first
  //                             dial.
  // Everything else is a prerequisite failure over a row that exists but
  // is not dialable.
  //
  // 0114 (C8) adds one more of those: `duplicate_application`. The
  // engagement stays `pending_prereqs` because the same person already
  // holds a live or completed screen for the SAME role on another
  // candidate row (matched on phone, normalised email, or Ashby
  // candidate id + job mapping), and since 0212 on the SAME Ashby job. Nothing dials it until HR releases the
  // hold (POST /candidates/:id/phone/release-duplicate-hold), so it is
  // deliberately NOT a will-be-called status: generating questions for
  // it would pay a provider call for a screen that may never happen.
  const willBeCalled = engagement?.status === 'eligible'
    || engagement?.status === 'scheduled_next_window'
    || engagement?.status === 'engagement_active';
  // 0212: an application admitted to calling supersedes the person's older
  // Christy result while it waits on its own. Independent of the questions.
  if (willBeCalled) await enqueueNewApplicationTag(runtime, logger, linkId, origin);
  if (willBeCalled && generateQuestions) {
    try {
      await runtime.queue.enqueue(
        CANDIDATE_QUESTIONS_QUEUE,
        { applicationLinkId: linkId },
        {
          // Keyed on the application, so a redelivery, a reconciliation
          // recovery and a retried ingestion collapse onto one job.
          dedupKey: `candidate-questions:${linkId}`,
          maxAttempts: CANDIDATE_QUESTIONS_MAX_JOB_ATTEMPTS,
        },
      );
      // ── AND HOLD THE DIAL WHILE IT RUNS ─────────────────────
      // Only after the enqueue SUCCEEDED: holding a call for work that
      // was never queued is pure latency. `0104` moves the timestamp
      // LATER and never earlier, so a candidate waiting for the IST
      // window keeps that time.
      //
      // A ONE-TIME PUSH, NOT A WAIT-FOR-READY. If generation fails,
      // dead-letters or never runs, the candidate is dialled after the
      // grace on the role's own template — exactly as before any of this
      // existed. Nothing here can strand a call.
      //
      // ITS OWN try/catch, AND A LOG ON EVERY PATH INCLUDING THE ONES
      // THAT DO NOTHING. Three reviewers landed on the same hole: a hold
      // that never happens is the race this feature exists to close, so
      // "no hold" must never be silent. Sharing the enqueue's catch also
      // reported a failed hold as `candidate_questions_enqueue_failed`,
      // which is a lie about which half broke.
      try {
        if (!runtime.stores.deferPhoneDialForQuestions) {
          logger.warn('unknown_event', {
            error_category: 'candidate_questions_dial_not_held',
            error_type: 'store_unavailable',
          });
        } else if (!engagement?.engagementId) {
          // `0057` returns `engagement_id` on all three admitted
          // branches, so this means the key or its mapping broke.
          logger.warn('unknown_event', {
            error_category: 'candidate_questions_dial_not_held',
            error_type: 'engagement_id_missing',
          });
        } else {
          const held = await runtime.stores.deferPhoneDialForQuestions(
            engagement.engagementId,
            CANDIDATE_QUESTIONS_DIAL_GRACE_SECONDS,
          );
          // `deferred` and `unchanged` are the two that mean the call
          // will wait; every other status means it will NOT, so they are
          // warnings rather than another line of info nobody reads.
          const holdWorked = held.status === 'deferred' || held.status === 'unchanged';
          const emit = holdWorked ? logger.info : logger.warn;
          emit.call(logger, 'unknown_event', {
            error_category: holdWorked
              ? 'candidate_questions_dial_held'
              : 'candidate_questions_dial_not_held',
            error_type: held.status,
          });
        }
      } catch {
        // Losing the hold means the call races, which is the behaviour
        // this feature shipped with — not a reason to fail an import.
        logger.warn('unknown_event', {
          error_category: 'candidate_questions_dial_not_held',
          error_type: 'defer_failed',
        });
      }
    } catch (error) {
      // Sanitized code only: no link id, no candidate, no provider
      // message — a provider message can carry whatever it was handed.
      // A failed hold no longer lands here: it has its own catch above,
      // so this category means what it says — nothing was queued.
      logger.warn('unknown_event', {
        error_category: 'candidate_questions_enqueue_failed',
        error_type: origin,
      });
    }
  }
}

/**
 * Persist a successful parse into the approved candidate/resume rows, for the
 * ingestion's pre-`ready` persistence seam.
 *
 * This is the repair for the "blank ready row" defect. Materialization used to
 * run AFTER the durable `ready` transition; `ready` is terminal, so a
 * transient database fault left a candidate with `name: null, email: null`
 * for ever while the list reported the ingestion finished, and no path —
 * automatic or audited — could repair it. Running here means `ready` is only
 * ever written about a candidate that was actually populated.
 *
 * ORDERING, and why the mapping is consulted second:
 *
 *  1. RE-READ the link. `link` was captured before the download/scan/parse,
 *     possibly minutes earlier, and the import that bound the shell may have
 *     landed inside that window. A stale null would create a SECOND candidate
 *     for one application — the outcome the CAS exists to prevent, reached by
 *     never consulting it. A failed re-read falls back to the captured value,
 *     which is safe because `materializeCandidate`'s CAS still catches the
 *     race and populates the winner.
 *  2. A BOUND candidate is populated WITHOUT the mapping. Ownership and role
 *     were decided at import and this step may not revise them, so a mapping
 *     paused between the import and the parse must not strand a shell blank.
 *  3. Only the legacy no-candidate path needs the mapping, to create.
 *
 * A `skipped` result is a real failure and is reported as one: the caller
 * writes `failed_review` with {@link MATERIALIZE_FAILED_REASON} instead of
 * `ready`, leaving the row recoverable by both the ordinary bounded requeue
 * and the audited admin retry.
 */
async function persistParsedCandidate(
  runtime: AshbyRuntime,
  linkId: string,
  link: WorkflowLinkRow,
  structured: StructuredResume,
  structurerVersion: string,
): Promise<PersistOutcome> {
  const fresh = await runtime.stores.readLink(linkId).catch(() => null);
  const boundCandidateId = fresh?.candidateId ?? link.candidateId;

  // ── THE ONE PLACE AN ASHBY-IMPORTED NUMBER BECOMES DIALABLE ─────────────
  // Derived here because this is the only layer holding BOTH the extracted
  // string and the provenance of the structurer that produced it.
  //
  // The live parse port is TWO-TIER (see `buildIngestionPorts` in runtime.ts).
  // `structurerVersion` arrives as one of exactly three values:
  //
  //   - MODEL_STRUCTURER_VERSION            → the phone came from the bounded
  //                                           model structurer. DIALABLE.
  //   - MODEL_STRUCTURER_VERSION+'+fallback' → the model answered, but the
  //                                           phone was rescued from the regex.
  //                                           NOT dialable.
  //   - ASHBY_STRUCTURER_VERSION            → no model answer at all.
  //                                           NOT dialable.
  //
  // `runResumeIngestion` can append a further `+fallback` when a model result
  // carries nothing useful; the suffix check refuses any tag containing it, so
  // that case stays non-dialable too.
  //
  // An earlier revision of this comment claimed the live path could NEVER
  // produce a dialable number. That stopped being true the moment the model
  // tier was wired, which is precisely the kind of stale safety claim that
  // makes a reader stop checking. The assertions live in
  // `phone-model-structurer.test.ts`, not here.
  const phone = deriveCandidatePhone(structured.phone, structurerVersion);

  if (boundCandidateId) {
    const populated = await populateExistingCandidate(boundCandidateId, structured, {
      store: runtime.materialization,
      phone,
    });
    return populated.status === 'skipped'
      ? { ok: false, reason: MATERIALIZE_FAILED_REASON }
      : { ok: true };
  }

  // A throw here must not escape: the catch-all inside `runResumeIngestion`
  // would record `unexpected_error`, which is a less truthful code than the
  // one this function exists to produce and is not in the audited recovery
  // allowlist. Every exit below is a value, never an exception.
  const mapping = await runtime.resolveMappingForLink(linkId).catch(() => null);
  if (!mapping) {
    // No shell to populate and no enabled mapping to own a new candidate —
    // the same "unmapped imports create none" rule the import path applies.
    // There is no blank row to strand, so this is genuinely not a failure and
    // must not park an otherwise complete ingestion.
    return { ok: true };
  }

  const created = await materializeCandidate(linkId, structured, {
    store: runtime.materialization,
    mapping,
    isTerminal: false,
    existingCandidateId: null,
    phone,
  });
  return created.status === 'skipped'
    ? { ok: false, reason: MATERIALIZE_FAILED_REASON }
    : { ok: true };
}

/**
 * Defensive read of the opaque resume file handle from `application.info`.
 *
 * Bounded by the SHARED {@link MAX_FILE_HANDLE_LEN} (512) rather than a local
 * literal, so this, `AshbyClient.fileInfo` and the 0029
 * `chk_ashby_application_links_resume_handle` CHECK cannot drift apart — the
 * drift between them (256 / 512 / 512) is what rejected the canary's
 * 270-character handle pre-transport. Control characters and NUL are rejected
 * here as well as in the client: a handle that reaches `createLink` must
 * already be safe, since nothing downstream re-validates it.
 */
export function extractResumeHandle(info: unknown): string | null {
  if (info === null || typeof info !== 'object') return null;
  const safe = (v: unknown): string | null => {
    if (typeof v !== 'string' || v.length === 0 || v.length > MAX_FILE_HANDLE_LEN) return null;
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i);
      if (c <= 0x1f || c === 0x7f) return null;
    }
    return v;
  };
  const rec = info as Record<string, unknown>;
  for (const key of ['resumeFileHandle', 'fileHandle', 'resumeHandle']) {
    const v = rec[key];
    const direct = safe(v);
    if (direct) return direct;
    if (v !== null && typeof v === 'object') {
      const nested = safe((v as Record<string, unknown>).handle);
      if (nested) return nested;
    }
  }
  const resume = rec.resume;
  if (resume !== null && typeof resume === 'object') return extractResumeHandle(resume);
  return null;
}

/**
 * Does this `candidate.info` result say the candidate has a resume?
 *
 *   - `present` — {@link extractResumeHandle} finds a handle;
 *   - `absent`  — a recognisable candidate (a non-empty string `id`) whose
 *                 resume fields are all missing or `null`, and who has no
 *                 attached files at all (`fileHandles` missing, null or empty);
 *   - `unknown` — anything else: a resume field holding a value that is not a
 *                 usable handle (malformed, oversized), attached files with no
 *                 resume field, a candidate with no `id`, a non-object.
 *
 * ONLY `absent` may classify an application as phone parsing (ADR-0018), and
 * a phone-parsing link stays that way even if a resume arrives later, so this
 * fails closed. The API docs read for M017 list `resumeFileHandle` as nullable;
 * the first live no-resume applicant (2026-10-21) was nevertheless left at
 * `resume_shape_unknown` by a rule that required an explicit `null`, so the
 * key evidently arrives OMITTED. Missing and `null` both mean "no resume".
 * A resume field that is present but unreadable, or files attached outside
 * the resume field, stay `unknown`: either may be a resume this code cannot
 * see, and the shape log says which.
 */
export function classifyResumePresence(candidateInfoResults: unknown): 'present' | 'absent' | 'unknown' {
  if (extractResumeHandle(candidateInfoResults)) return 'present';
  if (candidateInfoResults === null || typeof candidateInfoResults !== 'object') return 'unknown';
  const rec = candidateInfoResults as Record<string, unknown>;
  if (typeof rec.id !== 'string' || rec.id.length === 0) return 'unknown';
  // The same fields `extractResumeHandle` reads: each must say nothing.
  const silent = ['resumeFileHandle', 'fileHandle', 'resumeHandle', 'resume']
    .every((key) => rec[key] === undefined || rec[key] === null);
  return silent && !hasAttachedFiles(rec) ? 'absent' : 'unknown';
}

/** True unless `fileHandles` is missing, null or an empty array. */
function hasAttachedFiles(rec: Record<string, unknown>): boolean {
  const files = rec.fileHandles;
  if (files === undefined || files === null) return false;
  return !(Array.isArray(files) && files.length === 0);
}

/**
 * A fixed code for the resume part of a `candidate.info` shape, for the
 * `resume_shape_unknown` log line. Only key names and value TYPES, never a
 * value: `not_object`, `no_id`, `<key>.<type>` for the first resume field
 * that holds something (`resumeFileHandle.object`, `resume.string`, ...),
 * `fileHandles.nonempty` for attached files with no resume field, else
 * `all_empty`.
 */
export function describeResumeShape(candidateInfoResults: unknown): string {
  if (candidateInfoResults === null || typeof candidateInfoResults !== 'object') return 'not_object';
  const rec = candidateInfoResults as Record<string, unknown>;
  if (typeof rec.id !== 'string' || rec.id.length === 0) return 'no_id';
  for (const key of ['resumeFileHandle', 'fileHandle', 'resumeHandle', 'resume']) {
    const v = rec[key];
    if (v !== undefined && v !== null) return `${key}.${Array.isArray(v) ? 'array' : typeof v}`;
  }
  return hasAttachedFiles(rec) ? 'fileHandles.nonempty' : 'all_empty';
}

export { extractFileUrl };

/** M045 S3: the queues whose jobs are BULK in the Ashby request limiter. */
export const ASHBY_BULK_QUEUES: ReadonlySet<string> = new Set([ASHBY_IMPORT_QUEUE, ASHBY_INGESTION_QUEUE, ASHBY_PROFILE_QUEUE]);

/** Run the bulk queues' handlers in the limiter's bulk lane; others unchanged. */
export function inBulkLane(handlers: Readonly<Record<string, QueueHandler>>): Record<string, QueueHandler> {
  const out: Record<string, QueueHandler> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    out[name] = ASHBY_BULK_QUEUES.has(name) ? (job) => runInAshbyLane('bulk', () => handler(job)) : handler;
  }
  return out;
}

/**
 * M045 S3: the ingestion gate's log line under drain. The gate is asked once
 * per claim pass, so a refusal that lasts (a stale scanner database) would
 * log several lines a second. Logs on every change of state (a new refusal
 * code, or admission again) and at most once a minute while one persists,
 * with the number of passes suppressed since the last line. Codes only.
 */
export function admissionLogThrottle(nowMs: () => number, everyMs = 60_000) {
  let current: string | null = null;
  let lastLoggedAt = Number.NEGATIVE_INFINITY;
  let suppressed = 0;
  return (reasonCode: string | null): Record<string, string | number> | null => {
    const t = nowMs();
    if (reasonCode === null) {
      if (current === null) return null;
      const line = { error_category: 'ashby_ingestion_admitted_again', error_type: current, status: suppressed };
      current = null;
      suppressed = 0;
      lastLoggedAt = t;
      return line;
    }
    if (reasonCode !== current || t - lastLoggedAt >= everyMs) {
      const line = { error_category: 'ashby_ingestion_not_admitted', error_type: reasonCode, status: suppressed };
      current = reasonCode;
      suppressed = 0;
      lastLoggedAt = t;
      return line;
    }
    suppressed += 1;
    return null;
  };
}

/**
 * M045 S3: what each Ashby loop rests at under SCHEDULER_INTERVAL_MODE=honor,
 * and which wake-bus keys wake it. Applied by name, so the loop definitions
 * themselves stay untouched.
 *
 *   signal (5 s)        unchanged by honor (under 60 s). Woken by every queue
 *                       its runner serves.
 *   questions (5 s)     unchanged by honor. Woken by its two queues.
 *   operation (5 s)     unchanged by honor. Woken on `ashby:operation`.
 *   reconcile (15 min)  a pure safety net behind the webhook path, but its
 *                       rest is what bounds recovery of a LOST webhook, and
 *                       mapping changes reach it only by a wake. So: 60 s
 *                       (today) while wakes are off; 120 s (the design's
 *                       2-minute bound, 1A.7) once LOOP_WAKE_MODE=on wakes it on
 *                       mapping changes and rejected / 5xx webhooks.
 *   reclaim (60 s)      unchanged by honor (exactly 60 s).
 *   profile_sweep       PINNED at 60 s: it is not only a backstop, it is the
 *   (10 min)            only path that profiles a candidate whose resume
 *                       failed review, and the retry path of a failed profile.
 *   ashby-progress      60 s while wakes are off (the webhook nudge marks a
 *   (2 min)             row due and only the timer reads it); its own 2-minute
 *                       interval once LOOP_WAKE_MODE=on wakes it on the nudge.
 */
export function ashbyLoopWiring(
  input: { signalQueues: readonly string[]; questionQueues: readonly string[]; wakeModeOn: boolean },
  loops: SchedulerLoopConfig[],
): SchedulerLoopConfig[] {
  const queueKeys = (names: readonly string[]): WakeKey[] =>
    names.map((n) => queueWakeKey(n)).filter((k): k is WakeKey => k !== null);
  const wiring: Record<string, Pick<SchedulerLoopConfig, 'idleCeilingMs' | 'wakeKeys'>> = {
    signal: { wakeKeys: queueKeys(input.signalQueues) },
    questions: { wakeKeys: queueKeys(input.questionQueues) },
    operation: { wakeKeys: ['ashby:operation'] },
    reconcile: { idleCeilingMs: input.wakeModeOn ? 120_000 : 60_000, wakeKeys: ['ashby:reconcile'] },
    profile_sweep: { idleCeilingMs: 60_000 },
    [ASHBY_PROGRESS_LOOP]: input.wakeModeOn ? { wakeKeys: ['ashby:progress'] } : { idleCeilingMs: 60_000, wakeKeys: ['ashby:progress'] },
  };
  return loops.map((loop) => ({ ...loop, ...(wiring[loop.name] ?? {}) }));
}

/**
 * Wire the runtime into a scheduler. Nothing is armed until `scheduler.start()`.
 */
export function createAshbyWorkers(options: AshbyWorkersOptions): AshbyWorkers {
  const runtime = options.runtime;
  const owner = options.owner ?? `api-${process.pid}`;
  const logger = createLogger('ashby-runtime');
  const rc = runtime.runtimeConfig;
  // The same reading `buildAshbyHandlers` makes, so the sweep and the job it
  // enqueues can never disagree about whether phone parsing is on.
  const phoneParsingEnabled = rc.phoneParsingEnabled === true;

  // The ingestion handler needs the async ports factory, which `runIngestionJob`
  // cannot await for us — so build the ports first and pass a sync thunk.
  // ── Lexy on WhatsApp, the automatic trigger (M052) ─────────────────────
  // One store, one cached switch read shared by the signal nudge and the loop. Off at release.
  const lexyStore = options.lexyAuto === false ? null : (options.lexyAuto ?? createLexyAutoStore(supabase));
  const lexyLog = { info: logger.info.bind(logger), warn: logger.warn.bind(logger) };
  const lexySwitch = lexyStore ? createLexySwitchReader({ store: lexyStore }) : null;
  const lexyStageNudge = lexyStore && lexySwitch
    ? createLexyStageNudge({ store: lexyStore, readSwitch: lexySwitch, log: lexyLog })
    : undefined;
  const lexyTick = lexyStore && lexySwitch
    ? createLexyAutoTick({
        store: lexyStore,
        ashby: runtime.client,
        importer: createLexyImporter({ db: supabase, ashby: runtime.client, log: lexyLog }),
        readSwitch: lexySwitch,
        log: lexyLog,
      })
    : null;

  const handlers = buildAshbyHandlers(runtime, lexyStageNudge ? { lexyStageNudge } : {});

  /**
   * Last completed (non-`locked`) reconciliation pass. In-process and
   * best-effort: it is an operator/diagnostic surface for the truthful
   * observed → admitted → skipped triple, never a durability mechanism.
   */
  let lastReconcilePass: ReconcilePassSummary | null = null;

  // ── Ingestion admission gate (R-2) ──────────────────────────────────────
  // Asked before every ingestion claim, and CHEAP by construction: a 512-byte
  // signature-header read behind a short TTL. Never the capability probe,
  // which runs the real binary behind the same gate production scans take.
  //
  // Holding the claim rather than deferring after it is what makes a cold boot
  // free: the job stays `pending`, so no attempt is spent, no lease churns, no
  // provider call is made, no resume bytes move — and a machine whose updater
  // HAS succeeded can take the job instead, which no post-claim outcome could
  // express. Only `ashby.ingestion` is gated; every other Ashby queue keeps
  // draining, because none of them touch the scanner.
  // M045 S3: under drain the gate is asked once per claim PASS, not once per
  // tick, so its log line is throttled there (see admissionLogThrottle). Off,
  // every refusal logs exactly as before.
  const drainConfig = queueDrainMode() === 'on' ? loadAshbyDrainConfig() : null;
  const admissionLog = drainConfig ? admissionLogThrottle(Date.now) : null;
  const ingestionAdmitted = async (queueName: string): Promise<boolean> => {
    if (queueName !== ASHBY_INGESTION_QUEUE) return true;
    const verdict = await checkScannerReadiness({
      timeoutMs: rc.scannerReadinessTimeoutMs,
    });
    if (verdict.action === 'proceed') {
      const line = admissionLog?.(null);
      if (line) logger.info('unknown_event', line);
      return true;
    }
    if (admissionLog) {
      const line = admissionLog(verdict.reasonCode);
      if (line) logger.info('unknown_event', line);
      return false;
    }
    // Metadata only — a sanitized prerequisite code, never an identifier.
    logger.info('unknown_event', {
      error_category: 'ashby_ingestion_not_admitted',
      error_type: verdict.reasonCode,
    });
    return false;
  };

  // ── TWO RUNNERS, AND THE REASON IS THE SHARED BUDGET ──────────────────
  // `createQueueRunner` bounds IN-FLIGHT work with a single `active` counter
  // across every handler it owns, decremented only when a job SETTLES. PR
  // #296's per-tick cap fixed which queue is OFFERED the budget; it cannot
  // bound how long one queue HOLDS it.
  //
  // A candidate-questions job holds its slot for a provider call — up to two
  // generation attempts plus a judge pass. Sharing the Ashby budget of 2, two
  // of them in flight meant `ashby.signal`, `ashby.import` and
  // `ashby.ingestion` claimed NOTHING for the duration: a review measured the
  // dilution at −25% before any provider call and far worse once one was slow.
  // That is why the feature shipped default-OFF.
  //
  // Splitting the map is what makes it safe to turn on. The Ashby drain keeps
  // both its slots; generation gets one of its own and can never take a
  // second. The scheduler runs each loop on its own timer and a queue tick is
  // bounded by the CLAIM, not by the handler, so neither runner's cadence can
  // block the other's.
  //
  // THEY ARE NOT FULLY INDEPENDENT, and an earlier version of this comment
  // claimed they were. Both bottom out in ONE process-wide DeepSeek runner
  // holding ONE circuit breaker (`lib/deepseek.ts`'s `defaultRunner`), shared
  // with résumé structuring, scoring and role drafting. Two consequences,
  // named rather than assumed away:
  //
  //   * `HALF_OPEN` admits exactly one probe process-wide. A generation call
  //     can now win it, and every other caller gets `circuit_open` until it
  //     settles — which for an ingestion parse means the deterministic regex
  //     fallback and a candidate written NON-DIALABLE. What bounds it is the
  //     probe's duration, which is why `CANDIDATE_QUESTIONS_TIMEOUT_MS` is
  //     60s and not the 120s ceiling: a generation writes three sentences from
  //     facts it is handed and has no business holding that slot for two
  //     minutes.
  //   * A generation timeout counts toward the same consecutive-failure
  //     budget. `concurrency: 1` serialises it, so reaching five needs ~5
  //     minutes with no interleaved success from ANY caller — i.e. a real
  //     outage, during which parsing is failing anyway.
  //
  // Both are degradation during a provider incident, and the ingestion path
  // fails soft by design. Removing the coupling entirely means giving this
  // queue its own breaker, which is a change to provider plumbing and wants
  // its own review.
  const {
    [CANDIDATE_QUESTIONS_QUEUE]: candidateQuestionsHandler,
    [QUESTION_PARTS_QUEUE]: questionPartsHandler,
    ...ashbyHandlers
  } = handlers;

  // ── M045 S3: burst drain (design 1J), QUEUE_DRAIN_MODE=on only ──────────
  // Off (default): two slots, the legacy rotation, a rest between ticks,
  // exactly as before. On: ASHBY_RUNNER_CONCURRENCY slots in total (default
  // 2, today's count), per-queue caps cut to the total (signal 2, import 2,
  // ingestion 1, profile 1), claims in the order signal, import, ingestion,
  // profile so a candidate becomes a visible row first, and a new claim pass
  // (at least QUEUE_DRAIN_MIN_GAP_MS apart) after each job that completed
  // work. The ingestion admission gate is consulted exactly as before. The
  // import, ingestion and profile handlers run in the limiter's BULK lane, so
  // request-path Ashby calls (the booking page, Mission Control) go first.
  const runnerHandlers = drainConfig ? inBulkLane(ashbyHandlers) : ashbyHandlers;
  const runner = createQueueRunner({
    queue: runtime.queue,
    handlers: runnerHandlers,
    owner,
    leaseSeconds: rc.leaseSeconds,
    concurrency: drainConfig ? drainConfig.totalConcurrency : 2,
    pollMs: rc.signalPollMs,
    shouldClaim: ingestionAdmitted,
    ...(drainConfig
      ? {
          drain: {
            perQueueConcurrency: {
              [ASHBY_SIGNAL_QUEUE]: drainConfig.perQueue.signal,
              [ASHBY_IMPORT_QUEUE]: drainConfig.perQueue.import,
              [ASHBY_INGESTION_QUEUE]: drainConfig.perQueue.ingestion,
              [ASHBY_PROFILE_QUEUE]: drainConfig.perQueue.profile,
            },
            priority: [[ASHBY_SIGNAL_QUEUE], [ASHBY_IMPORT_QUEUE], [ASHBY_INGESTION_QUEUE], [ASHBY_PROFILE_QUEUE]],
            minGapMs: queueDrainMinGapMs(),
          },
        }
      : {}),
    // The claim-lag line (both modes): whole seconds from "claimable" to
    // "claimed" per queue, bucketed, no ids. It is how T5 and T14 are proven.
    reportClaimLag: true,
    onEvent: (e) => {
      // Metadata only: queue name + sanitized code. Never a payload or token.
      if (e.kind === 'claim_lag') {
        logger.info('unknown_event', {
          error_category: 'queue_claim_lag',
          error_type: e.queueName,
          duration_sec: e.lagSec ?? 0,
          phase: claimLagBucket(e.lagSec ?? 0),
        });
        return;
      }
      logger.info('unknown_event', { error_category: `queue_${e.kind}`, error_type: e.queueName });
    },
  });

  // CONCURRENCY 1, not 2. One generation at a time is the whole point: the
  // budget exists so a slow provider call cannot multiply, and this queue's
  // work is never latency-critical — it only has to finish before the due loop
  // dials, which is minutes away.
  //
  // Its own OWNER, so an expired lease is attributable to the runner that took
  // it rather than to the Ashby drain. No `shouldClaim`: that gate is the
  // resume scanner's readiness, which has nothing to say about writing a
  // question.
  // The question-parts handler rides the same single slot: never
  // latency-critical, and never gated on the résumé scanner.
  const questionHandlers: Record<string, QueueHandler> = {
    ...(candidateQuestionsHandler ? { [CANDIDATE_QUESTIONS_QUEUE]: candidateQuestionsHandler } : {}),
    ...(questionPartsHandler ? { [QUESTION_PARTS_QUEUE]: questionPartsHandler } : {}),
  };
  const questionsRunner = createQueueRunner({
    queue: runtime.queue,
    handlers: questionHandlers,
    owner: `${owner}-questions`,
    leaseSeconds: rc.leaseSeconds,
    concurrency: 1,
    pollMs: rc.signalPollMs,
    onEvent: (e) => {
      logger.info('unknown_event', { error_category: `queue_${e.kind}`, error_type: e.queueName });
    },
  });

  // One resolver for the scheduler's life, so its five-minute tag catalogue cache
  // is shared across ticks.
  const christyTagResolver = createChristyTagResolver(runtime.client);

  // ── M031 progress worker ────────────────────────────────────────────────
  // Off unless ASHBY_PROGRESS_ENABLED is 'true'. A runtime built by hand
  // without the config or the store reads as off: the loop still ticks (so
  // /health sees it) and does nothing, with no query and no Ashby call.
  const progressConfig = rc.progress ?? loadAshbyProgressConfig({});
  const progressStore = runtime.progress;
  let lastProgressPass: ProgressPassResult | null = null;
  // Passes this machine skipped in a row for a CPU-starved scanner. At
  // MAX_SCANNER_SKIPS the pass reads one application anyway; any pass that
  // runs records the count on its run row, and the count starts over.
  let progressScannerSkips = 0;

  // ── TA feedback worker (0205) ───────────────────────────────────────────
  // Off unless ASHBY_TA_FEEDBACK_ENABLED is 'true'. A runtime built by hand without the config or the
  // store reads as off: the loop ticks and does nothing, with no query and no Ashby call.
  const taFeedbackConfig = rc.taFeedback ?? loadAshbyTaFeedbackConfig({});
  const taFeedbackStore = runtime.taFeedback;
  let lastTaFeedbackPass: TaFeedbackPassResult | null = null;
  let taFeedbackBusySkips = 0;
  const taFeedbackState = { privateTextCleared: false };

  let questionPartsBackfillQueued = false;
  // ── M045 S4: the work probe (ASHBY_PROBE, design 1C) ───────────────────
  // Off (default): `wrapAll` returns every loop object itself, unchanged. On: the signal, questions,
  // operation, reclaim, profile_sweep and ashby-progress loops run when the probe (or an event)
  // reports work for them, while they drain, and on a 10-minute safety net; otherwise their timer
  // ticks return at once with no request. The reconcile is not gated (its work is in Ashby).
  const probeGate = probeGateFor('ashby', {
    loops: ASHBY_PROBE_LOOPS,
    queueNames: [...Object.keys(ashbyHandlers), ...Object.keys(questionHandlers)],
    // A runner with jobs in flight keeps polling at today's cadence (it claims as a slot frees).
    busyOf: (name) => (name === 'signal' ? runner.inFlight() > 0 : name === 'questions' ? questionsRunner.inFlight() > 0 : false),
    workOf: ashbyProbeWork({
      signalQueues: Object.keys(ashbyHandlers),
      questionQueues: Object.keys(questionHandlers),
      recommendationTags: recommendationTagsEnabled,
      phoneParsing: phoneParsingEnabled && Boolean(runtime.stores.claimAshbyProfileDue),
      progressEnabled: progressConfig.enabled && Boolean(progressStore),
      progressLoop: ASHBY_PROGRESS_LOOP,
    }),
  });
  const scheduler = createAshbyScheduler({
    ...(options.scheduler ?? {}),
    // M045 S3: idle ceilings and wake keys per loop (see ashbyLoopWiring).
    // M045 S4: then the probe gate (identity with ASHBY_PROBE off).
    loops: probeGate.wrapAll(ashbyLoopWiring({
      signalQueues: Object.keys(ashbyHandlers),
      questionQueues: Object.keys(questionHandlers),
      wakeModeOn: loopWakeMode() === 'on',
    }, [
      {
        name: 'signal',
        intervalMs: rc.signalPollMs,
        tick: queueRunnerTick(runner),
      },
      {
        // Its own loop as well as its own runner: sharing the `signal` tick
        // would make one runner's poll wait on the other's, which is the
        // coupling this split exists to remove.
        name: 'questions',
        intervalMs: rc.signalPollMs,
        tick: async () => {
          // ONCE per process, on the first tick: queue the question-parts
          // backfill (every active role and the default plan). Deduplicated,
          // never throws, and a no-op with QUESTION_PARTS_AUTO off.
          if (!questionPartsBackfillQueued) {
            questionPartsBackfillQueued = true;
            await scheduleQuestionPartsBackfill();
          }
          return queueRunnerTick(questionsRunner)();
        },
      },
      {
        name: 'operation',
        intervalMs: rc.operationPollMs,
        tick: async () => {
          const r = await runAshbyOperationPass({
            stores: runtime.stores,
            materialization: runtime.materialization,
            scorecard: {
              submit: (request) => runtime.client.applicationFeedbackSubmit(request),
              dashboardOrigin: (process.env.WEB_ORIGIN ?? '').split(',')[0]?.trim() ?? '',
              // Read-only form STRUCTURE for the v2 auto-binder (#275). Cached
              // briefly so a burst of scorecards costs one provider read.
              readFormDefinition: (formDefinitionId, fresh) =>
                readFormDefinitionCached(formDefinitionId, runtime.client, undefined, fresh === true),
            },
            // Kill switch: off means this lane is not run at all. Pending tag
            // operations wait and resume when the switch comes back on.
            ...(recommendationTagsEnabled()
              ? { recommendationTag: { client: runtime.client, resolver: christyTagResolver } }
              : {}),
            resolveMappingForLink: runtime.resolveMappingForLink,
            reissuePathFor,
            email: { providerApproved: false, domainVerified: false },
            owner,
            leaseSeconds: rc.leaseSeconds,
            // Metadata only: operation kind + sanitized code (for the v2
            // auto-binder these are COUNTS such as `matched_4_unmatched_1`,
            // never a metric name or a field path). Without this the binding
            // outcome of a scorecard write was observable nowhere.
            onEvent: (e) => {
              // PR-L: an invite_delivery operation skipped because the legacy
              // browser lane is retired logs the same marker the import path
              // uses, metadata only.
              if (e.kind === LEGACY_INVITE_SKIPPED_EVENT) {
                logger.info('unknown_event', {
                  error_category: 'ashby_legacy_browser_invite_skipped',
                  error_type: 'browser_screening_retired',
                });
                return;
              }
              logger.info('unknown_event', {
                error_category: `operation_${e.kind}`,
                error_type: e.operationType,
                ...(e.code ? { schema: e.code } : {}),
              });
            },
          });
          return r.invite.claimed || r.scorecard.claimed || r.recommendationTag.claimed;
        },
      },
      {
        name: 'reconcile',
        intervalMs: rc.reconcileIntervalMs,
        // While a page-anchored sweep is in flight, tick on the SHORT sweep
        // cadence instead. Production measured ~119,000 applications paging
        // ~100 at a time: at the 15-minute rest cadence that backfill would
        // take a day, and the anchor would be 15 minutes stale on every
        // resume. The single-flight lease makes the short interval safe — an
        // overlapping tick returns `locked` before any provider call.
        // Halted streams fall back to the REST cadence: there is nothing to
        // sweep, and polling a halted stream every few seconds is pure waste.
        // M045 S1: a token recovery has just asked for a full sweep, so start
        // it on the sweep cadence too; a BLOCKED stream rests (no Ashby call
        // is allowed before its retry time anyway).
        intervalMsFor: () =>
          (lastReconcilePass?.stop === 'token_rejected'
            || (lastReconcilePass?.partialProgress.continuationPending
              && !lastReconcilePass.partialProgress.halted
              && lastReconcilePass.stop !== 'blocked')
            ? rc.reconcileSweepIntervalMs
            : rc.reconcileIntervalMs),
        tick: async () => {
          const r = await runReconciliation({
            // M045 S1 switch ASHBY_RECONCILE_MODE (default legacy).
            mode: rc.reconcileMode ?? 'legacy',
            // Switch ASHBY_RECONCILE_TOKEN_RULE (default final; first_seen = the old rule).
            tokenRule: rc.reconcileTokenRule ?? 'final',
            // One line per stall episode transition (the durable row and the
            // audit row are written by set_ashby_reconcile_stall). Codes only.
            onEpisode: (episode) => {
              // `changed`: the open episode's cause changed (for example to
              // `halted`); logged like an entry so the new cause is visible.
              if (episode.kind === 'stalled' || episode.kind === 'changed') {
                logger.warn('unknown_event', {
                  error_category: episode.kind === 'changed' ? 'ashby_reconcile_stall_changed' : 'ashby_reconcile_stalled',
                  error_type: episode.code ?? episode.reason ?? 'unknown',
                  ...(episode.reason ? { phase: episode.reason } : {}),
                });
              } else {
                logger.info('unknown_event', {
                  error_category: 'ashby_reconcile_recovered',
                  error_type: episode.reason ?? 'unknown',
                });
              }
            },
            client: runtime.client,
            checkpoints: runtime.checkpoints,
            receipts: runtime.receipts,
            // Admission source. Without it reconciliation would record and
            // enqueue EVERY application it observed — the tenant-wide signal
            // storm this loop exists to avoid.
            mappings: runtime.enabledMappings,
            // The activation fence, as a required decision rather than an
            // optional reader: `ReconcileDeps.admitByHistory` has no default,
            // so this cannot go missing without a compile error.
            admitByHistory: historyAdmitter(runtime.client),
            // 0208: the cold lanes (New Lead). Absent = today's pass exactly.
            ...(runtime.routing
              ? {
                  coldLanes: runtime.routing.coldLanes,
                  admitColdByHistory: (input: { applicationId: string; stageId: string; fenceAt: string | null; deadlineAt: number; nowMs?: () => number }) =>
                    admitColdByHistory(runtime.client, input),
                }
              : {}),
            checkpointKey: DEFAULT_CHECKPOINT_KEY,
            owner,
            // Tunable without a deploy: a backfill against a large corpus
            // needs different bounds than steady-state reconciliation.
            caps: {
              ...rc.reconcileCaps,
              anchorDisabled: rc.reconcileAnchorDisabled,
            },
          });
          if (r.stop !== 'locked') {
            // Numeric admission counters go to the metrics sink (emitted
            // inside `runReconciliation`); this snapshot is the operator-facing
            // read of the last pass. The repo LOGGER enforces a strict metadata
            // allowlist mirrored in the Python voice service, so the log line
            // below carries only allowlisted fields.
            lastReconcilePass = {
              stop: r.stop,
              mode: r.mode,
              observed: r.observed,
              admitted: r.admitted,
              skipped: r.skipped,
              unclassified: r.unclassified,
              enabledMappings: r.mappingsLoaded,
              mappingIndexTruncated: r.mappingIndexTruncated,
              recovered: r.recovered,
              duplicates: r.duplicates,
              enqueued: r.enqueued,
              advanced: r.advanced,
              partialProgress: r.partialProgress,
            };
            // Publish to the health registry so the counts have a REAL consumer
            // (Mission Control /health). Without this the re-activation gate
            // "admitted = 0 and enqueued = 0 while every mapping is paused" is
            // not executable: the metrics sink is a no-op in this deployment,
            // so the numbers would never leave the worker process.
            publishReconcilePass(lastReconcilePass);
            logger.info('unknown_event', {
              error_category: 'ashby_reconcile_pass',
              error_type: r.stop,
            });
            // M045 S1. Ashby refused the stored sync token and a full resync was
            // requested: the code says which refusal it was.
            if (r.stop === 'token_rejected' && r.tokenRejected) {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_token_rejected',
                error_type: r.tokenRejected,
              });
            }
            // A pass that ENTERED or EXTENDED the blocked state (not one that
            // only waited for the retry time) says which code it is blocked on.
            if (r.stop === 'blocked' && r.blocked && r.blocked.status !== 'waiting') {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_blocked',
                error_type: r.blocked.code,
                phase: r.blocked.status,
              });
            }
            if (r.unblocked) {
              logger.info('unknown_event', {
                error_category: 'ashby_reconcile_unblocked',
                error_type: 'cleared',
              });
            }
            // A drained multi-page incremental sweep re-installed the token it
            // sent: the incremental window is not shrinking (the frozen-token
            // symptom). Codes only, never the token.
            if (r.tokenNotAdvanced) {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_token_not_advanced',
                error_type: r.mode,
              });
            }
            // A truncated index means enabled mappings exist that this pass
            // could not admit against — fail-loud, since the symptom (missing
            // imports) is otherwise silent.
            // A degraded fence is an incident, not a statistic. Without
            // this the only trace of "intake refused everyone because the
            // provider was unreachable" was a metrics counter with a no-op
            // sink — indistinguishable, from the outside, from a quiet day.
            const historyUnavailable = r.skipped?.historyUnavailable ?? 0;
            const activationUnknown = r.skipped?.activationUnknown ?? 0;
            if (historyUnavailable > 0 || activationUnknown > 0) {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_admission_degraded',
                error_type: r.stop,
              });
            }
            if (r.mappingIndexTruncated) {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_mapping_index_truncated',
                error_type: 'bound_exceeded',
              });
            }
            // The circuit breaker and the schema-drift abort are the two stops
            // an operator must never have to discover from a queue graph.
            if (r.stop === 'enqueue_cap' || r.stop === 'unclassified_cap') {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_aborted',
                error_type: r.stop,
              });
            }
            // A refused page anchor means this run lost the continuation to a
            // newer generation or to another lease holder. It is not an error
            // (the sweep restarts safely) but it must not be silent, because a
            // stream that hits it every pass never finishes a full resync.
            if (r.stop === 'continuation_conflict') {
              logger.warn('unknown_event', {
                error_category: 'ashby_reconcile_continuation_conflict',
                error_type: r.stop,
              });
            }
            // An abandoned sweep is the loudest signal here: the corpus could
            // not be swept within its budget, or the resumed cursor was not
            // usable. Reconciliation is not covering this tenant until it is
            // understood.
            if (r.stop === 'sweep_budget' || r.stop === 'cursor_invalid') {
              logger.error('unknown_event', {
                error_category: 'ashby_reconcile_sweep_abandoned',
                error_type: r.stop,
              });
            }
            // HALTED is the loudest state this subsystem has: reconciliation
            // has stopped itself on this stream and will make no provider call
            // until an operator forces a resync. It is what keeps the
            // page-aligned breaker from becoming an unbounded rate.
            if (r.stop === 'halted') {
              logger.error('unknown_event', {
                error_category: 'ashby_reconcile_halted',
                error_type: r.stop,
              });
            }
          }
          // "Did work" means work was ADMITTED — a pass that observed thousands
          // of applications and admitted none is idle, not busy, and must not
          // make the scheduler poll faster.
          return r.stop !== 'locked' && r.admitted > 0;
        },
      },
      {
        name: 'reclaim',
        intervalMs: rc.reclaimIntervalMs,
        tick: async () => {
          // Nothing called reclaimExpired in production, so a machine stopped
          // mid-job (Fly `auto_stop_machines`) left its lease to expire with no
          // sweeper to requeue or dead-letter the job.
          const r = await runtime.queue.reclaimExpired({ limit: 50 });
          return r.requeued.length + r.deadLettered.length > 0;
        },
      },
      {
        // ── Phone parsing: the durable sweep (ADR-0018) ────────────────────
        // The backstop for every best-effort profile enqueue, and the backfill
        // for links that predate them. Due-ness, SKIP LOCKED, the attempt
        // count and the backoff all live in `claim_ashby_profile_due`, so
        // Ashby polling stays bounded whatever happens to the job; this loop
        // only enqueues what it was handed. The shared dedup key collapses a
        // claim onto a job the import or the D3 trigger already queued.
        //
        // The 600 s interval bounds the first, staggered tick and sets the
        // health window. Later ticks follow `lib/scheduler.ts`, whose backoff
        // is capped at 60 s, so in practice the claim runs every 30-60 s.
        // That is safe for the same reason: a tick with nothing due costs one
        // RPC and no Ashby read.
        //
        // OFF ticks and does nothing. No claim is made, so no link spends an
        // attempt while the switch is off.
        name: 'profile_sweep',
        intervalMs: PROFILE_SWEEP_INTERVAL_MS,
        tick: async () => {
          if (!phoneParsingEnabled || !runtime.stores.claimAshbyProfileDue) return false;
          const linkIds = await runtime.stores.claimAshbyProfileDue({ limit: PROFILE_SWEEP_LIMIT });
          let failed = 0;
          for (const linkId of linkIds) {
            try {
              await enqueueAshbyProfileJob(runtime.queue, linkId, 0, Date.now);
            } catch {
              failed += 1;
            }
          }
          if (failed > 0) {
            // Thrown only AFTER the whole batch was tried, so one failed
            // enqueue cannot strand the links claimed beside it, and the
            // scheduler still counts the tick as an error on /health.
            logger.warn('unknown_event', {
              error_category: 'ashby_profile_enqueue_failed',
              error_type: 'sweep',
            });
            throw new Error('ashby_profile_sweep_enqueue_error');
          }
          return linkIds.length > 0;
        },
      },
      {
        // ── Ashby progress (M031 S3, plan section 5) ─────────────────────
        // Re-reads each imported application's status and stage history
        // (integrations/ashby/progress-worker.ts). The claim, its lease,
        // the cadence and the backfill all live in the 0139 functions, so
        // two machines never read one application at once. Small batches,
        // about 2 Ashby calls a second, each call with its own budget inside
        // one pass deadline, and no pass while the resume scanner is short
        // of CPU (scanner_timeout / scanner_busy deferrals), capped at
        // MAX_SCANNER_SKIPS passes in a row. While a pass fills its batch (a
        // backfill draining) the next one comes on the short drain interval.
        name: ASHBY_PROGRESS_LOOP,
        intervalMs: progressConfig.intervalMs,
        intervalMsFor: () => (lastProgressPass?.drain ? progressConfig.drainIntervalMs : progressConfig.intervalMs),
        tick: async () => {
          if (!progressConfig.enabled || !progressStore) return false;
          const r = await runProgressPass({
            reader: runtime.client, store: progressStore, config: progressConfig, scannerSkips: progressScannerSkips,
          });
          lastProgressPass = r;
          progressScannerSkips = r.skipped === 'scanner_busy' ? progressScannerSkips + 1 : 0;
          if (r.skipped === null && (r.claimed > 0 || r.backfillFinished)) {
            // Counts only, as a sanitized code: never an id.
            logger.info('unknown_event', {
              error_category: 'ashby_progress_pass',
              error_type: r.rateLimited ? 'rate_limited' : r.deadlineHit ? 'deadline' : r.trickle ? 'scanner_trickle' : 'complete',
              schema: `checked_${r.checked}_changed_${r.changed}_deferred_${r.deferred}_errors_${Object.values(r.errors).reduce((n, v) => n + v, 0)}`,
            });
          } else if (r.skipped === 'scanner_busy') {
            logger.info('unknown_event', { error_category: 'ashby_progress_pass', error_type: 'scanner_busy' });
          }
          return r.checked > 0;
        },
      },
      {
        // ── TA feedback (0205, bot calibration) ──────────────────────────
        // Copies the feedback forms and candidate notes staff write in Ashby for every application our
        // bot's scorecard reached (integrations/ashby/ta-feedback-worker.ts). Read-only toward Ashby,
        // its own pacing (one call every 2 s per machine by default) in the limiter's bulk lane, no pass
        // while a bulk upload's jobs wait or the progress worker was just rate limited. The claim,
        // lease, cap and cadence live in the 0205 functions.
        name: ASHBY_TA_FEEDBACK_LOOP,
        intervalMs: taFeedbackConfig.intervalMs,
        intervalMsFor: () => (lastTaFeedbackPass?.drain ? taFeedbackConfig.drainIntervalMs : taFeedbackConfig.intervalMs),
        tick: async () => {
          if (!taFeedbackConfig.enabled || !taFeedbackStore) return false;
          const r = await runTaFeedbackPass({
            reader: runtime.client, store: taFeedbackStore, config: taFeedbackConfig,
            busySkips: taFeedbackBusySkips, state: taFeedbackState,
          });
          lastTaFeedbackPass = r;
          taFeedbackBusySkips = r.skipped !== null && r.skipped !== 'disabled' ? taFeedbackBusySkips + 1 : 0;
          if (r.skipped === null && (r.claimed > 0 || r.seeded > 0)) {
            // Counts only, as a sanitized code: never an id or a text.
            logger.info('unknown_event', {
              error_category: 'ashby_ta_feedback_pass',
              error_type: r.rateLimited ? 'rate_limited' : r.deadlineHit ? 'deadline' : r.trickle ? 'busy_trickle' : 'complete',
              schema: `checked_${r.checked}_changed_${r.changed}_deferred_${r.deferred}_errors_${Object.values(r.errors).reduce((n, v) => n + v, 0)}`,
            });
          }
          return r.checked > 0;
        },
      },
      {
        // ── Lexy on WhatsApp, the automatic trigger (M052) ───────────────
        // Resolves the auto invite requests the signal nudge recorded (application.info, the public
        // booking page's import when HIKU does not hold the application, the local checks) and runs
        // the lost-webhook sweep every 30 minutes. Nothing while lexy_auto is off.
        name: LEXY_AUTO_LOOP,
        intervalMs: LEXY_AUTO_INTERVAL_MS,
        tick: async () => (lexyTick ? lexyTick() : false),
      },
    ])),
  });
  probeGate.bind(scheduler); // M045 S4 (a no-op with ASHBY_PROBE off)

  return {
    scheduler,
    probeGate: probeGate.enabled ? probeGate : null, // M045 S4
    lastReconcilePass: () => lastReconcilePass,
    loopIntervalsMs: {
      signal: rc.signalPollMs,
      questions: rc.signalPollMs,
      operation: rc.operationPollMs,
      reconcile: rc.reconcileIntervalMs,
      reclaim: rc.reclaimIntervalMs,
      profile_sweep: PROFILE_SWEEP_INTERVAL_MS,
      [ASHBY_PROGRESS_LOOP]: progressConfig.intervalMs,
      [ASHBY_TA_FEEDBACK_LOOP]: taFeedbackConfig.intervalMs,
      [LEXY_AUTO_LOOP]: LEXY_AUTO_INTERVAL_MS,
    },
    async tickAll() {
      await runner.tick();
      await questionsRunner.tick();
    },
    async stop() {
      probeGate.stop(); // M045 S4: no probe wake once stop begins (a no-op when off)
      // M045 S3: under drain the runner claims on its own (after each settled
      // job), so it is told to stop BEFORE the scheduler drains: no new claim
      // once stop begins. Off, the order is exactly as before.
      const runnerStopping = drainConfig ? runner.stop() : null;
      await scheduler.stop();
      await (runnerStopping ?? runner.stop());
      await questionsRunner.stop();
      await runtime.shutdown();
    },
  };
}
