/**
 * lib/r1/runtime.ts: the composition root for the R1 queue runtime (plan 6.7).
 *
 * ── DEDICATED AND ISOLATED ────────────────────────────────────────────
 * R1 gets its OWN `createQueueRunner` (concurrency `R1_ASSESSMENT_CONCURRENCY`, default 1, at most 8)
 * and its OWN loop scheduler. The assessment runner hosts exactly one handler, `r1.assessment`. A
 * SECOND runner, `r1-storage` (concurrency 1, its own loop), hosts the recording lane (R1-REC): `r1.recording.finalize`, `r1.recording.erase`
 * (consent withdrawn / declined) and `r1.sweep` (retention, crash salvage, purge outbox). It is
 * separate so a ten-minute scoring job can never delay a deletion or a finalize. Neither runner is EVER
 * registered in the phone runtime (handlers `{phone.dial, phone.assessment}`,
 * `lib/phone-runtime/runtime.ts`) or the recording runtime, and the phone runtime is never
 * touched: `r1-runtime.test.ts` ("structural fences") pins both facts.
 *
 * ── WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING ─────────────────
 * `R1_ENABLED` is unset/false, so `createR1Runtime` returns null: no runner, no scheduler, no
 * timer, no database poll, no provider call. (`createR1StorageRuntime`, the recording lane alone,
 * returns null too until `R1_RECORDING_S3_*` is configured.) When it is on, a DB gate still applies: the
 * runner claims only while `r1_settings.enabled` is true (cached 5 s, FAIL CLOSED: a settings
 * row that cannot be read means "do not claim"). A paused R1 still scores sessions that
 * already finished ("live sessions finish"); a disabled one scores and applies nothing.
 *
 * ── FOUR LOOPS ────────────────────────────────────────────────────────
 *   r1-assessment  drains `r1.assessment` through the handler, up to `R1_ASSESSMENT_CONCURRENCY`
 *                  jobs at once (M019). Parallel jobs never score one interview twice: the 0116
 *                  trigger enqueues ONE job per session (dedup key `r1.assessment:<session_id>`,
 *                  unique while the job is live) and `claim_job` is FOR UPDATE SKIP LOCKED, so
 *                  two slots never hold the same job. Even a second job for one session (a DLQ
 *                  replay racing a live one) writes one row: the service adopts a stored scored
 *                  assessment, and `uq_assessments_v2_session_revision` turns a racing insert
 *                  into 23505, which adopts the winner. The R1 breaker is shared: a provider
 *                  outage opens it for every slot, and a half-open breaker admits one probe and
 *                  refuses the rest (`provider_circuit_open`), which defer at no cost.
 *   r1-storage     drains the recording lane (`r1.recording.finalize`, `r1.recording.erase`,
 *                  `r1.sweep`). It claims while the R2 recording config is `enabled` and is NOT
 *                  tied to `r1_settings.enabled`: a paused or disabled R1 must still finish a
 *                  recording already in flight, and erase and sweep are privacy obligations that
 *                  a kill switch must never stop. With no R2 config the jobs simply stay
 *                  `pending` (no attempt is spent). Nor is it tied to `R1_ENABLED`: with the env
 *                  switch off `createR1Runtime` returns null, and `index.ts` then builds the same
 *                  lane on its own (`createR1StorageRuntime`, below), so a consent withdrawal or the
 *                  90-day retention is never stranded by flipping the incident switch.
 *   r1-sweep       enqueues `r1.sweep` once per 15-minute bucket (dedup key `r1.sweep:<bucket>`)
 *                  while the R2 recording config is `enabled`. The loop scheduler never waits
 *                  longer than 60 s between ticks, so the tick itself is a cheap in-memory bucket
 *                  test; the bucket is the cadence.
 *   r1-status      closes due 24 h pending rejects (`r1_apply_due_pending_rejects`) and runs
 *                  the override monitor, which switches auto-status off at >10% over a
 *                  rolling 20. Both are SECURITY DEFINER RPCs that re-check the CAS, so a
 *                  second replica is harmless. The loop runs only while R1 is enabled, so a
 *                  window left open while it was off is overdue when R1 comes back: the RPC
 *                  drops a window more than an hour overdue (`window_stale`) instead of
 *                  executing it late. It also LAPSES ORPHANED SESSIONS (`orphan-lapse.ts`): an
 *                  R1 session no worker owns any more (created, waiting or in progress with no
 *                  activity far past anything a live one takes) is failed or expired with a
 *                  terminal reason and its attempt settled, because admission's one-live-R1
 *                  rule is GLOBAL and one such row blocked every R1 start forever. A `waiting`
 *                  row whose room still has a live worker job is spared (the pass asks the R1
 *                  SFU's dispatch list; see `orphan-lapse.ts`). A failure of one half never
 *                  skips the other.
 *
 * ── R1 OVER GOOGLE MEET (M034 S06, DARK) ──────────────────────────────
 * No fifth loop and no new queue by default (critic C8). The `r1-meet` lane (`./meet/runtime.ts`) is
 * built ONLY when R1 and `R1_MEET_ENABLED` are both on; then `queues` gains `r1-meet`, the lane's own
 * runner is ticked by the `r1-storage` loop (kept at its base cadence while a Meet call is live), and
 * the `r1-sweep` loop queues one Meet maintenance job per bucket. With the Meet flag deliberately off
 * and a Recall key still set, the same `r1-sweep` tick (here, or in the standalone storage runtime)
 * runs the bounded drain backstop that removes any bot left behind, and then (M035 S11) the "Lexy R1:
 * Booked" tag's Meet-off catch-up: only while Ashby's own write switches are on with a usable Ashby
 * key, it reads at most one page of ended public bookings per tick while a cycle is in progress (a
 * new cycle at most once per 15-minute bucket, and at most hourly once a cycle found nothing to do),
 * plus, per booking, the booked-tag converge's narrow reads; it may call Ashby `candidate.info` and
 * `candidate.removeTag` (and `application.info` when a link has no Ashby candidate id) only for public
 * bookings that ended; it never adds a tag, never writes our database and queues nothing. Never
 * configured: nothing at all.
 *
 * M034 S09 (dark): the assessment handler's `onResult` is the Meet scorecard-ready hook
 * (`./meet/feedback-notify.ts`), fire-and-forget. For a Meet round whose assessment settled it queues
 * ONE `scorecard_feedback` job (Dex's scorecard to Ashby as the interview's feedback). With Meet
 * inactive, or the Ashby feedback form setting blank, it returns before any read, so scoring a browser
 * round makes exactly the database calls it made before. It never throws into the scoring job.
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Queue } from '../queue/index.js';
import { PgAdapter } from '../queue/pg-adapter.js';
import { createQueueRunner, type QueueHandler, type QueueRunnerHandle } from '../queue/runner.js';
import { createR1MeetVideoLane } from './recording/meet-video-runtime.js';
import { R1_MEET_VIDEO_QUEUE } from './recording/meet-video.js';
import {
  createLoopScheduler,
  queueRunnerTick,
  type LoopSchedulerHandle,
} from '../scheduler.js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { getR1Config, r1StructuredInterviewsEnabled, type R1Config } from './config.js';
import {
  R1_ASSESSMENT_QUEUE,
  createR1AssessmentHandler,
  createR1FinalDeferralGuard,
} from './assessment-handler.js';
import { lapseOrphanedR1Sessions, type R1OrphanLapseOptions } from './orphan-lapse.js';
import { getR1RecordingConfig, type R1RecordingConfig } from './recording/config.js';
import {
  createR1RecordingEraseHandler,
  createR1RecordingFinalizeHandler,
  createR1SweepHandler,
} from './recording/handlers.js';
import { R1_RECORDING_ERASE_QUEUE, R1_RECORDING_FINALIZE_QUEUE, R1_SWEEP_QUEUE } from './recording/queues.js';
import { getR1RecordingStore } from './recording/store-factory.js';
import type { R1ObjectStore } from './recording/store.js';
import { getR1MeetConfig, getR1MeetDrainConfig, type R1MeetConfig, type R1MeetDrainConfig } from './meet/config.js';
import { notifyR1MeetScorecardReady } from './meet/feedback-notify.js';
import {
  createR1MeetLane,
  createR1MeetSweepTick,
  withR1MeetStorageTick,
  type R1MeetLane,
  type R1MeetRecall,
} from './meet/runtime.js';
import { agentDispatchClientFor, browserLiveKitEndpoint } from '../livekit-endpoints.js';
import type { DispatchListerLike } from './worker-gate.js';
import {
  recordR1ScoringFailure,
  type R1AssessmentOptions,
  type R1AssessmentResult,
} from '../../services/r1-assessment.js';
import { env, r1AssessmentConcurrencyFrom } from '../env.js';
// M045 S4: the work probe (R1_PROBE, default off).
import {
  R1_BEAT_LOOPS, R1_PROBE_LOOPS, R1_STRUCTURED_PROBE_LOOPS, probeGateFor, r1ProbeWork, type ProbeGate,
} from '../work-probe/index.js';
// Structured Lexy bots (design v3 sections 4 and 8.1): question preparation and the tie sweep.
import { R1_STRUCTURED_PREPARE_QUEUE } from './structured/prepare.js';
import { createStructuredLane, type R1StructuredLane } from './structured/sweep.js';

/** The ONLY queues this runtime registers. A structural test pins it. */
export const R1_RUNTIME_QUEUES: readonly string[] = [
  R1_ASSESSMENT_QUEUE,
  R1_RECORDING_FINALIZE_QUEUE,
  R1_RECORDING_ERASE_QUEUE,
  R1_SWEEP_QUEUE,
  // Meet interview video (0155): copied from Recall into the recording store, then deleted at Recall.
  R1_MEET_VIDEO_QUEUE,
];
/** The queues the `r1-storage` runner claims (everything but scoring). */
const R1_STORAGE_QUEUES: ReadonlySet<string> = new Set([R1_RECORDING_FINALIZE_QUEUE, R1_RECORDING_ERASE_QUEUE, R1_SWEEP_QUEUE,
  R1_MEET_VIDEO_QUEUE]);

