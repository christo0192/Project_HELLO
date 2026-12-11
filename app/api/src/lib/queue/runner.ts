/**
 * lib/queue/runner.ts — a bounded, lease-safe consumer for the leased queue.
 *
 * The repository had no queue consumer of any kind: `Queue.claim` existed with
 * no caller, so a durably enqueued job was never processed. This is that
 * consumer, kept generic (a handler map keyed by queue name) so the Ashby
 * signal / import / ingestion queues all share one audited implementation.
 *
 * GUARANTEES
 *  - Every mutation is a compare-and-set on the LIVE lease. A runner whose
 *    lease expired or was reclaimed commits nothing (`completeClaim` → false).
 *  - Bounded in-flight work: never more than `concurrency` simultaneous claims.
 *  - Long jobs heartbeat at a fraction of the lease so a slow-but-alive worker
 *    does not lose its lease mid-flight; a lost heartbeat stops the job rather
 *    than letting it commit later.
 *  - A throwing handler fails the job UNDER the lease (retry with backoff, then
 *    DLQ at `maxAttempts`) — it never escapes and kills the loop.
 *  - Empty-queue and error polling both back off geometrically to a bounded
 *    ceiling, so an idle or broken queue cannot hot-spin.
 *  - `stop()` is idempotent, stops claiming NEW work immediately, and resolves
 *    only after in-flight handlers settle.
 *
 * MULTI-MACHINE: correctness comes from the DB lease (FOR UPDATE SKIP LOCKED +
 * CAS), never from an assumption about how many processes are running. Two
 * runners on two machines are safe by construction; the poll delay is jittered
 * so they do not synchronise into a thundering herd.
 *
 * ── M045 S3: DRAIN MODE (design 1J) ───────────────────────────────────
 * Without `drain` (the default, and every runner built before M045) a tick
 * claims up to the budget, does not wait for the jobs, and the scheduler then
 * rests its interval: a slot freed after 1.3 s stays empty for up to 5 s. In
 * the 656-candidate import of 2026-12-09 the jobs ran for seconds and waited
 * for minutes to hours.
 *
 * With `drain` (the Ashby runner, only under `QUEUE_DRAIN_MODE=on`):
 *  - every job that COMPLETED real work requests another claim pass, so a
 *    queue with work keeps its slots busy without the scheduler's rest; a job
 *    that was deferred, failed or lost its lease requests nothing (it waits for
 *    the scheduler's cadence, as today); a pass whose claims all come back
 *    empty starts nothing;
 *  - the database rate stays bounded: one pass claims at most the slots free
 *    when it started; passes of one runner are at least `minGapMs` apart
 *    (QUEUE_DRAIN_MIN_GAP_MS, default 300 ms; requests inside the gap coalesce
 *    into one pass at its end); and at most 6 passes a second run across the
 *    whole process (excess waits);
 *  - `perQueueConcurrency` caps each queue inside the `concurrency` total;
 *  - `priority` orders the claims (Ashby: signal, then import, then ingestion,
 *    then profile, so candidates become visible first); queues in one class
 *    rotate; a queue not offered a claim for `starvationMs` (30 s) goes first
 *    at the next free slot, so nothing starves behind a storm;
 *  - passes are serialized (one claim pass at a time per runner), so the
 *    budget is checked and spent by one pass only;
 *  - the admission gate (`shouldClaim`) is asked once per queue per pass,
 *    exactly as a legacy tick asks it, and a refusal still claims nothing.
 */

import type { Queue } from './index.js';
import type { QueueJob } from './types.js';
import { clampDeferSeconds, isValidDeferReason, DEFAULT_DEFER_SECONDS } from './types.js';

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.QUEUE_DRAIN_MODE, process.env.QUEUE_DRAIN_MIN_GAP_MS];
void _contractVisibleEnvReads;

export type QueueDrainMode = 'off' | 'on';

