/**
 * ashby/config.ts — integration enablement + webhook secret gating.
 *
 * The Ashby integration is DISABLED BY DEFAULT. It only becomes active when
 * BOTH an explicit `ASHBY_INTEGRATION_ENABLED=true` flag is set AND a usable
 * `ASHBY_WEBHOOK_SECRET` is provisioned. When inactive, the webhook route fails
 * closed (503, no verification, no receipt, no queue work) and no reconciliation
 * loop or outbound Ashby call is ever performed — the module makes no network
 * calls in the default configuration.
 *
 * SECURITY: the secret value is loaded from the validated env-name contract
 * only. It is NEVER logged, printed, returned, or embedded in errors — callers
 * receive `webhookSecretConfigured` (a boolean) for health/metadata and the raw
 * value solely to hand to the constant-time verifier. `describeAshbyConfig`
 * exposes only booleans, never the secret.
 */

// Keep the two Ashby env names visible to the env-contract checker, which
// scans for `process.env.<VAR>` literals. The functional reads go through the
// injectable `source` map below (defaulting to process.env).
const _contractVisibleEnvReads = [
  process.env.ASHBY_INTEGRATION_ENABLED,
  process.env.ASHBY_WEBHOOK_SECRET,
  process.env.ASHBY_API_KEY,
  process.env.ASHBY_RUNTIME_ENABLED,
  process.env.ASHBY_RESUME_HOSTS,
  process.env.ASHBY_SIGNAL_POLL_MS,
  process.env.ASHBY_OPERATION_POLL_MS,
  process.env.ASHBY_RECONCILE_INTERVAL_MS,
  process.env.ASHBY_RECLAIM_INTERVAL_MS,
  process.env.ASHBY_LEASE_SECONDS,
  process.env.ASHBY_SCANNER_DEFER_SECONDS,
  process.env.ASHBY_SCANNER_READINESS_TIMEOUT_MS,
  process.env.ASHBY_SCANNER_DEFER_DEADLINE_MS,
  // Reconciliation sweep tuning (0034). A backfill against a large corpus has
  // to be tunable WITHOUT a deploy: production measured ~119k applications
  // paging ~100/request regardless of the requested limit, which is 24 runs at
  // the default bounds.
  process.env.ASHBY_RECONCILE_SWEEP_INTERVAL_MS,
  process.env.ASHBY_RECONCILE_MAX_PAGES,
  process.env.ASHBY_RECONCILE_MAX_ITEMS,
  process.env.ASHBY_RECONCILE_PAGE_LIMIT,
  process.env.ASHBY_RECONCILE_DEADLINE_MS,
  process.env.ASHBY_RECONCILE_MAX_ENQUEUE,
  process.env.ASHBY_RECONCILE_ANCHOR_DISABLED,
  process.env.ASHBY_RECONCILE_SWEEP_MAX_ENQUEUE,
  process.env.ASHBY_RECONCILE_SWEEP_MAX_PAGES,
  process.env.ASHBY_RECONCILE_SWEEP_MAX_RESTARTS,
  process.env.ASHBY_RECONCILE_ANCHOR_MAX_AGE_MS,
  // M045 S1: the reconcile mode switch, the fence's per-row budget, and the
  // hard cap of a recovery generation, and the receipt-lookup kill switch.
  process.env.ASHBY_RECONCILE_MODE,
  process.env.ASHBY_RECONCILE_HISTORY_ROW_MS,
  process.env.ASHBY_RECONCILE_RECEIPT_LOOKUP,
  process.env.ASHBY_RECONCILE_RECOVERY_MAX_ENQUEUE,
  // Which sync token an incremental sweep installs (kill switch: first_seen).
  process.env.ASHBY_RECONCILE_TOKEN_RULE,
  // Phone-parsing intake kill switch (M017, ADR-0018).
  process.env.ASHBY_PHONE_PARSING_ENABLED,
  // Cold lane (New Lead) beside Hello Christy, 0208. Default on; `off` = today's intake only.
  process.env.ASHBY_ROUTING_LANES,
  // Ashby progress worker (M031 S3): the switch, the pass bounds and the cadences.
  process.env.ASHBY_PROGRESS_ENABLED,
  process.env.ASHBY_PROGRESS_INTERVAL_MS,
  process.env.ASHBY_PROGRESS_DRAIN_INTERVAL_MS,
  process.env.ASHBY_PROGRESS_BATCH_SIZE,
  process.env.ASHBY_PROGRESS_PASS_DEADLINE_MS,
  process.env.ASHBY_PROGRESS_MIN_CALL_INTERVAL_MS,
  process.env.ASHBY_PROGRESS_ACTIVE_RECENT_HOURS,
  process.env.ASHBY_PROGRESS_ACTIVE_HOURS,
  process.env.ASHBY_PROGRESS_TERMINAL_HOURS,
  process.env.ASHBY_PROGRESS_TERMINAL_OLD_HOURS,
  process.env.ASHBY_PROGRESS_HISTORY_MAX_AGE_HOURS,
  // TA feedback worker (0205): the switch, the pass bounds, the canary cap and the notes switches.
  process.env.ASHBY_TA_FEEDBACK_ENABLED,
  process.env.ASHBY_TA_FEEDBACK_INTERVAL_MS,
  process.env.ASHBY_TA_FEEDBACK_DRAIN_INTERVAL_MS,
  process.env.ASHBY_TA_FEEDBACK_BATCH_SIZE,
  process.env.ASHBY_TA_FEEDBACK_PASS_DEADLINE_MS,
  process.env.ASHBY_TA_FEEDBACK_MIN_CALL_INTERVAL_MS,
  process.env.ASHBY_TA_FEEDBACK_MAX_LINKS,
  process.env.ASHBY_TA_FEEDBACK_NOTES,
  process.env.ASHBY_TA_FEEDBACK_PRIVATE_NOTES,
  // M045 S3: burst drain knobs (read only under QUEUE_DRAIN_MODE=on).
  process.env.ASHBY_RUNNER_CONCURRENCY,
  process.env.ASHBY_QUEUE_CONCURRENCY_SIGNAL,
  process.env.ASHBY_QUEUE_CONCURRENCY_IMPORT,
  process.env.ASHBY_QUEUE_CONCURRENCY_INGESTION,
  process.env.ASHBY_QUEUE_CONCURRENCY_PROFILE,
  process.env.ASHBY_MAX_RPS,
];
void _contractVisibleEnvReads;