export const R1_RUNTIME_BOUNDS = {
  /**
   * A scoring job is bounded by 2 x 4 sequential model calls of 300 s (run 0, then the others;
   * see deepseek-runner.ts); the runner heartbeats the lease every third of it.
   */
  jobLeaseSeconds: 600,
  queuePollMs: 5_000,
  /** The recording lane's poll: finalize is not latency-critical, but it should not lag a minute. */
  storagePollMs: 5_000,
  /** How often the sweep-enqueue loop wakes (the scheduler caps any loop at 60 s anyway). */
  sweepPollMs: 60_000,
  /** The cadence of `r1.sweep`: one job per bucket of this length. */
  sweepBucketMs: 15 * 60_000,
  statusPollMs: 60_000,
  /** Structured Lexy bots: the preparation runner's poll (`r1-structured`; under the probe when R1_PROBE is on). */
  structuredPollMs: 15_000,
  /** Structured Lexy bots: how often the tie sweep's loop wakes; a pass runs once per 2-minute bucket. */
  structuredSweepPollMs: 60_000,
  /** How long an `r1_settings.enabled` read is trusted. */
  enabledCacheMs: 5_000,
  pendingRejectBatch: 50,
} as const;

export interface R1RuntimeSnapshot {
  readonly lastStatusApplied: number | null;
  readonly statusLoopErrors: number;
  /** Orphaned sessions the last lapse pass moved to a terminal state (null before the first pass). */
  readonly lastOrphansLapsed: number | null;
  /** Lapse reads/writes that failed (the next pass retries). */
  readonly orphanLapseErrors: number;
  readonly jobEvents: Readonly<Record<string, number>>;
  /** The recording lane's queue events, kept apart from `jobEvents` (scoring). */
  readonly storageJobEvents: Readonly<Record<string, number>>;
  /** The `r1-meet` lane's queue events (empty while the lane is off). */
  readonly meetJobEvents: Readonly<Record<string, number>>;
  /** The structured lane's queue events (empty while the lane is off). */
  readonly structuredJobEvents: Readonly<Record<string, number>>;
}

