/**
 * Ask Hiku: the conversation engine (design 3.1, 3.3, 3.6, 3.8, 3.9 and section 4 step 1, with
 * rulings R13 to R18, R20, R22 to R24 and R26 to R32). Built once per process by lib/hiku/runtime.ts
 * (S3.2) and driven by routes/hiku.ts.
 *
 * One turn:
 *   1. Claim the request slot (`hiku_claim_turn_slot`), retrying every `claimRetryMs` (at most 1 s,
 *      R28) while the turn is queued, posting the queue position as a status, until claimed,
 *      cancelled, the queue wait runs out, or the lease lapses. A turn already `running` that this
 *      process did not start (a restarted machine keeps its id) is left to the sweeper.
 *   2. The lease (R29). It is renewed every `renewEveryMs` from the start, each renewal bounded by a
 *      timeout; the engine also keeps `leaseValidUntil` (last successful renewal + lease - one
 *      renewal period) on its own clock. The lease is lost when a renewal answers false, two renewals
 *      in a row fail or time out, the clock passes `leaseValidUntil` (a renewal that hangs), a turn
 *      finish answers false, or a tool call finish answers false (the sweeper got there first). From
 *      then on nothing more is written: no model step, tool call, message, step row or final state.
 *   3. Up to `stepsPerTurn` steps, each: the pre-step checks (budget.ts), render the input
 *      (render.ts), one driver step (aborted at once on cancel, lease loss or the turn's wall clock),
 *      record the step (R13 is_error, R16, R18 allowance, R31, R32 cost), parse the envelope (one
 *      repair step, then `bad_output`), store the prose, then the tool calls in order. Right before
 *      each handler or preview the lease, cancel and wall clock are checked again. A `live` proposal
 *      writes the pending action (after expiring the chat's stale card, R27) and a card, and ends the
 *      turn `awaiting_confirmation`; nothing live ever executes here. Calls after it are refused; a
 *      cancel or wall clock that arrives while the preview runs refuses it (`turn_stopped`).
 *   4. Every failure code of the driver has its user wording and side effect (design 3.3): sign-in
 *      state, automatic halt on `isolation_breach` or three `model_mismatch` in an hour (3.9).
 *   5. A turn always ends with a final state and a user-visible message, except after a lost lease,
 *      where R29 forbids writing and the sweeper posts the message.
 *   S4 (confirmation protocol and guards):
 *   6. At the start of a turn (after the claim) every turn settles the chat's confirmed-but-unrecorded
 *      actions by read-back only (R30, confirm.ts), through this turn's own route-client session;
 *      what it settled is given to the model as tool results. A `confirmation` turn's first input is
 *      the synthetic result passed in. (The pending card of a chat is declined by the message route
 *      when the new message is stored, design 3.8 step 1, not here.)
 *   7. After every successful draft the tool's verify spec reads back (design 2.8); the verification
 *      goes to the model with the result, and a fixed sentence is posted for mismatch,
 *      check_unavailable and pending.
 *   8. Before any Hiku text is stored, the grounding check (6.3) and the claims guard (T9) run over
 *      `say` and every `ask`. A failure uses the turn's ONE repair step (shared with the envelope
 *      repair; no model call of their own); if the repair is spent, unsupported numbers become "(not
 *      in the data)" with the fixed notice, and claiming sentences become "I haven't done that yet: it
 *      needs your confirmation." Counted on the turn: it ends with error_code `grounding_removed` or
 *      `claims_replaced` (design 6.3 "counted in hiku_turns"); the third grounding removal in an IST day
 *      for one user is logged as `guard_alert`.
 */

import type { HikuChangeLogStore } from './change-log.js';
import { describeDraftChange } from './change-log-describe.js';
import { randomUUID } from 'node:crypto';
import { checkAdmission, type HikuAdmission } from './budget.js';
import type { HikuConfig } from './config.js';
import type { HikuDriverCode, HikuModelDriver, HikuStepResult, HikuStepSuccess } from './driver.js';
import { choicesCard, choicesTexts, type HikuChoices } from './choices.js';
import { buildConfirmCard, reconcileConfirmedActions } from './confirm.js';
import { ENVELOPE_REPAIR_HINT, parseEnvelope } from './envelope.js';
import { HikuEventBus } from './events.js';
import { CLAIMS_REPAIR_HINT, checkClaims, claimKindsForTargets, claimKindsInData, replaceClaims, type HikuClaimKind } from './guards/claims.js';
import { HikuAllowedNumbers, checkGrounding, groundingReasons, groundingRepairHint, replaceUnsupported } from './guards/grounding.js';
import { HIKU_GUARD_TEXT, HIKU_TEXT, queuePositionText } from './messages.js';
import { modelVerification, verificationSentence, type HikuVerification } from './verify.js';
import { istDate, newBoundary, renderStepInput, type HikuRenderedToolResult, type HikuSystemPrompt } from './render.js';
import type {
  HikuFinalTurnState,
  HikuMessageKind,
  HikuStore,
  HikuTurn,
  HikuTurnTotals,
  HikuTurnTrigger,
} from './store.js';
import { normalizeModelText } from './text.js';
import { CANDIDATE_TEXT_SOURCES } from './tools/candidate-shapers.js';
import {
  executeToolCall,
  HikuTurnToolLimits,
  sameAttemptScope,
  type HikuStaffRole,
  type HikuToolOutcome,
  type HikuToolRecorder,
  type HikuToolRegistry,
  type HikuToolRefusal,
} from './tools/registry.js';

export interface HikuTurnUser {
  id: string;
  role: HikuStaffRole;
  /** Display name; only the first word reaches the model (design 3.8). */
  firstName: string;
  /**
   * M047 slice M: the user's own memory and the chat's "My Hiku agent", read at the start of the turn
   * (mine/personal.ts). `block` is rendered after <hiku_context>, already escaped and fenced; `allowTool`
   * only narrows the tools the role and the switches allow.
   */
  personal?: { block: string | null; ground?: string | null; allowTool?: (name: string) => boolean };
  /** R71: the account's e-mail as it is now, for the change log only (never sent to the model). */
  email?: string | null;
}

export type HikuEngineLog = (
  event: 'guard_would_replace' | 'turn_retry' | 'session_rebuilt' | 'session_saved' | 'cost_baseline_unknown' | 'allowance_reading_missing' | 'turn_claimed' | 'turn_end' | 'step_end' | 'lease_lost' | 'halted' | 'engine_error' | 'guard_alert' | 'reconciled' | 'reconcile_unresolved' | 'model_refused' | 'claims_replaced' | 'guard_repair' | 'grounding_removed' | 'pictures_not_sent',
  fields: { turn_id?: string; conversation_id?: string; step?: number; code?: string; state?: string; duration_ms?: number; age_ms?: number; bytes?: number },
) => void;

export interface HikuEngineDeps {
  config: HikuConfig;
  store: HikuStore;
  driver: HikuModelDriver;
  registry: HikuToolRegistry;
  systemPrompt: HikuSystemPrompt;
  machineId: string;
  events?: HikuEventBus;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
  newBoundary?: () => string;
  log?: HikuEngineLog;
  /** Test seams for the timers (the config bounds them to production-safe values). */
  timing?: { renewEveryMs?: number; renewTimeoutMs?: number; claimRetryMs?: number; cancelPollMs?: number; toolTimeoutMs?: number };
  /** R71: the change log; saved drafts are written to it after their read-back (not fail-closed). */
  changeLog?: HikuChangeLogStore;
}

export type HikuEnqueueResult =
  | { status: 'queued'; turnId: string }
  | { status: 'not_found' | 'busy_conversation' | 'busy_user' | 'queue_full'; message: string };

export interface HikuTurnOutcome {
  turnId: string;
  /** The final state written, or `lease_lost` / `not_claimed` when the engine wrote nothing final. */
  state: HikuFinalTurnState | 'lease_lost' | 'not_claimed';
  errorCode: string | null;
  steps: number;
}

export class LeaseLost extends Error {
  constructor() {
    super('lease_lost');
  }
}

const MISMATCH_WINDOW_MS = 60 * 60 * 1000;
/** Design 6.3: tool results and reports of the last 7 days are allowed sources. */
const GROUNDING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const GROUNDING_USER_TEXTS = 400;
/** Design 6.3: three grounding removals in an IST day for one user raise an admin notice. */
const GROUNDING_ALERT_COUNT = 3;
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MISMATCH_HALT_COUNT = 3;
/**
 * The first try of a model step is given up after this long and the step is run once more (a step has no side
 * effect: its tools run only after it answers). Real steps take 4 s at the median and 11 s at p95; in two
 * evaluation runs about one call in a hundred hung until the full timeout.
 */