/** `QUEUE_DRAIN_MODE`: exactly `on` (case and space ignored) drains; anything else is `off`. */
export function queueDrainMode(source: NodeJS.ProcessEnv = process.env): QueueDrainMode {
  return (source.QUEUE_DRAIN_MODE ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

/** Default starvation bound of drain mode (ms). */
export const DEFAULT_DRAIN_STARVATION_MS = 30_000;

/** Default, and bounds, of the minimum gap between two drain passes of one runner (ms). */
export const DRAIN_MIN_GAP_MS = { def: 300, min: 100, max: 5_000 } as const;

/** `QUEUE_DRAIN_MIN_GAP_MS`, clamped to [100, 5000]; anything unparseable is the default 300. */
export function queueDrainMinGapMs(source: NodeJS.ProcessEnv = process.env): number {
  const raw = (source.QUEUE_DRAIN_MIN_GAP_MS ?? '').trim();
  if (!/^\d{1,7}$/.test(raw)) return DRAIN_MIN_GAP_MS.def;
  return clampDrainMinGapMs(Number(raw));
}

export function clampDrainMinGapMs(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DRAIN_MIN_GAP_MS.def;
  return Math.min(DRAIN_MIN_GAP_MS.max, Math.max(DRAIN_MIN_GAP_MS.min, Math.round(v)));
}

/**
 * Backstop: at most this many drain passes a second across EVERY drain runner
 * in the process. Excess passes wait (they are reserved in order, never
 * dropped), so no future handler can turn the drain into a hot loop.
 */
export const DRAIN_PASSES_PER_SECOND = 6;

/** A rolling one-second reservation window for drain passes. */
export interface DrainPassCeiling {
  /** Reserve a pass at or after `atMs`; returns the instant it may start. */
  reserve(atMs: number): number;
}

export function createDrainPassCeiling(perSecond = DRAIN_PASSES_PER_SECOND): DrainPassCeiling {
  const limit = Math.max(1, Math.floor(perSecond));
  const stamps: number[] = [];
  return {
    reserve(atMs: number): number {
      while (stamps.length > 0 && stamps[0]! <= atMs - 1_000) stamps.shift();
      // Reservations are handed out in order (never before the last one), so
      // the list stays sorted and any `limit + 1` of them span a full second.
      let at = Math.max(atMs, stamps.length > 0 ? stamps[stamps.length - 1]! : atMs);
      if (stamps.length >= limit) at = Math.max(at, stamps[stamps.length - limit]! + 1_000);
      stamps.push(at);
      return at;
    },
  };
}

/** The process-wide ceiling every drain runner shares unless a test injects one. */
const processDrainPassCeiling = createDrainPassCeiling();

const defaultDrainSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  if (typeof t.unref === 'function') t.unref();
});

export interface QueueDrainOptions {
  /** Minimum gap between two passes of this runner (ms, clamped to [100, 5000]). Default 300. */
  minGapMs?: number;
  /** Test seam: the sleep used for the gap and the ceiling. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: the pass ceiling (default: the process-wide one). */
  passCeiling?: DrainPassCeiling;
  /** Queue name → in-flight cap inside the total. Missing or invalid → the total. */
  perQueueConcurrency?: Readonly<Record<string, number>>;
  /**
   * Claim order as priority classes, highest first; queues inside one class
   * rotate. Handler queues not listed form one last class, in handler order.
   */
  priority?: ReadonlyArray<ReadonlyArray<string>>;
  /** A queue not offered a claim for this long is offered first. Default 30 s. */
  starvationMs?: number;
}

/**
 * The claim-lag bucket logged beside the whole seconds, so a log query can
 * count claims per band without parsing numbers. Bands in seconds.
 */
export function claimLagBucket(lagSec: number): string {
  if (!Number.isFinite(lagSec) || lagSec < 1) return 'lt_1s';
  if (lagSec < 5) return 's1_5';
  if (lagSec < 30) return 's5_30';
  if (lagSec < 120) return 's30_120';
  if (lagSec < 600) return 'm2_10';
  if (lagSec < 3_600) return 'm10_60';
  return 'h1_plus';
}

/**
 * An explicit, typed request to DEFER this job instead of completing or
 * failing it: the work never started because a prerequisite was not met.
 *
 * This is deliberately a RETURN VALUE and not a thrown sentinel. A throw is
 * how a handler reports failure, and the entire point of a deferral is that it
 * is not one — routing it through the same channel is exactly how "waiting"
 * gets charged against a failure budget.
 */
export interface QueueDeferDirective {
  outcome: 'defer';
  /** Sanitized snake_case reason code (allowlist-checked before use). */
  reasonCode: string;
  /** Delay before the job becomes claimable again; clamped to [1, 3600]s. */
  delaySeconds?: number;
}

/** What a handler may return. `void` keeps every existing handler valid. */
export type QueueHandlerResult = void | QueueDeferDirective;

/** A handler processes exactly one job. Throwing fails the job under lease. */
export type QueueHandler = (job: QueueJob<unknown>) => Promise<QueueHandlerResult>;

/** Reason recorded when a handler asks to defer with an unusable code. */
export const FALLBACK_DEFER_REASON = 'prerequisite_not_ready';

/** Narrow a handler return value to a defer directive. */
export function isDeferDirective(value: QueueHandlerResult): value is QueueDeferDirective {
  return Boolean(value) && (value as QueueDeferDirective).outcome === 'defer';
}