/** Minimum accepted webhook secret length (rejects trivially short secrets). */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

/** Minimum accepted API-key length (rejects trivially short/placeholder keys). */
export const MIN_API_KEY_LENGTH = 16;

/** Placeholder value used in `.env.example`; never treated as a real secret. */
const SECRET_PLACEHOLDER = 'replace_me';

export interface AshbyIntegrationConfig {
  /** Explicit master switch (`ASHBY_INTEGRATION_ENABLED=true`). Default false. */
  enabled: boolean;
  /** True iff a non-placeholder secret of sufficient length is provisioned. */
  webhookSecretConfigured: boolean;
  /** The raw webhook secret — for the verifier only; never log or return it. */
  webhookSecret: string;
}

/**
 * Load the Ashby integration config from an env map (defaults to process.env).
 * Reads only the two contract env names; performs no I/O and no network call.
 */
export function loadAshbyConfig(
  source: NodeJS.ProcessEnv = process.env,
): AshbyIntegrationConfig {
  const enabled = source.ASHBY_INTEGRATION_ENABLED === 'true';
  const secret = typeof source.ASHBY_WEBHOOK_SECRET === 'string' ? source.ASHBY_WEBHOOK_SECRET : '';
  const webhookSecretConfigured =
    secret.length >= MIN_WEBHOOK_SECRET_LENGTH && secret !== SECRET_PLACEHOLDER;
  return { enabled, webhookSecretConfigured, webhookSecret: secret };
}

/**
 * True iff the inbound webhook path is active (enabled AND a usable secret).
 * When false, the route must fail closed without verifying or recording.
 */
export function isAshbyWebhookActive(config: AshbyIntegrationConfig): boolean {
  return config.enabled && config.webhookSecretConfigured;
}

/**
 * Non-sensitive health/metadata view of the integration state. Contains only
 * booleans — never the secret, and it makes no live-connectivity claim.
 */