/**
 * The R1 SFU's agent-dispatch lister, or null when there is none to ask: the browser lane is not
 * on the R1 target, or the R1 credentials are not all set. Read at call time, never at import.
 */
export function defaultR1DispatchLister(): DispatchListerLike | null {
  const endpoint = browserLiveKitEndpoint();
  if (endpoint.target !== 'r1') return null;
  if (!endpoint.url || !endpoint.apiKey || !endpoint.apiSecret) return null;
  return agentDispatchClientFor(endpoint) as unknown as DispatchListerLike;
}

export interface R1RuntimeOptions {
  readonly config?: R1Config;
  readonly client?: SupabaseClient;
  /** Test seam for the orphan lapse's dispatch lookup; production asks the R1 SFU. */
  readonly dispatches?: R1OrphanLapseOptions['dispatches'];
  readonly queue?: Queue;
  readonly owner?: string;
  readonly infer?: R1AssessmentOptions['infer'];
  /**
   * Scoring jobs run at once (test seam). Production reads `R1_ASSESSMENT_CONCURRENCY` through
   * `env.r1AssessmentConcurrency` (default 1). Clamped to 1..8 either way.
   */
  readonly assessmentConcurrency?: number;
  /** Test seam for the recording config; production reads `R1_RECORDING_*` at call time. */
  readonly recordingConfig?: () => R1RecordingConfig;
  /** Test seam for the object store; production uses the shared S3 store. */
  readonly recordingStore?: (config: Extract<R1RecordingConfig, { enabled: true }>) => R1ObjectStore;
  readonly now?: () => Date;
  readonly scheduler?: {
    readonly random?: () => number;
    readonly setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    readonly clearTimer?: (handle: unknown) => void;
    readonly now?: () => number;
  };
  /** M034 S06 test seams; production reads the Meet variables at call time and builds its own client. */
  readonly meetConfig?: () => R1MeetConfig;
  readonly meetDrainConfig?: () => R1MeetDrainConfig;
  readonly meetRecall?: R1MeetRecall;
  /**
   * M034 S09 test seam: what the assessment handler calls with each result. Production queues Dex's
   * Ashby feedback for a Meet round (`notifyR1MeetScorecardReady`); it must never throw.
   */
  readonly meetScorecardHook?: (result: R1AssessmentResult) => void;
  /**
   * Structured Lexy bots: `R1_STRUCTURED_INTERVIEWS` (test seam; production reads it at call time). Read
   * once at construction to decide whether the structured lane exists, then at every sweep pass and
   * every preparation claim.
   */
  readonly structuredInterviews?: () => boolean;
}

export interface R1RuntimeHandle {
  readonly scheduler: LoopSchedulerHandle;
  readonly runner: QueueRunnerHandle;
  /** The recording lane's runner (`r1-storage`). */
  readonly storageRunner: QueueRunnerHandle;
  /** The `r1-meet` lane (M034 S06), or null unless R1 and Meet are both on. */
  readonly meetLane: R1MeetLane | null;
  /** The structured Lexy bots lane (preparation runner and tie sweep), or null unless R1_STRUCTURED_INTERVIEWS was on at start-up. */
  readonly structuredLane: R1StructuredLane | null;
  readonly queue: Queue;
  /** The queue names this runtime claims from. */
  readonly queues: readonly string[];
  /** The scoring runner's concurrency after the clamp (`R1_ASSESSMENT_CONCURRENCY`). */
  readonly assessmentConcurrency: number;
  readonly loopIntervalsMs: Readonly<Record<string, number>>;
  snapshot(): R1RuntimeSnapshot;
  /** Drive one pass of every loop (tests; production uses the scheduler). */
  tickAll(): Promise<void>;
  stop(): Promise<void>;
  /** M045 S4. The work-probe gate of r1-assessment, r1-status and r1-storage, or null with R1_PROBE off. */
  readonly probeGate?: ProbeGate | null;
}

