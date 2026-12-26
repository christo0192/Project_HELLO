/**
 * lib/phone-runtime/runtime.ts — the composition root for the phone lane.
 *
 * ── WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING ─────────────────
 * `PHONE_SCREENING_ENABLED` and `PHONE_RUNTIME_ENABLED` are both `false`, so
 * `createPhoneRuntime` returns `null`: no runner, no scheduler, no timer, no
 * database poll, no SDK object and no provider call. That is the whole safety
 * claim of this phase, and it is a property of construction rather than of a
 * branch somewhere inside a loop.
 *
 * ── THE LOOPS, AND WHY EACH ONE IS LOAD-BEARING ───────────────────────
 * The set is deliberately open: `scheduler.loops` is a plain array and
 * `loopIntervalsMs` is derived from it, so a new loop is one entry plus one
 * cadence knob. No count is written down here or anywhere in the package;
 * the only place the CURRENT set is pinned is `LOOP_NAMES` in
 * `phone-runtime-loops.test.ts`, which is one edit.
 *   phone-dial       drains the durable `phone.dial` intent that
 *                    `admit_phone_attempt` records inside the admitting
 *                    transaction. It does not dial — see `dial-handler.ts` for
 *                    the reasoning, which is the most surprising decision here.
 *   phone-due        offers due engagements to admission. The only loop that
 *                    can cause a call, and the only one gated on the halt.
 *   phone-reclaim    reclaims expired ATTEMPT leases — the fleet-slot lease,
 *                    not the queue lease. NOT optional: 0042 says outright
 *                    that "the 10-slot cap's correctness depends on P5
 *                    heartbeating", and a lapsed lease otherwise holds one of
 *                    ten slots against every other candidate until a human
 *                    notices. It charges no budget, because a dead worker is
 *                    our failure and not the candidate's attempt.
 *   phone-maintain   expires overdue appointments. A cheap local UPDATE.
 *   phone-reconcile  P3's dropped-webhook sweep, which reads LiveKit room
 *                    state for every live attempt. It has its OWN knob
 *                    because it is a different job at a different cost, and
 *                    because a knob that moves nothing is worse than an
 *                    absent one — see the note at the loop itself.
 *
 * ── THE TWO SWEEPERS MUST NOT OVERLAP ─────────────────────────────────
 * `reclaim_phone_attempt_leases` handles EXPIRED leases and charges nothing.
 * `runPhoneReconciliation` handles STILL-HELD leases and posts outcomes that
 * DO charge. Blurring them spends a candidate's anti-harassment budget on our
 * own crash. Both are driven here; neither is given the other's rows, because
 * each selects its own and the selection predicates are disjoint by design.
 *
 * ── THE HALT FAILS CLOSED, DELIBERATELY UNLIKE RECORDING ──────────────
 * `lib/recording/halt.ts` fails OPEN and documents why. This lane inverts it:
 * an unreadable `phone_control` row refuses admission, because the thing on
 * the other side of the gate is a telephone call to a person. The
 * `shouldClaim` passed to the queue runner therefore fails CLOSED — an
 * explicit halt, an absent control singleton and an unreadable one all stop
 * claiming — and a process that has never successfully read the control row
 * claims nothing at all. That is NOT the recording pattern, and the
 * difference is the point.
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Queue } from '../queue/index.js';
import { PgAdapter } from '../queue/pg-adapter.js';
import { createQueueRunner, type QueueRunnerHandle } from '../queue/runner.js';
import {
  createLoopScheduler,
  queueRunnerTick,
  type LoopSchedulerHandle,
  type SchedulerLoopConfig,
} from '../scheduler.js';
import { loopWakeMode, phoneWakeMode, type WakeKey } from '../wake-bus.js';
import { createLogger } from '../logger.js';
import { createAgentJoinObservationSink } from '../phone-join-observation-log.js';
import { supabase } from '../supabase.js';
import { createSession, transitionSession } from '../session-lifecycle.js';
import {
  createPhoneReadStore,
  createPhoneStores,
  isPhoneRuntimeActive,
  istWindowOpen,
  loadPhoneScreeningConfig,
  PHONE_SYSTEM_ACTOR,
  type PhoneScreeningConfig,
  type PhoneStores,
} from '../phone-screening/index.js';
import {
  PHONE_WORKER_GATE_CEILING_SEC,
  dialPhoneAttempt,
  effectivePhoneAgentJoinTimeoutSec,
  loadPhoneDialConfig,
  phoneRoomName,
  resolvePhoneSipClient,
  warnPhoneAgentJoinBudgetOnce,
  type PhoneDialConfig,
  type PhoneWorkerReadyGate,
} from '../../integrations/livekit-phone-dial/index.js';
import {
  createDefaultWorkerOrchestrationService,
  type WorkerOrchestrationService,
} from '../worker-orchestration.js';
import { PHONE_FLY_APP } from '../worker-orchestration-runtime.js';
import {
  loadLiveKitPhoneConfig,
  runPhoneReconciliation,
  createDuePhoneAttemptReader,
  createDefaultLiveKitRoomReader,
  // M045 S5b: the reconcile read's own window and switch, handed to the work probe.
  isPhoneWebhookActive,
  reconcileMinAgeSeconds,
  PHONE_RECONCILE_BOUNDS,
} from '../../integrations/livekit-phone/index.js';
import { env } from '../env.js';
// M017. The phone-parsing kill switch on its own — not the Ashby runtime
// config — so the due loop can hold `phone_parsing` engagements while it is
// off. The module has no imports of its own.
import { ashbyPhoneParsingEnabled } from '../../integrations/ashby/config.js';
import {
  PHONE_DIAL_QUEUE,
  PHONE_ASSESSMENT_QUEUE,
  phoneAssessmentDedupKey,
  describePhoneRuntimeConfig,
  loadPhoneDialMinGapSec,
  loadPhoneDueStarvationAlertSec,
  loadPhoneDueModes,
  loadPhoneRuntimeConfig,
  type PhoneDueModes,
  type PhoneRuntimeConfig,
} from './config.js';
import { createPhoneDueRpcReader, type PhoneDueRpcReader } from './due-read.js';
import { composeUrgentRead } from './urgent-read.js';
import { createPhoneDialPace } from './dial-pace.js';
// M064: the caller-line pool and the dial stamp (both off unless their env
// switch is `on`), and the re-dial slot applied to the legacy read when it is
// the fallback of a failed dialable read.
import {
  createPhoneCallerLinePool,
  createPhoneDialStamp,
  type PhoneCallerLinePool,
  type PhoneDialStamp,
} from '../../integrations/phone-caller-lines/pool.js';
import { createRetrySlotHeldRead, withRetrySlotFallback } from './retry-slot-fallback.js';
import { createPhoneDialHandler, type PhoneDialJobOutcome } from './dial-handler.js';
import { createPhoneAssessmentHandler } from './assessment-handler.js';
import {
  createPhoneRuntimeReader,
  PHONE_SESSION_MODE,
  RESUMABLE_SESSION_STATUSES,
  type PhoneRuntimeReader,
} from './read.js';
import { createPhoneRoomClients } from './livekit-clients.js';
import {
  PHONE_DUE_HELD,
  createPhoneDueStarvationTracker,
  phoneDueDiagSummary,
  phoneDueHeldNobodyDialled,
  phoneDueHeldSummary,
  runPhoneDuePass,
  type PhoneDueResult,
  type PhoneDueStarvationState,
  type PhoneSessionPort,
} from './due-loop.js';
// M045 S5b: the phone loops under the work probe (PHONE_PROBE, default off).
import { createPhoneProbe } from './probe.js';
import type { ProbeGate } from '../work-probe/index.js';

export interface PhoneRuntimeOptions {
  readonly config?: PhoneScreeningConfig;
  readonly runtimeConfig?: PhoneRuntimeConfig;
  readonly dialConfig?: PhoneDialConfig;
  readonly client?: SupabaseClient;
  readonly queue?: Queue;
  readonly owner?: string;
  readonly reader?: PhoneRuntimeReader;
  readonly stores?: PhoneStores;
  readonly scheduler?: { readonly random?: () => number };
  /**
   * 0114 (C10d). The starvation alert threshold in seconds. Defaults to
   * `PHONE_DUE_STARVATION_ALERT_SEC` (1800, clamped 300..21600).
   */
  readonly starvationAlertSec?: number;
  /**
   * The minimum gap between ordinary dials, in seconds; 0 is off. Defaults to
   * `PHONE_DIAL_MIN_GAP_SEC` (0, clamped 0..600).
   */
  readonly dialMinGapSec?: number;
  /**
   * 0114 (C10d). The clock the starvation tracker measures episodes with, in
   * epoch ms. Defaults to the host clock; injected so a test can drive an
   * episode across its threshold without waiting half an hour.
   */
  readonly starvationClock?: () => number;
  /**
   * M045 S5a (0186). Which reads the due pass makes. Defaults to
   * `PHONE_DUE_GATE_MODE` / `PHONE_DUE_READ_MODE`, both today's reads unless
   * set to `gate` / `dialable`.
   */
  readonly dueModes?: PhoneDueModes;
  /** M045 S5a. The 0186 RPC reads; built from `client` when absent. */
  readonly dueReader?: PhoneDueRpcReader;
  /**
   * M045 S5b. Where PHONE_PROBE and the work-probe knobs are read (default `process.env`), and the
   * probe gate's clock (default the host clock). Injected so a test can drive both.
   */
  readonly probeSource?: NodeJS.ProcessEnv;
  readonly probeNow?: () => number;
  /**
   * Call now (0214). Asked once per due pass; true lets the pass read the
   * urgent queue (`list_phone_call_now_due`) between two dials. Absent or
   * false: the pass is given no urgent reader and is today's exactly.
   * index.ts passes the Ashby partner call-now switch.
   */
  readonly callNowEnabled?: () => boolean;
  /**
   * M053 WhatsApp tap to call (0230). Asked once per due pass, like
   * `callNowEnabled`; true adds the WhatsApp tap read (`list_phone_wa_tap_due`)
   * to the urgent read, taps first (`urgent-read.ts`). Absent or false: no tap
   * read. With both switches off the pass has no urgent reader, as today.
   * index.ts passes the WhatsApp tap env switch (`WHATSAPP_TAP_ENABLED`).
   */
  readonly waTapEnabled?: () => boolean;
  /**
   * M063 WhatsApp-booked calls (0246). Asked once per due pass, like
   * `waTapEnabled`; true adds the booked-call read (`list_phone_wa_book_due`)
   * to the urgent read (after taps, before Call now) and lets the urgent lane
   * offer a `scheduled` row once its slot has started (`urgentScheduled`).
   * Absent, false or a throw: no book read, the pass is today's. index.ts
   * passes the WhatsApp book env arm (`WHATSAPP_BOOK_ENABLED`).
   */
  readonly waBookEnabled?: () => boolean;
  /**
   * M064 call-back line (0253). Asked once per due pass, like
   * `waBookEnabled`; true adds the call-back read (`list_phone_callback_due`)
   * to the urgent read as its FIRST half (press 1 on the call-back line).
   * Absent, false or a throw: no call-back read, the pass is today's. index.ts
   * passes the call-back config's `active` (`PLIVO_CALLBACK_ENABLED` plus a
   * valid key and base URL).
   */
  readonly callbackEnabled?: () => boolean;
  /**
   * M064. The caller-line pool and the dial stamp, injected by tests. Used
   * only while `dialConfig.callerPoolEnabled` / `dialConfig.dialStampEnabled`
   * is true (otherwise ignored, and the dial gets neither dep); built from
   * `client` when absent.
   */
  readonly callerLines?: PhoneCallerLinePool;
  readonly dialStamp?: PhoneDialStamp;
}