export function describeAshbyConfig(
  config: AshbyIntegrationConfig,
): { enabled: boolean; webhookSecretConfigured: boolean; active: boolean } {
  return {
    enabled: config.enabled,
    webhookSecretConfigured: config.webhookSecretConfigured,
    active: isAshbyWebhookActive(config),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Runtime activation config (0032 / activation spine)
// ═══════════════════════════════════════════════════════════════════════
//
// The runtime (workers + scheduler + outbound client) is gated by a SECOND,
// INDEPENDENT switch on top of `ASHBY_INTEGRATION_ENABLED`. Both must be true
// AND a usable `ASHBY_API_KEY` must be provisioned before any timer is armed,
// any client is constructed, any DB poll is issued, or any network call is
// made. Deploying this code with the defaults changes nothing about the
// running system — that is the whole point of the second flag.
//
// SECURITY: `apiKey` is carried here solely to hand to the AshbyClient
// constructor. It is NEVER logged, returned by a describe/health view,
// serialized, or placed in an error. `describeAshbyRuntime` emits booleans and
// bounded integers only.

/** Bounds for every runtime tuning value. Inputs are clamped, never trusted. */
export const RUNTIME_BOUNDS = {
  signalPollMs: { def: 5_000, min: 250, max: 300_000 },
  operationPollMs: { def: 5_000, min: 250, max: 300_000 },
  reconcileIntervalMs: { def: 900_000, min: 60_000, max: 86_400_000 },
  reclaimIntervalMs: { def: 60_000, min: 5_000, max: 3_600_000 },
  leaseSeconds: { def: 60, min: 5, max: 900 },
  /**
   * How long an ingestion job waits after finding the malware scanner not
   * ready (0037 deferral). The queue clamps to [1, 3600] independently; these
   * bounds keep the tunable inside the range where a cold boot is picked up
   * promptly without hot-looping. A deferral refunds its attempt, so this
   * knob trades poll frequency against pickup latency and nothing else.
   */
  scannerDeferSeconds: { def: 45, min: 5, max: 600 },
  /**
   * Bound on the worker-side scanner readiness read.
   *
   * The DEFAULT (2s) sits well inside even the smallest lease (5s), so the
   * gate cannot cost a job its claim. The MAXIMUM deliberately exceeds that
   * lease: the gate's dominant caller is the PRE-claim admission check, which
   * holds no lease at all, and on the post-claim path an unanswered read
   * DEFERS rather than blocking — so raising this trades pickup latency, not
   * lease safety. Read as: the bound is generous, the default is safe.
   */
  scannerReadinessTimeoutMs: { def: 2_000, min: 250, max: 15_000 },
  /**
   * Wall-clock bound on how long ONE ingestion job may keep deferring on the
   * scanner before the outcome becomes a real, loud `failed_review`. Eight
   * hours is far outside any cold start and far inside the 24-hour signature
   * freshness ceiling, so it can only fire on a genuinely broken updater.
   * It is measured from the job's own creation, so it resets per enqueue and
   * needs no counter with a reset lifecycle.
   */
  scannerDeferDeadlineMs: { def: 28_800_000, min: 300_000, max: 86_400_000 },
  /**
   * Cadence used INSTEAD of `reconcileIntervalMs` while a page-anchored sweep
   * is in flight (0034). Two payoffs: the anchor stays seconds old rather than
   * minutes, which is what makes resume viable if provider cursors are
   * short-lived; and a multi-run backfill drains in minutes instead of hours.
   * Safe at a short interval because the single-flight lease makes an
   * overlapping tick return `locked` before any provider call.
   */
  reconcileSweepIntervalMs: { def: 10_000, min: 1_000, max: 60_000 },
  /** Pages one reconciliation RUN may fetch. */
  reconcileMaxPages: { def: 50, min: 1, max: 1_000 },
  /** Applications one reconciliation RUN may observe. */
  reconcileMaxItems: { def: 5_000, min: 1, max: 100_000 },
  /**
   * Page-size hint. Production evidence: the provider returned ~100 per page
   * regardless of a requested 500, so treat this as a hint, never a guarantee.
   */
  reconcilePageLimit: { def: 100, min: 1, max: 500 },
  /** Wall-clock budget for one reconciliation run. */
  reconcileDeadlineMs: { def: 60_000, min: 1_000, max: 1_800_000 },
  /** Circuit breaker: signal jobs one run may create. */
  reconcileMaxEnqueue: { def: 200, min: 1, max: 2_000 },
  /**
   * ABSOLUTE ceiling on the jobs one SWEEP may create across all its runs, and
   * the compensating control for page-aligning the per-run breaker (which
   * turned it from a wedge into a rate). Exhausting it HALTS the stream.
   * Conservative by design: the incident this subsystem exists to prevent
   * created 2,000 jobs, so the default would have caught it.
   */
  reconcileSweepMaxEnqueue: { def: 2_000, min: 1, max: 100_000 },
  /** Pages one SWEEP may consume across its runs (~500k applications). */
  reconcileSweepMaxPages: { def: 5_000, min: 1, max: 100_000 },
  /** Sweep restarts allowed before halting — a resume that never holds. */
  reconcileSweepMaxRestarts: { def: 5, min: 1, max: 1_000 },
  /** Age at which a persisted page anchor is discarded (6 h). */
  reconcileAnchorMaxAgeMs: { def: 21_600_000, min: 60_000, max: 604_800_000 },
  /**
   * M045 S1: the activation fence's budget for ONE application (ms). 0 = share
   * the whole pass's budget (the pre-S1 behaviour).
   */
  reconcileHistoryRowMs: { def: 10_000, min: 0, max: 1_800_000 },
  /**
   * M045 S1: the HARD cap of a RECOVERY generation (opened by a rejected or
   * aged sync token): rows the reconcile may hand to the receipt RPC before it
   * HALTS for an operator, across every pass, sweep, restart and machine until a
   * sweep drains or the operator resyncs with `operator_reviewed`. Each one can
   * become a phoned candidate.
   */
  reconcileRecoveryMaxEnqueue: { def: 100, min: 1, max: 100_000 },
} as const;

/** M045 S1: the rest cadence of `probe_first` when ASHBY_RECONCILE_INTERVAL_MS is unset. */
export const PROBE_FIRST_RECONCILE_INTERVAL_MS = 120_000;

/** M045 S1 switch `ASHBY_RECONCILE_MODE`: only the literal `probe_first` turns it on. */
export type AshbyReconcileMode = 'legacy' | 'probe_first';

export function parseReconcileMode(raw: string | undefined): AshbyReconcileMode {
  return typeof raw === 'string' && raw.trim() === 'probe_first' ? 'probe_first' : 'legacy';
}

/**
 * Switch `ASHBY_RECONCILE_TOKEN_RULE` (reconciliation.ts `ReconcileTokenRule`).
 * Unset, `final` or anything unrecognised: the fixed rule (an incremental sweep
 * installs the final page's new token). Only `first_seen` (trimmed, any case)
 * restores the old rule, as a kill switch.
 */
export type AshbyReconcileTokenRule = 'final' | 'first_seen';

export function parseReconcileTokenRule(raw: string | undefined): AshbyReconcileTokenRule {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'first_seen' ? 'first_seen' : 'final';
}

/** Maximum number of allowlisted resume hosts accepted from configuration. */
export const MAX_RESUME_HOSTS = 16;

export interface AshbyRuntimeConfig {
  /** Independent runtime switch (`ASHBY_RUNTIME_ENABLED=true`). Default false. */
  runtimeEnabled: boolean;
  /** True iff a non-placeholder API key of sufficient length is provisioned. */
  apiKeyConfigured: boolean;
  /** The raw API key — for the client constructor only; never log or return it. */
  apiKey: string;
  /**
   * Exact, lowercased presigned-resume hosts. EMPTY BY DEFAULT, which keeps
   * `UrlPolicy.allowlistEnabled` false and every resume fetch fail-closed.
   */
  resumeHosts: readonly string[];
  signalPollMs: number;
  operationPollMs: number;
  reconcileIntervalMs: number;
  reclaimIntervalMs: number;
  leaseSeconds: number;
  /** Delay applied when an ingestion defers on scanner readiness (0037). */
  scannerDeferSeconds: number;
  /** Bound on the worker-side scanner readiness read (ms). */
  scannerReadinessTimeoutMs: number;
  /** Wall-clock bound on one job's total scanner deferral (ms). */
  scannerDeferDeadlineMs: number;
  /** Short cadence used while a page-anchored sweep is in flight (0034). */
  reconcileSweepIntervalMs: number;
  /** Per-run reconciliation bounds, tunable without a deploy (0034). */
  reconcileCaps: {
    maxPages: number;
    maxItems: number;
    pageLimit: number;
    deadlineMs: number;
    maxEnqueuePerRun: number;
    /** Sweep-level bounds: the two that decide whether a large tenant finishes. */
    sweepMaxEnqueue: number;
    sweepMaxPages: number;
    sweepMaxRestarts: number;
    anchorMaxAgeMs: number;
    /** M045 S1: per-row fence budget (ms); 0 = the pass budget. Absent = the default. */
    historyRowMs?: number;
    /** M045 S1: the hard cap of a recovery generation. Absent = the default. */
    recoveryMaxEnqueue?: number;
    /**
     * M045 S1 kill switch `ASHBY_RECONCILE_RECEIPT_LOOKUP` (default on; only the
     * literal `off` turns it off): off = no receipt lookup and no per-row fence
     * budget, the pre-S1 page loop. Absent = on.
     */
    receiptLookup?: boolean;
  };
  /**
   * M045 S1 switch (`ASHBY_RECONCILE_MODE`): `legacy` (default) or
   * `probe_first` (an idle pass is one Ashby call, no lease, no write). The
   * recovery fixes apply in both modes. Optional so a runtime built by hand
   * (tests) without it reads as `legacy`.
   */
  reconcileMode?: AshbyReconcileMode;
  /**
   * Switch `ASHBY_RECONCILE_TOKEN_RULE`: `final` (default) or `first_seen` (the
   * old rule, a kill switch). Optional so a runtime built by hand (tests)
   * without it reads as `final`.
   */
  reconcileTokenRule?: AshbyReconcileTokenRule;
  /**
   * KILL SWITCH (`ASHBY_RECONCILE_ANCHOR_DISABLED=true`): skip every anchor
   * read and write, reverting exactly to the pre-0034 all-or-nothing sweep.
   * Safe by construction — not advancing is the conservative failure.
   */
  reconcileAnchorDisabled: boolean;
  /**
   * Opt IN to the local stage pre-filter that skips the `application.info`
   * read for a stage no enabled mapping names.
   *
   * Default OFF. The filter's safety argument rests on the webhook payload's
   * stage claim being the stage the application MOVED TO — a shape this
   * codebase documents as tenant-verifiable rather than verified, and which
   * nothing has yet confirmed for this tenant. `onStageHintObserved` collects
   * that evidence on the authoritative path whether or not this flag is on, so
   * one release of observation makes enabling it a measured decision instead
   * of an assumption. Runtime-flippable precisely so unwiring it never needs a
   * deploy.
   */
  stagePrefilterEnabled: boolean;
  /**
   * KILL SWITCH (`ASHBY_PHONE_PARSING_ENABLED=true`) for the phone-parsing
   * intake (M017, ADR-0018): Ashby applicants with no resume are classified
   * from their Ashby profile and screened by phone. Unset or anything but
   * 'true' is OFF. OFF stops the profile enqueues, the profile sweep and job,
   * and holds phone-parsing engagements out of the due batch; it does NOT
   * undo the always-on safety fixes, and HR actions stay available.
   * Production turns it on through fly.toml [env]; a Fly secret overrides that.
   */
  phoneParsingEnabled: boolean;
  /**
   * The Ashby progress worker (M031 S3), off unless `ASHBY_PROGRESS_ENABLED`
   * is the literal 'true'. Optional so a runtime built by hand (tests) without
   * it reads as OFF.
   */
  progress?: AshbyProgressConfig;
  /**
   * The TA feedback worker (0205), off unless `ASHBY_TA_FEEDBACK_ENABLED` is the literal 'true'.
   * Optional so a runtime built by hand (tests) without it reads as OFF.
   */
  taFeedback?: AshbyTaFeedbackConfig;
}

// ═══════════════════════════════════════════════════════════════════════
// Ashby progress worker (M031 S3)
// ═══════════════════════════════════════════════════════════════════════
//
// The `ashby-progress` loop re-reads each imported application's status and
// stage history (integrations/ashby/progress-worker.ts). Every value is
// clamped. Cadences are hours; the 14-day "recently moved" window and the
// 90-day "long finished" window are fixed in the worker.

export const PROGRESS_BOUNDS = {
  /**
   * Base loop interval. `lib/scheduler.ts` caps every backoff at 60 s, so an
   * idle loop ticks every 30-60 s whatever this says; it sets the first
   * staggered tick and the health window. A tick with nothing due costs two
   * small queries and no Ashby read.
   */
  intervalMs: { def: 120_000, min: 30_000, max: 3_600_000 },
  /** Interval while the last pass filled its batch (a backfill draining). */
  drainIntervalMs: { def: 5_000, min: 1_000, max: 60_000 },
  /** Applications one pass claims. Small on purpose: the API machine is shared. */
  batchSize: { def: 10, min: 1, max: 50 },
  /** Wall-clock budget of one pass, every Ashby call and retry included. */
  passDeadlineMs: { def: 45_000, min: 5_000, max: 300_000 },
  /** Gap between two Ashby calls of one pass: 500 ms is about 2 requests a second. */
  minCallIntervalMs: { def: 500, min: 100, max: 10_000 },
  /** Active (or Lead) and moved in the last 14 days. */
  activeRecentHours: { def: 6, min: 1, max: 168 },
  /** Any other Active (or Lead). */
  activeHours: { def: 24, min: 1, max: 720 },
  /** Hired or Archived within the last 90 days. */
  terminalHours: { def: 168, min: 1, max: 2_160 },
  /** Hired or Archived longer ago than that. */
  terminalOldHours: { def: 720, min: 24, max: 8_760 },
  /** The history is re-read on a check at least this often, change or not. */
  historyMaxAgeHours: { def: 168, min: 1, max: 2_160 },
} as const;

export interface AshbyProgressConfig {
  /** KILL SWITCH (`ASHBY_PROGRESS_ENABLED=true`). Default false: the loop ticks and does nothing. */
  enabled: boolean;
  intervalMs: number;
  drainIntervalMs: number;
  batchSize: number;
  passDeadlineMs: number;
  minCallIntervalMs: number;
  cadenceHours: {
    activeRecent: number;
    active: number;
    terminal: number;
    terminalOld: number;
    historyMaxAge: number;
  };
}

/** Load the progress worker's switch and tunables. No I/O; every number clamped. */
export function loadAshbyProgressConfig(source: NodeJS.ProcessEnv = process.env): AshbyProgressConfig {
  return {
    enabled: source.ASHBY_PROGRESS_ENABLED === 'true',
    intervalMs: boundedMs(source.ASHBY_PROGRESS_INTERVAL_MS, PROGRESS_BOUNDS.intervalMs),
    drainIntervalMs: boundedMs(source.ASHBY_PROGRESS_DRAIN_INTERVAL_MS, PROGRESS_BOUNDS.drainIntervalMs),
    batchSize: boundedMs(source.ASHBY_PROGRESS_BATCH_SIZE, PROGRESS_BOUNDS.batchSize),
    passDeadlineMs: boundedMs(source.ASHBY_PROGRESS_PASS_DEADLINE_MS, PROGRESS_BOUNDS.passDeadlineMs),
    minCallIntervalMs: boundedMs(source.ASHBY_PROGRESS_MIN_CALL_INTERVAL_MS, PROGRESS_BOUNDS.minCallIntervalMs),
    cadenceHours: {
      activeRecent: boundedMs(source.ASHBY_PROGRESS_ACTIVE_RECENT_HOURS, PROGRESS_BOUNDS.activeRecentHours),
      active: boundedMs(source.ASHBY_PROGRESS_ACTIVE_HOURS, PROGRESS_BOUNDS.activeHours),
      terminal: boundedMs(source.ASHBY_PROGRESS_TERMINAL_HOURS, PROGRESS_BOUNDS.terminalHours),
      terminalOld: boundedMs(source.ASHBY_PROGRESS_TERMINAL_OLD_HOURS, PROGRESS_BOUNDS.terminalOldHours),
      historyMaxAge: boundedMs(source.ASHBY_PROGRESS_HISTORY_MAX_AGE_HOURS, PROGRESS_BOUNDS.historyMaxAgeHours),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Ashby TA feedback worker (0205, bot calibration)
// ═══════════════════════════════════════════════════════════════════════
//
// The `ashby-ta-feedback` loop copies the feedback forms and candidate notes staff write in Ashby for
// every application our bot's scorecard reached (integrations/ashby/ta-feedback-worker.ts). Every
// number is clamped. Its own pacing, per API machine: one Ashby call every 2 s by default. fly.toml lets
// the API fleet start a second machine (auto_start_machines, min 1), and each machine paces its own
// passes, so 2 s keeps the fleet at one call a second with two machines (review S4). With exactly one
// machine for certain, 1000 is the faster backfill.

export const TA_FEEDBACK_BOUNDS = {
  /** Base loop interval (lib/scheduler caps idle backoff at 60 s). */
  intervalMs: { def: 120_000, min: 30_000, max: 3_600_000 },
  /** Interval while the last pass filled its batch (the backfill draining). */
  drainIntervalMs: { def: 5_000, min: 1_000, max: 60_000 },
  /** Links one pass claims: about 2 calls each, 8 x 2 x 2 s fits the 45 s pass. */
  batchSize: { def: 8, min: 1, max: 50 },
  /** Wall-clock budget of one pass, every Ashby call and retry included. */
  passDeadlineMs: { def: 45_000, min: 5_000, max: 300_000 },
  /** Gap between two Ashby calls on one machine: 2,000 ms is one a second for a fleet of two. */
  minCallIntervalMs: { def: 2_000, min: 250, max: 10_000 },
  /** TOTAL links ever seeded (the canary): 0 = no cap. */
  maxLinks: { def: 0, min: 0, max: 1_000_000 },
} as const;

export interface AshbyTaFeedbackConfig {
  /** KILL SWITCH (`ASHBY_TA_FEEDBACK_ENABLED=true`). Default false: the loop ticks and does nothing. */
  enabled: boolean;
  intervalMs: number;
  drainIntervalMs: number;
  batchSize: number;
  passDeadlineMs: number;
  minCallIntervalMs: number;
  /** `ASHBY_TA_FEEDBACK_MAX_LINKS`: sync rows are seeded only while fewer exist (0 = no cap). */
  maxLinks: number;
  /** `ASHBY_TA_FEEDBACK_NOTES` (on unless `off`): read candidate notes too. */
  notes: boolean;
  /**
   * `ASHBY_TA_FEEDBACK_PRIVATE_NOTES`: `store` (default, owner D1: full text, staff only) or `skip`
   * (private notes keep date and author only, and the stored private text is cleared).
   */
  privateNotes: 'store' | 'skip';
  /** `R1_MEET_ASHBY_DEX_USER_ID` lower-cased when a UUID: cards and notes by that user are the bot's. */
  dexUserId: string | null;
  /** `R1_MEET_ASHBY_FEEDBACK_FORM_ID` lower-cased when a UUID: a form kind only, never a bot rule. */
  r1FormId: string | null;
}

const TA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uuidOrNull(raw: string | undefined): string | null {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return TA_UUID_RE.test(v) ? v : null;
}

/**
 * The bot's two Ashby ids (`R1_MEET_ASHBY_DEX_USER_ID`, `R1_MEET_ASHBY_FEEDBACK_FORM_ID`) exactly as
 * set. This module never reads them: the Meet config module owns every Meet variable (the R1 room
 * fence) and this folder never imports it (the Ashby fence), so the callers that build the worker
 * and the status route (src/index.ts, routes/calibration.ts) read them there and pass them in.
 * Absent = both null, as when the variables are unset.
 */
export interface TaFeedbackMeetIds {
  readonly dexUserId?: string | undefined;
  readonly feedbackFormId?: string | undefined;
}

/** Load the TA feedback worker's switch and tunables. No I/O; every number clamped. */
export function loadAshbyTaFeedbackConfig(
  source: NodeJS.ProcessEnv = process.env,
  meetIds: TaFeedbackMeetIds = {},
): AshbyTaFeedbackConfig {
  return {
    enabled: source.ASHBY_TA_FEEDBACK_ENABLED === 'true',
    intervalMs: boundedMs(source.ASHBY_TA_FEEDBACK_INTERVAL_MS, TA_FEEDBACK_BOUNDS.intervalMs),
    drainIntervalMs: boundedMs(source.ASHBY_TA_FEEDBACK_DRAIN_INTERVAL_MS, TA_FEEDBACK_BOUNDS.drainIntervalMs),
    batchSize: boundedMs(source.ASHBY_TA_FEEDBACK_BATCH_SIZE, TA_FEEDBACK_BOUNDS.batchSize),
    passDeadlineMs: boundedMs(source.ASHBY_TA_FEEDBACK_PASS_DEADLINE_MS, TA_FEEDBACK_BOUNDS.passDeadlineMs),
    minCallIntervalMs: boundedMs(source.ASHBY_TA_FEEDBACK_MIN_CALL_INTERVAL_MS, TA_FEEDBACK_BOUNDS.minCallIntervalMs),
    maxLinks: boundedMs(source.ASHBY_TA_FEEDBACK_MAX_LINKS, TA_FEEDBACK_BOUNDS.maxLinks),
    notes: (source.ASHBY_TA_FEEDBACK_NOTES ?? '').trim().toLowerCase() !== 'off',
    privateNotes: (source.ASHBY_TA_FEEDBACK_PRIVATE_NOTES ?? '').trim().toLowerCase() === 'skip' ? 'skip' : 'store',
    dexUserId: uuidOrNull(meetIds.dexUserId),
    r1FormId: uuidOrNull(meetIds.feedbackFormId),
  };
}

/** Clamp a raw env integer into [min,max]; any malformed value yields `def`. */
function boundedMs(raw: string | undefined, bound: { def: number; min: number; max: number }): number {
  if (typeof raw !== 'string' || !/^\d{1,12}$/.test(raw.trim())) return bound.def;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) return bound.def;
  return n < bound.min ? bound.min : n > bound.max ? bound.max : n;
}

/**
 * Parse the exact-host resume allowlist. Suffix matching is deliberately NOT
 * supported: each entry must be a complete lowercased hostname. Anything with
 * a scheme, path, port, wildcard, userinfo, or non-hostname character is
 * dropped rather than coerced, so a malformed entry can never widen the
 * allowlist. An empty result leaves the SSRF policy disabled (fail-closed).
 */
export function parseResumeHosts(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const host = part.trim().toLowerCase();
    if (host === '') continue;
    // Exact hostname only: labels of [a-z0-9-] separated by dots, no leading/
    // trailing hyphen, at least one dot, bounded length. Rejects wildcards,
    // ports, schemes, paths, userinfo, IP literals with brackets, and spaces.
    if (host.length > 253) continue;
    if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
      continue;
    }
    if (!out.includes(host)) out.push(host);
    if (out.length >= MAX_RESUME_HOSTS) break;
  }
  return out;
}

/**
 * Load the runtime activation config from an env map (defaults to process.env).
 * Performs no I/O and no network call. Every numeric value is clamped.
 */
export function loadAshbyRuntimeConfig(
  source: NodeJS.ProcessEnv = process.env,
  /** The TA feedback worker's two Meet ids, read by the caller (see `TaFeedbackMeetIds`). */
  taFeedbackMeetIds: TaFeedbackMeetIds = {},
): AshbyRuntimeConfig {
  const apiKey = typeof source.ASHBY_API_KEY === 'string' ? source.ASHBY_API_KEY : '';
  const apiKeyConfigured = apiKey.length >= MIN_API_KEY_LENGTH && apiKey !== SECRET_PLACEHOLDER;
  const reconcileMode = parseReconcileMode(source.ASHBY_RECONCILE_MODE);
  // probe_first's rest cadence is 2 minutes unless the interval is set
  // explicitly (an explicit value always wins, in both modes).
  const reconcileIntervalBound = reconcileMode === 'probe_first'
    ? { ...RUNTIME_BOUNDS.reconcileIntervalMs, def: PROBE_FIRST_RECONCILE_INTERVAL_MS }
    : RUNTIME_BOUNDS.reconcileIntervalMs;
  return {
    runtimeEnabled: source.ASHBY_RUNTIME_ENABLED === 'true',
    apiKeyConfigured,
    apiKey,
    resumeHosts: parseResumeHosts(source.ASHBY_RESUME_HOSTS),
    signalPollMs: boundedMs(source.ASHBY_SIGNAL_POLL_MS, RUNTIME_BOUNDS.signalPollMs),
    operationPollMs: boundedMs(source.ASHBY_OPERATION_POLL_MS, RUNTIME_BOUNDS.operationPollMs),
    reconcileIntervalMs: boundedMs(source.ASHBY_RECONCILE_INTERVAL_MS, reconcileIntervalBound),
    reclaimIntervalMs: boundedMs(source.ASHBY_RECLAIM_INTERVAL_MS, RUNTIME_BOUNDS.reclaimIntervalMs),
    leaseSeconds: boundedMs(source.ASHBY_LEASE_SECONDS, RUNTIME_BOUNDS.leaseSeconds),
    scannerDeferSeconds: boundedMs(
      source.ASHBY_SCANNER_DEFER_SECONDS, RUNTIME_BOUNDS.scannerDeferSeconds,
    ),
    scannerReadinessTimeoutMs: boundedMs(
      source.ASHBY_SCANNER_READINESS_TIMEOUT_MS, RUNTIME_BOUNDS.scannerReadinessTimeoutMs,
    ),
    scannerDeferDeadlineMs: boundedMs(
      source.ASHBY_SCANNER_DEFER_DEADLINE_MS, RUNTIME_BOUNDS.scannerDeferDeadlineMs,
    ),
    reconcileSweepIntervalMs: boundedMs(
      source.ASHBY_RECONCILE_SWEEP_INTERVAL_MS, RUNTIME_BOUNDS.reconcileSweepIntervalMs,
    ),
    reconcileCaps: {
      maxPages: boundedMs(source.ASHBY_RECONCILE_MAX_PAGES, RUNTIME_BOUNDS.reconcileMaxPages),
      maxItems: boundedMs(source.ASHBY_RECONCILE_MAX_ITEMS, RUNTIME_BOUNDS.reconcileMaxItems),
      pageLimit: boundedMs(source.ASHBY_RECONCILE_PAGE_LIMIT, RUNTIME_BOUNDS.reconcilePageLimit),
      deadlineMs: boundedMs(source.ASHBY_RECONCILE_DEADLINE_MS, RUNTIME_BOUNDS.reconcileDeadlineMs),
      maxEnqueuePerRun: boundedMs(
        source.ASHBY_RECONCILE_MAX_ENQUEUE, RUNTIME_BOUNDS.reconcileMaxEnqueue,
      ),
      sweepMaxEnqueue: boundedMs(
        source.ASHBY_RECONCILE_SWEEP_MAX_ENQUEUE, RUNTIME_BOUNDS.reconcileSweepMaxEnqueue,
      ),
      sweepMaxPages: boundedMs(
        source.ASHBY_RECONCILE_SWEEP_MAX_PAGES, RUNTIME_BOUNDS.reconcileSweepMaxPages,
      ),
      sweepMaxRestarts: boundedMs(
        source.ASHBY_RECONCILE_SWEEP_MAX_RESTARTS, RUNTIME_BOUNDS.reconcileSweepMaxRestarts,
      ),
      anchorMaxAgeMs: boundedMs(
        source.ASHBY_RECONCILE_ANCHOR_MAX_AGE_MS, RUNTIME_BOUNDS.reconcileAnchorMaxAgeMs,
      ),
      historyRowMs: boundedMs(
        source.ASHBY_RECONCILE_HISTORY_ROW_MS, RUNTIME_BOUNDS.reconcileHistoryRowMs,
      ),
      recoveryMaxEnqueue: boundedMs(
        source.ASHBY_RECONCILE_RECOVERY_MAX_ENQUEUE, RUNTIME_BOUNDS.reconcileRecoveryMaxEnqueue,
      ),
      receiptLookup: (source.ASHBY_RECONCILE_RECEIPT_LOOKUP ?? '').trim() !== 'off',
    },
    reconcileMode,
    reconcileTokenRule: parseReconcileTokenRule(source.ASHBY_RECONCILE_TOKEN_RULE),
    reconcileAnchorDisabled: source.ASHBY_RECONCILE_ANCHOR_DISABLED === 'true',
    // Opt-in: absent or anything but 'true' leaves the pre-filter off.
    stagePrefilterEnabled: source.ASHBY_STAGE_PREFILTER_ENABLED === 'true',
    phoneParsingEnabled: ashbyPhoneParsingEnabled(source),
    progress: loadAshbyProgressConfig(source),
    taFeedback: loadAshbyTaFeedbackConfig(source, taFeedbackMeetIds),
  };
}

/**
 * The phone-parsing kill switch on its own, for callers (the phone runtime)
 * that need it without loading the whole Ashby runtime config. Read as the
 * literal 'true' only, so unset means OFF in code and in tests.
 */
export function ashbyPhoneParsingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ASHBY_PHONE_PARSING_ENABLED === 'true';
}

/**
 * True iff the full outbound runtime may operate: the integration master
 * switch is on, a usable webhook secret exists, the independent runtime flag
 * is on, AND an API key is provisioned. Any false → no client, no timer, no
 * DB poll, no network.
 */
export function isAshbyRuntimeActive(
  config: AshbyIntegrationConfig,
  runtime: AshbyRuntimeConfig,
): boolean {
  return isAshbyWebhookActive(config) && runtime.runtimeEnabled && runtime.apiKeyConfigured;
}

/**
 * Read-only provider discovery may run independently of the workflow runtime.
 * It requires the integration/webhook gate and API-key presence, but not the
 * scheduler/runtime flag. This permits an admin to inspect a form schema while
 * imports, reconciliation, invitations, and write-back remain disabled.
 */
export function isAshbyReadOnlyProbeActive(
  config: AshbyIntegrationConfig,
  runtime: AshbyRuntimeConfig,
): boolean {
  return isAshbyWebhookActive(config) && runtime.apiKeyConfigured;
}

/**
 * Non-sensitive health/metadata view of the runtime state. Booleans and
 * bounded integers ONLY — never the API key, the webhook secret, or a host.
 * `resumeAllowlistEnabled` reports whether any host is configured WITHOUT
 * disclosing which, because the presigned host is tenant-identifying.
 */
export function describeAshbyRuntime(
  config: AshbyIntegrationConfig,
  runtime: AshbyRuntimeConfig,
): {
  runtimeEnabled: boolean;
  apiKeyConfigured: boolean;
  resumeAllowlistEnabled: boolean;
  resumeAllowlistCount: number;
  active: boolean;
  signalPollMs: number;
  operationPollMs: number;
  reconcileIntervalMs: number;
  reclaimIntervalMs: number;
  leaseSeconds: number;
  scannerDeferSeconds: number;
  scannerReadinessTimeoutMs: number;
  scannerDeferDeadlineMs: number;
  reconcileSweepIntervalMs: number;
  reconcileAnchorDisabled: boolean;
  /** M045 S1: the effective `ASHBY_RECONCILE_MODE`. */
  reconcileMode: AshbyReconcileMode;
  /** The effective `ASHBY_RECONCILE_TOKEN_RULE`. */
  reconcileTokenRule: AshbyReconcileTokenRule;
  stagePrefilterEnabled: boolean;
  phoneParsingEnabled: boolean;
} {
  return {
    runtimeEnabled: runtime.runtimeEnabled,
    apiKeyConfigured: runtime.apiKeyConfigured,
    resumeAllowlistEnabled: runtime.resumeHosts.length > 0,
    resumeAllowlistCount: runtime.resumeHosts.length,
    active: isAshbyRuntimeActive(config, runtime),
    signalPollMs: runtime.signalPollMs,
    operationPollMs: runtime.operationPollMs,
    reconcileIntervalMs: runtime.reconcileIntervalMs,
    reclaimIntervalMs: runtime.reclaimIntervalMs,
    leaseSeconds: runtime.leaseSeconds,
    // All three scanner knobs, not one of three: a tunable an operator cannot
    // read back from /health is a tunable they have to guess at while
    // diagnosing the exact outage it governs.
    scannerDeferSeconds: runtime.scannerDeferSeconds,
    scannerReadinessTimeoutMs: runtime.scannerReadinessTimeoutMs,
    scannerDeferDeadlineMs: runtime.scannerDeferDeadlineMs,
    reconcileSweepIntervalMs: runtime.reconcileSweepIntervalMs,
    reconcileAnchorDisabled: runtime.reconcileAnchorDisabled,
    // Read-back for the switch: the effective value is only knowable from the
    // running process (a Fly secret overrides [env]).
    reconcileMode: runtime.reconcileMode ?? 'legacy',
    // Read-back for the token rule's kill switch, for the same reason.
    reconcileTokenRule: runtime.reconcileTokenRule ?? 'final',
    stagePrefilterEnabled: runtime.stagePrefilterEnabled,
    // Read-back for the kill switch: a Fly secret overrides [env], so the
    // effective value is only knowable from the running process.
    phoneParsingEnabled: runtime.phoneParsingEnabled,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// M045 S3: burst drain of the Ashby runner (design 1J)
// ═══════════════════════════════════════════════════════════════════════
//
// Read only when QUEUE_DRAIN_MODE=on (lib/queue/runner.ts `queueDrainMode`).
// Off, the Ashby runner keeps today's two slots, its rotation and its rest
// between ticks, and no Ashby request is rate limited here.
//
// The TOTAL is deliberately small. The database is short of memory (swap in
// constant use, memory commitment flagged severe), and every in-flight job
// makes its database calls one after another, so the total bounds the extra
// concurrent PostgREST requests a burst can add. The default is 2, TODAY's
// in-flight count, so drain changes when work is claimed but not how much runs
// at once (owner: no change that raises database load above today's peak).
// Raising it (bound 6; the design's cap is 4) is a later, measured step, with
// the memory charts. Per-queue caps are always cut to the total.
//
// That step, 29 December: production sets 4, of which 3 for ingestion. Since
// the rule was written the database has twice the memory, and in the hour of
// the 467-resume import it worked 1.1 s a minute at 7 calls a second (it took
// 19 a second on 18 December without strain). An ingestion job spends its time
// at the scanner and the model, so more of them add few database calls at once.

export const ASHBY_DRAIN_BOUNDS = {
  /** In-flight Ashby jobs across signal, import, ingestion and profile. */
  totalConcurrency: { def: 2, min: 1, max: 6 },
  signal: { def: 2, min: 1, max: 6 },
  import: { def: 2, min: 1, max: 6 },
  /** Résumés that wait for the scanner are scanned together, so more slots do save time (fly.toml sets 3 of 4). */
  ingestion: { def: 1, min: 1, max: 6 },
  profile: { def: 1, min: 1, max: 6 },
  /**
   * Process-wide Ashby requests a second (every client: signal, import,
   * profile, progress, reconcile, operations). Ashby publishes no limit for
   * these reads; the design assumes 4 a second is safe. The default is 3, one
   * below that assumption, so the first large batch under drain is not the
   * one that finds the real limit. 0 turns the limiter off. A 429 and its
   * Retry-After are handled exactly as before, in the client.
   */
  maxRps: { def: 3, min: 0, max: 10 },
} as const;

export interface AshbyDrainConfig {
  totalConcurrency: number;
  perQueue: { signal: number; import: number; ingestion: number; profile: number };
  maxRps: number;
}

/** The drain knobs, clamped. Pure: reads the env map it is given. */
export function loadAshbyDrainConfig(source: NodeJS.ProcessEnv = process.env): AshbyDrainConfig {
  const total = boundedMs(source.ASHBY_RUNNER_CONCURRENCY, ASHBY_DRAIN_BOUNDS.totalConcurrency);
  const perQueue = (raw: string | undefined, bound: { def: number; min: number; max: number }): number =>
    Math.min(boundedMs(raw, bound), total);
  return {
    totalConcurrency: total,
    perQueue: {
      signal: perQueue(source.ASHBY_QUEUE_CONCURRENCY_SIGNAL, ASHBY_DRAIN_BOUNDS.signal),
      import: perQueue(source.ASHBY_QUEUE_CONCURRENCY_IMPORT, ASHBY_DRAIN_BOUNDS.import),
      ingestion: perQueue(source.ASHBY_QUEUE_CONCURRENCY_INGESTION, ASHBY_DRAIN_BOUNDS.ingestion),
      profile: perQueue(source.ASHBY_QUEUE_CONCURRENCY_PROFILE, ASHBY_DRAIN_BOUNDS.profile),
    },
    maxRps: boundedMs(source.ASHBY_MAX_RPS, ASHBY_DRAIN_BOUNDS.maxRps),
  };
}