export function createR1Runtime(options: R1RuntimeOptions = {}): R1RuntimeHandle | null {
  const config = options.config ?? getR1Config();
  // THE GATE. Nothing below this line runs unless R1_ENABLED is exactly "true".
  if (!config.enabled) return null;

  const logger = createLogger('r1-runtime');
  const client = options.client ?? (supabase as unknown as SupabaseClient);
  const queue = options.queue ?? new Queue(new PgAdapter(client), { defaultMaxAttempts: 5 });
  const owner = options.owner ?? `r1-${process.pid}-${randomUUID().slice(0, 8)}`;
  const clock = options.now ?? ((): Date => new Date());
  const assessmentConcurrency = r1AssessmentConcurrencyFrom(
    options.assessmentConcurrency ?? env.r1AssessmentConcurrency,
  );

  let enabledCheckedAtMs = 0;
  let enabledCached = false;
  const r1Enabled = async (): Promise<boolean> => {
    const nowMs = clock().getTime();
    if (enabledCheckedAtMs !== 0 && nowMs - enabledCheckedAtMs < R1_RUNTIME_BOUNDS.enabledCacheMs) {
      return enabledCached;
    }
    enabledCheckedAtMs = nowMs;
    try {
      const { data, error } = await client
        .from('r1_settings')
        .select('enabled')
        .eq('singleton', true)
        .maybeSingle();
      enabledCached = !error && (data as { enabled?: unknown } | null)?.enabled === true;
    } catch {
      enabledCached = false;
    }
    return enabledCached;
  };

  const jobEvents: Record<string, number> = {};
  const storageJobEvents: Record<string, number> = {};
  const recordingConfig = options.recordingConfig ?? ((): R1RecordingConfig => getR1RecordingConfig());
  let lastStatusApplied: number | null = null;
  let statusLoopErrors = 0;
  let lastOrphansLapsed: number | null = null;
  let orphanLapseErrors = 0;

  // A deferral on the FINAL attempt writes no placeholder (the job is alive), so one that does not
  // commit would leave HR nothing when the lease expiry dead-letters the job. This records the
  // placeholder in that case only. Best effort and never throws (assessment-handler.ts).
  const finalDeferrals = createR1FinalDeferralGuard(async ({ sessionId, code }) => {
    try {
      await recordR1ScoringFailure(sessionId, code, { client: client as never, now: clock });
      logger.warn('unknown_event', { error_category: 'r1_final_defer_uncommitted', rejection_reason: code });
    } catch {
      logger.warn('unknown_event', { error_category: 'r1_placeholder_failed' });
    }
  });

  // M034 S06/S09 (dark): the Meet switch, asked by the lane, the sweep tick and the scorecard hook.
  const meetConfig = options.meetConfig ?? ((): R1MeetConfig => getR1MeetConfig());

  // M034 S09 (dark): a Meet round's settled assessment queues Dex's Ashby feedback. Fire-and-forget:
  // the hook never throws or rejects, and with Meet inactive it returns before any read.
  const meetScorecardHook = options.meetScorecardHook ?? ((result: R1AssessmentResult): void => {
    void notifyR1MeetScorecardReady(result, {
      client: client as never,
      r1Config: () => options.config ?? getR1Config(),
      meetConfig,
      now: () => clock().getTime(),
    });
  });

  const runner = createQueueRunner({
    queue: finalDeferrals.guard(queue),
    handlers: {
      [R1_ASSESSMENT_QUEUE]: createR1AssessmentHandler({
        client: client as never,
        infer: options.infer,
        // The deferral budget is measured against the same clock as the rest of the runtime.
        now: () => clock().getTime(),
        onFinalDeferral: finalDeferrals.note,
        onResult: meetScorecardHook,
      }),
    },
    owner,
    shouldClaim: async (queueName: string): Promise<boolean> =>
      queueName === R1_ASSESSMENT_QUEUE && (await r1Enabled()),
    leaseSeconds: R1_RUNTIME_BOUNDS.jobLeaseSeconds,
    concurrency: assessmentConcurrency,
    pollMs: R1_RUNTIME_BOUNDS.queuePollMs,
    onEvent: (event) => {
      jobEvents[event.kind] = (jobEvents[event.kind] ?? 0) + 1;
      // Metadata only: a queue name and a sanitized kind. Never a payload or an id.
      logger.info('unknown_event', {
        error_category: `r1_queue_${event.kind}`,
        error_type: event.queueName,
      });
    },
  });

  // The recording lane. NOT gated on `r1_settings.enabled`: only on the R2 config, so a paused or
  // disabled R1 still finalizes a recording in flight, and a withdrawal or the retention sweep is
  // never stopped by a kill switch. (Nor by `R1_ENABLED` when it is off: see `createR1StorageRuntime`.)
  const lane = createStorageLane({
    client,
    queue,
    owner,
    clock,
    logger,
    recordingConfig,
    recordingStore: options.recordingStore ?? getR1RecordingStore,
    events: storageJobEvents,
    meetConfig: options.meetConfig ?? ((): R1MeetConfig => getR1MeetConfig()),
  });
  const storageRunner = lane.runner;
  const sweepEnqueueTick = lane.sweepEnqueueTick;

  // M034 S06 (dark): null unless R1 AND Meet are on, so with the shipped defaults this adds nothing.
  const meetLane = createR1MeetLane({
    r1Config: () => options.config ?? getR1Config(),
    meetConfig,
    client,
    queue,
    owner,
    now: () => clock().getTime(),
    ...(options.meetRecall === undefined ? {} : { recall: options.meetRecall }),
  });
  const meetSweepTick = createR1MeetSweepTick({
    lane: meetLane,
    meetConfig,
    drainConfig: options.meetDrainConfig ?? ((): R1MeetDrainConfig => getR1MeetDrainConfig()),
    client,
    now: () => clock().getTime(),
    ...(options.meetRecall === undefined ? {} : { recall: options.meetRecall }),
  });

  // Structured Lexy bots (design 4, 8.1): with R1_STRUCTURED_INTERVIEWS off at start-up (the default)
  // this adds nothing: no runner, no loop, no queue, no read. On, `queues` gains
  // `r1.structured.prepare` and the scheduler two loops: `r1-structured` (the preparation runner; under
  // the work probe with R1_PROBE on, keyed on its queue) and `r1-structured-sweep` (the tie sweep, once
  // per 2-minute bucket; NOT under the probe, like r1-sweep: the rounds it ties are not work the probe
  // reads). The switch is read again at each pass and each claim, so turning it off stops both at once.
  const structuredOn = options.structuredInterviews ?? ((): boolean => r1StructuredInterviewsEnabled());
  const structuredLane = structuredOn()
    ? createStructuredLane({
      db: client as never,
      queue,
      owner,
      now: () => clock().getTime(),
      logger,
      structuredOn,
      leaseSeconds: R1_RUNTIME_BOUNDS.jobLeaseSeconds,
      pollMs: R1_RUNTIME_BOUNDS.structuredPollMs,
    })
    : null;

  const sweepPendingRejects = async (): Promise<boolean> => {
    try {
      const { data, error } = await client.rpc('r1_apply_due_pending_rejects', {
        p_now: clock().toISOString(),
        p_limit: R1_RUNTIME_BOUNDS.pendingRejectBatch,
      });
      if (error) {
        statusLoopErrors += 1;
        logger.warn('unknown_event', { error_category: 'r1_status_sweep_error' });
        return false;
      }
      lastStatusApplied = typeof data === 'number' ? data : 0;
      return lastStatusApplied > 0;
    } catch {
      statusLoopErrors += 1;
      logger.warn('unknown_event', { error_category: 'r1_status_sweep_throw' });
      return false;
    }
  };

  /** Lapse R1 sessions no worker owns. Never throws; its own counters, its own log category. */
  const lapseOrphans = async (): Promise<boolean> => {
    try {
      const result = await lapseOrphanedR1Sessions(client as never, clock(), {
        dispatches: options.dispatches ?? defaultR1DispatchLister,
      });
      lastOrphansLapsed = result.lapsed;
      orphanLapseErrors += result.errors;
      return result.lapsed > 0;
    } catch {
      orphanLapseErrors += 1;
      logger.warn('unknown_event', { error_category: 'r1_orphan_lapse_throw' });
      return false;
    }
  };

  const statusTick = async (): Promise<boolean> => {
    if (!(await r1Enabled())) return false;
    // Independent halves: one failing must never skip the other.
    const rejected = await sweepPendingRejects();
    const lapsed = await lapseOrphans();
    return rejected || lapsed;
  };

  const loopIntervalsMs: Readonly<Record<string, number>> = {
    'r1-assessment': R1_RUNTIME_BOUNDS.queuePollMs,
    'r1-status': R1_RUNTIME_BOUNDS.statusPollMs,
    'r1-storage': R1_RUNTIME_BOUNDS.storagePollMs,
    'r1-sweep': R1_RUNTIME_BOUNDS.sweepPollMs,
    ...(structuredLane === null ? {} : {
      'r1-structured': R1_RUNTIME_BOUNDS.structuredPollMs,
      'r1-structured-sweep': R1_RUNTIME_BOUNDS.structuredSweepPollMs,
    }),
  };
  // M045 S4 (R1_PROBE, design 1C). Off: every loop below unchanged. On: r1-assessment, r1-status and
  // r1-storage run when the probe reports their work (r1_settings.enabled applied to the first two, as
  // their own gates do), while they drain (a hot Meet call keeps r1-storage at its base cadence, as
  // today), and on the 10-minute safety net. r1-sweep is NOT gated: one task of the `r1.sweep` job
  // lists the object store for orphaned uploads, which no database read can see.
  const r1StorageServed = meetLane === null ? [...R1_STORAGE_QUEUES] : [...R1_STORAGE_QUEUES, ...meetLane.queues];
  const structuredServed = structuredLane === null ? [] : [R1_STRUCTURED_PREPARE_QUEUE];
  const probeGate = probeGateFor('r1', {
    loops: structuredLane === null ? R1_PROBE_LOOPS : [...R1_PROBE_LOOPS, ...R1_STRUCTURED_PROBE_LOOPS],
    queueNames: [R1_ASSESSMENT_QUEUE, ...r1StorageServed, ...structuredServed],
    busyOf: (name) => (name === 'r1-assessment' ? runner.inFlight() > 0
      : name === 'r1-storage' ? storageRunner.inFlight() > 0 || (meetLane?.runner.inFlight() ?? 0) > 0
        : name === 'r1-structured' ? (structuredLane?.runner.inFlight() ?? 0) > 0 : false),
    beatLoops: R1_BEAT_LOOPS,
    workOf: r1ProbeWork({ assessmentQueues: [R1_ASSESSMENT_QUEUE], storageQueues: r1StorageServed, structuredQueues: structuredServed }),
  });
  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'r1',
    loops: probeGate.wrapAll([
      {
        name: 'r1-assessment',
        intervalMs: loopIntervalsMs['r1-assessment'],
        tick: queueRunnerTick(runner),
      },
      { name: 'r1-status', intervalMs: loopIntervalsMs['r1-status'], tick: statusTick },
      {
        name: 'r1-storage',
        intervalMs: loopIntervalsMs['r1-storage'],
        tick: withR1MeetStorageTick(meetLane, queueRunnerTick(storageRunner), () => clock().getTime()),
      },
      {
        name: 'r1-sweep',
        intervalMs: loopIntervalsMs['r1-sweep'],
        // Both halves every tick: neither may starve the other.
        tick: async () => {
          const swept = await sweepEnqueueTick();
          const meet = await meetSweepTick();
          return swept || meet;
        },
      },
      ...(structuredLane === null ? [] : [
        { name: 'r1-structured', intervalMs: R1_RUNTIME_BOUNDS.structuredPollMs, tick: queueRunnerTick(structuredLane.runner) },
        { name: 'r1-structured-sweep', intervalMs: R1_RUNTIME_BOUNDS.structuredSweepPollMs, tick: structuredLane.sweepTick },
      ]),
    ]),
  });
  probeGate.bind(scheduler); // M045 S4 (a no-op with R1_PROBE off)

  return {
    scheduler,
    probeGate: probeGate.enabled ? probeGate : null, // M045 S4
    runner,
    storageRunner,
    meetLane,
    structuredLane,
    queue,
    queues: meetLane === null && structuredLane === null
      ? R1_RUNTIME_QUEUES
      : Object.freeze([...R1_RUNTIME_QUEUES, ...(meetLane?.queues ?? []), ...structuredServed]),
    assessmentConcurrency,
    loopIntervalsMs,
    snapshot: () => ({
      lastStatusApplied,
      statusLoopErrors,
      lastOrphansLapsed,
      orphanLapseErrors,
      jobEvents: { ...jobEvents },
      storageJobEvents: { ...storageJobEvents },
      meetJobEvents: meetLane === null ? {} : meetLane.events(),
      structuredJobEvents: structuredLane === null ? {} : structuredLane.events(),
    }),
    async tickAll(): Promise<void> {
      await runner.tick();
      await sweepEnqueueTick();
      await meetSweepTick();
      await storageRunner.tick();
      if (meetLane !== null) await meetLane.tick();
      if (structuredLane !== null) {
        await structuredLane.sweepTick();
        await structuredLane.runner.tick();
      }
      await statusTick();
    },
    async stop(): Promise<void> {
      probeGate.stop(); // M045 S4: no probe wake once stop begins (a no-op when off)
      await scheduler.stop();
      await runner.stop();
      await storageRunner.stop();
      if (meetLane !== null) await meetLane.stop();
      if (structuredLane !== null) await structuredLane.runner.stop();
    },
  };
}