export interface PhoneRuntimeSnapshot {
  readonly lastDue: PhoneDueResult | null;
  readonly dialJobOutcomes: Readonly<Record<string, number>>;
  readonly lastReclaimed: number | null;
  readonly lastExpired: number | null;
  readonly lastReconciled: number | null;
  /** 0045. Engagements rolled onto a new IST day by the last day-roll pass. */
  readonly lastRolled: number | null;
  /**
   * 0095. Engagements released for their SECOND dial of the same IST day.
   *
   * Distinct from `lastRolled` because a same-day release and a day roll are
   * different events, and an operator watching the ladder needs to tell a
   * five-hour retry from a new day.
   */
  readonly lastSameDayReleased: number | null;
  /**
   * 0096. Orphan `waiting` sessions terminalized by the last pass.
   *
   * The shape nothing else could see: `ensureSession` writes the session row
   * BEFORE admission runs, so a refused dial strands it with no attempt for
   * ever — and a later dial that ADOPTS it claims a worker lease that only a
   * terminal session can release. A non-zero number here is the pool being
   * given back, so it is published separately rather than folded into
   * `lastStranded` (an engagement pointing at an already-terminal session) or
   * `lastPartialFinalized` (a call that ran and was not scored).
   */
  readonly lastOrphanExpired: number | null;
  /** 0045. Stranded engagements resolved — completed plus truthfully failed. */
  readonly lastStranded: number | null;
  /**
   * 0071 / X5b. Sessions driven terminal by the last stranded-recording pass
   * so a crashed call's recording could finalize. Distinct from lastStranded.
   */
  readonly lastRecStranded: number | null;
  /**
   * 0072. Sessions the last partial-finalize pass drove `in_progress ->
   * completed` (candidate hangup / network drop / worker crash), each of which
   * fired the MP3 promotion and had partial scoring enqueued. Distinct from
   * lastRecStranded: this selects on the session being ENDED, drives to
   * `completed` (not `expired`), and enqueues a scorecard.
   */
  readonly lastPartialFinalized: number | null;
  /**
   * Sweeps whose LAST run answered with a non-`ok` RPC status, by name.
   *
   * Separate from the counts on purpose. A count of `0` means the sweep ran
   * and found nothing; a `null` count with a flag here means it did not run.
   * Collapsing the two would let a sweep that has silently stopped report as
   * a healthy idle one.
   */
  readonly sweepNotOk: Readonly<Record<string, boolean>>;
  /**
   * 0114 (C10d). The due-loop starvation episode, as this process observed it.
   * Optional so hand-built snapshots (test doubles) stay valid; the real
   * runtime always carries it.
   */
  readonly dueStarvation?: PhoneDueStarvationState;
  /**
   * M045 S5a. Passes that fell back to today's reads because the switched-on
   * read failed, by which read. Optional for hand-built snapshots.
   */
  readonly dueFallbacks?: { readonly gate: number; readonly read: number };
}

export interface PhoneRuntimeHandle {
  /**
   * The cadence knobs this process actually resolved, as integers.
   *
   * Carried on the handle rather than re-read at the health surface because
   * the values that matter to an operator are the ones this process CLAMPED
   * and is running with, not whatever the environment says now. A knob edited
   * after boot does not take effect until a restart, and a surface that read
   * the environment would report the edit as though it had.
   */
  readonly config: Readonly<Record<string, number>>;
  readonly scheduler: LoopSchedulerHandle;
  readonly runner: QueueRunnerHandle;
  readonly queue: Queue;
  readonly loopIntervalsMs: Readonly<Record<string, number>>;
  /**
   * M045 S5b. The work-probe gate of every phone loop, or null with PHONE_PROBE off (every loop
   * exactly as before). Handed to the work probe by the composition root.
   */
  readonly probeGate?: ProbeGate | null;
  snapshot(): PhoneRuntimeSnapshot;
  tickAll(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * The session port. Adopts a reusable phone session, else mints one and moves
 * it to `waiting` carrying its deterministic room name — the exact shape
 * `start_phone_assessment` verifies before it will bind anything.
 */
/**
 * The two writes this package performs, injectable.
 *
 * They were module-level imports, which made `createPhoneSessionPort` — the
 * ONLY function in `lib/phone-runtime/` that writes to a table — untestable,
 * and it went untested. Deleting the `transitionSession` call left every one
 * of the package's tests green while the shipped runtime would have handed
 * `dialPhoneAttempt` a session with no `external_call_id`, placed the call to
 * a real person, and had `start_phone_assessment` refuse it
 * `session_binding_mismatch`: the person picks up and the screening cannot
 * start. A seam is the difference between that and a red test.
 */
export interface PhoneSessionWriter {
  createSession: typeof createSession;
  transitionSession: typeof transitionSession;
}

/**
 * Why `ensureSession` handed the due pass no session (M009 E1).
 *
 * The due loop counts every such engagement as `no_session` and that
 * vocabulary is deliberately unchanged — but on its own it could not tell
 * "the engagement's bound session is dead" (E3/E4 territory, by design) from
 * "our insert hit the engagement-claim index" (E1, a bug), and the outage E1
 * caused was reconstructed from timestamps because the 23505 was masked.
 *   existing_terminal         the session named on the engagement is terminal
 *                             or gone; never re-minted here, by design.
 *   existing_room_unverified  it is live but does not carry its own room name.
 *   insert_failed             `createSession` failed; `pgCode` when known.
 *   provision_cas_failed      a `created -> waiting` CAS failed and the row
 *                             is (or may be) still sitting in `created`.
 */
export type PhoneSessionUnavailableReason =
  | 'existing_terminal'
  | 'existing_room_unverified'
  | 'insert_failed'
  | 'provision_cas_failed';

export interface PhoneSessionUnavailable {
  readonly reason: PhoneSessionUnavailableReason;
  /** The engagement id — a UUID, not PII. */
  readonly engagementId: string;
  /** A five-character SQLSTATE, only when the driver reported one. */
  readonly pgCode?: string;
}

/**
 * 0114 — a coverage figure for the partial-finalize log tag: an integer in
 * [-1, 999], with -1 meaning unknown. Bounded so the composite tag can never
 * outgrow the logger's 64-character SAFE_IDENT cap (a value that overflows is
 * dropped whole, taking every other signal in the tag with it).
 */
export function boundedCount(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value < 0) return -1;
  return Math.min(Math.trunc(value), 999);
}

/**
 * 0114 (C5) — the one `phone_expire_sweep` count line for an expiry pass, or
 * `null` when there is nothing to say (a non-`ok` answer, or every count 0).
 *
 * Counts only: no engagement, appointment, candidate or session id, no phone,
 * no name, no room. Each count is clamped by `boundedCount` to [-1, 999]
 * (-1 = the key was absent, e.g. a pre-0114 database answering without
 * `held`/`released`), so the worst case
 * `phone_expire_sweep:x999:h999:r999` is 34 characters, well under the
 * logger's 64-character SAFE_IDENT cap, and can never reach the logger's
 * ten-consecutive-digit phone guard.
 */
export function phoneExpireSweepMeta(result: {
  readonly status: string;
  readonly expired?: number;
  readonly held?: number;
  readonly released?: number;
}): { error_type: 'phone_expire_sweep'; error_category: string } | null {
  if (result.status !== 'ok') return null;
  const expired = boundedCount(result.expired ?? null);
  const held = boundedCount(result.held ?? null);
  const released = boundedCount(result.released ?? null);
  if (expired <= 0 && held <= 0 && released <= 0) return null;
  return {
    error_type: 'phone_expire_sweep',
    error_category: `phone_expire_sweep:x${expired}:h${held}:r${released}`,
  };
}

const LOG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOG_SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * The one log line for a `null` from `ensureSession`, shaped for the
 * repository logger's allowlist.
 *
 * The logger accepts a closed key set and a closed event catalogue (with a
 * Python twin that must stay in parity), so the reason, the engagement id
 * and the SQLSTATE travel the way every other phone-runtime diagnostic does,
 * in two SAFE_IDENT-shaped fields (each capped at 64 characters):
 *   error_type      `phone_session_unavailable:<reason>` — at most 50;
 *                   grep the prefix for every null, the suffix for one kind.
 *   error_category  `e.<engagement uuid>[:pg.<sqlstate>]` — at most 47.
 * Split this way so no combination can overflow the bound and be dropped
 * whole. Both identifiers are re-validated here, so nothing but a UUID and a
 * SQLSTATE can ever be spliced in; anything else is left out.
 *
 * One edge is handled on purpose: the logger drops any value containing ten
 * consecutive digits (its phone-number guard), and a UUID's last group can
 * be twelve. Such an id is left out rather than let it cost the SQLSTATE
 * riding in the same field.
 */
export function phoneSessionUnavailableMeta(
  event: PhoneSessionUnavailable,
): { error_type: string; error_category?: string } {
  const parts: string[] = [];
  if (LOG_UUID_RE.test(event.engagementId) && !/\d{10,}/.test(event.engagementId)) {
    parts.push(`e.${event.engagementId.toLowerCase()}`);
  }
  if (event.pgCode !== undefined && LOG_SQLSTATE_RE.test(event.pgCode)) {
    parts.push(`pg.${event.pgCode}`);
  }
  const errorType = `phone_session_unavailable:${event.reason}`;
  return parts.length === 0
    ? { error_type: errorType }
    : { error_type: errorType, error_category: parts.join(':') };
}

function defaultSessionUnavailableSink(): (event: PhoneSessionUnavailable) => void {
  const logger = createLogger('phone-runtime');
  return (event) => {
    logger.info('unknown_event', phoneSessionUnavailableMeta(event));
  };
}

/** The SQLSTATE riding on a `createSession` error, if any. */
function insertPgCode(error: unknown): string | undefined {
  const code = (error as { pgCode?: unknown } | null)?.pgCode;
  return typeof code === 'string' && LOG_SQLSTATE_RE.test(code) ? code : undefined;
}

export function createPhoneSessionPort(
  reader: PhoneRuntimeReader,
  writer: PhoneSessionWriter = { createSession, transitionSession },
  onUnavailable: (event: PhoneSessionUnavailable) => void = defaultSessionUnavailableSink(),
): PhoneSessionPort {
  /**
   * Every `return null` goes through here, so "exactly one reason line per
   * null" is a property of the shape rather than of remembering. The sink is
   * diagnostics only: a throwing one must not change what the pass decides.
   */
  function unavailable(
    engagementId: string,
    reason: PhoneSessionUnavailableReason,
    pgCode?: string,
  ): null {
    try {
      onUnavailable(pgCode === undefined
        ? { reason, engagementId }
        : { reason, engagementId, pgCode });
    } catch {
      // Diagnostics must never affect the tick.
    }
    return null;
  }

  /**
   * Abandon a half-provisioned `created` row so it stops occupying the
   * engagement's live slot in `uq_call_sessions_phone_engagement`.
   *
   * `created -> cancelled` is a legal edge (session-lifecycle) and a CAS, so
   * it can only ever cancel a row that is STILL `created`: a row a concurrent
   * pass has meanwhile moved to `waiting` — the only state this port ever
   * returns — conflicts and is left alone. `duplicate_session` is the
   * cancellation reason that says what happened: it is being superseded by
   * a fresh session for the same engagement.
   */
  async function abandon(sessionId: string): Promise<boolean> {
    const cancelled = await writer.transitionSession(
      sessionId,
      'created',
      'cancelled',
      'duplicate_session',
    );
    return cancelled.ok;
  }

  return {
    async ensureSession(input): Promise<string | null> {
      // ── The session already named on the engagement ──────────────────
      // VERIFIED, not trusted. This path used to return the column outright
      // while the adoption path below status-filtered and checked the room
      // name — so the two disagreed about what a usable session is, and the
      // disagreement was not academic: an engagement sitting in `reconnecting`
      // whose session had gone terminal would be handed that dead session,
      // dialled, answered by a real person, and then refused by
      // `start_phone_assessment` with `session_not_active`. A call that could
      // never have gone anywhere, charged against a reconnect budget that is
      // spent AT THE GRANT.
      //
      // UNCHANGED BY M009 E1, deliberately: a terminal (or missing) bound
      // session still returns null and NEVER mints. That case is a scored or
      // interrupted conversation, and redialling it into a fresh session is
      // E3/E4's decision, not this port's. It is now merely LOGGED. A row that
      // no longer exists is reported as `existing_terminal` too: operationally
      // it is the same fact — the named session can never be resumed.
      if (input.existingSessionId !== null) {
        const existing = await reader.readSessionForReuse({
          sessionId: input.existingSessionId,
        });
        if (
          existing === null
          || !(RESUMABLE_SESSION_STATUSES as readonly string[]).includes(existing.status)
        ) {
          return unavailable(input.engagementId, 'existing_terminal');
        }
        if (!existing.roomVerified) {
          return unavailable(input.engagementId, 'existing_room_unverified');
        }
        return input.existingSessionId;
      }

      // ── Adoption, scoped to THIS engagement ──────────────────────────
      // `call_sessions` carries no engagement column, so the candidate is the
      // only key available for the lookup — and the candidate is NOT unique
      // per engagement. `uq_phone_engagements_application` keys an engagement
      // to an application link and `idx_phone_engagements_candidate` is
      // deliberately not unique, so one person applying to two roles has two
      // engagements with two independent no-answer budgets and two
      // independent IST-day slots. Adopting by candidate alone would hand
      // both the same session: two SIP legs into one room, and
      // `start_phone_assessment` binding one session to two engagements, so
      // only one of them could ever complete.
      //
      // The guard is the ownership check. A session some OTHER engagement has
      // already bound is not adoptable; this engagement mints its own.
      // Adoption is allowed only where it is UNAMBIGUOUS. Two guards, and the
      // first is the one that matters: `engagementOwningSession` can only see
      // a session some engagement has already BOUND, and the dangerous
      // session is usually unbound — engagement A dials, nobody answers, A
      // leaves an adoptable `waiting` session that nothing owns, and
      // engagement B adopts it. So a candidate with more than one live
      // engagement adopts nothing and mints its own session. An extra row is
      // the cheap direction; two SIP legs in one room is not.
      // THIS ENGAGEMENT'S OWN SESSION FIRST. Exact, so it is safe even with
      // several live engagements — and required, because
      // `uq_call_sessions_phone_engagement` allows at most ONE LIVE
      // (`created`/`waiting`/`in_progress`) session per engagement: while
      // this engagement has a live session, a second `createSession` for it
      // fails 23505. Since 0112 the index is live-only, so a session that has
      // gone TERMINAL (e.g. the 0096 orphan sweep expiring a 4 h-old
      // `waiting` row, which keeps its claim as history) no longer blocks the
      // mint below. Before 0112 it did, and that took every no-answer
      // engagement whose retry came after the sweep out of the dial loop,
      // permanently and silently.
      const mine = await reader.findSessionForEngagement({
        engagementId: input.engagementId,
      });
      if (mine !== null) return mine;

      // ── THIS ENGAGEMENT'S OWN HALF-PROVISIONED SESSION (M009 E1) ─────
      // `findSessionForEngagement` rejects a `created` row with no room name,
      // yet the live-only index still counts it, and no sweep reaps
      // `created`. So a mint whose `created -> waiting` CAS once failed would
      // wedge the engagement exactly as the old index did. Finish that
      // provisioning — the same CAS the mint path runs, with the same
      // deterministic room — or, if it cannot be finished, cancel the row so
      // the slot frees and fall through to adoption/mint.
      if (reader.findUnprovisionedSessionForEngagement !== undefined) {
        const stale = await reader.findUnprovisionedSessionForEngagement({
          engagementId: input.engagementId,
        });
        if (stale !== null) {
          const finished = await writer.transitionSession(
            stale,
            'created',
            'waiting',
            undefined,
            { external_call_id: phoneRoomName(stale) },
          );
          if (finished.ok) return stale;
          // Could not cancel either: the row may still hold the live slot,
          // so a mint would only 23505. Skip this pass; a concurrent pass
          // that won the CAS leaves a `waiting` row the next pass reuses.
          if (!(await abandon(stale))) {
            return unavailable(input.engagementId, 'provision_cas_failed');
          }
        }
      }

      const liveEngagements = await reader.countLiveEngagements({
        candidateId: input.candidateId,
      });
      if (liveEngagements <= 1) {
        const adopted = await reader.findReusableSession({
          candidateId: input.candidateId,
          engagementId: input.engagementId,
        });
        if (adopted !== null) {
          const owner = await reader.engagementOwningSession({ sessionId: adopted });
          if (owner === null || owner === input.engagementId) return adopted;
        }
      }

      const created = await writer.createSession({
        candidate_id: input.candidateId,
        role_id: input.roleId,
        mode: PHONE_SESSION_MODE,
        provider: 'livekit',
        phone_engagement_id: input.engagementId,
      });
      if (created.error !== null || created.data === null) {
        // A 23505 here is a concurrent pass that minted first (the next pass
        // reuses its row) — or, if it repeats, an E1-class claim conflict.
        // The SQLSTATE is what tells those apart from everything else.
        return unavailable(
          input.engagementId,
          'insert_failed',
          insertPgCode(created.error),
        );
      }

      const sessionId = created.data.id as string;
      // `created` -> `waiting` AND the room name in one CAS. A session without
      // `external_call_id` set to its own room can never start an assessment,
      // so leaving it half-provisioned would be worse than not creating it.
      const moved = await writer.transitionSession(
        sessionId,
        'created',
        'waiting',
        undefined,
        { external_call_id: phoneRoomName(sessionId) },
      );
      if (moved.ok) return sessionId;
      // Still null either way — this pass has no usable session — but try to
      // cancel first so the row cannot wedge the engagement. If the cancel
      // also fails, the recovery above finishes or cancels it next pass.
      await abandon(sessionId);
      return unavailable(input.engagementId, 'provision_cas_failed');
    },
  };
}

/**
 * The `didWork` answer of a loop whose INTERVAL IS A CORRECTNESS BOUND rather
 * than a preference.
 *
 * ── WHY NOT `intervalMsFor`, WHICH IS THE OBVIOUS SEAM ────────────────
 * `SchedulerLoopConfig.intervalMsFor` exists and is real, but it was read
 * before it was relied on, and it does NOT do this job. It replaces the BASE
 * handed to `nextPollDelayMs(base, idle, random)`; the idle exponent is then
 * applied to whatever it returned, so a loop that must not drift cannot be
 * pinned by it without re-deriving the scheduler's own idle bookkeeping out
 * here — a second copy of a rule that lives one module away, which is the
 * pattern this package spends most of its comments avoiding.
 *
 * `didWork` is the input the scheduler ACTUALLY consults when it decides
 * whether to back off, so that is the input these two loops answer. It means
 * "hold the base cadence", and the delay becomes
 * `nextPollDelayMs(base, 0, random)` = `base · [0.5, 1.0)` — bounded ABOVE by
 * the loop's own configured interval, which is the property both bounds below
 * are stated in terms of and `phone-runtime-loops.test.ts` measures.
 *
 * ── IT IS RETURNED ONLY BY A TICK THAT ACTUALLY SUCCEEDED ────────────
 * A throwing tick never reaches this value at all: `didWork` stays false and
 * the scheduler backs off as before. But a throw is NOT the only way a pass
 * fails. `runPhoneDuePass` answers `status: 'halted'` without throwing when
 * the `phone_control` singleton is missing or unreadable, and every sweep RPC
 * can answer a non-`ok` status without throwing. An earlier revision returned
 * this constant unconditionally, and the comment here claimed only throws
 * mattered — so with the control row absent the due loop re-ran the halt and
 * backlog reads every ~7.5-15 s, on every replica, for the whole length of an
 * incident, instead of backing off to the 60 s ceiling.
 *
 * So every site below pairs it with `false` on the failing branch. The
 * reconnect-priority intent of M-2/M-4 is untouched, because that intent is
 * about a SUCCESSFUL pass that found nothing to do — `status: 'ok'` with
 * `dialing: 0`, `reclaimed: 0` — which still holds the base cadence.
 */
const HOLD_BASE_CADENCE = true;

/**
 * The `didWork` answer of a tick that did NOT succeed: let the scheduler back
 * off. Named so the two branches read as a pair at every site rather than as
 * a bare boolean whose polarity has to be re-derived.
 */
const ALLOW_IDLE_BACKOFF = false;

/**
 * M045 S3. Every loop of THIS runtime keeps today's 60 s idle ceiling under
 * SCHEDULER_INTERVAL_MODE=honor: its cadences are correctness bounds reasoned
 * against that ceiling (`config.ts`, "THE ONE CORRECTNESS BOUND"), so honor
 * changes none of them. (Outside this runtime, honor does let the phone voice
 * app's backstop machine reaper in worker-orchestration rest its 90 s
 * interval instead of 30 to 60 s; the 15 s prompt release is unchanged.)
 * Two loops can be woken, and only with LOOP_WAKE_MODE=on AND
 * PHONE_WAKE_MODE=on (default off): `phone-due` on `phone:due` (an engagement
 * may have become dialable, or a call ended and freed a fleet slot) and
 * `phone-dial` on its queue. With PHONE_WAKE_MODE off no phone loop
 * subscribes at all. Nothing else about any loop is touched.
 */
export const PHONE_LOOP_IDLE_CEILING_MS = 60_000;

/** M045 S5b. Which `sweepNotOk` flag (health's `sweeps_not_ok`) each loop's run sets. */
const PHONE_LOOP_FAULT_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'phone-reclaim': 'reclaim',
  'phone-maintain': 'expire',
  'phone-reconcile': 'reconcile',
  'phone-dayroll': 'dayroll',
  'phone-sameday': 'sameday',
  'phone-orphansess': 'orphansess',
  'phone-stranded': 'stranded',
  'phone-recstrand': 'recstrand',
  'phone-partial-finalize': 'partialfin',
});
const PHONE_LOOP_WAKE_KEYS: Readonly<Record<string, readonly WakeKey[]>> = Object.freeze({
  'phone-due': ['phone:due'],
  'phone-dial': ['queue:phone.dial'],
});
export function phoneLoopWiring(
  loops: SchedulerLoopConfig[],
  phoneWakesOn: boolean = phoneWakeMode() === 'on' && loopWakeMode() === 'on',
): SchedulerLoopConfig[] {
  return loops.map((loop) => ({
    ...loop,
    idleCeilingMs: PHONE_LOOP_IDLE_CEILING_MS,
    ...(phoneWakesOn && PHONE_LOOP_WAKE_KEYS[loop.name] ? { wakeKeys: PHONE_LOOP_WAKE_KEYS[loop.name] } : {}),
  }));
}