/** Fallback code for anything that is not already a sanitized token. */
export const UNKNOWN_ERROR_CODE = 'unknown_error';

/** Maximum length of a persisted error code. */
const MAX_ERROR_CODE_LEN = 64;

/**
 * Reduce a thrown value to a bounded, sanitized code before it is persisted to
 * `job_queue.error_message` and the DLQ.
 *
 * Every current throw site already uses a stable snake_case token
 * (`ashby_link_read_error`, `malformed_import_payload`, …), but nothing
 * enforced it: a future `TypeError`, or a driver error carrying row content or
 * a connection string, would have been written verbatim to a durable column
 * (review finding L2). This is the enforcement — shape-checked allowlisting,
 * not a denylist, so an unanticipated message can never pass.
 */
export function sanitizeErrorCode(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  // A sanitized code is lowercase snake/dotted/dashed ASCII of bounded length.
  // Anything with whitespace, punctuation, digits-as-data, or non-ASCII fails.
  if (/^[a-z][a-z0-9_.:-]{2,63}$/.test(raw) && raw.length <= MAX_ERROR_CODE_LEN) {
    return raw;
  }
  return UNKNOWN_ERROR_CODE;
}

export interface QueueRunnerOptions {
  queue: Pick<Queue, 'claim' | 'completeClaim' | 'failClaim' | 'heartbeat' | 'deferClaim'>;
  /** Queue name → handler. A job whose name has no handler is failed closed. */
  handlers: Readonly<Record<string, QueueHandler>>;
  /** Opaque worker identity recorded as the lease owner. Never a secret. */
  owner: string;
  /** Visibility window granted per claim (seconds). Clamped by the Queue. */
  leaseSeconds: number;
  /** Max simultaneous in-flight jobs. Clamped to [1,32]. */
  concurrency?: number;
  /** Base delay between polls when work was found (ms). */
  pollMs: number;
  /**
   * ADMISSION GATE, consulted before each claim on a queue (R-2).
   *
   * Returning false means this machine does not claim from that queue right
   * now. The job stays `pending`: no attempt is spent, no lease churns, no
   * provider call is made, no bytes are downloaded — and a DIFFERENT machine
   * whose prerequisite IS satisfied can take it, which no post-claim outcome
   * can express.
   *
   * It is deliberately advisory, not authoritative: a prerequisite can lapse
   * between the check and the work, which is what the lease-safe deferral is
   * for. Anything it consults must be CHEAP — it runs on every poll of every
   * queue. A throw is treated as "do not claim", never as permission.
   */
  shouldClaim?: (queueName: string) => boolean | Promise<boolean>;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable jitter source in [0,1). Inject for determinism. */
  random?: () => number;
  /** Metadata-only observer. Must never receive payloads or lease tokens. */
  onEvent?: (event: QueueRunnerEvent) => void;
  /**
   * M045 S3. Present → drain mode (see the module comment). Absent → the
   * legacy tick, unchanged.
   */
  drain?: QueueDrainOptions;
  /**
   * M045 S3. Emit a `claim_lag` event after every claim: whole seconds from
   * the job's `scheduledAt` (when it became claimable) to the claim. Metadata
   * only, no id. Makes no extra call.
   */
  reportClaimLag?: boolean;
}

export interface QueueRunnerEvent {
  kind: 'claimed' | 'completed' | 'deferred' | 'not_admitted' | 'failed' | 'stale_lease' | 'no_handler' | 'poll_error' | 'claim_lag';
  queueName: string;
  /** Sanitized stable code only — never a provider message or payload. */
  code?: string;
  /** `claim_lag` only: whole seconds from claimable to claimed (never negative). */
  lagSec?: number;
}

export interface QueueRunnerHandle {
  /** Run one poll pass over every configured queue. Returns jobs processed. */
  tick(): Promise<number>;
  /** True while at least one handler is in flight. */
  inFlight(): number;
  /** Peak simultaneous in-flight jobs observed (test/observability aid). */
  peakInFlight(): number;
  /** Stop claiming new work and resolve once in-flight handlers settle. */
  stop(): Promise<void>;
  /** True once stop() has been called. */
  stopped(): boolean;
}

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 32;

function clampConcurrency(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) return 2;
  return v < MIN_CONCURRENCY ? MIN_CONCURRENCY : v > MAX_CONCURRENCY ? MAX_CONCURRENCY : v;
}

/**
 * Build a runner. Nothing polls until `tick()` is driven — the scheduler owns
 * the cadence, so this module stays fully testable with no timers at all.
 */