export const STEP_FIRST_TRY_MS = 60_000;
/** Calibration slice 1: the longest interim line the status line shows. */
export const INTERIM_STATUS_MAX = 80;
/** Slice 1 review: time kept for the request itself after a wait for the per-user limiter. */
export const LIMITER_WAIT_MARGIN_MS = 3_000;

/** Slice 1 review: what the one last step after a limit is told (fixed text, no model or user words). */
export const HIKU_LIMIT_NOTE = Object.freeze({
  steps: 'This question has used all its steps. Answer now with what you have found, in one reply, with no tool calls. If something is still unknown, say what in a few words.',
  tools: 'This question has used all its lookups. Answer now with what you have found, in one reply, with no tool calls. If something is still unknown, say what in a few words.',
});
export const FINAL_STATES = new Set(['awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled']);

/** R32: failed steps where the model may have run count at the step cap; the others cost nothing. */
export const MAY_HAVE_RUN: ReadonlySet<HikuDriverCode> = new Set(['step_budget', 'timeout', 'isolation_breach', 'model_mismatch', 'bad_output', 'overloaded', 'cancelled', 'model_refused']);

export function failedStepCost(code: HikuDriverCode, detail: string, stepMaxUsd: number): number {
  if (code === 'cancelled' && detail === 'aborted_before_send') return 0;
  return MAY_HAVE_RUN.has(code) ? stepMaxUsd : 0;
}