export function createPhoneRuntime(
  options: PhoneRuntimeOptions = {},
): PhoneRuntimeHandle | null {
  const config = options.config ?? loadPhoneScreeningConfig();
  // THE GATE. Both switches, and nothing below this line runs without them.
  if (!isPhoneRuntimeActive(config)) return null;

  const runtimeConfig = options.runtimeConfig ?? loadPhoneRuntimeConfig();
  const dialConfig = options.dialConfig ?? loadPhoneDialConfig();
  const logger = createLogger('phone-runtime');
  const agentJoinObservationSink = createAgentJoinObservationSink(logger);
  // M009 E2. The targeted-dispatch join wait is CLAMPED so the worker-ready
  // gate plus the join still fit inside the admission lease; when the lease is
  // too short for even the floor, every targeted dial would spend lease the
  // reclaimer is entitled to take back. Say so ONCE, at boot, as an event kind
  // only (no values) — the same inputs `dial.ts` uses per dial, so the warning
  // and the behaviour cannot disagree. The gate ceiling is the Fly start wait
  // PLUS the ready poll (60 + 120), not the ready poll alone. Inert on the
  // healthy defaults (240 - 180 - 5 = 55 >= 20).
  warnPhoneAgentJoinBudgetOnce(
    effectivePhoneAgentJoinTimeoutSec({
      configuredSec: dialConfig.agentJoinTimeoutSec,
      originateLeaseSec: config.leaseSeconds,
      workerReadyTimeoutSec: PHONE_WORKER_GATE_CEILING_SEC,
    }),
    (kind) => logger.info('unknown_event', { error_type: kind }),
  );
  const client = options.client ?? (supabase as unknown as SupabaseClient);
  const queue = options.queue ?? new Queue(new PgAdapter(client), { defaultMaxAttempts: 5 });
  // ── THE OWNER MUST BE UNIQUE PER PROCESS, NOT PER PID ──────────────
  // `phone-${process.pid}` alone is `phone-1` in every container: the API is
  // PID 1 under Docker and Kubernetes. `claim_phone_sweep` renews when the
  // owner matches, so every replica would read its own owner back and every
  // replica would win — the claim table would buy exactly nothing in the
  // deployment shape it was written for.
  const owner = options.owner
    ?? `phone-${process.pid}-${randomUUID().slice(0, 8)}`;
  const stores = options.stores ?? createPhoneStores(client as never);
  const reader = options.reader ?? createPhoneRuntimeReader(client);
  const readStore = createPhoneReadStore(client as never);
  // M045 S5a (0186): the due pass's halt and due reads. Both default to
  // today's; the RPC reader is built either way (it only holds the client)
  // and is called only when its switch is on.
  const dueModes = options.dueModes ?? loadPhoneDueModes();
  const dueReader = options.dueReader ?? createPhoneDueRpcReader(client);
  if (dueModes.gate !== 'backlog' || dueModes.read !== 'legacy') {
    // Once, at boot, and only when a switch is on: which reads this process
    // makes. Two closed codes, nothing else.
    logger.info('unknown_event', {
      error_type: 'phone_due_modes',
      error_category: `gate.${dueModes.gate}:read.${dueModes.read}`,
    });
  }
  // ── M064: THE CALLER-LINE POOL AND THE DIAL STAMP, BUILT ONCE ──────────
  // Each only while its switch is on (`PHONE_CALLER_POOL`, `PHONE_DIAL_STAMP`,
  // read by `loadPhoneDialConfig`); off, nothing is built and the dial is
  // handed neither dep below, so its deps are today's exactly. Neither factory
  // reads anything at construction. A stamp that does not answer `stamped` is
  // one warning with a closed code; it never changes the dial.
  const callerLines = dialConfig.callerPoolEnabled === true
    ? (options.callerLines ?? createPhoneCallerLinePool(client)) : undefined;
  const dialStamp = dialConfig.dialStampEnabled === true
    ? (options.dialStamp ?? createPhoneDialStamp(client, { onAnswer: (code) =>
      logger.warn('unknown_event', { error_type: code, error_category: 'phone_dial_stamp' }) }))
    : undefined;
  if (process.env.PHONE_CALLER_POOL === 'on' && dialConfig.bounceMode) {
    // Once, at boot: bounce mode dials its own trunk, so the pool is ignored.
    logger.warn('unknown_event', {
      error_type: 'phone_caller_pool_ignored',
      error_category: 'phone_caller_pool_ignored_bounce',
    });
  }
  // ── M045 S5b: THE PHONE LOOPS UNDER THE WORK PROBE (PHONE_PROBE) ─────
  // Off (the default): `probe.wrap` hands back the very loops below, nothing
  // is tracked and nothing is read — today's runtime, byte for byte. On: see
  // probe.ts. The probe is told this process's own reads (the due read mode,
  // the M017 hold, the reconnect backoff, the partial-finalize grace, the
  // reconcile window), so its answer and these loops can never disagree.
  // Whether the reconcile sweep can run at all (its master switch and credentials), read once.
  const reconcileRuns = isPhoneWebhookActive(loadLiveKitPhoneConfig());
  const probe = createPhoneProbe({
    ...(options.probeSource ? { source: options.probeSource } : {}),
    ...(options.probeNow ? { now: options.probeNow } : {}),
    client,
    owner,
    queues: [PHONE_DIAL_QUEUE, PHONE_ASSESSMENT_QUEUE],
    // A dial-queue runner with jobs in flight keeps today's cadence (read at tick time).
    busyOf: (loop) => loop === 'phone-dial' && runner.inFlight() > 0,
    windowOpen: (at) => istWindowOpen(at),
    reconcileActive: () => reconcileRuns,
    params: () => ({
      phone_due_dialable: dueModes.read === 'dialable' ? 1 : 0,
      phone_exclude_phone_parsing: ashbyPhoneParsingEnabled() ? 0 : 1,
      phone_reconnect_backoff_seconds: config.reconnectBackoffSeconds,
      phone_partial_finalize_grace_seconds: runtimeConfig.partialFinalizeGraceSec,
      phone_reconcile_min_age_seconds: reconcileMinAgeSeconds(loadLiveKitPhoneConfig().phone.ringTimeoutSeconds),
      phone_reconcile_lookback_seconds: PHONE_RECONCILE_BOUNDS.lookbackSeconds.def,
    }),
    // Health must not go stale while the due pass sleeps: wake it once when the halt it last
    // published disagrees with the probe's copy of the switch, or a starvation episode is open.
    dueNeedsRefresh: (laneHalted) => starvation.state().starving
      || (lastDue !== null && lastDue.status !== 'disabled' && (lastDue.status === 'halted') !== laneHalted),
    // A sweep or claim that answered non-ok retries at today's cadence until it answers ok. Not the
    // reconcile while it is switched off (it answers `disabled` on every run: a standing state its
    // own health line reports, which no retry can clear).
    notOk: (loop) => {
      if (loop === 'phone-reconcile' && !reconcileRuns) return false;
      const key = PHONE_LOOP_FAULT_KEYS[loop];
      return key !== undefined && sweepNotOk[key] === true;
    },
  });
  // M045 S5b. With PHONE_PROBE on, the due pass's diagnostics line uses the
  // test gate the pass itself read moments earlier instead of reading it a
  // second time (design 1D). The pass's gate reads are wrapped to remember
  // the value they returned; with the switch off they are not wrapped at all.
  let passTestGate: Awaited<ReturnType<NonNullable<PhoneRuntimeReader['activeTestGate']>>> = null;
  const activeTestGate = reader.activeTestGate;
  const passReader: PhoneRuntimeReader = probe.enabled && activeTestGate !== undefined
    ? Object.assign(Object.create(reader) as PhoneRuntimeReader, {
      activeTestGate: async (input: { now: Date }) => {
        const gate = await activeTestGate.call(reader, input);
        passTestGate = gate;
        return gate;
      },
    })
    : reader;
  // M045 S5a. Fallbacks to today's reads, counted for the health view and
  // warned about at most once a minute per read (a fixed code, no ids).
  const dueFallbacks = { gate: 0, read: 0 };
  const fallbackWarnedAtMs = { gate: 0, read: 0 };
  const PHONE_DUE_FALLBACK_WARN_MS = 60_000;
  // Call now (0214). A throwing switch reads as off. A failed urgent read is
  // warned about at most once a minute (a fixed code, no ids).
  const callNowOn = (): boolean => {
    try {
      return options.callNowEnabled?.() === true;
    } catch {
      return false;
    }
  };
  // M053: the WhatsApp tap switch, read the same way (a throw reads as off).
  const waTapOn = (): boolean => {
    try {
      return options.waTapEnabled?.() === true;
    } catch {
      return false;
    }
  };
  // M063: the WhatsApp book arm, read the same way (a throw reads as off).
  const waBookOn = (): boolean => {
    try {
      return options.waBookEnabled?.() === true;
    } catch {
      return false;
    }
  };
  // M064: the call-back line's switch, read the same way (a throw reads as off).
  const callbackOn = (): boolean => {
    try {
      return options.callbackEnabled?.() === true;
    } catch {
      return false;
    }
  };
  let callNowWarnedAtMs = 0;
  const onCallNowReadFailed = (): void => {
    const nowMs = Date.now();
    if (callNowWarnedAtMs !== 0 && nowMs - callNowWarnedAtMs < PHONE_DUE_FALLBACK_WARN_MS) return;
    callNowWarnedAtMs = nowMs;
    logger.warn('unknown_event', {
      error_type: 'phone_due_call_now_read_failed',
      error_category: 'phone_due_call_now',
    });
  };
  // The separate call-back read and the dial gap's clock (2026-12-26). A failed
  // read is warned about at most once a minute each (a fixed code, no ids).
  const paceWarnedAtMs = { callbacks: 0, clock: 0 };
  const warnPaceRead = (kind: 'callbacks' | 'clock'): void => {
    const nowMs = Date.now();
    if (paceWarnedAtMs[kind] !== 0 && nowMs - paceWarnedAtMs[kind] < PHONE_DUE_FALLBACK_WARN_MS) return;
    paceWarnedAtMs[kind] = nowMs;
    logger.warn('unknown_event', {
      error_type: kind === 'callbacks' ? 'phone_due_callback_read_failed' : 'phone_dial_gap_read_failed',
      error_category: 'phone_dial_pace',
    });
  };
  // Built ONCE, not per pass: it remembers this process's last dial. At 0
  // (the default) it is not built, so nothing is read and nothing is held.
  const dialMinGapSec = options.dialMinGapSec ?? loadPhoneDialMinGapSec();
  const pace = dialMinGapSec > 0
    ? createPhoneDialPace({
      gapSec: dialMinGapSec,
      readLastDialStart: async () => {
        if (reader.lastDialStart === undefined) throw new Error('phone_runtime_last_dial_read_error');
        return reader.lastDialStart();
      },
      onReadFailed: () => warnPaceRead('clock'),
    })
    : undefined;
  if (pace !== undefined) {
    // Once, at boot, and only when it is on: the gap this process keeps.
    logger.info('unknown_event', {
      error_type: 'phone_dial_gap',
      error_category: `gap.${pace.gapSec}`,
    });
  }
  const onDueFallback = (kind: 'gate' | 'read'): void => {
    dueFallbacks[kind] += 1;
    const nowMs = Date.now();
    if (fallbackWarnedAtMs[kind] !== 0 && nowMs - fallbackWarnedAtMs[kind] < PHONE_DUE_FALLBACK_WARN_MS) return;
    fallbackWarnedAtMs[kind] = nowMs;
    logger.warn('unknown_event', {
      error_type: kind === 'gate' ? 'phone_due_gate_fallback' : 'phone_due_read_fallback',
      error_category: 'phone_due_fallback',
    });
  };
  // ── M064 (0251): THE RE-DIAL SLOT ON THE FALLBACK READ ─────────────────
  // Only in `dialable` mode, where the legacy read runs only as the fallback
  // of a failed `list_phone_due` read (and under a test gate, which the
  // wrapper leaves alone): the wrapper drops the eligible rows the slot holds
  // now (`phone_retry_slot_held_ids`), so one failed pass cannot bring the
  // 09:00 re-dial burst back. A normal pass never calls it. Built ONCE here,
  // never inside the pass, because it remembers the last switch value it read
  // across passes (a wrapper built per pass would forget it and fail open).
  // Legacy mode: no wrapper, the pass gets `passReader` itself. Its two
  // warnings are throttled like the fallback warnings above (a fixed code; the
  // count rides in the category, as the stuck-session warning does).
  const slotFallbackWarnedAtMs = { held: 0, failed: 0 };
  const warnSlotFallback = (kind: 'held' | 'failed', category: string): void => {
    const nowMs = Date.now();
    if (slotFallbackWarnedAtMs[kind] !== 0
      && nowMs - slotFallbackWarnedAtMs[kind] < PHONE_DUE_FALLBACK_WARN_MS) return;
    slotFallbackWarnedAtMs[kind] = nowMs;
    logger.warn('unknown_event', {
      error_type: kind === 'held' ? 'phone_due_fallback_redials_held' : 'phone_due_fallback_slot_unreadable',
      error_category: category,
    });
  };
  const slotReader: PhoneRuntimeReader = dueModes.read === 'dialable'
    ? withRetrySlotFallback(passReader, createRetrySlotHeldRead(client), {
      onHeld: (count) => warnSlotFallback('held', `held.${Math.min(999_999, Math.trunc(count))}`),
      onFailed: () => warnSlotFallback('failed', 'phone_due_fallback'),
    })
    : passReader;
  // M045 S5a. In `dialable` mode a due engagement bound to a dead session is
  // dropped by the read instead of being refused (and logged) every pass, so
  // its count is read and warned about here: at most once every 10 minutes,
  // and only when above zero. Numbers only.
  const PHONE_DUE_STUCK_WARN_MS = 600_000;
  let stuckCheckedAtMs = 0;
  const warnStuckSessions = async (): Promise<void> => {
    if (dueModes.read !== 'dialable') return;
    const nowMs = Date.now();
    if (stuckCheckedAtMs !== 0 && nowMs - stuckCheckedAtMs < PHONE_DUE_STUCK_WARN_MS) return;
    stuckCheckedAtMs = nowMs;
    try {
      const stuck = await dueReader.stuckSessions();
      if (stuck > 0) {
        // The count rides in the category, clamped to six digits like the
        // diagnostic summary (the logger's numeric fields are typed for other
        // meanings, and ten digits in a row read as a number to its filter).
        logger.warn('unknown_event', {
          error_type: 'phone_due_stuck_sessions',
          error_category: `stuck.${Math.min(999_999, Math.trunc(stuck))}`,
        });
      }
    } catch {
      // Diagnostics must never affect the tick; the next window tries again.
    }
  };

  const dialJobOutcomes: Record<string, number> = {};
  let lastDue: PhoneDueResult | null = null;
  // 0114 (C10d). A pass that answers `ok`, examines rows and can dial none
  // for a machinery reason is STARVING; see `PHONE_DUE_CODE_CLASS`.
  const starvationAlertSec = options.starvationAlertSec ?? loadPhoneDueStarvationAlertSec();
  const starvation = createPhoneDueStarvationTracker(starvationAlertSec);
  const starvationNow = options.starvationClock ?? ((): number => Date.now());
  let lastReclaimed: number | null = null;
  let lastExpired: number | null = null;
  let lastReconciled: number | null = null;
  // Whether the LAST run of each sweep answered with a non-`ok` status. Kept
  // apart from the counts because "swept, nothing to do" and "the sweep did
  // not happen" must reach the health surface as different answers.
  const sweepNotOk: Record<string, boolean> = {
    reclaim: false, expire: false, reconcile: false, dayroll: false, stranded: false,
    recstrand: false, partialfin: false, sameday: false, orphansess: false,
  };
  let lastRolled: number | null = null;
  let lastSameDayReleased: number | null = null;
  // 0096: orphan `waiting` sessions terminalized, each one a worker lease
  // that can finally be released.
  let lastOrphanExpired: number | null = null;
  let lastStranded: number | null = null;
  // 0114 (C2-P5): the late_superseded count last WARNED. The sweep recomputes
  // it on every pass and the operator cannot clear it (the row is terminal
  // and a newer cycle exists), so the warn fires only when the count changes.
  let lastLateSupersededWarned = 0;
  // 0125 §5c: the zero_answer_relabel_errors count last WARNED, latched the
  // same way (the heal pass re-counts a permanently failing relabel).
  let lastRelabelErrorsWarned = 0;
  // 0071 / X5b: sessions driven terminal so a crashed call's recording could
  // finalize. Kept apart from `stranded` (0045), which resolves the opposite
  // shape — an engagement pointing at an already-terminal session.
  let lastRecStranded: number | null = null;
  // 0072: sessions partial-finalized (ended non-terminally, driven to
  // `completed`, MP3 promoted + partial scoring enqueued) by the last pass.
  let lastPartialFinalized: number | null = null;

  /**
   * The bounded leader CLAIM in front of a fleet-wide sweep.
   *
   * Every replica runs every loop. For the DUE pass that is now harmless —
   * admission is globally serialised and, since 0045, candidate-guarded, so a
   * second replica's dial is REFUSED rather than duplicated. For a sweep it is
   * merely wasteful, and the waste scales with the fleet.
   *
   * This is a claim, NOT an election: it can expire while its holder is still
   * working, and then two replicas sweep at once. That is acceptable only
   * because every sweep behind it is idempotent — the day roll dedups on an id
   * scoped by engagement AND IST date, the stranded resolution dedups per
   * session. It bounds duplication; it does not establish exclusivity, and
   * nothing downstream may assume it does.
   *
   * Fails CLOSED: a claim we could not read is not a claim we hold.
   */
  const claimed = async (sweep: string): Promise<'mine' | 'theirs' | 'broken'> => {
    try {
      const result = await stores.claimSweep({
        sweep,
        owner,
        // The TTL must outlive the pass it guards, or the claim lapses while
        // its holder works and the bound it exists to provide is gone.
        ttlSeconds: Math.max(5, Math.ceil((runtimeConfig.expireMs * 2) / 1000)),
        now: new Date(),
      });
      if (result.status === 'ok') {
        // M045 S5b: released on stop under PHONE_PROBE (a no-op when off).
        probe.noteSweepHeld(sweep);
        return 'mine';
      }
      // ── `held_by_other` AND "the claim does not work" ARE NOT THE SAME ──
      // Collapsing them into one `false` is how a missed grant on
      // `claim_phone_sweep` silently disables BOTH new loops on EVERY
      // replica for ever — `day.rolled` never posted, the no-answer ladder
      // still ending at attempt 1 — while `/api/phone/health` reports
      // `sweeps_not_ok: []` and `status: ok`. This commit already hit a
      // missed revoke/grant pair once, on a different function.
      //
      // `held_by_other` is the NORMAL answer every replica but one hears on
      // every tick and must stay silent. Anything else is a fault.
      return result.status === 'held_by_other' ? 'theirs' : 'broken';
    } catch {
      return 'broken';
    }
  };

  /**
   * Apply a claim verdict to the sweep's published state.
   *
   * Returns whether the sweep should run. The COUNT is nulled in both
   * non-running cases, because a replica that has stopped sweeping must not
   * keep publishing the number from the last pass it did run — a stale `4`
   * reads as a sweep that worked minutes ago rather than one that has not
   * run in days. Symmetrically, a `theirs` verdict CLEARS the fault flag, so
   * a replica cannot report `degraded` for ever after the problem is fixed.
   */
  const applyClaim = (sweep: string, verdict: 'mine' | 'theirs' | 'broken'): boolean => {
    if (verdict === 'mine') return true;
    sweepNotOk[sweep] = verdict === 'broken';
    if (sweep === 'dayroll') lastRolled = null;
    if (sweep === 'sameday') lastSameDayReleased = null;
    if (sweep === 'orphansess') lastOrphanExpired = null;
    if (sweep === 'stranded') lastStranded = null;
    if (sweep === 'recstrand') lastRecStranded = null;
    if (sweep === 'partialfin') lastPartialFinalized = null;
    if (sweep === 'reconcile') lastReconciled = null;
    return false;
  };

  const credentials = {
    url: env.livekitUrl,
    apiKey: env.livekitApiKey,
    apiSecret: env.livekitApiSecret,
  };
  const roomClients = createPhoneRoomClients(credentials, dialConfig.agentName);

  // ── THE ON-DEMAND WORKER GATE, ARMED ONLY BEHIND THE MASTER FLAG ─────
  // phone-cost-and-scale-plan §2.3. When `env.workerOrchestration` is off
  // (the default), `workerGate` is undefined and every dial is byte-identical
  // to today: `dialPhoneAttempt` never consults a gate, claims no machine and
  // makes no Fly call. When it is on, the gate defers a dial that has no ready
  // worker (`worker_not_ready`) instead of dialling a candidate into a room
  // nothing will answer. The service is built once and shared; it is itself
  // inert unless the same flag is on, so this construction is also cheap and
  // safe on the off path — but we still only build it behind the flag so a
  // deploy with the flag off constructs no Fly client at all.
  const orchestrationService: WorkerOrchestrationService | null =
    env.workerOrchestration ? createDefaultWorkerOrchestrationService() : null;
  const workerGate: PhoneWorkerReadyGate | undefined =
    orchestrationService === null
      ? undefined
      : {
          app: PHONE_FLY_APP,
          ensureReadyWorker: (input) =>
            orchestrationService.ensureReadyWorker({
              app: input.app,
              pipeline: input.pipeline,
              sessionId: input.sessionId,
              epoch: input.epoch,
              // Gap 4: the phone gate raises the ready budget from the service
              // default (30s) to accommodate historical 15-25s+ worker boots.
              readyTimeoutSec: env.phoneWorkerReadyTimeoutSec,
            }),
          releaseWorker: (input) => orchestrationService.releaseWorker(input),
          // Gap 3: mark the lease busy the instant the dial reports success, so
          // the reaper has a second liveness signal beyond LiveKit room state.
          markBusy: (input) => orchestrationService.markBusy(input),
        };

  // ── THE CLAIM GATE, CACHED AND FAIL-CLOSED ───────────────────────────
  // The header of this file promised a `shouldClaim` that inverts recording's
  // fail-OPEN halt, and for one commit it promised it without passing one.
  // That is the worst of both: a reader concludes the queue loop is
  // halt-gated, and it is not. The gate is real now.
  //
  // Cached, because `shouldClaim` is consulted on every poll and its contract
  // requires a cheap consult. Fail-CLOSED, because the thing on the other
  // side of this lane's gate is a telephone call to a person, and the cost of
  // pausing a queue whose handler is a no-op is nothing at all.
  let haltCheckedAtMs = 0;
  let haltAdmits = false;
  const HALT_CACHE_MS = 5_000;
  const admitsClaims = async (queueName: string): Promise<boolean> => {
    // Scoring is post-call durable work. It must continue while the phone
    // dialing halt is raised; only the queue that can originate a new call is
    // controlled by the phone halt.
    if (queueName !== PHONE_DIAL_QUEUE) return true;
    const nowMs = Date.now();
    if (haltCheckedAtMs !== 0 && nowMs - haltCheckedAtMs < HALT_CACHE_MS) return haltAdmits;
    haltCheckedAtMs = nowMs;
    try {
      const backlog = await stores.backlog({ now: new Date() });
      // phone.dial is a spent, originate-free queue record. It is safe to
      // drain while halted; only the due/admission path can contact a provider.
      // Still fail closed when the control singleton cannot be read.
      haltAdmits = backlog.admission?.controlPresent === true;
    } catch {
      haltAdmits = false;
    }
    return haltAdmits;
  };

  const runner = createQueueRunner({
    queue,
    handlers: {
      [PHONE_DIAL_QUEUE]: createPhoneDialHandler({
        onOutcome: (outcome: PhoneDialJobOutcome) => {
          dialJobOutcomes[outcome] = (dialJobOutcomes[outcome] ?? 0) + 1;
        },
      }),
      [PHONE_ASSESSMENT_QUEUE]: createPhoneAssessmentHandler({ client }),
    },
    owner,
    shouldClaim: admitsClaims,
    leaseSeconds: runtimeConfig.jobLeaseSeconds,
    concurrency: 1,
    pollMs: runtimeConfig.dueMs,
    onEvent: (e) => {
      // Metadata only: queue name and a sanitized kind. Never a payload, never
      // an attempt id, never anything derived from a candidate.
      logger.info('unknown_event', {
        error_category: `phone_queue_${e.kind}`,
        error_type: e.queueName,
      });
    },
  });

  // The runtime's own logger carries the port's `phone_session_unavailable`
  // line, so it lands under the same component as `phone_due_skip`.
  const sessions = createPhoneSessionPort(
    reader,
    { createSession, transitionSession },
    (event) => {
      logger.info('unknown_event', phoneSessionUnavailableMeta(event));
    },
  );

  /**
   * THE LOOP SET, in one array.
   *
   * `loopIntervalsMs` below is DERIVED from it rather than written out a
   * second time. That is not tidiness: the reported cadence map and the armed
   * cadence were once two literals, and a loop welded to the wrong knob was
   * invisible to every name-level assertion. Deriving makes "the map says what
   * the scheduler was armed with" true by construction, and makes adding a
   * loop one entry rather than two edits that can disagree.
   */
  const loops: SchedulerLoopConfig[] = [
    {
      name: 'phone-dial',
      intervalMs: runtimeConfig.dueMs,
      tick: queueRunnerTick(runner),
    },
    {
      name: 'phone-due',
      intervalMs: runtimeConfig.dueMs,
      tick: async () => {
        const now = new Date();
        passTestGate = null; // M045 S5b: the gate THIS pass reads (when PHONE_PROBE is on)
        const result = await runPhoneDuePass(
          {
            config,
            // M045 S5b: `reader` itself unless PHONE_PROBE is on (then a view of it
            // that remembers the test gate it returns). M064: in `dialable` mode,
            // that reader with the re-dial slot on its fallback read (built once).
            reader: slotReader,
            stores,
            sessions,
            liveAppointmentStart: async (engagementId: string) => {
              const appointment = await readStore.getLiveAppointmentForEngagement(engagementId);
              return appointment?.startsAt ?? null;
            },
            // M017 kill switch: while it is off, the due read holds
            // `phone_parsing` engagements (reconnects still flow). Read per
            // pass rather than captured at construction.
            holdPhoneParsing: () => !ashbyPhoneParsingEnabled(),
            // M045 S5a (0186): honoured only when their switch is on.
            modes: dueModes,
            dueGate: probe.enabled
              ? async (input) => {
                // M045 S5b: remember the gate this read returned (PHONE_PROBE on only).
                const answer = await dueReader.dueGate(input);
                passTestGate = answer.testGate;
                return answer;
              }
              : (input) => dueReader.dueGate(input),
            listDialableDue: (input) => dueReader.listDialableDue(input),
            onFallback: onDueFallback,
            onCallbackReadFailed: () => warnPaceRead('callbacks'),
            ...(pace === undefined ? {} : { pace }),
            // Call now (0214) and the WhatsApp tap (0230, M053): one urgent
            // read, each half only while its own switch is on. Both off (or no
            // reader for an on half): no urgent reader, the pass is today's.
            // M063: the WhatsApp booked-call half only while WHATSAPP_BOOK_ENABLED;
            // `urgentScheduled` is set only when that half is composed (challenge M5).
            // M064: the call-back half (press 1 on the call-back line), FIRST when
            // composed, only while the call-back line is active; it never sets
            // `urgentScheduled`.
            ...(() => {
              const waBook = waBookOn() && dueReader.listWaBookDue !== undefined
                ? dueReader.listWaBookDue.bind(dueReader)
                : undefined;
              const urgent = composeUrgentRead(
                callNowOn() && dueReader.listCallNowDue !== undefined
                  ? dueReader.listCallNowDue.bind(dueReader)
                  : undefined,
                waTapOn() && dueReader.listWaTapDue !== undefined
                  ? dueReader.listWaTapDue.bind(dueReader)
                  : undefined,
                waBook,
                callbackOn() && dueReader.listCallbackDue !== undefined ? dueReader.listCallbackDue.bind(dueReader) : undefined,
              );
              if (urgent === undefined) return {};
              return waBook === undefined
                ? { listCallNowDue: urgent, onCallNowReadFailed }
                : { listCallNowDue: urgent, onCallNowReadFailed, urgentScheduled: true };
            })(),
            dialer: {
              dial: async (input) => {
                if (roomClients === null) {
                  // No room client means no room, and `provisionPhoneRoom`
                  // would answer `not_configured` anyway. Refusing here
                  // keeps the reason honest instead of laundering a missing
                  // credential into a provider failure.
                  return { status: 'refused', refusal: 'room_unavailable' };
                }
                // The ONLY selector. Live iff `isLiveDialPermitted` — which
                // already requires both switches, `dialMode === 'live'`, a
                // non-empty digest allowlist and a configured trunk. Every
                // other configuration yields the synthetic client, which
                // contains no SDK reference at all.
                const sip = resolvePhoneSipClient(config, dialConfig, credentials, {});
                const result = await dialPhoneAttempt(input, {
                  config,
                  dialConfig,
                  stores,
                  admission: { consentReader: reader.consent },
                  sip: sip.client,
                  room: roomClients,
                  leaseOwner: owner,
                  // Undefined unless `env.workerOrchestration` is on ⇒ the dial
                  // path is byte-identical to today by default.
                  workerGate,
                  // M010: one closed-vocabulary line per targeted dial, so a
                  // deferred dial says WHY the agent was not counted. A code,
                  // seconds, and the leased Fly machine id as a correlator to
                  // the worker's own lines (see lib/phone-join-observation-log.ts).
                  onAgentJoinObservation: agentJoinObservationSink,
                  // M064: present only while their switch is on (built once above);
                  // off, the deps object is exactly the one above.
                  ...(callerLines === undefined ? {} : { callerLines }),
                  ...(dialStamp === undefined ? {} : { dialStamp }),
                });
                // `detail` is carried, not dropped. It is admission's
                // stable sub-code, and dropping it here is precisely how
                // eight distinct answers — `window_closed`, `at_capacity`,
                // `daily_attempt_exists`, `consent_missing`, `suppressed`,
                // `phone_invalid`, `halt_unreadable`,
                // `ingestion_not_ready` — used to arrive at the health
                // surface as one number. The due pass closes the vocabulary
                // before it counts it; see `phoneRefusalCountKey`.
                return result.refusal === undefined
                  ? { status: result.status }
                  : { status: result.status, refusal: result.refusal, detail: result.detail };
              },
            },
          },
          { now, limit: runtimeConfig.dueLimit },
        );
        lastDue = result;
        // M045 S5b: for the probe gate, the pass did work when it offered a row
        // to admission (dialled, or refused at admission). While it does, it
        // keeps today's cadence; a pass that offered nothing waits for the
        // probe (or an event, or the safety net). Read only with PHONE_PROBE on.
        // Rows held by the dial gap are work still owed: the pass must come back
        // at today's cadence, or the gap would end with nobody looking.
        const held = result.skipped[PHONE_DUE_HELD] ?? 0;
        probe.didWork('phone-due', result.status === 'ok' && (result.offered > 0 || held > 0));
        if (pace !== undefined && held > 0) {
          logger.info('unknown_event', {
            error_type: 'phone_due_held',
            error_category: phoneDueHeldSummary(pace.gapSec, held, result.offered, result.dialing),
          });
        }
        await warnStuckSessions();
        // ── 0114 (C10d): THE STARVATION ALARM ───────────────────────
        // Observed on EVERY completed pass (a throw never reaches here and
        // changes nothing), except one that only held rows for the dial gap:
        // it neither starts, extends nor ends an episode. Lines carry codes from
        // the closed vocabulary and integers only — never a row, an id or a number.
        try {
          const transition = phoneDueHeldNobodyDialled(result)
            ? null
            : starvation.observe(result, starvationNow());
          const state = starvation.state();
          if (transition?.warn) {
            logger.warn('unknown_event', {
              error_type: 'phone_due_starved',
              error_category: 'phone_due_starvation',
              duration_sec: transition.episodeSec,
            });
            for (const code of state.codes) {
              logger.warn('unknown_event', {
                error_type: 'phone_due_starved_code',
                error_category: code,
              });
            }
          }
          if (transition?.cleared) {
            logger.info('unknown_event', {
              error_type: 'phone_due_starvation_cleared',
              error_category: 'phone_due_starvation',
            });
          }
          if (transition?.alarmRaised) {
            // ONE durable row per episode, FAIL-OPEN: an audit outage must
            // never disturb the due pass. `phone_due_starved` is in 0114's
            // chk_audit_action.
            try {
              const { error } = await client.from('audit_events').insert({
                actor_id: PHONE_SYSTEM_ACTOR,
                actor_type: 'system',
                action: 'phone_due_starved',
                target_type: 'phone_runtime',
                target_id: 'phone-due',
                result: 'failure',
                metadata: {
                  codes: [...state.codes],
                  episode_sec: transition.episodeSec,
                  alert_sec: starvationAlertSec,
                  examined: result.examined,
                  offered: result.offered,
                },
              });
              if (error) {
                logger.warn('unknown_event', {
                  error_type: 'phone_due_starved_audit_failed',
                  error_category: 'phone_due_starvation',
                });
              }
            } catch {
              logger.warn('unknown_event', {
                error_type: 'phone_due_starved_audit_failed',
                error_category: 'phone_due_starvation',
              });
            }
          }
        } catch {
          // The alarm is observability; it must never affect the tick.
        }
        // ── TEMP DIAG (revert after diagnosis) ──────────────────────
        // Bounded, PII-free dial-decision telemetry for the owner test
        // gate that is not being originated. Emits only on interesting
        // ticks (a gate is present, or a skip/refusal occurred, or the
        // pass halted). The re-read of the gate is deliberate: it lets a
        // `halted` status be told apart from a missing gate. Only counts
        // and stable sub-codes are logged — never a number, name or id.
        try {
          // M045 S5b (design 1D): with PHONE_PROBE on, the gate the pass itself
          // read (above, the same `now`) instead of a second `phone_test_gates`
          // read every pass. Switched rather than unconditional because the two
          // can differ, in four cases: (1) a pass that dials the gate's
          // engagement CONSUMES the gate, so the old re-read says "no gate"
          // where the pass's own value says "gate"; (2) a gate armed mid-pass is
          // seen only by the re-read; (3) a pass whose gate read failed (halted)
          // reports no gate here; (4) a pass that returns early because the
          // config is off (`disabled`) reads no gate at all, so it reports no
          // gate here where the re-read could find one. Off: the re-read,
          // exactly as before.
          const diagGate = probe.enabled
            ? passTestGate
            : reader.activeTestGate
              ? await reader.activeTestGate({ now })
              : null;
          // ── WHY THIS IS NOT ONE COMPOSED STRING ANY MORE ─────────────
          // It used to be, and it reported NOTHING exactly when there was
          // something to report. `logger.ts` validates `error_category`
          // against SAFE_IDENT_RE, which caps at 64 CHARACTERS; this line
          // built up to 180 and truncated to 180. So a quiet tick
          // (`gate.0:st.ok:ex0:of0:di0:skip.none:ref.none`, 42 chars)
          // survived, and a tick carrying a real refusal
          // (`…:ref.dial_not_allowlisted`, 59 chars — or over 64 the moment
          // a second code appeared) was dropped to null. The previous fix
          // blamed the entropy/token defense and sanitised the sub-codes,
          // which was not the cause and so changed nothing.
          //
          // Codes are now emitted ONE PER LINE, where each value is a single
          // refusal code well inside the cap and needs no truncation, and the
          // summary carries only counts. Nothing here is derived from a
          // provider payload: `skipped`/`refusals` are keyed by the closed
          // deferral/status vocabularies.
          // Composed by the shared helper, NOT inline: the test drives the
          // same function, so it measures the string the logger actually
          // receives. See `phoneDueDiagSummary` for why it carries no status
          // and why the counts are clamped.
          const summary = phoneDueDiagSummary(
            diagGate !== null, result.examined, result.offered, result.dialing,
          );
          // Held rows have their own line above, so a pass that only held rows
          // does not write these as well.
          const skipCodes = Object.keys(result.skipped ?? {}).filter((code) => code !== PHONE_DUE_HELD);
          const refusalCodes = Object.keys(result.refusals ?? {});
          if (
            diagGate !== null
            || skipCodes.length > 0
            || refusalCodes.length > 0
            || result.status !== 'ok'
          ) {
            // Every value below is asserted to survive the REAL logger by
            // phone-due-diag-logging.test.ts, across the entire status union
            // and the entire deferral vocabulary — not by re-implementing the
            // length rule here, which is how the two drifted apart last time.
            logger.info('unknown_event', {
              error_type: 'phone_due_diag',
              error_category: summary,
            });
            logger.info('unknown_event', {
              error_type: 'phone_due_status',
              error_category: result.status,
            });
            for (const [kind, codes] of [
              ['phone_due_skip', skipCodes],
              ['phone_due_refusal', refusalCodes],
            ] as const) {
              for (const code of codes) {
                logger.info('unknown_event', {
                  error_type: kind,
                  error_category: code,
                });
              }
            }
          }
        } catch {
          // Diagnostics must never affect the tick.
        }
        // ── M-4: THE RECONNECT BOUND IS THIS LOOP'S CADENCE ─────────
        // `return result.dialing > 0` let a pass that dialled nothing back
        // off toward the 60s ceiling. A dropped call becomes due
        // `reconnectBackoffSeconds` (120s) after the drop, so the pass that
        // would act on it then waited 120s PLUS up to a fully backed-off
        // due interval: the contract's "bounded reconnect approximately 120
        // seconds" was bounded by nothing the code stated. Held at the base
        // cadence the bound is `reconnectBackoffSeconds + dueMs`, which is
        // a number this file can state and a test can measure.
        //
        // THE ALTERNATIVE, AND WHY IT WAS NOT CHOSEN. The other repair on
        // offer was to return the base cadence only while some engagement
        // is `reconnecting`. It cannot work, because this loop learns that
        // a row is `reconnecting` only by RUNNING a pass — and the pass
        // that is late is the FIRST one after the drop, whose delay was
        // chosen by the previous pass, which saw nothing. The condition
        // becomes true exactly one pass after it would have helped. It also
        // costs a `PhoneDueResult` field that would exist only to feed a
        // scheduling decision, and reads as a bound while guaranteeing
        // none.
        //
        // The cost is one bounded `limit`-sized indexed read per `dueMs`
        // while the lane is idle. That is the cheapest read in the package
        // and the only one a person is waiting on.
        //
        // ── M-7: ONLY A PASS THAT SUCCEEDED HOLDS THE CADENCE ───────
        // `halted` and `disabled` are returned WITHOUT throwing, so an
        // unconditional hold pinned the base cadence through exactly the
        // incident it should have backed off for: with `phone_control`
        // missing, every pass answers `halted` and the loop re-ran the halt
        // and backlog reads every ~7.5-15 s on every replica, indefinitely.
        // A successful pass that dialled NOTHING still holds — that is the
        // reconnect bound above and it is unaffected.
        return result.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      name: 'phone-reclaim',
      intervalMs: runtimeConfig.reclaimMs,
      tick: async () => {
        const result = await stores.reclaimAttemptLeases({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        // The STATUS decides, not the count. `?? 0` alone would collapse
        // "the RPC did not answer with a count" into "nothing needed
        // doing" — and those are opposite operational facts. A sweep that
        // silently stopped running lets expired attempt leases accumulate,
        // each holding one of the ten fleet slots, until admission answers
        // `at_capacity` for every candidate: the exact failure 0042 says
        // this loop exists to prevent. `null` means we do not know.
        sweepNotOk.reclaim = result.status !== 'ok';
        lastReclaimed = result.status === 'ok' ? (result.reclaimed ?? 0) : null;
        // M045 S5b: work for the probe gate = a lease was reclaimed.
        probe.didWork('phone-reclaim', (lastReclaimed ?? 0) > 0);
        // ── M-2: THE CADENCE IS THE CORRECTNESS BOUND ───────────────
        // `return (lastReclaimed ?? 0) > 0` was an idle signal, and the
        // steady state of this sweep is reclaiming nothing — so it settled
        // at the scheduler's 60s ceiling while `config.ts` claimed a 30s
        // sweep saw a lapsed lease within half a lease-lifetime. It did
        // not: a lapsed lease could go unreclaimed for a FULL
        // lease-lifetime. Held at the base cadence the claim is true again,
        // and it is asserted against the scheduler's observed interval
        // rather than against another config constant.
        //
        // M-7: gated on the STATUS, not returned outright. A sweep RPC that
        // answers a non-`ok` status does not throw, so an unconditional hold
        // kept a permanently broken sweep hammering the database at its base
        // cadence. `reclaimed: 0` under `status: 'ok'` is the idle steady
        // state this bound is about, and it still holds.
        return result.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      name: 'phone-maintain',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        const expired = await stores.expireAppointments({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.expire = expired.status !== 'ok';
        lastExpired = expired.status === 'ok' ? (expired.expired ?? 0) : null;
        // 0114 (C5): slots held across an operator halt and wedged engagements
        // released are now decided by the same RPC. One bounded, count-only,
        // PII-free line per pass that did anything.
        const sweepMeta = phoneExpireSweepMeta(expired);
        if (sweepMeta) logger.info('unknown_event', sweepMeta);
        // A released engagement is work done, exactly as an expiry is.
        return (lastExpired ?? 0) > 0
          || (expired.status === 'ok' && (expired.released ?? 0) > 0);
      },
    },
    {
      // The dropped-webhook sweep, on its OWN loop and its own knob.
      //
      // It was briefly welded into `phone-maintain`, which made
      // `PHONE_RUNTIME_RECONCILE_MS` a knob that parsed, clamped, appeared
      // in `.env.example` and the environment schema — and changed nothing,
      // because the sweep ran at `expireMs`. A configuration value that
      // cannot move anything is worse than an absent one: an operator
      // turning it during an incident would believe they had acted.
      //
      // They are also genuinely different jobs. Expiring an appointment is
      // a cheap local UPDATE; reconciling reads LiveKit room state for
      // every live attempt, so it wants a slower cadence by default
      // (60s against 120s) and its own dial when a provider is flapping.
      name: 'phone-dayroll',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        // ── 0045: THE NO-ANSWER LADDER'S DAY BOUNDARY ────────────────
        // Transition #27 is the ONLY edge out of `awaiting_retry`, and
        // nothing in this repository had ever posted `day.rolled` — so the
        // FIRST unanswered call ended the ladder and the contract's "three
        // attempts on three distinct IST dates" was unreachable. This is
        // the driver 0042's header assigned to P5 and P5 did not ship.
        //
        // It runs on the EXPIRE cadence rather than a knob of its own: a
        // day boundary moves once a day, so anything under an hour is
        // already far more often than the thing it watches for.
        // M-7: a claim held by ANOTHER replica is a healthy answer and holds
        // the cadence, so this replica takes the claim over promptly when its
        // holder dies. A BROKEN claim is a persistent non-throwing failure —
        // a missed grant on `claim_phone_sweep` answers it on every tick for
        // ever — and must back off rather than hot-spin.
        // M045 S5b: no work for the probe gate unless a row is rolled below
        // (a claim held elsewhere or broken is not work for THIS process).
        probe.didWork('phone-dayroll', false);
        const verdict = await claimed('dayroll');
        if (!applyClaim('dayroll', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        const rolled = await stores.sweepDayRolled({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.dayroll = rolled.status !== 'ok';
        lastRolled = rolled.status === 'ok' ? (rolled.rolled ?? 0) : null;
        probe.didWork('phone-dayroll', (lastRolled ?? 0) > 0); // M045 S5b
        return rolled.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      // ── 0095: THE SAME-DAY HALF OF THE NO-ANSWER LADDER ────────────
      // Its own tick, not a branch of `phone-dayroll`, because the two ask
      // different questions and must be separately claimable, separately
      // observable, and separately stoppable during an incident. They select
      // on opposite sides of the same IST-date comparison, so an engagement
      // is claimed by exactly one of them.
      //
      // Shares the expire cadence: a five-hour wait does not need watching
      // more often than the day boundary does.
      name: 'phone-sameday',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        probe.didWork('phone-sameday', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('sameday');
        if (!applyClaim('sameday', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        const released = await stores.sweepSameDayRetry({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.sameday = released.status !== 'ok';
        lastSameDayReleased =
          released.status === 'ok' ? (released.released ?? 0) : null;
        probe.didWork('phone-sameday', (lastSameDayReleased ?? 0) > 0); // M045 S5b
        return released.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      // ── 0096: THE SESSION NOTHING ELSE COULD SEE ────────────────────
      // `ensureSession` writes the `call_sessions` row BEFORE
      // `admit_phone_attempt` runs, so every refused dial leaves a `waiting`
      // session with NO attempt behind it, permanently. Every existing sweep
      // is blind to that shape: `finalize_phone_partial_sessions` INNER-joins
      // the attempts (no rows at all), `reclaim_phone_attempt_leases` scans
      // attempts, `list_terminal_session_leases` needs a terminal session.
      //
      // Harmless until a later dial ADOPTS the row and claims a worker lease
      // against it — then the lease can only be released by a terminal
      // session that will never arrive, and the machine is out of the pool
      // for ever. One did exactly that for four days in September 2026,
      // holding half a two-machine fleet.
      //
      // Its own claim, so an operator can stop it alone during an incident.
      // Expire cadence: the thing it watches for is fifteen minutes old
      // before it is even eligible.
      name: 'phone-orphansess',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        probe.didWork('phone-orphansess', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('orphansess');
        if (!applyClaim('orphansess', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        // Defensive, as `phone-recstrand` is: a store double built before 0096
        // has no such method, and an unguarded call would throw the whole tick
        // — taking the loops that DO work down with it. Unlike that one this
        // also RAISES the fault flag, because a production store missing a
        // method its interface declares is a real defect and must not read as
        // a healthy quiet sweep.
        const sweep = stores.sweepOrphanSessions;
        if (typeof sweep !== 'function') {
          sweepNotOk.orphansess = true;
          lastOrphanExpired = null;
          return ALLOW_IDLE_BACKOFF;
        }
        const swept = await sweep({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.orphansess = swept.status !== 'ok';
        lastOrphanExpired = swept.status === 'ok' ? (swept.expired ?? 0) : null;
        probe.didWork('phone-orphansess', (lastOrphanExpired ?? 0) > 0); // M045 S5b
        return swept.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      name: 'phone-stranded',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        // ── 0045: ENGAGEMENTS POINTING AT AN ALREADY-ENDED SESSION ───
        // A screening that was conducted and SCORED, whose engagement was
        // moved out of `in_call` before the completion arrived, is
        // stranded: `ensureSession` finds a terminal session, refuses, and
        // the row is skipped `no_session` on every pass for ever. The
        // heartbeat removes the common cause; this removes the residue,
        // and it does so WITHOUT redialling anybody.
        // M-7: same pairing as the day roll — `theirs` holds, `broken` backs
        // off, and a sweep that answered a non-`ok` status backs off too.
        probe.didWork('phone-stranded', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('stranded');
        if (!applyClaim('stranded', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        const resolved = await stores.sweepStrandedSessions({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.stranded = resolved.status !== 'ok';
        // 0114 (C2-P5): a `failed/assessment_aborted` engagement whose score
        // landed after the sweep's own abort is completed late by the same
        // RPC. It is a stranded engagement resolved, so it is counted with
        // the other two.
        lastStranded = resolved.status === 'ok'
          ? (resolved.completed ?? 0) + (resolved.failed ?? 0) + (resolved.lateCompleted ?? 0)
          : null;
        // A late score on an engagement a NEWER cycle superseded is left
        // failed for the operator: completing the old cycle would contradict
        // the new one. Count only — no engagement, session or candidate id.
        // The count is a STANDING fact (recomputed every pass, never cleared
        // by the sweep), so it warns once per change of value, not on every
        // tick: a non-ok pass leaves the latch alone, and a return to 0
        // re-arms it so a new superseded row warns again.
        if (resolved.status === 'ok') {
          const superseded = resolved.lateSuperseded ?? 0;
          if (superseded > 0 && superseded !== lastLateSupersededWarned) {
            logger.warn('unknown_event', {
              error_type: 'phone_late_score_superseded',
              error_category: `phone_stranded:late_superseded.${Math.min(superseded, 9999)}`,
            });
          }
          lastLateSupersededWarned = superseded;
          // 0125 §5c: a zero-answer relabel that raised inside the sweep was
          // caught (the stranded resolution still committed). The sweep's
          // self-healing pass retries it on every pass, so a transient
          // failure clears itself; one that keeps failing is operator
          // attention. Count only. Latched like late_superseded: a relabel
          // that fails permanently is re-counted on every pass, so it warns
          // once per change of value, not every tick.
          const relabelErrors = resolved.zeroAnswerRelabelErrors ?? 0;
          if (relabelErrors > 0 && relabelErrors !== lastRelabelErrorsWarned) {
            logger.warn('unknown_event', {
              error_type: 'phone_zero_answer_relabel_failed',
              error_category: `phone_stranded:relabel_errors.${Math.min(relabelErrors, 9999)}`,
            });
          }
          lastRelabelErrorsWarned = relabelErrors;
        }
        // M045 S5b: work = an engagement resolved or a zero-answer row relabelled.
        probe.didWork('phone-stranded', resolved.status === 'ok'
          && ((lastStranded ?? 0) > 0 || (resolved.zeroAnswerRelabelled ?? 0) > 0));
        return resolved.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      name: 'phone-recstrand',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        // ── 0071 / X5b: CRASHED SESSIONS WHOSE RECORDING NEVER FINALIZED ─
        // A worker crash posts no terminal session status, so a session sits
        // `in_progress` with a live egress and no object key and the 0038
        // finalize trigger — which fires only on a terminal transition —
        // never runs. `reclaim_phone_attempt_leases` (0071 §3) covers the
        // common case at lease loss; this is the backstop for anything it
        // cannot reach, and for legacy rows from before that shipped. It
        // drives such sessions to expired/grace_timeout so the trigger fires.
        // Idempotent (the terminal transition dedups on the 0038 job key) and
        // self-limiting (only the exact stuck shape, past a residency-derived
        // grace), so it rides the same bounded leader CLAIM as the other
        // sweeps. Runs on the EXPIRE cadence: the thing it watches for is a
        // dead call, which does not need sub-minute detection.
        // M-7: `theirs` holds, `broken`/non-`ok` backs off.
        probe.didWork('phone-recstrand', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('recstrand');
        if (!applyClaim('recstrand', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        const sweep = stores.sweepStrandedRecordings;
        if (typeof sweep !== 'function') {
          // A store double without the method: publish a truthful null rather
          // than a stale count, and idle-back-off.
          lastRecStranded = null;
          return ALLOW_IDLE_BACKOFF;
        }
        const resolved = await sweep({
          limit: runtimeConfig.reclaimLimit,
          now: new Date(),
        });
        sweepNotOk.recstrand = resolved.status !== 'ok';
        lastRecStranded = resolved.status === 'ok' ? (resolved.finalized ?? 0) : null;
        probe.didWork('phone-recstrand', (lastRecStranded ?? 0) > 0); // M045 S5b
        return resolved.status === 'ok' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
      },
    },
    {
      name: 'phone-partial-finalize',
      intervalMs: runtimeConfig.expireMs,
      tick: async () => {
        // ── 0072: DELIVER THE MP3 AND THE SCORECARD ON A DISCONNECT ─────
        // A candidate hangup / network drop / worker crash returns the voice
        // worker's non-terminal `disconnect` branch, leaving the session
        // `in_progress` forever. The 0038 trigger + 0071 sweep only fire on a
        // terminal status, and 0071 drives to `expired` after ~2h and NEVER
        // enqueues scoring — so today a disconnect produces neither MP3 nor
        // scorecard. This pass closes the gap with a SHORT reconnect grace
        // (default 180s, far below 0071's 7200s, so it wins the race).
        //
        // The RPC selects the ended-but-not-terminal sessions, drives each to
        // `completed`/`conversation_complete` (firing the MP3 promotion in its
        // own transaction), and RETURNS the coverage/attempt facts. This tick
        // then enqueues PARTIAL scoring per returned session — INDEPENDENTLY of
        // whether the transition landed on this pass, because a session whose
        // transition was skipped is still returned. The scorer reads
        // `transcript_turns` only; it never depends on the recording. So the two
        // guarantees hold separately: the MP3 comes from the trigger, the
        // scorecard from the queue, and neither blocks the other.
        //
        // Idempotent: re-running is safe (the transition is a no-op once
        // terminal, and the assessment dedup key makes a redundant enqueue a
        // no-op). Rides the same bounded leader CLAIM as the other sweeps, on
        // the EXPIRE cadence — a disconnect does not need sub-minute detection,
        // and the grace already dominates the latency.
        // M-7: `theirs` holds, `broken`/non-`ok` backs off.
        probe.didWork('phone-partial-finalize', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('partialfin');
        if (!applyClaim('partialfin', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        const finalize = stores.finalizePartialSessions;
        if (typeof finalize !== 'function') {
          // A store double without the method: publish a truthful null and
          // idle-back-off rather than throw on a tick no test happens to drive.
          lastPartialFinalized = null;
          return ALLOW_IDLE_BACKOFF;
        }
        const resolved = await finalize({
          limit: runtimeConfig.reclaimLimit,
          graceSeconds: runtimeConfig.partialFinalizeGraceSec,
          now: new Date(),
        });
        sweepNotOk.partialfin = resolved.status !== 'ok';
        if (resolved.status !== 'ok') {
          lastPartialFinalized = null;
          return ALLOW_IDLE_BACKOFF;
        }
        // Enqueue partial scoring for EVERY selected session, each in its own
        // try/catch so one enqueue failing never denies another session its
        // scorecard — and never denies the MP3, which the RPC already fired. An
        // enqueue that throws is retried on the next pass (the RPC re-selects
        // the same session until it carries an assessment).
        for (const s of resolved.sessions) {
          // EVERY selected session is enqueued, `neverStarted` included.
          //
          // A draft skipped the enqueue when the RPC reported no candidate
          // transcript turn. Three reviews killed it, for two independent
          // reasons:
          //   * the sweep re-selects a session until an assessment row exists,
          //     so skipping the enqueue meant those rows were re-selected
          //     FOR EVER — and with `limit 25` oldest-first they displace
          //     every real partial screening from the window;
          //   * the crash-partial pair (`expired` + `grace_timeout`) IS
          //     admitted by the scoring eligibility gate, so such a session
          //     was scored before and silently stopped being scored, without
          //     the gate changing at all.
          // `neverStarted` is now reported in the log line below and acted on
          // nowhere, which is all its evidence can support: the per-item
          // transcript writer is fire-and-forget, so a real screening can
          // read as never-started.
          //
          // 0113 (E4) — the ONE exception: a leg whose latest attempt is the
          // exact `confirmed_from_attempt_id` of a booked callback. That leg
          // ended because the candidate confirmed a callback; it is a deferral,
          // not a screening. Scoring it would publish a provisional reject to
          // Ashby (consuming the one-per-link scorecard) and post a stranded
          // completion that terminates an engagement that must stay
          // `scheduled`. The RPC has already finalized it (MP3 kept) and does
          // not re-select it — the in_progress arm now finds it `completed`,
          // and the expired/grace_timeout arm excludes callback legs — so this
          // skip does NOT reintroduce the starvation described above. The
          // assessment handler re-checks the same predicate before score() as
          // a belt (it also covers jobs queued before this deploy).
          //
          // 0114 (C2) widens that exception to every leg
          // `phone_attempt_score_suppression` withholds: a booked callback, an
          // in-call callback deferral, or a worker-declared abort. Each is a
          // leg that ended WITHOUT a screening, so scoring it would publish a
          // verdict on an interview that never finished. The RPC completed the
          // session anyway (the MP3 finalizes) and its expired arm no longer
          // re-selects it, so the skip still cannot starve the window. The
          // handler checks the same function before score().
          if (!s.callbackBooked && !s.scoreSuppressed) {
            try {
              await queue.enqueue(
                PHONE_ASSESSMENT_QUEUE,
                {
                  session_id: s.sessionId,
                  attempt_id: s.attemptId,
                  partial: true,
                  covered: s.covered,
                  total: s.total,
                  disconnect_reason: s.disconnectReason,
                },
                { dedupKey: phoneAssessmentDedupKey(s.sessionId), maxAttempts: 5 },
              );
            } catch {
              // Best-effort: the next pass re-selects and re-enqueues. Do not
              // let one session's enqueue failure abort the loop for the others.
            }
          }
          // Bounded, PII-free structured line. The logger allowlist carries
          // only `error_category`/`error_type` for this event, so coverage and
          // the two already-present signals are encoded into a single bounded,
          // SAFE_IDENT-shaped composite category (max 64 chars, no PII): e.g.
          // `phone_partial_finalize:c3:t5:mp3.1:sc.0`. `error_type` carries the
          // disconnect reason token (PHONE_DISCONNECT_REASONS; 0125 adds
          // `unobserved_disconnect`, so the `unobserved_disconnect` vs
          // `worker_crash` split is countable from this line). No transcript,
          // no candidate data, no session id.
          const cov = boundedCount(s.covered);
          const tot = boundedCount(s.total);
          logger.info('unknown_event', {
            // `ns.1` is 0095's addition and the one the owner asked to be able
            // to see: this call never reached a question, so it was NOT
            // scored and the engagement was released for a redial. Still
            // bounded and SAFE_IDENT-shaped, still no PII. `cb.1` (0113, E4)
            // marks a confirmed-callback leg: finalized, deliberately NOT
            // queued for scoring. `ss.1` (0114, C2) marks any score-suppressed
            // leg (callback booked, callback deferred, worker abort); the
            // reason itself is not spliced in, so the tag stays bounded.
            // Coverage is clamped to [-1, 999] so the tag cannot grow with
            // the data: the worst case
            // (`phone_partial_finalize:c999:t999:mp3.1:sc.1:ns.1:cb.1:ss.1`)
            // is 59 chars, under the 64 cap.
            error_category:
              `phone_partial_finalize:c${cov}:t${tot}` +
              `:mp3.${s.recordingPresent ? 1 : 0}:sc.${s.assessmentPresent ? 1 : 0}` +
              `:ns.${s.neverStarted ? 1 : 0}:cb.${s.callbackBooked ? 1 : 0}` +
              `:ss.${s.scoreSuppressed ? 1 : 0}`,
            error_type: s.disconnectReason,
          });
        }
        lastPartialFinalized = resolved.finalized ?? 0;
        // M045 S5b: work = a session finalized or selected (its scoring enqueued).
        probe.didWork('phone-partial-finalize', lastPartialFinalized > 0 || resolved.sessions.length > 0);
        return HOLD_BASE_CADENCE;
      },
    },
    {
      name: 'phone-reconcile',
      intervalMs: runtimeConfig.reconcileMs,
      tick: async () => {
        // THE CLAIM BELONGS HERE MOST OF ALL. The migration names this loop
        // as the reason the claim table exists — it reads LiveKit room state
        // for every live attempt, so N replicas make N times the provider
        // calls — and for one commit it was the only sweep NOT behind it,
        // while two cheap local UPDATEs were.
        // M-7: `theirs` holds the cadence, `broken` backs off. The success
        // path below already answered on the count rather than outright.
        probe.didWork('phone-reconcile', false); // M045 S5b: see phone-dayroll
        const verdict = await claimed('reconcile');
        if (!applyClaim('reconcile', verdict)) {
          return verdict === 'theirs' ? HOLD_BASE_CADENCE : ALLOW_IDLE_BACKOFF;
        }
        // Gated on the MASTER switch inside itself, not on the runtime
        // switch, because an operator who disarms the dialer mid-incident
        // must still be able to record events that TERMINATE in-flight
        // attempts.
        const reconciled = await runPhoneReconciliation(
          {
            config: loadLiveKitPhoneConfig(),
            attempts: createDuePhoneAttemptReader(client as never),
            rooms: createDefaultLiveKitRoomReader(
              credentials.url,
              credentials.apiKey,
              credentials.apiSecret,
            ),
            stores,
          },
          { now: new Date() },
        );
        // ── M-1: THE STATUS DECIDES HERE TOO ────────────────────────
        // `runPhoneReconciliation` answers `status: 'disabled'` with
        // `posted: 0` whenever `isPhoneWebhookActive` is false — the master
        // switch off, or LiveKit credentials unprovisioned. Reading the
        // count alone published `last_reconciled: 0` and no degrade reason
        // for a sweep that WAS NOT RUNNING, indistinguishable from "ran,
        // nothing to recover". It matters more here than for the other two
        // sweeps, because this sweep IS the dropped-webhook recovery: with
        // it silently off, an attempt whose webhook never arrives is
        // invisible until its lease lapses.
        //
        // AND `posted` COUNTS SUBMISSIONS, NOT LANDINGS. It is incremented
        // once per `applyEvent` CALL; the `outcomes` array carrying
        // `classifyApplyResult` — which is what says whether the ledger
        // `applied` or `ignored` the event — is discarded here. So
        // `last_reconciled` is "recovery events posted", never "recoveries
        // that landed", and an operator must not read it as the latter.
        sweepNotOk.reconcile = reconciled.status !== 'ok';
        lastReconciled = reconciled.status === 'ok' ? reconciled.posted : null;
        // M045 S5b: work for the probe gate = a live attempt was examined, so
        // the sweep keeps today's cadence while calls are live (the dropped-
        // webhook bound) and waits for the probe when none is.
        probe.didWork('phone-reconcile', reconciled.status === 'ok' && reconciled.examined > 0);
        return (lastReconciled ?? 0) > 0;
      },
    },
  ];

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'phone',
    // M045 S5b: then the probe gate (the very same loops with PHONE_PROBE off).
    loops: probe.wrap(phoneLoopWiring(loops)),
  });
  probe.bind(scheduler); // M045 S5b (a no-op with PHONE_PROBE off)

  return {
    config: describePhoneRuntimeConfig(runtimeConfig),
    scheduler,
    runner,
    queue,
    loopIntervalsMs: Object.freeze(
      Object.fromEntries(loops.map((loop) => [loop.name, loop.intervalMs])),
    ),
    probeGate: probe.gate, // M045 S5b: null with PHONE_PROBE off
    snapshot: () => ({
      lastDue,
      dialJobOutcomes: { ...dialJobOutcomes },
      lastReclaimed,
      lastExpired,
      lastReconciled,
      lastRolled,
      lastSameDayReleased,
      lastOrphanExpired,
      lastStranded,
      lastRecStranded,
      lastPartialFinalized,
      sweepNotOk: { ...sweepNotOk },
      dueStarvation: starvation.state(),
      dueFallbacks: { gate: dueFallbacks.gate, read: dueFallbacks.read },
    }),
    async tickAll(): Promise<void> {
      await runner.tick();
    },
    async stop(): Promise<void> {
      probe.stopGate(); // M045 S5b: no probe wake once stop begins (a no-op when off)
      await scheduler.stop();
      await runner.stop();
      // M045 S5b: AFTER every tick has settled (no claim can follow), hand back
      // the sweep leases this process holds, so the next process does not wait
      // out their TTL after a deploy. Never throws; a no-op when off.
      await probe.releaseHeldSweeps();
    },
  };
}