// ---------------------------------------------------------------- the recording lane

type EnabledRecordingConfig = Extract<R1RecordingConfig, { enabled: true }>;

interface R1StorageLaneDeps {
  readonly client: SupabaseClient;
  readonly queue: Queue;
  /** The runtime's owner id; the lane's runner claims as `<owner>-storage`. */
  readonly owner: string;
  readonly clock: () => Date;
  readonly logger: ReturnType<typeof createLogger>;
  readonly recordingConfig: () => R1RecordingConfig;
  readonly recordingStore: (config: EnabledRecordingConfig) => R1ObjectStore;
  /** Queue-event counters of the lane, filled in place (kept apart from scoring's). */
  readonly events: Record<string, number>;
  /** The Meet configuration (the Recall key of the Meet video lane). */
  readonly meetConfig: () => R1MeetConfig;
}

/** A queue handler that runs `after` once the handler returned (and swallows its failures). */
function withAfter(after: () => Promise<void>, handler: QueueHandler): QueueHandler {
  return async (job) => {
    const result = await handler(job);
    try { await after(); } catch { /* best effort: the next sweep */ }
    return result;
  };
}

interface R1StorageLane {
  readonly runner: QueueRunnerHandle;
  /** Enqueue the bucket's `r1.sweep` (once per 15 minutes); resolves true when it enqueued. */
  readonly sweepEnqueueTick: () => Promise<boolean>;
}