/** The other model's name from a brain `model_mismatch` detail (`init_model:x`, `usage_models:x,y`). */
function mismatchModel(detail: string): string | null {
  const match = /(?:init_model|usage_models):([A-Za-z0-9._-]{1,100})/.exec(detail);
  return match ? match[1] : null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface EndMessage {
  kind: HikuMessageKind;
  body: string;
}

type Changed = 'none' | 'saved' | 'maybe';

/** Per-turn mutable state (exported for the continuous engine, calibration slice 2). */
export class TurnRun {
  leaseLost = false;
  cancelled = false;
  wallExpired = false;
  changed: Changed = 'none';
  steps = 0;
  lastSeq = 0;
  /** R29: past this instant (engine clock) the lease may already be gone; nothing more is written. */
  leaseValidUntil = 0;
  /** The turn's wall-clock end (engine clock); 0 before the slot is claimed. */
  wallDeadline = 0;
  readonly cancelCtrl = new AbortController();
  readonly leaseCtrl = new AbortController();
  readonly wallCtrl = new AbortController();
  readonly totals: HikuTurnTotals = {
    steps: 0,
    costEstimateUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    safetyStops: 0,
    modelReported: null,
  };
  renewTimer: ReturnType<typeof setInterval> | null = null;
  wallTimer: ReturnType<typeof setTimeout> | null = null;
  /** The numbers this turn may state (built on first use, design 6.3). */
  grounding: HikuAllowedNumbers | null = null;
  groundingReplaced = false;
  claimsReplaced = false;
  /** Posted as the turn's last message (a confirmation turn's outcome sentence, S4 review S1). */
  closingPosted = false;
  /** Calibration slice 1: the reply written beside a live tool, posted only right above that tool's card. */
  heldLiveText: { body: string | null; card: Record<string, unknown> | null; notice: string | null } | null = null;

  constructor(
    readonly turn: HikuTurn,
    readonly user: HikuTurnUser,
    readonly initialResults: readonly HikuRenderedToolResult[],
    readonly closingNotice: string | null = null,
  ) {}

  /** The guards' counter for the turn row (design 6.3), or null. */
  get guardCode(): string | null {
    if (this.groundingReplaced) return 'grounding_removed';
    if (this.claimsReplaced) return 'claims_replaced';
    return null;
  }

  get stepSignal(): AbortSignal {
    return AbortSignal.any([this.cancelCtrl.signal, this.leaseCtrl.signal, this.wallCtrl.signal]);
  }

  markChanged(level: Exclude<Changed, 'none'>): void {
    if (level === 'maybe' || this.changed === 'none') this.changed = level;
  }
}

export class HikuEngine {
  readonly events: HikuEventBus;
  protected readonly clock: () => number;
  protected readonly sleep: (ms: number) => Promise<void>;
  protected readonly newId: () => string;
  protected readonly boundary: () => string;
  protected readonly log: HikuEngineLog;
  protected readonly renewEveryMs: number;
  protected readonly renewTimeoutMs: number;
  protected readonly claimRetryMs: number;
  protected readonly cancelPollMs: number;
  protected readonly toolTimeoutMs: number;
  protected readonly active = new Map<string, TurnRun>();

  constructor(protected readonly deps: HikuEngineDeps) {
    if (deps.systemPrompt.text.includes('@')) throw new Error('hiku_system_prompt_contains_at_sign');
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(deps.machineId)) throw new Error('hiku_machine_id_invalid');
    this.events = deps.events ?? new HikuEventBus();
    this.clock = deps.clock ?? (() => Date.now());
    this.sleep = deps.sleep ?? defaultSleep;
    this.newId = deps.newId ?? (() => randomUUID());
    this.boundary = deps.newBoundary ?? newBoundary;
    this.log = deps.log ?? (() => undefined);
    this.renewEveryMs = deps.timing?.renewEveryMs ?? deps.config.lease.renewEveryMs;
    this.renewTimeoutMs = deps.timing?.renewTimeoutMs ?? Math.max(20, Math.min(this.renewEveryMs, 10_000));
    this.claimRetryMs = Math.min(1_000, deps.timing?.claimRetryMs ?? deps.config.lease.claimRetryMs);
    this.cancelPollMs = deps.timing?.cancelPollMs ?? 3_000;
    this.toolTimeoutMs = deps.timing?.toolTimeoutMs ?? deps.config.toolTimeoutMs;
  }

  protected get config(): HikuConfig {
    return this.deps.config;
  }

  protected get store(): HikuStore {
    return this.deps.store;
  }

  protected nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  /** The pre-turn checks for a user right now (the routes call this before storing a message). */
  async checkTurnAdmission(user: HikuTurnUser): Promise<HikuAdmission> {
    const runtime = await this.store.getRuntimeState();
    const admission = checkAdmission({ config: this.config, userId: user.id, role: user.role, runtime, usage: null, nowMs: this.clock() });
    if (!admission.ok) return admission;
    const usage = await this.store.budgetUsage(user.id, this.nowIso());
    return checkAdmission({ config: this.config, userId: user.id, role: user.role, runtime, usage, nowMs: this.clock() });
  }

  /** Queue a turn for a chat the user owns (design 3.8 step 1; the message is stored by the route). */
  async enqueue(input: { conversationId: string; userId: string; trigger: HikuTurnTrigger }): Promise<HikuEnqueueResult> {
    const conversation = await this.store.getConversation(input.conversationId);
    if (!conversation || conversation.ownerId !== input.userId || conversation.status !== 'active') {
      return { status: 'not_found', message: HIKU_TEXT.wentWrong };
    }
    const turnId = this.newId();
    const status = await this.store.enqueueTurn({
      turnId,
      conversationId: input.conversationId,
      userId: input.userId,
      trigger: input.trigger,
      modelRequested: this.config.model,
      effortRequested: this.config.effort,
      promptSha: this.deps.systemPrompt.sha,
      machineId: this.deps.machineId,
      leaseSeconds: this.config.lease.seconds,
      queueMax: this.config.concurrency.queueMax,
      userQueuedMax: this.config.concurrency.userQueued,
    });
    switch (status) {
      case 'queued':
        return { status: 'queued', turnId };
      case 'busy_conversation':
      case 'exists':
        return { status: 'busy_conversation', message: HIKU_TEXT.busyConversation };
      case 'busy_user':
        return { status: 'busy_user', message: HIKU_TEXT.busyUser };
      default:
        return { status: 'queue_full', message: HIKU_TEXT.queueFull };
    }
  }

  /** Ask a turn to stop (cancel button). Aborts the step in flight when the turn runs here. */
  async cancel(turnId: string): Promise<boolean> {
    const requested = await this.store.requestTurnCancel(turnId);
    const run = this.active.get(turnId);
    if (run) {
      run.cancelled = true;
      run.cancelCtrl.abort();
    }
    return requested || run !== undefined;
  }

  /**
   * Close a queued turn of this machine that will not run (S4 review F3: the fresh card of a
   * superseded action could not be created). False when it was no longer queued or running here.
   */
  async finishQueued(turnId: string, errorCode: string): Promise<boolean> {
    if (this.active.has(turnId)) return false;
    const turn = await this.store.getTurn(turnId);
    if (!turn || turn.state !== 'queued') return false;
    const finished = await this.store.finishTurn({ turnId, machineId: this.deps.machineId, state: 'failed', errorCode });
    if (finished) this.events.emit(turn.conversationId, { type: 'turn_end', turnId, state: 'failed' });
    return finished;
  }

  /** Whether this process is running the turn now. */
  isRunning(turnId: string): boolean {
    return this.active.has(turnId);
  }

  /** Run a queued turn to its end on this machine. */
  async runTurn(input: {
    turnId: string;
    user: HikuTurnUser;
    progress?: Record<string, unknown> | null;
    chatKind?: string;
    /** A confirmation turn's first input: the synthetic result of the decision (design 3.8, 4 step 5). */
    initialResults?: readonly HikuRenderedToolResult[];
    /** A server sentence posted as this turn's LAST message (S4 review S1: after the model's reply). */
    closingNotice?: string | null;
  }): Promise<HikuTurnOutcome> {
    const turn = await this.store.getTurn(input.turnId);
    if (!turn || turn.machineId !== this.deps.machineId || turn.userId !== input.user.id) {
      return { turnId: input.turnId, state: 'not_claimed', errorCode: null, steps: 0 };
    }
    if (FINAL_STATES.has(turn.state)) {
      return { turnId: turn.id, state: turn.state as HikuFinalTurnState, errorCode: turn.errorCode, steps: turn.steps };
    }
    // Review F2: a turn already running that this process did not start (a restarted machine keeps
    // its id, so the claim would answer `claimed` again) is left to the sweeper.
    if (this.active.has(turn.id) || turn.state === 'running') {
      return { turnId: turn.id, state: 'not_claimed', errorCode: null, steps: 0 };
    }
    const run = new TurnRun(turn, input.user, input.initialResults ?? [], input.closingNotice ?? null);
    // S10 review M3: a confirmation turn after an executed or unknown live action never says "Nothing was changed".
    for (const r of run.initialResults) {
      if (r.status === 'executed') run.markChanged('saved');
      else if (r.status === 'unknown') run.markChanged('maybe');
    }
    run.leaseValidUntil = this.clock() + this.config.lease.seconds * 1000 - this.renewEveryMs;
    this.active.set(turn.id, run);
    this.startRenewal(run);
    try {
      return await this.execute(run, input.progress ?? null, input.chatKind);
    } catch (err) {
      if (err instanceof LeaseLost || run.leaseLost) {
        this.log('lease_lost', { turn_id: turn.id, step: run.steps });
        return { turnId: turn.id, state: 'lease_lost', errorCode: 'lease_lost', steps: run.steps };
      }
      this.log('engine_error', { turn_id: turn.id, step: run.steps, code: (err as { code?: string })?.code ?? 'error' });
      // Best effort: a final state and a message; failing the message, the final state alone. If the
      // store itself is down, the sweeper closes the turn when its lease lapses.
      try {
        return await this.end(run, 'failed', 'engine_error', { kind: 'error', body: this.wentWrongText(run) });
      } catch {
        try {
          if (!run.leaseLost && (await this.store.finishTurn({ turnId: turn.id, machineId: this.deps.machineId, state: 'failed', errorCode: 'engine_error' }))) {
            this.events.emit(turn.conversationId, { type: 'turn_end', turnId: turn.id, state: 'failed' });
            return { turnId: turn.id, state: 'failed', errorCode: 'engine_error', steps: run.steps };
          }
        } catch {
          // fall through
        }
        return { turnId: turn.id, state: 'lease_lost', errorCode: 'engine_error', steps: run.steps };
      }
    } finally {
      this.stopTimers(run);
      this.active.delete(turn.id);
    }
  }

  // ── lease, cancel and wall clock ──

  protected startRenewal(run: TurnRun): void {
    let inFlight = false;
    let errors = 0;
    let lastCancelPoll = this.clock();
    run.renewTimer = setInterval(() => {
      if (run.leaseLost) return;
      // A renewal that hangs must not keep the turn alive (review MUST 1): the clock decides.
      if (this.clock() > run.leaseValidUntil) {
        this.loseLease(run);
        return;
      }
      this.checkWall(run);
      if (inFlight) return;
      inFlight = true;
      const startedAt = this.clock();
      void (async () => {
        try {
          const renewed = await this.withTimeout(
            this.store.renewTurnLease({ turnId: run.turn.id, machineId: this.deps.machineId, leaseSeconds: this.config.lease.seconds }),
            this.renewTimeoutMs,
          );
          if (renewed === 'timeout') throw new Error('renew_timeout');
          errors = 0;
          if (!renewed) {
            this.loseLease(run);
            return;
          }
          run.leaseValidUntil = Math.max(run.leaseValidUntil, startedAt + this.config.lease.seconds * 1000 - this.renewEveryMs);
          // A cancel from another machine's route reaches the turn within one renewal.
          if (this.clock() - lastCancelPoll >= this.cancelPollMs) {
            lastCancelPoll = this.clock();
            const fresh = await this.store.getTurn(run.turn.id);
            if (fresh?.cancelRequestedAt) {
              run.cancelled = true;
              run.cancelCtrl.abort();
            }
          }
        } catch {
          errors += 1;
          if (errors >= 2) this.loseLease(run);
        } finally {
          inFlight = false;
        }
      })();
    }, this.renewEveryMs);
    (run.renewTimer as { unref?: () => void }).unref?.();
  }

  protected withTimeout<T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve('timeout'), ms);
      (timer as { unref?: () => void }).unref?.();
      work.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  protected loseLease(run: TurnRun): void {
    if (run.leaseLost) return;
    run.leaseLost = true;
    run.leaseCtrl.abort();
    if (run.renewTimer) clearInterval(run.renewTimer);
    run.renewTimer = null;
  }

  protected stopTimers(run: TurnRun): void {
    if (run.renewTimer) clearInterval(run.renewTimer);
    if (run.wallTimer) clearTimeout(run.wallTimer);
    run.renewTimer = null;
    run.wallTimer = null;
  }

  /** Throws LeaseLost when the lease is gone or may be (R29: nothing more may be written). */
  protected guard(run: TurnRun): void {
    if (!run.leaseLost && this.clock() > run.leaseValidUntil) this.loseLease(run);
    if (run.leaseLost) throw new LeaseLost();
  }

  /** Whether the turn's wall clock has run out (engine clock); aborts the step in flight when so. */
  protected checkWall(run: TurnRun): boolean {
    if (!run.wallExpired && run.wallDeadline > 0 && this.clock() >= run.wallDeadline) {
      run.wallExpired = true;
      run.wallCtrl.abort();
    }
    return run.wallExpired;
  }

  protected async refreshCancel(run: TurnRun): Promise<void> {
    if (run.cancelled) return;
    const fresh = await this.store.getTurn(run.turn.id);
    if (fresh?.cancelRequestedAt) {
      run.cancelled = true;
      run.cancelCtrl.abort();
    }
  }

  // ── writes ──

  protected async append(run: TurnRun, kind: HikuMessageKind, body: string | null, card: Record<string, unknown> | null = null): Promise<number> {
    this.guard(run);
    const { seq } = await this.store.appendMessage({ conversationId: run.turn.conversationId, author: 'hiku', kind, body, card, turnId: run.turn.id });
    run.lastSeq = Math.max(run.lastSeq, seq);
    this.events.emit(run.turn.conversationId, { type: 'message', seq });
    return seq;
  }

  protected async end(run: TurnRun, state: HikuFinalTurnState, errorCode: string | null, message: EndMessage | null): Promise<HikuTurnOutcome> {
    this.guard(run);
    if (message) {
      const before = run.lastSeq;
      await this.append(run, message.kind, message.body);
      const longAt = this.config.context.longChatMessages;
      if (before > 0 && before <= longAt && run.lastSeq > longAt) await this.append(run, 'notice', HIKU_TEXT.longChat);
    }
    if (run.closingNotice && !run.closingPosted) {
      // S4 review S1: the outcome sentence comes LAST, after whatever the model said.
      run.closingPosted = true;
      await this.append(run, 'notice', run.closingNotice);
    }
    this.guard(run);
    const code = errorCode ?? (state === 'done' || state === 'awaiting_confirmation' ? run.guardCode : null);
    const finished = await this.store.finishTurn({ turnId: run.turn.id, machineId: this.deps.machineId, state, errorCode: code });
    if (!finished) {
      // Someone else (the sweeper) already closed it: the lease is gone (review MUST 1).
      this.loseLease(run);
      throw new LeaseLost();
    }
    this.events.emit(run.turn.conversationId, { type: 'turn_end', turnId: run.turn.id, state });
    this.log('turn_end', { turn_id: run.turn.id, state, code: code ?? undefined, step: run.steps });
    if (code === 'grounding_removed') await this.groundingAlert(run);
    return { turnId: run.turn.id, state, errorCode: code, steps: run.steps };
  }

  /** Design 6.3: the third grounding removal in an IST day for one user is reported (never throws). */
  protected async groundingAlert(run: TurnRun): Promise<void> {
    try {
      const now = this.clock();
      const dayStart = Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
      const count = await this.store.countUserTurnErrorsSince(run.user.id, 'grounding_removed', new Date(dayStart).toISOString());
      if (count >= GROUNDING_ALERT_COUNT) this.log('guard_alert', { turn_id: run.turn.id, code: 'grounding_repeated' });
    } catch {
      // A counter must never fail the turn.
    }
  }

  /** R71: one change-log row for a saved draft; a lost row is an operator event, never the user's. */
  protected async logDraft(run: TurnRun, saved: { tool: string; callId: string; args: Record<string, unknown>; raw: unknown; verification: HikuVerification | null }): Promise<void> {
    try {
      await this.deps.changeLog?.insert({
        source: 'draft',
        action: saved.tool,
        toolCallId: saved.callId,
        conversationId: run.turn.conversationId,
        actor: { id: run.user.id, email: run.user.email ?? null, role: run.user.role },
        ...describeDraftChange(saved.tool, saved.args, saved.raw),
        outcome: saved.verification?.status === 'mismatch' ? 'different' : 'done',
        outcomeCode: saved.verification?.status === 'mismatch' ? 'read_back_different' : null,
      });
    } catch {
      this.log('engine_error', { turn_id: run.turn.id, code: 'change_log_draft_failed' });
    }
  }

  // ── guards (design 6.3, T9) ──

  /** The turn's allowed numbers: stored sources once, then this turn's results as they arrive. */
  protected async groundingFor(run: TurnRun): Promise<HikuAllowedNumbers> {
    if (run.grounding) return run.grounding;
    const allowed = new HikuAllowedNumbers();
    const sources = await this.store.listGroundingSources(
      run.turn.conversationId,
      new Date(this.clock() - GROUNDING_WINDOW_MS).toISOString(),
      GROUNDING_USER_TEXTS,
    );
    for (const summary of sources.summaries) allowed.addJson(summary);
    for (const report of sources.reports) allowed.addJson(report);
    for (const text of sources.userTexts) allowed.addText(text);
    // Hiku's own earlier replies of this chat, each checked when it was written (owner run, p2): context
    // pool too, so an old figure repeats with its unit or neighbour but never grounds a new count or score.
    for (const text of sources.hikuTexts ?? []) allowed.addContextText(text);
    for (const r of run.initialResults) allowed.addJson(r.data);
    run.grounding = allowed;
    return allowed;
  }

  /**
   * The claims guard's state (S4 review S1 / S2, ruling R56). UNLOCKED: the claim kinds of each tool
   * with an `executed` result in this turn whose verification is verified or pending (a mismatch or
   * an unanswered read-back unlocks nothing). STATEFUL: the claim kinds of each live tool whose
   * latest card in this chat is anything but a verified execution (pending, declined, expired,
   * failed, superseded, or confirmed with no result yet), plus a live tool this very step proposes
   * (its card is created in this turn); none at all when no live tool is enabled for the user (R56
   * rule 5) or the chat has no card. DATA: the claim kinds that read tools' results in this chat
   * state (R56 rule 3).
   */
  protected async claimState(
    run: TurnRun,
    results: readonly HikuRenderedToolResult[],
    proposedTools: readonly string[],
  ): Promise<{ unlocked: Set<HikuClaimKind>; stateful: Set<HikuClaimKind>; dataKinds: Set<HikuClaimKind> }> {
    const kindsOf = (tool: string): readonly HikuClaimKind[] => {
      const def = this.deps.registry.get(tool);
      return def && def.class === 'live' ? def.claimKinds : [];
    };
    // S10: what a card watches while unverified (may be wider than what a verified execution unlocks).
    const watchOf = (tool: string): readonly HikuClaimKind[] => {
      const def = this.deps.registry.get(tool);
      return def && def.class === 'live' ? def.watchKinds ?? def.claimKinds : [];
    };
    const verifiedStatus = (v: unknown): boolean => {
      const status = v && typeof v === 'object' ? (v as { status?: unknown }).status : null;
      return status === 'verified' || status === 'pending';
    };
    const unlocked = new Set<HikuClaimKind>();
    for (const r of results) {
      if (r.status === 'executed' && verifiedStatus(r.data.verification)) for (const k of kindsOf(r.tool)) unlocked.add(k);
    }
    const stateful = new Set<HikuClaimKind>();
    // S8 review S2(c): each card-bound kind, with when its card was decided (null: still pending, or
    // proposed in this step) and the ids it targets.
    const bound = new Map<HikuClaimKind, Array<{ after: number | null; targets: string[] }>>();
    const bind = (k: HikuClaimKind, after: number | null, args: Record<string, unknown> | null) => {
      const targets = Object.entries(args ?? {})
        .filter(([key, v]) => key.endsWith('_id') && typeof v === 'string' && v.length >= 3)
        .map(([, v]) => (v as string).toLowerCase());
      bound.set(k, [...(bound.get(k) ?? []), { after, targets }]);
    };
    const access = { role: run.user.role, capabilities: this.config.capabilities };
    const liveEnabled = this.deps.registry.enabledFor(access).some((name) => this.deps.registry.get(name)?.class === 'live');
    if (liveEnabled) {
      const latest = new Map<string, Awaited<ReturnType<HikuStore['listConversationActions']>>[number]>();
      for (const a of await this.store.listConversationActions(run.turn.conversationId, run.user.id, 20)) {
        if (!latest.has(a.tool)) latest.set(a.tool, a);
      }
      for (const [tool, a] of latest) {
        const verified = a.state === 'executed' && verifiedStatus(a.result?.verification);
        if (!verified) {
          const decided = a.decidedAt ? Date.parse(a.decidedAt) : Number.NaN;
          for (const k of watchOf(tool)) {
            if (unlocked.has(k)) continue;
            stateful.add(k);
            bind(k, Number.isFinite(decided) && a.state !== 'pending' ? decided : null, a.args);
          }
        }
      }
      for (const tool of proposedTools) {
        for (const k of watchOf(tool)) {
          if (unlocked.has(k)) continue;
          stateful.add(k);
          bind(k, null, null);
        }
      }
    }
    // R56 rule 3: what read tools returned (this turn, and earlier turns of this chat). S8 review S2(c):
    // for a kind bound to a card that is not a verified execution, a read restates it only when it was
    // made AFTER that card was decided and names the card's target id (a pending card: never).
    const dataKinds = new Set<HikuClaimKind>();
    if (stateful.size > 0) {
      const isRead = (tool: string) => this.deps.registry.get(tool)?.class === 'read';
      const admit = (data: unknown, at: number) => {
        for (const k of claimKindsInData(data)) {
          const cards = bound.get(k);
          // The state word must sit in the very object that names the card's target.
          if (cards && !cards.every((c) => c.after !== null && at >= c.after
            // S10 review S6: a card with no target id (calling as a whole) is restated by any read after it.
            && (c.targets.length === 0 ? claimKindsInData(data) : claimKindsForTargets(data, c.targets)).has(k))) continue;
          dataKinds.add(k);
        }
      };
      const now = this.clock();
      for (const r of results) if (r.status === 'ok' && isRead(r.tool)) admit(r.data, now);
      for (const c of await this.store.listRecentToolCalls(run.turn.conversationId, 60)) {
        if (c.state === 'ok' && c.class === 'read' && c.resultSummary) admit(c.resultSummary, Date.parse(c.startedAt));
      }
    }
    return { unlocked, stateful, dataKinds };
  }

  /**
   * Both checks over the reply parts. Answers a repair hint (the turn's one repair step is still
   * free), or the parts to store (replaced when the repair is spent) and the notice to post.
   */
  protected async guardReply(
    run: TurnRun,
    say: string,
    asks: string[],
    results: readonly HikuRenderedToolResult[],
    repairUsed: boolean,
    proposedTools: readonly string[] = [],
    choices: HikuChoices | null = null,
  ): Promise<{ repair: string } | { say: string; asks: string[]; choices: HikuChoices | null; notice: string | null }> {
    const allowed = await this.groundingFor(run);
    // Calibration slice 1: the choices' words are checked as the reply's are (numbers, claims).
    const prose = 1 + asks.length;
    const parts = [say, ...asks, ...(choices ? choicesTexts(choices) : [])];
    const { unlocked, stateful, dataKinds } = await this.claimState(run, results, proposedTools);
    const grounding = parts.map((part) => checkGrounding(part, allowed));
    const claims = parts.map((part) => checkClaims(part, { unlocked, stateful, dataKinds }));
    const groundingBad = grounding.some((g) => !g.ok);
    const claimsBad = claims.some((c) => !c.ok);
    if (!groundingBad && !claimsBad) return { say, asks, choices, notice: null };
    if (!repairUsed) {
      const hints: string[] = [];
      if (groundingBad) hints.push(groundingRepairHint(grounding.flatMap((g) => g.unsupported)));
      if (claimsBad) hints.push(CLAIMS_REPAIR_HINT);
      // R57: why this step goes back for repair, as stable ids only (never a number or the sentence).
      const ids = [...groundingReasons(grounding), ...new Set(claims.flatMap((c) => c.claims.map((x) => `claims:${x.pattern}`)))];
      this.log('guard_repair', { turn_id: run.turn.id, step: run.steps, code: ids.join(',').slice(0, 200) });
      return { repair: hints.join('; and ') };
    }
    let removed = false;
    const removedChecks: ReturnType<typeof checkGrounding>[] = [];
    // Choices that still fail after the repair are dropped whole (a cut option would read as nonsense).
    const choicesBad = grounding.slice(prose).some((g) => !g.ok) || claims.slice(prose).some((c) => !c.ok);
    const fixed = parts.slice(0, prose).map((part, i) => {
      const withoutClaims = claims[i].ok ? part : replaceClaims(part, claims[i].claims);
      const again = checkGrounding(withoutClaims, allowed);
      if (again.ok) return withoutClaims;
      removed = true;
      removedChecks.push(again);
      return replaceUnsupported(withoutClaims, again.unsupported);
    });
    if (removed) this.log('grounding_removed', { turn_id: run.turn.id, step: run.steps, code: groundingReasons(removedChecks).join(',').slice(0, 200) });
    if (claimsBad) {
      run.claimsReplaced = true;
      // R56: which pattern fired, as short stable ids (never the sentence), for diagnosing a false positive.
      const ids = [...new Set(claims.flatMap((c) => c.claims.map((x) => `claims:${x.pattern}`)))].join(',');
      this.log('claims_replaced', { turn_id: run.turn.id, step: run.steps, code: ids.slice(0, 200) });
    }
    if (removed) run.groundingReplaced = true;
    return { say: fixed[0], asks: fixed.slice(1).filter((a) => a.trim() !== ''), choices: choicesBad ? null : choices, notice: removed ? HIKU_GUARD_TEXT.figuresRemoved : null };
  }

  /**
   * Calibration slice 1 (item 4): what the status line shows for text the model wrote beside its tool
   * calls. It is never stored as a message, so it is never repaired: shown only when both guards pass
   * (numbers, claims), as one plain line of at most 80 characters (the status line's cap, R33); else nothing (the tool's label shows).
   */
  protected async interimStatus(run: TurnRun, text: string, results: readonly HikuRenderedToolResult[], proposedTools: readonly string[]): Promise<string | null> {
    const allowed = await this.groundingFor(run);
    const state = await this.claimState(run, results, proposedTools);
    if (!checkGrounding(text, allowed).ok || !checkClaims(text, state).ok) return null;
    const line = text.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
    if (line === '') return null;
    return line.length > INTERIM_STATUS_MAX ? `${line.slice(0, INTERIM_STATUS_MAX - 1).trimEnd()}…` : line;
  }

  protected wentWrongText(run: TurnRun): string {
    if (run.changed === 'maybe') return HIKU_TEXT.wentWrongMaybeChanged;
    if (run.changed === 'saved') return HIKU_TEXT.wentWrongAfterChanges;
    return HIKU_TEXT.wentWrong;
  }

  // ── the turn ──

  protected async claim(run: TurnRun): Promise<'claimed' | HikuTurnOutcome> {
    const deadline = this.clock() + this.config.concurrency.queueMaxWaitMs;
    let lastPosition: number | null = null;
    let lastCancelCheck = this.clock();
    for (;;) {
      this.guard(run);
      if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
      const startedAt = this.clock();
      const status = await this.store.claimTurnSlot({
        turnId: run.turn.id,
        machineId: this.deps.machineId,
        leaseSeconds: this.config.lease.seconds,
        globalMax: this.config.concurrency.globalRunning,
        userMax: this.config.concurrency.userRunning,
      });
      if (status === 'not_found' || status === 'not_owner' || status === 'not_queued') {
        // The lease lapsed or the sweeper closed the turn: it is no longer ours to write.
        this.loseLease(run);
        throw new LeaseLost();
      }
      this.guard(run);
      if (status === 'claimed') {
        run.leaseValidUntil = Math.max(run.leaseValidUntil, startedAt + this.config.lease.seconds * 1000 - this.renewEveryMs);
        return 'claimed';
      }
      const position = await this.store.queuePosition(run.turn.id);
      if (position !== null && position !== lastPosition) {
        lastPosition = position;
        this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'queued', position, text: queuePositionText(position) } });
      }
      if (this.clock() >= deadline) return this.end(run, 'failed', 'queue_timeout', { kind: 'notice', body: HIKU_TEXT.queueTimeout });
      if (this.clock() - lastCancelCheck >= this.cancelPollMs) {
        lastCancelCheck = this.clock();
        await this.refreshCancel(run);
      }
      await this.sleep(this.claimRetryMs);
    }
  }

  protected async execute(run: TurnRun, progress: Record<string, unknown> | null, chatKindOverride?: string): Promise<HikuTurnOutcome> {
    const conversation = await this.store.getConversation(run.turn.conversationId);
    if (!conversation || conversation.ownerId !== run.user.id) {
      return this.end(run, 'failed', 'conversation_not_found', null);
    }
    run.lastSeq = conversation.lastSeq;

    const claimed = await this.claim(run);
    if (claimed !== 'claimed') return claimed;
    this.log('turn_claimed', { turn_id: run.turn.id });
    run.wallDeadline = this.clock() + this.config.limits.turnWallClockMs;
    run.wallTimer = setTimeout(() => {
      run.wallExpired = true;
      run.wallCtrl.abort();
    }, this.config.limits.turnWallClockMs);
    (run.wallTimer as { unref?: () => void }).unref?.();

    const limits = new HikuTurnToolLimits(this.config.limits);
    const results: HikuRenderedToolResult[] = [...run.initialResults];
    // M047 slice M: a chat's own agent narrows the tools (never widens them).
    const allowTool = run.user.personal?.allowTool;
    const access = { role: run.user.role, capabilities: this.config.capabilities, ...(allowTool ? { allowTool } : {}) };
    const enabledTools = this.deps.registry.enabledFor(access);
    await this.startOfTurn(run, results);
    let repairHint: string | null = null;
    let repairUsed = false;
    const chatKind = chatKindOverride ?? conversation.kind;
    // Slice 1 review (limits): once a per-turn limit is reached (steps, tool calls, loopback requests) the
    // turn gets ONE last step that tells the model to answer with what it has, instead of a dead end.
    let finalNote: string | null = null;
    let finalRan = false;
    // One more try per turn after a step that timed out.
    let stallRetried = false;

    for (let step = 1; ; step += 1) {
      if (finalRan) return this.end(run, 'done', 'turn_limit', { kind: 'notice', body: HIKU_TEXT.turnLimit });
      if (step > this.config.limits.stepsPerTurn && finalNote === null) finalNote = HIKU_LIMIT_NOTE.steps;
      if (finalNote !== null) {
        finalRan = true;
        // The last step is never repaired.
        repairUsed = true;
        repairHint = null;
      }
      const stop = await this.stopReason(run);
      if (stop) return stop;

      // Pre-step checks: switch, pilot, halt, sign-in, allowance, overage, budgets.
      const runtime = await this.store.getRuntimeState();
      const usage = await this.store.budgetUsage(run.user.id, this.nowIso());
      const admission = checkAdmission({ config: this.config, userId: run.user.id, role: run.user.role, runtime, usage, nowMs: this.clock() });
      if (!admission.ok) return this.end(run, 'failed', admission.code, { kind: 'notice', body: admission.message });

      const history = await this.store.listRecentMessages(run.turn.conversationId, this.config.context.maxMessages);
      const older = (await this.store.listRecentToolCalls(run.turn.conversationId, 60)).filter((c) => c.turnId !== run.turn.id);
      const notes = conversation.lastSeq > this.config.context.longChatMessages ? ['chat length: long'] : [];
      const rendered = renderStepInput({
        context: {
          todayIst: istDate(this.clock()),
          firstName: run.user.firstName,
          role: run.user.role,
          chatKind,
          enabledTools,
          progress,
          limits: {
            steps_left_in_turn: Math.max(0, this.config.limits.stepsPerTurn - step),
            tool_calls_left: Math.max(0, this.config.limits.toolCallsPerTurn - limits.callsThisTurn),
          },
          notes,
        },
        personal: run.user.personal?.block ?? null,
        history,
        olderToolCalls: older,
        currentResults: results,
        repairHint,
        finalNote,
        boundary: this.boundary(),
        maxMessages: this.config.context.maxMessages,
        maxChars: this.config.context.maxChars,
        untrustedMaxChars: this.config.context.untrustedMaxChars,
      });

      // Design 6.3 rule 3: the numbers in this step's <hiku_context> may be stated.
      const contextBlock = /<hiku_context>[\s\S]*?<\/hiku_context>/.exec(rendered.text);
      if (contextBlock) (await this.groundingFor(run)).addText(contextBlock[0]);
      // M047 slice M: the user's own memory texts may be repeated back ("you told me 3+ years"); never the
      // agent's instructions or the fence (review N3).
      if (run.user.personal?.ground) (await this.groundingFor(run)).addText(run.user.personal.ground);

      this.guard(run);
      this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'thinking' } });
      const kind: 'model' | 'repair' = repairHint ? 'repair' : 'model';
      const started = this.clock();
      let result: HikuStepResult;
      try {
        result = await this.deps.driver.step({
          system: this.deps.systemPrompt.text,
          transcript: rendered.text,
          signal: run.stepSignal,
          requestId: `h${run.turn.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}s${step}`,
          ...(stallRetried ? {} : { maxMs: STEP_FIRST_TRY_MS }),
        });
      } catch {
        result = { ok: false, code: 'spawn_failed', detail: 'driver_threw' };
      }
      this.guard(run);
      run.steps = step;
      // Defence in depth: the brain already refuses another model; check again here, keeping the
      // real cost and the other model's name for the record (R32, design 3.3).
      let mismatch: HikuStepSuccess | null = null;
      if (result.ok && result.model_reported !== this.config.model) {
        mismatch = result;
        result = { ok: false, code: 'model_mismatch', detail: 'api_model_check' };
      }
      await this.recordStep(run, step, kind, result, mismatch, this.clock() - started);
      this.log('step_end', { turn_id: run.turn.id, step, code: result.ok ? 'ok' : result.code, duration_ms: this.clock() - started });

      if (!result.ok && result.code === 'timeout' && !stallRetried) {
        stallRetried = true;
        // The same step again: a last step after a limit is still the last one, a repair is still a repair.
        finalRan = false;
        continue;
      }
      if (!result.ok) return this.handleFailure(run, result.code);

      const envelope = parseEnvelope(result.text);
      if (!envelope.ok && finalNote !== null) return this.end(run, 'done', 'turn_limit', { kind: 'notice', body: HIKU_TEXT.turnLimit });
      if (!envelope.ok) {
        if (!repairUsed) {
          repairUsed = true;
          repairHint = ENVELOPE_REPAIR_HINT[envelope.reason];
          continue;
        }
        return this.end(run, 'failed', 'bad_output', { kind: 'error', body: this.wentWrongText(run) });
      }
      let say = normalizeModelText(envelope.say, this.config.context.sayMaxChars);
      let asks = envelope.actions.ask.map((a) => normalizeModelText(a, 500)).filter((a) => a !== '');
      // The last step after a limit runs no tool: anything it asks for is ignored.
      const calls = finalNote === null ? envelope.actions.tool_calls : [];
      let choices = envelope.actions.choices;
      if (finalNote !== null && say === '' && asks.length === 0 && !choices) {
        return this.end(run, 'done', 'turn_limit', { kind: 'notice', body: HIKU_TEXT.turnLimit });
      }

      if (calls.length === 0 && say === '' && asks.length === 0 && !choices) {
        if (!repairUsed) {
          repairUsed = true;
          repairHint = ENVELOPE_REPAIR_HINT.empty;
          continue;
        }
        return this.end(run, 'failed', 'bad_output', { kind: 'error', body: this.wentWrongText(run) });
      }

      // Calibration slice 1 (item 4): one reply per question. Text written beside tool calls is interim: it
      // goes to the live status line only (never a message) and the model sees it again within the turn
      // (render.ts `<hiku_interim>`). The final text is the turn's one Hiku text message. Text beside a LIVE
      // tool is held: if that tool puts up its card (which ends the turn) the text is posted right above the
      // card, as the turn's reply; if no card comes (refused, failed) it was interim after all.
      const withLive = calls.some((c) => this.deps.registry.get(c.tool)?.class === 'live');
      const interimStep = calls.length > 0 && !withLive;
      let interim: { model: string; status: string | null } | null = null;
      // The guards, before anything of this reply is stored (design 6.3, T9).
      let guardNotice: string | null = null;
      if (interimStep) {
        const text = [say, ...asks].filter((p) => p !== '').join('\n');
        if (text !== '') interim = { model: text, status: await this.interimStatus(run, text, results, calls.map((c) => c.tool)) };
      } else if (say !== '' || asks.length > 0 || choices) {
        const guarded = await this.guardReply(run, say, asks, results, repairUsed, calls.map((c) => c.tool), choices);
        if ('repair' in guarded) {
          repairUsed = true;
          repairHint = guarded.repair;
          continue;
        }
        say = guarded.say;
        asks = guarded.asks;
        choices = guarded.choices;
        guardNotice = guarded.notice;
      }
      repairHint = null;

      if (!interimStep && (say !== '' || asks.length > 0 || choices)) {
        const body = [say, ...asks].filter((p) => p !== '').join('\n\n');
        // Calibration slice 1 (item 5): the choices are a card on this text message (choices.ts).
        const card = choices ? choicesCard(choices) : asks.length > 0 ? { type: 'asks', items: asks } : null;
        if (withLive) {
          run.heldLiveText = { body: body === '' ? null : body, card, notice: guardNotice };
          guardNotice = null;
        } else {
          await this.append(run, 'text', body === '' ? null : body, card);
        }
      }
      if (guardNotice) await this.append(run, 'notice', guardNotice);
      if (calls.length === 0) return this.end(run, 'done', finalNote !== null ? 'turn_limit' : null, null);

      limits.startStep();
      let liveProposed = false;
      let limitHit = false;
      const firstResult = results.length;
      for (let idx = 0; idx < calls.length; idx += 1) {
        const stopBetween = await this.stopReason(run);
        if (stopBetween) return stopBetween;
        const call = calls[idx];
        let forceRefusal: HikuToolRefusal | undefined = liveProposed ? 'after_live_proposal' : undefined;
        if (!forceRefusal && limitHit) forceRefusal = 'turn_tool_limit';
        const outcome = await executeToolCall({
          registry: this.deps.registry,
          limits,
          recorder: this.guardedRecorder(run),
          access,
          call,
          ctx: {
            userId: run.user.id,
            role: run.user.role,
            conversationId: run.turn.conversationId,
            turnId: run.turn.id,
            step,
            idx,
            signal: run.cancelCtrl.signal,
            grounding: await this.groundingFor(run),
            // R29 for tools (S6 review S-2): a fixed server notice and the lease check, both through
            // this turn's guard, so nothing a tool writes lands after a lost lease.
            notice: async (text: string) => {
              await this.append(run, 'notice', text);
            },
            guard: () => this.guard(run),
            // Slice 1 review: a full per-user limiter is waited out within this call's time and the turn's.
            limiterWaitMs: ((): (() => number) => {
              const startedAt = this.clock();
              const budget = Math.max(0, Math.min(this.toolTimeoutMs, run.wallDeadline - startedAt));
              return () => (run.cancelled || run.leaseLost ? 0 : budget - (this.clock() - startedAt) - LIMITER_WAIT_MARGIN_MS);
            })(),
          },
          newId: this.newId,
          forceRefusal,
          // Right before the handler or preview (review MUST 2 / 3).
          beforeRun: () => {
            this.guard(run);
            return run.cancelled || this.checkWall(run) ? 'stop' : null;
          },
          timeoutMs: Math.max(0, Math.min(this.toolTimeoutMs, run.wallDeadline - this.clock())),
          onStart: (label) => this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'tool', label, ...(interim?.status ? { note: interim.status } : {}) } }),
          onDraftSaved: this.deps.changeLog ? (saved) => this.logDraft(run, saved) : undefined,
        });
        this.guard(run);
        const afterSeq = run.lastSeq;
        const ref = `c${step}_${idx}`;
        const handled = await this.handleOutcome(run, outcome, ref, afterSeq, results);
        // The step's interim text goes with its first result, so the next step reads it in order.
        if (interim && results.length > firstResult && results[firstResult].interim === undefined) results[firstResult] = { ...results[firstResult], interim: interim.model };
        if (handled === 'rate_limited') {
          return this.end(run, 'failed', 'rate_limited', { kind: 'notice', body: HIKU_TEXT.slowDown });
        }
        if (typeof handled === 'object') return handled;
        if (handled === 'stopped') {
          const stopped = await this.stopReason(run);
          if (stopped) return stopped;
        }
        if (handled === 'live') liveProposed = true;
        if (handled === 'limit') limitHit = true;
      }
      if (liveProposed) return this.end(run, 'awaiting_confirmation', null, null);
      // Text held for a live card that never came: it was interim (the model reads it again; nobody saw it).
      if (run.heldLiveText) {
        const held = (run.heldLiveText.body ?? '').trim();
        run.heldLiveText = null;
        if (held !== '' && results.length > firstResult && results[firstResult].interim === undefined) results[firstResult] = { ...results[firstResult], interim: held };
      }
      // A per-turn limit was reached: one last step answers with what was found.
      if (limitHit) finalNote = HIKU_LIMIT_NOTE.tools;
    }
  }

  /**
   * The start of a turn, after the claim (S4): settle confirmed-but-unrecorded actions by read-back
   * (R30) through this turn's own route-client session, and hand what it settled to the model.
   */
  protected async startOfTurn(run: TurnRun, results: HikuRenderedToolResult[]): Promise<void> {
    const actionDeps = {
      config: this.config,
      store: this.store,
      registry: this.deps.registry,
      events: this.events,
      clock: this.clock,
      toolTimeoutMs: this.toolTimeoutMs,
      // Review S1: reconcile settles the change log too (started / unclear rows of this account).
      changeLog: this.deps.changeLog,
      log: (event: 'reconcile_unresolved' | 'reconcile_settled' | 'decision_audit_failed' | 'after_run_error', fields: { code?: string; age_ms?: number }) => {
        if (event === 'decision_audit_failed') return;
        // R45: a settle whose recording threw (its code only).
        if (event === 'after_run_error') return this.log('engine_error', { turn_id: run.turn.id, code: `after_run:${fields.code ?? 'error'}` });
        this.log(event === 'reconcile_unresolved' ? 'reconcile_unresolved' : 'reconciled', { turn_id: run.turn.id, code: fields.code, age_ms: fields.age_ms });
      },
    };
    this.guard(run);
    const settled = await reconcileConfirmedActions(actionDeps, { conversationId: run.turn.conversationId, user: run.user, turnId: run.turn.id });
    this.guard(run);
    settled
      .filter((r) => r.status !== 'unresolved')
      .forEach((r, i) => {
        results.push({
          callRef: `reconciled_${i + 1}`,
          tool: r.tool,
          status: r.status,
          data: { status: r.status, reconciled: true, ...(r.verification ? { verification: modelVerification(r.verification) } : {}) },
          afterSeq: run.lastSeq,
        });
      });
  }

  /** Cancel, wall clock or lost lease between steps and tool calls. */
  protected async stopReason(run: TurnRun): Promise<HikuTurnOutcome | null> {
    this.guard(run);
    await this.refreshCancel(run);
    this.guard(run);
    if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
    if (this.checkWall(run)) return this.end(run, 'done', 'turn_wall_clock', { kind: 'notice', body: HIKU_TEXT.turnLimit });
    return null;
  }

  /**
   * The recorder, refusing every write once the lease is lost (R29). The guard runs before AND after
   * an insert (review MUST 2), and a finish that answers false (the call is no longer executing: the
   * sweeper got there) loses the lease (review MUST 1).
   */
  protected guardedRecorder(run: TurnRun): HikuToolRecorder {
    return {
      insertToolCall: async (row) => {
        this.guard(run);
        const inserted = await this.store.insertToolCall(row);
        this.guard(run);
        return inserted;
      },
      setToolCallVerification: async (id, verification) => {
        this.guard(run);
        return this.store.setToolCallVerification(id, verification);
      },
      finishToolCall: async (finish) => {
        this.guard(run);
        const finished = await this.store.finishToolCall(finish);
        if (!finished) {
          this.loseLease(run);
          throw new LeaseLost();
        }
        return true;
      },
    };
  }

  protected async finishCall(run: TurnRun, finish: Parameters<HikuStore['finishToolCall']>[0]): Promise<void> {
    await this.guardedRecorder(run).finishToolCall(finish);
  }

  protected async handleOutcome(
    run: TurnRun,
    outcome: HikuToolOutcome,
    ref: string,
    afterSeq: number,
    results: HikuRenderedToolResult[],
  ): Promise<'ok' | 'live' | 'limit' | 'stopped' | 'rate_limited' | HikuTurnOutcome> {
    switch (outcome.kind) {
      case 'refused':
        results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: outcome.code }, afterSeq });
        if (outcome.code === 'turn_stopped') return 'stopped';
        return outcome.code === 'turn_tool_limit' || outcome.code === 'live_limit' ? 'limit' : 'ok';
      case 'ok': {
        if (outcome.cls !== 'read') run.markChanged('saved');
        const data = outcome.verification ? { ...outcome.result.data, verification: modelVerification(outcome.verification) } : outcome.result.data;
        results.push({ callRef: ref, tool: outcome.tool, status: 'ok', data, untrusted: outcome.result.untrusted, afterSeq });
        // A successful result's numbers may be stated from now on (design 6.3 rules 1 and 4).
        const allowed = await this.groundingFor(run);
        allowed.addJson(outcome.result.data);
        // R68 / review M1: a candidate's own words (transcript, resume facts, the scorer's reasons) go to
        // the context pool: a figure quoted with its unit or neighbour passes, never as a HIKU count or score.
        for (const u of outcome.result.untrusted ?? []) if (CANDIDATE_TEXT_SOURCES.has(u.source)) allowed.addContextText(u.text);
        const sentence = outcome.verification ? verificationSentence(outcome.verification) : null;
        if (sentence) await this.append(run, 'notice', sentence);
        return 'ok';
      }
      case 'failed':
        // A draft or live handler that threw or ran out of time may have done its work (review F9).
        if (outcome.cls !== 'read' && (outcome.code === 'handler_error' || outcome.code === 'handler_timeout')) run.markChanged('maybe');
        results.push({ callRef: ref, tool: outcome.tool, status: 'failed', data: { ...(outcome.detail ?? {}), status: 'failed', code: outcome.code, http_status: outcome.httpStatus }, afterSeq });
        // The turn's loopback cap (HIKU_MAX_LOOPBACK_PER_TURN, R37) is a per-turn limit like the tool
        // cap: the turn ends with the limit template (design 2.1), no further tool runs.
        return outcome.code === 'loopback_limit' ? 'limit' : 'ok';
      case 'unknown_outcome':
        if (outcome.cls !== 'read') run.markChanged('maybe');
        results.push({ callRef: ref, tool: outcome.tool, status: 'unknown_outcome', data: { status: 'unknown_outcome', code: outcome.code }, afterSeq });
        return 'ok';
      case 'rate_limited':
        results.push({ callRef: ref, tool: outcome.tool, status: 'rate_limited', data: { status: 'rate_limited', retry_after_s: outcome.retryAfterS }, afterSeq });
        return 'rate_limited';
      case 'live_proposal': {
        // A stop that arrived while the preview ran means no card (review MUST 3).
        if (run.cancelled || this.checkWall(run)) {
          await this.finishCall(run, { id: outcome.callId, state: 'refused', refusalCode: 'turn_stopped' });
          results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: 'turn_stopped' }, afterSeq });
          if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
          return this.end(run, 'done', 'turn_wall_clock', { kind: 'notice', body: HIKU_TEXT.turnLimit });
        }
        // S4 review M1: no new card for a tool whose earlier attempt in this chat is still unresolved.
        this.guard(run);
        const unresolved = await this.store.listConfirmedWithoutResult(run.turn.conversationId, run.user.id);
        // S8 review S9: narrowed to the same target when the tool says how (pausing another mapping is never blocked).
        if (unresolved.some((a) => a.tool === outcome.tool && sameAttemptScope(this.deps.registry.get(outcome.tool), a.args, outcome.args))) {
          await this.finishCall(run, { id: outcome.callId, state: 'refused', refusalCode: 'previous_attempt_unresolved' });
          results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: 'previous_attempt_unresolved' }, afterSeq });
          return this.end(run, 'done', 'previous_attempt_unresolved', { kind: 'notice', body: HIKU_GUARD_TEXT.stillChecking });
        }
        // S10 review S1: a tool may give its card a shorter life (the resume of calling).
        const liveDef = this.deps.registry.get(outcome.tool);
        const ttlSeconds = liveDef && liveDef.class === 'live' && liveDef.pendingTtlSeconds ? Math.min(liveDef.pendingTtlSeconds, this.config.pendingActionTtlSeconds) : this.config.pendingActionTtlSeconds;
        const expiresAt = new Date(this.clock() + ttlSeconds * 1000).toISOString();
        let inserted: Awaited<ReturnType<HikuStore['insertPendingAction']>>;
        try {
          this.guard(run);
          await this.store.expireStalePendingActions(run.turn.conversationId); // R27
          this.guard(run);
          inserted = await this.store.insertPendingAction({
            conversationId: run.turn.conversationId,
            toolCallId: outcome.callId,
            userId: run.user.id,
            tool: outcome.tool,
            args: outcome.args,
            argsHash: outcome.argsHash,
            preview: outcome.preview,
            previewHash: outcome.previewHash,
            expiresAt,
          });
        } catch (err) {
          if (err instanceof LeaseLost) throw err;
          // Review F4: the card could not be created; the call fails at once and the user is told.
          await this.finishCall(run, { id: outcome.callId, state: 'failed', resultSummary: { status: 'failed', code: 'card_not_created' } });
          return this.end(run, 'failed', 'card_not_created', { kind: 'error', body: HIKU_TEXT.cardNotCreated });
        }
        this.guard(run);
        if (!inserted.ok) {
          await this.finishCall(run, { id: outcome.callId, state: 'refused', refusalCode: 'pending_card_exists' });
          results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: 'pending_card_exists' }, afterSeq });
          // A card is still live in this chat (for example one a new message could not put aside):
          // the turn ends with a plain server message instead of letting the model carry on.
          return this.end(run, 'done', 'pending_card_exists', { kind: 'notice', body: HIKU_TEXT.pendingCardExists });
        }
        await this.finishCall(run, { id: outcome.callId, state: 'pending_confirmation', resultSummary: { status: 'awaiting_confirmation' } });
        // Calibration slice 1: the reply written beside this proposal goes right above its card.
        if (run.heldLiveText) {
          const held = run.heldLiveText;
          run.heldLiveText = null;
          if (held.body !== null || held.card !== null) await this.append(run, 'text', held.body, held.card);
          if (held.notice) await this.append(run, 'notice', held.notice);
        }
        // R33: the live tool's fixed action label, never a function of args (review F6); the body is
        // the server-computed preview only.
        await this.append(run, 'card', null, buildConfirmCard({
          pendingActionId: inserted.id,
          toolCallId: outcome.callId,
          tool: outcome.tool,
          confirmLabel: outcome.confirmLabel,
          preview: outcome.preview,
          previewHash: outcome.previewHash,
          expiresAt,
        }));
        results.push({ callRef: ref, tool: outcome.tool, status: 'awaiting_confirmation', data: { status: 'awaiting_confirmation' }, afterSeq });
        return 'live';
      }
      default:
        return 'ok';
    }
  }

  protected async recordStep(
    run: TurnRun,
    step: number,
    kind: 'model' | 'repair',
    result: HikuStepResult,
    mismatch: HikuStepSuccess | null,
    elapsedMs: number,
  ): Promise<void> {
    this.guard(run);
    // What ran: the success, or the API-detected mismatch (a success on the wrong model).
    const ran = result.ok ? result : mismatch;
    const rl = ran ? ran.rate_limit : null;
    // R49: the usage a refused step reports (it did reach the model).
    const refusedUsage = !result.ok && result.code === 'model_refused' ? result.usage ?? null : null;
    let cost: number;
    let modelReported: string | null;
    if (ran) {
      cost = typeof ran.cost_usd === 'number' ? ran.cost_usd : this.config.budgets.stepMaxUsd;
      modelReported = ran.model_reported;
    } else if (!result.ok && result.code === 'model_refused') {
      // R49: a refused step is charged what the brain reported, else the step cap (R32).
      cost = typeof result.cost_usd === 'number' && Number.isFinite(result.cost_usd) && result.cost_usd >= 0 ? result.cost_usd : this.config.budgets.stepMaxUsd;
      modelReported = null;
    } else if (!result.ok) {
      cost = failedStepCost(result.code, result.detail, this.config.budgets.stepMaxUsd); // R32
      modelReported = result.code === 'model_mismatch' ? mismatchModel(result.detail) : null;
    } else {
      cost = 0;
      modelReported = null;
    }
    await this.store.insertStep({
      turnId: run.turn.id,
      step,
      userId: run.user.id,
      kind,
      isError: !result.ok, // R13
      errorCode: result.ok ? null : result.code,
      modelReported,
      costEstimateUsd: cost,
      inputTokens: (ran?.usage ?? refusedUsage)?.input_tokens ?? null,
      outputTokens: (ran?.usage ?? refusedUsage)?.output_tokens ?? null,
      cacheReadTokens: (ran?.usage ?? refusedUsage)?.cache_read_input_tokens ?? null,
      cacheWriteTokens: (ran?.usage ?? refusedUsage)?.cache_creation_input_tokens ?? null,
      durationMs: ran ? ran.duration_ms : Math.max(0, Math.floor(elapsedMs)),
      safetyStops: ran && typeof ran.safety_stops === 'number' ? ran.safety_stops : 0,
      allowanceUtilization: rl?.utilization ?? null,
      allowanceType: rl?.type ?? null,
      allowanceResetsAt: rl?.resets_at ?? null,
      usingOverage: rl?.is_using_overage ?? null,
      overageStatus: rl?.overage_status ?? null,
    });
    const t = run.totals;
    t.steps = step;
    t.costEstimateUsd += cost;
    if (refusedUsage) {
      t.inputTokens += refusedUsage.input_tokens;
      t.outputTokens += refusedUsage.output_tokens;
      t.cacheReadTokens += refusedUsage.cache_read_input_tokens;
      t.cacheWriteTokens += refusedUsage.cache_creation_input_tokens;
    }
    if (ran) {
      t.inputTokens += ran.usage.input_tokens;
      t.outputTokens += ran.usage.output_tokens;
      t.cacheReadTokens += ran.usage.cache_read_input_tokens;
      t.cacheWriteTokens += ran.usage.cache_creation_input_tokens;
      t.safetyStops += typeof ran.safety_stops === 'number' ? ran.safety_stops : 0;
    }
    if (modelReported) t.modelReported = modelReported;
    this.guard(run);
    await this.store.updateTurnTotals(run.turn.id, this.deps.machineId, run.totals);
    // Calibration slice 2: a step that reached the model with no allowance reading is logged (R18 cannot act).
    if (ran && (!rl || rl.utilization === null)) this.log('allowance_reading_missing', { turn_id: run.turn.id, step });
    if (ran) {
      this.guard(run);
      if (rl || ran.credential_expires_at) {
        await this.store.recordObservation({
          utilization: rl?.utilization ?? null,
          type: rl?.type ?? null,
          resetsAt: rl?.resets_at ?? null,
          usingOverage: rl?.is_using_overage ?? null,
          overageStatus: rl?.overage_status ?? null,
          credentialExpiresAt: ran.credential_expires_at,
          observedAt: this.nowIso(),
        });
      }
    }
    if (result.ok) {
      const runtime = await this.store.getRuntimeState();
      this.guard(run);
      if (runtime.loginState !== 'ok') await this.store.setLoginState('ok');
    }
  }

  protected async handleFailure(run: TurnRun, code: HikuDriverCode): Promise<HikuTurnOutcome> {
    switch (code) {
      case 'model_refused':
        // R49: the model platform refused. No repair step and no retry of any kind (either would be an
        // attempt to get round a safeguard): the turn ends `done` with one fixed notice, no model text.
        this.log('model_refused', { conversation_id: run.turn.conversationId, turn_id: run.turn.id, step: run.steps });
        return this.end(run, 'done', 'model_refused', { kind: 'notice', body: HIKU_TEXT.modelRefused });
      case 'login_expired':
        this.guard(run);
        await this.store.setLoginState('expired');
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.loginExpired });
      case 'model_unavailable':
        this.guard(run);
        await this.store.setLoginState('model_unavailable');
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.modelUnavailable });
      case 'model_mismatch': {
        this.guard(run);
        const since = new Date(this.clock() - MISMATCH_WINDOW_MS).toISOString();
        const count = await this.store.countStepErrorsSince('model_mismatch', since);
        if (count >= MISMATCH_HALT_COUNT) {
          this.guard(run);
          if (await this.store.setHalt('automatic: three model_mismatch steps within an hour')) {
            this.log('halted', { turn_id: run.turn.id, code: 'model_mismatch' });
          }
        }
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.modelUnavailable });
      }
      case 'usage_limit':
        this.guard(run);
        await this.store.setLoginState('limited');
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.usageLimit });
      case 'overloaded':
      case 'busy':
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.overloaded });
      case 'step_budget':
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.stepBudget });
      case 'isolation_breach':
        this.guard(run);
        if (await this.store.setHalt('automatic: isolation_breach')) this.log('halted', { turn_id: run.turn.id, code });
        return this.end(run, 'failed', code, { kind: 'error', body: HIKU_TEXT.isolationBreach });
      case 'cancelled':
        if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
        if (this.checkWall(run)) return this.end(run, 'done', 'turn_wall_clock', { kind: 'notice', body: HIKU_TEXT.turnLimit });
        return this.end(run, 'failed', 'spawn_failed', { kind: 'error', body: this.wentWrongText(run) });
      default:
        // timeout, spawn_failed, bad_output, unsafe_input
        return this.end(run, 'failed', code, { kind: 'error', body: this.wentWrongText(run) });
    }
  }
}

export function createHikuEngine(deps: HikuEngineDeps): HikuEngine {
  return new HikuEngine(deps);
}