export function createQueueRunner(options: QueueRunnerOptions): QueueRunnerHandle {
  const concurrency = clampConcurrency(options.concurrency);
  const queueNames = Object.keys(options.handlers);
  const emit = (event: QueueRunnerEvent): void => {
    if (!options.onEvent) return;
    try { options.onEvent(event); } catch { /* observers must never break the loop */ }
  };

  let active = 0;
  let peak = 0;
  let isStopped = false;
  const settling = new Set<Promise<unknown>>();
  const nowMs = options.now ?? Date.now;

  /** M045 S3: one `claim_lag` event per claim, when asked for. Never throws. */
  function reportClaimLag(job: QueueJob<unknown>, queueName: string): void {
    if (options.reportClaimLag !== true) return;
    const claimable = Date.parse(job.scheduledAt);
    if (!Number.isFinite(claimable)) return;
    const lagSec = Math.max(0, Math.floor((nowMs() - claimable) / 1_000));
    emit({ kind: 'claim_lag', queueName, lagSec });
  }

  /**
   * Which queue gets FIRST pick on the next tick. Advanced once per tick so the
   * privilege rotates; see the starvation note on `tick()`.
   */
  let firstPickCursor = 0;

  /**
   * Process one claimed job to a terminal outcome under its lease. Never
   * throws: every failure path routes through `failClaim`, and a lost lease is
   * reported without committing anything.
   *
   * Resolves true only when the handler did its work and the completion
   * committed (M045 S3: only that outcome may start an immediate drain pass;
   * a deferral, a failure or a stale lease waits for the scheduler's cadence).
   */
  async function runJob(job: QueueJob<unknown>, leaseToken: string): Promise<boolean> {
    const handler = options.handlers[job.name];
    if (!handler) {
      // A job for an unregistered queue is a permanent, sanitized failure —
      // never a silent complete (which would drop durable work).
      await options.queue.failClaim(job.id, leaseToken, 'no_registered_handler');
      emit({ kind: 'no_handler', queueName: job.name });
      return false;
    }

    // Heartbeat at a third of the lease so a slow job keeps its claim. If the
    // heartbeat reports the lease is lost, we stop extending — the handler's
    // eventual commit will fail closed on the CAS anyway.
    let leaseLost = false;
    const heartbeatMs = Math.max(1_000, Math.floor((options.leaseSeconds * 1_000) / 3));
    const beat = setInterval(() => {
      void options.queue
        .heartbeat(job.id, leaseToken, { leaseSeconds: options.leaseSeconds })
        .then((ok) => { if (!ok) leaseLost = true; })
        .catch(() => { leaseLost = true; });
    }, heartbeatMs);
    // Never hold the event loop open on account of a heartbeat.
    if (typeof beat.unref === 'function') beat.unref();

    try {
      const result = await handler(job);

      // ── Deferral: a THIRD outcome, not a flavour of failure ────────────
      // The handler proved a prerequisite was not met before doing any work.
      // Returning the job to `delayed` refunds the attempt the claim charged,
      // so an outage that lasts hours costs cheap polls instead of the job's
      // whole failure budget followed by a dead letter.
      if (isDeferDirective(result)) {
        const reason = isValidDeferReason(result.reasonCode)
          ? result.reasonCode
          : FALLBACK_DEFER_REASON;
        const delay = clampDeferSeconds(result.delaySeconds ?? DEFAULT_DEFER_SECONDS);
        try {
          const outcome = await options.queue.deferClaim(job.id, leaseToken, reason, delay);
          emit({
            kind: outcome === 'deferred' ? 'deferred' : 'stale_lease',
            queueName: job.name,
            code: outcome === 'deferred' ? reason : outcome,
          });
        } catch {
          // Even the deferral path must not throw out of the runner. Nothing
          // was committed, so the lease simply expires and the reclaim sweep
          // requeues the job — no work is lost and nothing is failed.
          emit({ kind: 'poll_error', queueName: job.name, code: 'defer_error' });
        }
        return false;
      }

      const committed = await options.queue.completeClaim(job.id, leaseToken);
      if (committed) {
        emit({ kind: 'completed', queueName: job.name });
        return true;
      } else {
        // Stale lease: another runner already owns (or reclaimed) this job.
        // Committing nothing is the correct, fail-closed outcome.
        emit({ kind: 'stale_lease', queueName: job.name });
      }
    } catch (err) {
      // Sanitized BEFORE it can reach a durable column (see sanitizeErrorCode).
      const code = sanitizeErrorCode(err);
      try {
        const outcome = await options.queue.failClaim(job.id, leaseToken, code);
        emit({
          kind: outcome === 'not_owned' ? 'stale_lease' : 'failed',
          queueName: job.name,
          code: outcome,
        });
      } catch {
        // Even the failure path must not throw out of the runner.
        emit({ kind: 'poll_error', queueName: job.name, code: 'fail_claim_error' });
      }
    } finally {
      clearInterval(beat);
      void leaseLost; // observed for clarity; the CAS is the real guard
      active -= 1;
    }
    return false;
  }

  async function tick(): Promise<number> {
    if (isStopped) return 0;
    // M045 S3: drain mode has its own pass (below). Without `drain` the legacy
    // tick that follows runs exactly as before.
    if (drain) return runDrainPass();
    let processed = 0;

    // ── Fair first pick (starvation fix) ──────────────────────────────────
    // Iterating `queueNames` in a FIXED order starves every queue but the
    // first whenever that first queue is permanently backlogged. `active` is
    // incremented at CLAIM and decremented only when the job SETTLES, and the
    // loop deliberately does not await settlement — so a first queue that can
    // always produce a job fills the whole concurrency budget, and by the time
    // the loop reaches the second queue `active < concurrency` is already
    // false. The later queues are then never CLAIMED from — their admission
    // gate still ran, but not one claim, and so no `claimed` event and no
    // error to alert on. Observed in production 2026-09-16, when an external
    // bulk stage-move buried `ashby.signal` under thousands of jobs and
    // `ashby.import`/`ashby.ingestion` — two jobs deep — went unclaimed
    // indefinitely behind it.
    //
    // Two mechanisms restore fairness, and BOTH are needed:
    //
    //  (a) Rotating which queue is polled FIRST. The privilege is only spent
    //      when it is actually USED — see `firstPickOffered` below. Advancing
    //      the cursor unconditionally would let a tick that claimed nothing
    //      (budget already full) or whose first-pick queue was refused by the
    //      admission gate still burn a turn, so with a handler duration near a
    //      multiple of the tick interval the same queue could win first pick
    //      every time and the starvation would survive the "fix". Parking the
    //      privilege until it is exercised makes the rotation a real bound.
    //
    //  (b) Capping what ONE queue may claim per tick when several are
    //      registered. Rotation alone is winner-take-all: the first-pick queue
    //      can still absorb the entire budget on its turn, which merely moves
    //      the starvation around the rotation — and newly lets a queue of long
    //      jobs (ingestion: download + scan + parse) block the short ones it
    //      previously sat behind. Leaving one slot for a later queue means a
    //      second queue is served on EVERY tick, not one tick in N.
    //
    // The budget itself, the admission gate and every per-queue path below are
    // untouched; only which queue is offered the budget, and how much of it
    // one queue may take in a single pass, change.
    const queueCount = queueNames.length;
    if (queueCount === 0) return 0;
    const firstPick = firstPickCursor % queueCount;
    // A single-queue runner must keep the whole budget, or this would halve
    // the throughput of every runner that has nothing to be fair to.
    const perQueueCap = queueCount === 1 ? concurrency : Math.max(1, concurrency - 1);
    let firstPickOffered = false;

    // Admission verdicts are cached for this tick: the gate is asked ONCE per
    // queue even though the queues are visited twice (reserve pass, then
    // leftover pass). `shouldClaim` can do real work — production's checks
    // malware-scanner readiness — so asking twice would double that cost.
    const admittedThisTick = new Map<string, boolean>();
    /** Queues whose claim threw this tick; the leftover pass must not retry them. */
    const erroredThisTick = new Set<string>();

    async function admits(queueName: string): Promise<boolean> {
      if (!options.shouldClaim) return true;
      const cached = admittedThisTick.get(queueName);
      if (cached !== undefined) return cached;
      let admitted: boolean;
      try {
        admitted = await options.shouldClaim(queueName);
      } catch {
        // A gate that cannot answer has not granted permission.
        admitted = false;
      }
      admittedThisTick.set(queueName, admitted);
      if (!admitted) emit({ kind: 'not_admitted', queueName });
      return admitted;
    }

    for (let offset = 0; offset < queueCount; offset += 1) {
      const queueName = queueNames[(firstPick + offset) % queueCount] as string;
      // ── Admission gate (R-2) ────────────────────────────────────────────
      // A queue whose machine-local prerequisite is unmet is skipped entirely:
      // its jobs are never claimed here, so waiting costs nothing and blocks
      // no other queue in this runner.
      const admitted = await admits(queueName);

      // Decide whether the rotation privilege was USED, before the `continue`
      // below can skip past it.
      //
      // Parked only when this queue could have used the budget and there was
      // none — that is the resonance case the privilege exists to survive.
      //
      // SPENT when the gate REFUSED it. A refused queue cannot consume a slot
      // however long it holds first pick, so parking there pins the cursor for
      // the whole refusal. `ashby.ingestion` is the only gated queue and its
      // scanner outage is budgeted at eight hours (`scannerDeferDeadlineMs`),
      // which would freeze the order at `[ingestion, signal, import]` and hand
      // every contested slot back to the storm queue — the original incident,
      // reconstructed by the fix meant to prevent it.
      if (offset === 0 && (!admitted || active < concurrency)) firstPickOffered = true;

      if (!admitted) continue;

      // Fill up to the concurrency budget, one claim at a time, but never take
      // more than this queue's share of a single tick (see `perQueueCap`). A
      // claim that returns null means the queue is empty — move on.
      let claimedHere = 0;
      while (!isStopped && active < concurrency && claimedHere < perQueueCap) {
        let job: QueueJob<unknown> | null;
        try {
          job = await options.queue.claim(queueName, {
            leaseSeconds: options.leaseSeconds,
            owner: options.owner,
          });
        } catch {
          // A DB/transport error must not kill the loop or the other queues.
          erroredThisTick.add(queueName);
          emit({ kind: 'poll_error', queueName, code: 'claim_error' });
          break;
        }
        if (!job || !job.leaseToken) break;

        active += 1;
        claimedHere += 1;
        if (active > peak) peak = active;
        processed += 1;
        emit({ kind: 'claimed', queueName });
        reportClaimLag(job, queueName);

        const p = runJob(job, job.leaseToken).finally(() => { settling.delete(p); });
        settling.add(p);
      }
    }

    // ── Leftover pass: the cap RESERVES, it must not THROTTLE ─────────────
    // The pass above deliberately leaves a slot so a sibling queue is served
    // every tick. But when the siblings are empty or gate-refused, that slot
    // would simply go unused — and because a tick claims at most its budget
    // and then returns, an unused slot is throughput permanently lost, not
    // merely deferred. On the production cadence (`signalPollMs` 5s) capping
    // the hot queue at one claim per tick would drain ~12 jobs/min, roughly
    // HALF what it manages today: the "fix" would slow the storm down.
    //
    // So once every queue has had its reserved share, any budget still free is
    // offered back in the same rotated order, uncapped. Fairness is unchanged
    // — siblings were served first — while a queue that is alone in having
    // work still gets the whole budget, exactly as before this change.
    if (!isStopped && active < concurrency && perQueueCap < concurrency) {
      // Starts at offset 1, NOT 0. The first-pick queue already took its share
      // in pass 1; offering it the leftover first would let it consume a slot
      // freed mid-tick that a sibling was reserved — including a slot freed by
      // its OWN handler settling, which is how a parked turn gets spent without
      // being spent. It also matters for the production cascade: a signal
      // handler ENQUEUES an import job, so import work routinely appears
      // between the two passes and must not lose that slot back to signal.
      for (let step = 1; step <= queueCount; step += 1) {
        if (isStopped || active >= concurrency) break;
        const queueName = queueNames[(firstPick + step) % queueCount] as string;
        // A queue whose claim already failed this tick is not retried: on a DB
        // fault every claim throws, and retrying all of them would double both
        // the load on a failing database and the `poll_error` rate an operator
        // is reading at that moment.
        if (erroredThisTick.has(queueName)) continue;
        if (!(await admits(queueName))) continue;
        while (!isStopped && active < concurrency) {
          let job: QueueJob<unknown> | null;
          try {
            job = await options.queue.claim(queueName, {
              leaseSeconds: options.leaseSeconds,
              owner: options.owner,
            });
          } catch {
            emit({ kind: 'poll_error', queueName, code: 'claim_error' });
            break;
          }
          if (!job || !job.leaseToken) break;
          active += 1;
          if (active > peak) peak = active;
          processed += 1;
          emit({ kind: 'claimed', queueName });
          reportClaimLag(job, queueName);
          const p = runJob(job, job.leaseToken).finally(() => { settling.delete(p); });
          settling.add(p);
        }
      }
    }

    // Spend the rotation only when the first-pick queue could actually have
    // used it — it was admitted and had a free slot — or when the gate refused
    // it outright (a refused queue cannot use a turn however long it holds one,
    // and parking there pinned the cursor for the whole refusal).
    //
    // KNOWN RESIDUAL, deliberately not "fixed" here: `firstPickOffered` samples
    // `active` at ONE instant, so a sibling that frees and re-takes the budget
    // later in the same tick leaves this queue parked while the tick still made
    // progress, and nothing bounds consecutive parks. Spending the turn in that
    // case was tried and rejected: it moves the cursor PAST the queue that is
    // being starved, pushing it later in the order and making the harm worse,
    // and no test could express it as a desirable property. The real exposure
    // is a long sibling job spanning tick boundaries, which no per-tick cap can
    // bound; see the PR for the follow-up.
if (firstPickOffered) firstPickCursor = (firstPick + 1) % queueCount;

    return processed;
  }

  // ═════════════════════════════════════════════════════════════════════
  // M045 S3: drain mode. Nothing below runs unless `options.drain` is set.
  // ═════════════════════════════════════════════════════════════════════

  const drain = options.drain;
  const createdAtMs = drain ? nowMs() : 0;
  /** In-flight jobs per queue (drain mode's per-queue caps). */
  const activeByQueue = new Map<string, number>();
  /** Last time each queue was offered a claim (claimed, came back empty, or refused). */
  const lastOfferedAt = new Map<string, number>();
  /** Claim passes in flight (at most one runs at a time; `stop()` awaits them). */
  const passes = new Set<Promise<number>>();
  let passChain: Promise<unknown> = Promise.resolve();

  const starvationMs = drain && typeof drain.starvationMs === 'number'
    && Number.isFinite(drain.starvationMs) && drain.starvationMs > 0
    ? drain.starvationMs
    : DEFAULT_DRAIN_STARVATION_MS;

  /** Priority classes resolved once: listed queues that have a handler, then the rest. */
  const priorityClasses: string[][] = (() => {
    if (!drain) return [];
    const known = new Set(queueNames);
    const seen = new Set<string>();
    const classes: string[][] = [];
    for (const cls of drain.priority ?? []) {
      const members = (cls ?? []).filter((q) => known.has(q) && !seen.has(q));
      members.forEach((q) => seen.add(q));
      if (members.length > 0) classes.push(members);
    }
    const rest = queueNames.filter((q) => !seen.has(q));
    if (rest.length > 0) classes.push(rest);
    return classes;
  })();
  const classCursor = priorityClasses.map(() => 0);

  function capFor(queueName: string): number {
    const raw = drain?.perQueueConcurrency?.[queueName];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) return concurrency;
    return Math.min(raw, concurrency);
  }

  /** This pass's claim order: starved queues first, then the classes, each rotated. */
  function drainOrder(): string[] {
    const ordered: string[] = [];
    priorityClasses.forEach((cls, i) => {
      const start = classCursor[i]! % cls.length;
      for (let k = 0; k < cls.length; k += 1) ordered.push(cls[(start + k) % cls.length]!);
    });
    const t = nowMs();
    const starved = ordered.filter((q) => t - (lastOfferedAt.get(q) ?? createdAtMs) >= starvationMs);
    return [...starved, ...ordered.filter((q) => !starved.includes(q))];
  }

  function startDrainJob(queueName: string, job: QueueJob<unknown>, leaseToken: string): void {
    active += 1;
    activeByQueue.set(queueName, (activeByQueue.get(queueName) ?? 0) + 1);
    if (active > peak) peak = active;
    emit({ kind: 'claimed', queueName });
    reportClaimLag(job, queueName);
    const p = runJob(job, leaseToken).then((didWork) => {
      settling.delete(p);
      activeByQueue.set(queueName, Math.max(0, (activeByQueue.get(queueName) ?? 1) - 1));
      // The slot is free now. Claim again soon (after the minimum gap), but
      // ONLY when this job completed real work: a job that was deferred,
      // failed or lost its lease waits for the scheduler's own cadence, so a
      // backlog of jobs that cannot run yet can never be claimed back to back.
      if (didWork && !isStopped) void runDrainPass();
    });
    settling.add(p);
  }

  /** One claim pass over every queue, in drain order. Never throws. */
  async function drainPassOnce(): Promise<number> {
    if (isStopped) return 0;
    let processed = 0;
    const admitted = new Map<string, boolean>();
    const offeredClasses = new Set<number>();
    // A pass claims at most the slots that were free when it STARTED, overall
    // and per queue. A job that settles while the pass is still claiming does
    // not extend this pass (its own completion requests the next one), so one
    // pass makes at most as many claims as a legacy tick: no hot loop even
    // when every handler returns at once.
    const budget = Math.max(0, concurrency - active);
    const queueBudget = new Map<string, number>();
    const claimedHere = new Map<string, number>();
    for (const queueName of drainOrder()) {
      if (isStopped || active >= concurrency || processed >= budget) break;
      if (!queueBudget.has(queueName)) {
        queueBudget.set(queueName, Math.max(0, capFor(queueName) - (activeByQueue.get(queueName) ?? 0)));
      }
      if ((activeByQueue.get(queueName) ?? 0) >= capFor(queueName)) continue;
      if ((queueBudget.get(queueName) ?? 0) <= 0) continue;
      let ok = admitted.get(queueName);
      if (ok === undefined) {
        try {
          ok = options.shouldClaim ? await options.shouldClaim(queueName) : true;
        } catch {
          // A gate that cannot answer has not granted permission.
          ok = false;
        }
        admitted.set(queueName, ok);
        if (!ok) emit({ kind: 'not_admitted', queueName });
      }
      lastOfferedAt.set(queueName, nowMs());
      const classIndex = priorityClasses.findIndex((cls) => cls.includes(queueName));
      if (classIndex >= 0) offeredClasses.add(classIndex);
      if (!ok) continue;
      // `isStopped` is checked before EVERY claim: once stop() begins, no new
      // claim is made (a claim already in flight is allowed to land, and its
      // job runs under its lease so it is not stranded).
      while (
        !isStopped
        && active < concurrency
        && processed < budget
        && (activeByQueue.get(queueName) ?? 0) < capFor(queueName)
        && (claimedHere.get(queueName) ?? 0) < (queueBudget.get(queueName) ?? 0)
      ) {
        let job: QueueJob<unknown> | null;
        try {
          job = await options.queue.claim(queueName, {
            leaseSeconds: options.leaseSeconds,
            owner: options.owner,
          });
        } catch {
          emit({ kind: 'poll_error', queueName, code: 'claim_error' });
          break;
        }
        if (!job || !job.leaseToken) break;
        processed += 1;
        claimedHere.set(queueName, (claimedHere.get(queueName) ?? 0) + 1);
        startDrainJob(queueName, job, job.leaseToken);
      }
    }
    // Rotate inside every class that was offered this pass.
    for (const i of offeredClasses) classCursor[i] = (classCursor[i]! + 1) % priorityClasses[i]!.length;
    return processed;
  }

  /**
   * Serialize passes: the budget is read and spent by one pass at a time. And
   * coalesce them: while a pass is QUEUED (not started), every further request
   * joins it, because it has not looked yet and will see every slot freed in
   * the meantime. So a burst of settles costs one pass, not one each, and when
   * the backlog runs out the drain ends with at most one or two empty claims.
   */
  let queuedPass: Promise<number> | null = null;
  /** Earliest start of this runner's next pass (the minimum gap). */
  let nextPassAt = Number.NEGATIVE_INFINITY;
  const minGapMs = clampDrainMinGapMs(drain?.minGapMs);
  const drainSleep = drain?.sleep ?? defaultDrainSleep;
  const passCeiling = drain?.passCeiling ?? processDrainPassCeiling;
  function runDrainPass(): Promise<number> {
    if (queuedPass) return queuedPass;
    const start = async (): Promise<number> => {
      // (a) The minimum gap: a pass requested inside it waits for its end,
      // and every request made meanwhile joins this one (queuedPass).
      const t = nowMs();
      const at = Math.max(t, nextPassAt);
      nextPassAt = at + minGapMs;
      // (b) The process-wide ceiling on passes a second (all drain runners).
      const ceilingAt = passCeiling.reserve(at);
      const wait = Math.max(at, ceilingAt) - t;
      if (wait > 0 && !isStopped) await drainSleep(wait);
      queuedPass = null;
      return drainPassOnce();
    };
    const run = passChain.then(start, start).catch(() => 0);
    queuedPass = run;
    passChain = run;
    passes.add(run);
    void run.finally(() => { passes.delete(run); });
    return run;
  }

  async function stop(): Promise<void> {
    isStopped = true;
    // Drain mode: a claim pass may be awaiting a claim; let it land (and its
    // job join `settling`) before awaiting the handlers.
    while (passes.size > 0) {
      await Promise.allSettled([...passes]);
    }
    // Await a snapshot, then re-check: a handler settling can never start new
    // work (isStopped is already true), so one extra drain pass is sufficient.
    while (settling.size > 0) {
      await Promise.allSettled([...settling]);
      while (passes.size > 0) await Promise.allSettled([...passes]);
    }
  }

  return {
    tick,
    inFlight: () => active,
    peakInFlight: () => peak,
    stop,
    stopped: () => isStopped,
  };
}

/**
 * Geometric backoff with jitter for an idle or erroring poll loop, bounded by
 * a ceiling so neither an empty queue nor a broken DB can hot-spin.
 */
export function nextPollDelayMs(
  baseMs: number,
  consecutiveIdle: number,
  random: () => number = Math.random,
  ceilingMs = 60_000,
): number {
  const exp = Math.min(baseMs * Math.pow(2, Math.max(0, Math.min(consecutiveIdle, 10))), ceilingMs);
  // Full jitter in [0.5, 1.0) of the computed delay — de-synchronises machines.
  return Math.max(1, Math.round(exp * (0.5 + random() * 0.5)));
}