/**
 * The `r1-storage` runner (finalize, erase, sweep) and the sweep-enqueue tick, built ONCE and shared by
 * the full runtime (`R1_ENABLED` on) and the standalone one (`createR1StorageRuntime`, `R1_ENABLED` off),
 * so the two can never drift apart. Gated on the R2 recording config alone: never on `R1_ENABLED` and
 * never on `r1_settings.enabled`.
 */
function createStorageLane(deps: R1StorageLaneDeps): R1StorageLane {
  const { client, queue, owner, clock, logger, recordingConfig, recordingStore, events } = deps;
  const storageEnqueue = (name: string, payload: unknown, enqueueOptions: { dedupKey: string; maxAttempts: number }): Promise<unknown> =>
    queue.enqueue(name, payload, enqueueOptions);
  // Meet interview video: closed categories and words only (never a URL, key, id or upload id).
  const meetVideo = createR1MeetVideoLane({
    db: client as never,
    recordingConfig,
    recordingStore,
    meetConfig: deps.meetConfig,
    enqueue: storageEnqueue,
    now: () => clock().getTime(),
    log: {
      info: (meta) => logger.info('unknown_event', meta as never),
      warn: (meta) => logger.warn('unknown_event', meta as never),
      error: (meta) => logger.error('unknown_event', meta as never),
    },
  });
  const storageRunner = createQueueRunner({
    queue,
    handlers: {
      [R1_RECORDING_FINALIZE_QUEUE]: createR1RecordingFinalizeHandler({
        db: client as never,
        recordingConfig,
        store: recordingStore,
        enqueue: storageEnqueue,
        now: clock,
        // The verdict only: no id, key or size ever reaches a log line.
        onResult: (outcome) => logger.info('unknown_event', {
          error_category: outcome.kind === 'finalized' ? `r1_recording_${outcome.status}` : `r1_recording_${outcome.kind}`,
        }),
      }),
      [R1_RECORDING_ERASE_QUEUE]: createR1RecordingEraseHandler({
        db: client as never,
        recordingConfig,
        store: recordingStore,
        now: clock,
        // Counters only: no id, key or size ever reaches a log line.
        onResult: (result) => logger.info('unknown_event', {
          error_category: result.errors > 0 ? 'r1_recording_erase_errors' : result.blocked > 0 ? 'r1_recording_erase_blocked' : 'r1_recording_erase_done',
        }),
      }),
      // The recording sweep, then the Meet video sweep (its own try/catch: never fails the job).
      [R1_SWEEP_QUEUE]: withAfter(meetVideo.sweep, createR1SweepHandler({
        db: client as never,
        recordingConfig,
        store: recordingStore,
        enqueue: storageEnqueue,
        now: clock,
        log: (category) => logger.warn('unknown_event', { error_category: category }),
        onResult: (report) => {
          logger.info('unknown_event', { error_category: 'r1_sweep_done' });
          // Every multipart upload the orphan scan aborted, as a count only (never a key or an upload
          // id; the logger has no count field, so `error_type` carries the number as text). An abort
          // of an upload a recording still needed is most likely how session 482cb480 lost its video
          // (2026-10-21).
          const aborted = report.stale.orphan_uploads_aborted;
          if (aborted > 0) logger.warn('unknown_event', { error_category: 'r1_sweep_orphan_aborted', error_type: String(aborted) });
        },
      })),
      [meetVideo.queue]: meetVideo.handler,
    },
    owner: `${owner}-storage`,
    shouldClaim: async (queueName: string): Promise<boolean> =>
      R1_STORAGE_QUEUES.has(queueName) && recordingConfig().enabled,
    leaseSeconds: R1_RUNTIME_BOUNDS.jobLeaseSeconds,
    concurrency: 1,
    pollMs: R1_RUNTIME_BOUNDS.storagePollMs,
    onEvent: (event) => {
      events[event.kind] = (events[event.kind] ?? 0) + 1;
      // With no R2 config every 5 s tick is `not_admitted`: count it, but do not write a log line
      // forever for the shipped default (recording off).
      if (event.kind === 'not_admitted') return;
      // Metadata only: a queue name and a sanitized kind. Never a payload, an id or a key.
      logger.info('unknown_event', {
        error_category: `r1_storage_queue_${event.kind}`,
        error_type: event.queueName,
      });
    },
  });

  // One `r1.sweep` job per 15-minute bucket while the storage config is enabled. The scheduler never
  // waits more than 60 s between ticks, so this tick must be cheap: the bucket test is in memory and
  // the queue is touched once per bucket. A second replica may enqueue the same bucket; the dedup key
  // collapses it while the first job is live, and the sweep is idempotent anyway.
  let lastSweepBucket = -1;
  const sweepEnqueueTick = async (): Promise<boolean> => {
    if (!recordingConfig().enabled) return false;
    const bucket = Math.floor(clock().getTime() / R1_RUNTIME_BOUNDS.sweepBucketMs);
    if (bucket === lastSweepBucket) return false;
    try {
      await queue.enqueue(R1_SWEEP_QUEUE, { bucket }, { dedupKey: `${R1_SWEEP_QUEUE}:${bucket}`, maxAttempts: 3 });
      lastSweepBucket = bucket;
      return true;
    } catch {
      logger.warn('unknown_event', { error_category: 'r1_sweep_enqueue_error' });
      return false;
    }
  };

  return { runner: storageRunner, sweepEnqueueTick };
}

// ---------------------------------------------------------------- the lane on its own (R1_ENABLED off)

/** The ONLY queues the standalone storage runtime claims from. */
export const R1_STORAGE_RUNTIME_QUEUES: readonly string[] = [
  R1_RECORDING_FINALIZE_QUEUE,
  R1_RECORDING_ERASE_QUEUE,
  R1_SWEEP_QUEUE,
  R1_MEET_VIDEO_QUEUE,
];

export interface R1StorageRuntimeOptions {
  readonly client?: SupabaseClient;
  readonly queue?: Queue;
  readonly owner?: string;
  /** Test seam for the recording config; production reads `R1_RECORDING_S3_*` at call time. */
  readonly recordingConfig?: () => R1RecordingConfig;
  /** Test seam for the object store; production uses the shared S3 store. */
  readonly recordingStore?: (config: EnabledRecordingConfig) => R1ObjectStore;
  readonly now?: () => Date;
  readonly scheduler?: R1RuntimeOptions['scheduler'];
  /** M034 S06 test seams of the Meet drain backstop; production reads the Meet variables at call time. */
  readonly meetConfig?: () => R1MeetConfig;
  readonly meetDrainConfig?: () => R1MeetDrainConfig;
  readonly meetRecall?: R1MeetRecall;
}

export interface R1StorageRuntimeSnapshot {
  readonly storageJobEvents: Readonly<Record<string, number>>;
}

export interface R1StorageRuntimeHandle {
  readonly scheduler: LoopSchedulerHandle;
  /** The recording lane's runner (`r1-storage`). */
  readonly storageRunner: QueueRunnerHandle;
  readonly queue: Queue;
  readonly queues: readonly string[];
  readonly loopIntervalsMs: Readonly<Record<'r1-storage' | 'r1-sweep', number>>;
  snapshot(): R1StorageRuntimeSnapshot;
  /** Drive one pass of every loop (tests; production uses the scheduler). */
  tickAll(): Promise<void>;
  stop(): Promise<void>;
  /** M045 S4. The work-probe gate of r1-storage, or null with R1_PROBE off. */
  readonly probeGate?: ProbeGate | null;
}

/**
 * The recording lane without the rest of R1: finalize, consent-withdrawal erase and the retention
 * sweep keep running when `R1_ENABLED` is off. `createR1Runtime` hosts the same lane, but it returns
 * null with the env kill switch off, and a kill switch an operator flips in an R1 incident must not
 * strand a consent withdrawal (an erase job nobody claims) or the 90-day retention promise.
 *
 * The caller (`index.ts`) builds this ONLY when `createR1Runtime` returned null; the two never run in
 * one process, so they may share the `r1` metric prefix and the `r1-storage` / `r1-sweep` loop names.
 *
 * WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING: with no `R1_RECORDING_S3_*` configured
 * (`disabled`, or `invalid`), it returns null; no runner, no scheduler, no timer, no database poll.
 * Only a machine that holds R2 credentials can have recordings to finish, erase or sweep.
 */
export function createR1StorageRuntime(options: R1StorageRuntimeOptions = {}): R1StorageRuntimeHandle | null {
  const recordingConfig = options.recordingConfig ?? ((): R1RecordingConfig => getR1RecordingConfig());
  // THE GATE. Nothing below this line runs unless the R2 recording config is `enabled`.
  if (!recordingConfig().enabled) return null;

  const logger = createLogger('r1-runtime');
  const client = options.client ?? (supabase as unknown as SupabaseClient);
  const queue = options.queue ?? new Queue(new PgAdapter(client), { defaultMaxAttempts: 5 });
  const owner = options.owner ?? `r1-${process.pid}-${randomUUID().slice(0, 8)}`;
  const clock = options.now ?? ((): Date => new Date());
  const storageJobEvents: Record<string, number> = {};

  const lane = createStorageLane({
    client,
    queue,
    owner,
    clock,
    logger,
    recordingConfig,
    recordingStore: options.recordingStore ?? getR1RecordingStore,
    events: storageJobEvents,
    meetConfig: options.meetConfig ?? ((): R1MeetConfig => getR1MeetConfig()),
  });
  // M034 S06: with R1 off there is never a Meet lane, only the drain backstop of a deliberately
  // disabled Meet flag (a bot left behind must still be removed). No Recall key: it does nothing.
  const meetSweepTick = createR1MeetSweepTick({
    lane: null,
    meetConfig: options.meetConfig ?? ((): R1MeetConfig => getR1MeetConfig()),
    drainConfig: options.meetDrainConfig ?? ((): R1MeetDrainConfig => getR1MeetDrainConfig()),
    client,
    now: () => clock().getTime(),
    ...(options.meetRecall === undefined ? {} : { recall: options.meetRecall }),
  });
  const loopIntervalsMs = {
    'r1-storage': R1_RUNTIME_BOUNDS.storagePollMs,
    'r1-sweep': R1_RUNTIME_BOUNDS.sweepPollMs,
  } as const;
  // M045 S4 (R1_PROBE): r1-storage under the probe as in the full runtime; r1-sweep never gated.
  const probeGate = probeGateFor('r1', {
    loops: R1_PROBE_LOOPS,
    queueNames: [...R1_STORAGE_QUEUES],
    busyOf: (name) => name === 'r1-storage' && lane.runner.inFlight() > 0,
    workOf: r1ProbeWork({ assessmentQueues: [], storageQueues: [...R1_STORAGE_QUEUES] }),
  });
  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'r1',
    loops: probeGate.wrapAll([
      { name: 'r1-storage', intervalMs: loopIntervalsMs['r1-storage'], tick: queueRunnerTick(lane.runner) },
      {
        name: 'r1-sweep',
        intervalMs: loopIntervalsMs['r1-sweep'],
        tick: async () => {
          const swept = await lane.sweepEnqueueTick();
          const meet = await meetSweepTick();
          return swept || meet;
        },
      },
    ]),
  });
  probeGate.bind(scheduler); // M045 S4 (a no-op with R1_PROBE off)
  logger.info('unknown_event', { error_category: 'r1_storage_runtime_standalone' });

  return {
    scheduler,
    probeGate: probeGate.enabled ? probeGate : null, // M045 S4
    storageRunner: lane.runner,
    queue,
    queues: R1_STORAGE_RUNTIME_QUEUES,
    loopIntervalsMs,
    snapshot: () => ({ storageJobEvents: { ...storageJobEvents } }),
    async tickAll(): Promise<void> {
      await lane.sweepEnqueueTick();
      await meetSweepTick();
      await lane.runner.tick();
    },
    async stop(): Promise<void> {
      probeGate.stop(); // M045 S4: no probe wake once stop begins (a no-op when off)
      await scheduler.stop();
      await lane.runner.stop();
    },
  };
}
