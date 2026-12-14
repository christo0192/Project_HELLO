/**
 * Ask Hiku: the conversation engine (design 3.1, 3.3, 3.6, 3.8, 3.9 and section 4 step 1, with
 * rulings R13 to R18, R20, R22 to R24 and R26 to R31). A library: no route, worker or scheduler
 * imports it in this slice.
 *
 * One turn:
 *   1. Claim the request slot (`hiku_claim_turn_slot`), retrying every `claimRetryMs` (at most 1 s,
 *      R28) while the turn is queued, posting the queue position as a status, until claimed,
 *      cancelled, the queue wait runs out, or the lease lapses. The lease is renewed every
 *      `renewEveryMs` from the start (queued too); the moment a renewal answers false the engine
 *      stops: no further model step, tool call, message append or step write (R29). The sweeper then
 *      closes the turn (R26).
 *   2. Up to `stepsPerTurn` steps, each: the pre-step checks (budget.ts), render the input
 *      (render.ts), one driver step (aborted at once on cancel, lease loss or the turn's wall clock),
 *      record the step (R13: `is_error` from the result, R16, R18 allowance, R31), parse the envelope
 *      (one repair step, then `bad_output`), store the prose, then the tool calls in order. A `live`
 *      proposal writes the pending action (after expiring the chat's stale card, R27) and a card
 *      message, and ends the turn `awaiting_confirmation`; nothing live ever executes here. Calls
 *      after it in the same step are recorded as refused.
 *   3. Every failure code of the driver has its user wording and side effect (design 3.3): sign-in
 *      state, automatic halt on `isolation_breach` or three `model_mismatch` in an hour (3.9).
 *   4. A turn always ends with a final state and a user-visible message, except after a lost lease,
 *      where R29 forbids writing and the sweeper posts the message.
 */

import { randomUUID } from 'node:crypto';
import { checkAdmission, type HikuAdmission } from './budget.js';
import type { HikuConfig } from './config.js';
import type { HikuModelDriver, HikuStepResult } from './driver.js';
import { ENVELOPE_REPAIR_HINT, parseEnvelope, type EnvelopeFailure } from './envelope.js';
import { HikuEventBus } from './events.js';
import { HIKU_TEXT, queuePositionText } from './messages.js';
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
import {
  executeToolCall,
  HikuTurnToolLimits,
  type HikuStaffRole,
  type HikuToolOutcome,
  type HikuToolRegistry,
  type HikuToolRefusal,
} from './tools/registry.js';

export interface HikuTurnUser {
  id: string;
  role: HikuStaffRole;
  /** Display name; only the first word reaches the model (design 3.8). */
  firstName: string;
}

export type HikuEngineLog = (
  event: 'turn_claimed' | 'turn_end' | 'step_end' | 'lease_lost' | 'halted' | 'engine_error',
  fields: { turn_id?: string; step?: number; code?: string; state?: string; duration_ms?: number },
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
  timing?: { renewEveryMs?: number; claimRetryMs?: number; cancelPollMs?: number };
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

class LeaseLost extends Error {
  constructor() {
    super('lease_lost');
  }
}

const MISMATCH_WINDOW_MS = 60 * 60 * 1000;
const MISMATCH_HALT_COUNT = 3;
const FINAL_STATES = new Set(['awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface EndMessage {
  kind: HikuMessageKind;
  body: string;
}

/** Per-turn mutable state. */
class TurnRun {
  leaseLost = false;
  cancelled = false;
  wallExpired = false;
  changed = false;
  steps = 0;
  lastSeq = 0;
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

  constructor(readonly turn: HikuTurn, readonly user: HikuTurnUser) {}

  get stepSignal(): AbortSignal {
    return AbortSignal.any([this.cancelCtrl.signal, this.leaseCtrl.signal, this.wallCtrl.signal]);
  }
}

export class HikuEngine {
  readonly events: HikuEventBus;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newId: () => string;
  private readonly boundary: () => string;
  private readonly log: HikuEngineLog;
  private readonly renewEveryMs: number;
  private readonly claimRetryMs: number;
  private readonly cancelPollMs: number;
  private readonly active = new Map<string, TurnRun>();

  constructor(private readonly deps: HikuEngineDeps) {
    if (deps.systemPrompt.text.includes('@')) throw new Error('hiku_system_prompt_contains_at_sign');
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(deps.machineId)) throw new Error('hiku_machine_id_invalid');
    this.events = deps.events ?? new HikuEventBus();
    this.clock = deps.clock ?? (() => Date.now());
    this.sleep = deps.sleep ?? defaultSleep;
    this.newId = deps.newId ?? (() => randomUUID());
    this.boundary = deps.newBoundary ?? newBoundary;
    this.log = deps.log ?? (() => undefined);
    this.renewEveryMs = deps.timing?.renewEveryMs ?? deps.config.lease.renewEveryMs;
    this.claimRetryMs = Math.min(1_000, deps.timing?.claimRetryMs ?? deps.config.lease.claimRetryMs);
    this.cancelPollMs = deps.timing?.cancelPollMs ?? 3_000;
  }

  private get config(): HikuConfig {
    return this.deps.config;
  }

  private get store(): HikuStore {
    return this.deps.store;
  }

  private nowIso(): string {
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

  /** Whether this process is running the turn now. */
  isRunning(turnId: string): boolean {
    return this.active.has(turnId);
  }

  /** Run a queued turn to its end on this machine. */
  async runTurn(input: { turnId: string; user: HikuTurnUser; progress?: Record<string, unknown> | null; chatKind?: string }): Promise<HikuTurnOutcome> {
    const turn = await this.store.getTurn(input.turnId);
    if (!turn || turn.machineId !== this.deps.machineId || turn.userId !== input.user.id) {
      return { turnId: input.turnId, state: 'not_claimed', errorCode: null, steps: 0 };
    }
    if (FINAL_STATES.has(turn.state)) {
      return { turnId: turn.id, state: turn.state as HikuFinalTurnState, errorCode: turn.errorCode, steps: turn.steps };
    }
    if (this.active.has(turn.id)) return { turnId: turn.id, state: 'not_claimed', errorCode: null, steps: 0 };
    const run = new TurnRun(turn, input.user);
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

  private startRenewal(run: TurnRun): void {
    let inFlight = false;
    let errors = 0;
    let lastCancelPoll = this.clock();
    run.renewTimer = setInterval(() => {
      if (inFlight || run.leaseLost) return;
      inFlight = true;
      void (async () => {
        try {
          const renewed = await this.store.renewTurnLease({ turnId: run.turn.id, machineId: this.deps.machineId, leaseSeconds: this.config.lease.seconds });
          errors = 0;
          if (!renewed) {
            this.loseLease(run);
            return;
          }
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

  private loseLease(run: TurnRun): void {
    if (run.leaseLost) return;
    run.leaseLost = true;
    run.leaseCtrl.abort();
    if (run.renewTimer) clearInterval(run.renewTimer);
    run.renewTimer = null;
  }

  private stopTimers(run: TurnRun): void {
    if (run.renewTimer) clearInterval(run.renewTimer);
    if (run.wallTimer) clearTimeout(run.wallTimer);
    run.renewTimer = null;
    run.wallTimer = null;
  }

  /** Throws LeaseLost when the lease is gone (R29: nothing more may be written). */
  private guard(run: TurnRun): void {
    if (run.leaseLost) throw new LeaseLost();
  }

  private async refreshCancel(run: TurnRun): Promise<void> {
    if (run.cancelled) return;
    const fresh = await this.store.getTurn(run.turn.id);
    if (fresh?.cancelRequestedAt) {
      run.cancelled = true;
      run.cancelCtrl.abort();
    }
  }

  // ── writes ──

  private async append(run: TurnRun, kind: HikuMessageKind, body: string | null, card: Record<string, unknown> | null = null): Promise<number> {
    this.guard(run);
    const { seq } = await this.store.appendMessage({ conversationId: run.turn.conversationId, author: 'hiku', kind, body, card, turnId: run.turn.id });
    run.lastSeq = Math.max(run.lastSeq, seq);
    this.events.emit(run.turn.conversationId, { type: 'message', seq });
    return seq;
  }

  private async end(run: TurnRun, state: HikuFinalTurnState, errorCode: string | null, message: EndMessage | null): Promise<HikuTurnOutcome> {
    this.guard(run);
    if (message) {
      const before = run.lastSeq;
      await this.append(run, message.kind, message.body);
      const longAt = this.config.context.longChatMessages;
      if (before > 0 && before <= longAt && run.lastSeq > longAt) await this.append(run, 'notice', HIKU_TEXT.longChat);
    }
    this.guard(run);
    await this.store.finishTurn({ turnId: run.turn.id, machineId: this.deps.machineId, state, errorCode });
    this.events.emit(run.turn.conversationId, { type: 'turn_end', turnId: run.turn.id, state });
    this.log('turn_end', { turn_id: run.turn.id, state, code: errorCode ?? undefined, step: run.steps });
    return { turnId: run.turn.id, state, errorCode, steps: run.steps };
  }

  private wentWrongText(run: TurnRun): string {
    return run.changed ? HIKU_TEXT.wentWrongAfterChanges : HIKU_TEXT.wentWrong;
  }

  // ── the turn ──

  private async claim(run: TurnRun): Promise<'claimed' | HikuTurnOutcome> {
    const deadline = this.clock() + this.config.concurrency.queueMaxWaitMs;
    let lastPosition: number | null = null;
    let lastCancelCheck = this.clock();
    for (;;) {
      this.guard(run);
      if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
      const status = await this.store.claimTurnSlot({
        turnId: run.turn.id,
        machineId: this.deps.machineId,
        leaseSeconds: this.config.lease.seconds,
        globalMax: this.config.concurrency.globalRunning,
        userMax: this.config.concurrency.userRunning,
      });
      this.guard(run);
      if (status === 'claimed') return 'claimed';
      if (status === 'not_found' || status === 'not_owner' || status === 'not_queued') {
        // The lease lapsed or the sweeper closed the turn: it is no longer ours to write.
        this.loseLease(run);
        throw new LeaseLost();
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

  private async execute(run: TurnRun, progress: Record<string, unknown> | null, chatKindOverride?: string): Promise<HikuTurnOutcome> {
    const conversation = await this.store.getConversation(run.turn.conversationId);
    if (!conversation || conversation.ownerId !== run.user.id) {
      return this.end(run, 'failed', 'conversation_not_found', null);
    }
    run.lastSeq = conversation.lastSeq;

    const claimed = await this.claim(run);
    if (claimed !== 'claimed') return claimed;
    this.log('turn_claimed', { turn_id: run.turn.id });
    run.wallTimer = setTimeout(() => {
      run.wallExpired = true;
      run.wallCtrl.abort();
    }, this.config.limits.turnWallClockMs);
    (run.wallTimer as { unref?: () => void }).unref?.();

    const limits = new HikuTurnToolLimits(this.config.limits);
    const results: HikuRenderedToolResult[] = [];
    const access = { role: run.user.role, capabilities: this.config.capabilities };
    const enabledTools = this.deps.registry.enabledFor(access);
    let repairHint: EnvelopeFailure | null = null;
    let repairUsed = false;
    const chatKind = chatKindOverride ?? conversation.kind;

    for (let step = 1; ; step += 1) {
      if (step > this.config.limits.stepsPerTurn) return this.end(run, 'done', 'turn_limit', { kind: 'notice', body: HIKU_TEXT.turnLimit });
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
            steps_left_in_turn: this.config.limits.stepsPerTurn - step,
            tool_calls_left: Math.max(0, this.config.limits.toolCallsPerTurn - limits.callsThisTurn),
          },
          notes,
        },
        history,
        olderToolCalls: older,
        currentResults: results,
        repairHint: repairHint ? ENVELOPE_REPAIR_HINT[repairHint] : null,
        boundary: this.boundary(),
        maxMessages: this.config.context.maxMessages,
        maxChars: this.config.context.maxChars,
        untrustedMaxChars: this.config.context.untrustedMaxChars,
      });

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
        });
      } catch {
        result = { ok: false, code: 'spawn_failed', detail: 'driver_threw' };
      }
      this.guard(run);
      run.steps = step;
      // Defence in depth: the brain already refuses another model; check again here.
      if (result.ok && result.model_reported !== this.config.model) {
        result = { ok: false, code: 'model_mismatch', detail: 'api_model_check' };
      }
      await this.recordStep(run, step, kind, result, this.clock() - started);
      this.log('step_end', { turn_id: run.turn.id, step, code: result.ok ? 'ok' : result.code, duration_ms: this.clock() - started });

      if (!result.ok) return this.handleFailure(run, result.code);

      const envelope = parseEnvelope(result.text);
      if (!envelope.ok) {
        if (!repairUsed) {
          repairUsed = true;
          repairHint = envelope.reason;
          continue;
        }
        return this.end(run, 'failed', 'bad_output', { kind: 'error', body: this.wentWrongText(run) });
      }
      const say = normalizeModelText(envelope.say, this.config.context.sayMaxChars);
      const asks = envelope.actions.ask.map((a) => normalizeModelText(a, 500)).filter((a) => a !== '');
      const calls = envelope.actions.tool_calls;

      if (calls.length === 0) {
        if (say === '' && asks.length === 0) {
          if (!repairUsed) {
            repairUsed = true;
            repairHint = 'empty';
            continue;
          }
          return this.end(run, 'failed', 'bad_output', { kind: 'error', body: this.wentWrongText(run) });
        }
        repairHint = null;
        this.guard(run);
        const body = [say, ...asks].filter((p) => p !== '').join('\n\n');
        await this.append(run, 'text', body, asks.length > 0 ? { type: 'asks', items: asks } : null);
        return this.end(run, 'done', null, null);
      }
      repairHint = null;

      if (say !== '' || asks.length > 0) {
        const body = [say, ...asks].filter((p) => p !== '').join('\n\n');
        await this.append(run, 'text', body, asks.length > 0 ? { type: 'asks', items: asks } : null);
      }

      limits.startStep();
      let liveProposed = false;
      let limitHit = false;
      for (let idx = 0; idx < calls.length; idx += 1) {
        const stopBetween = await this.stopReason(run);
        if (stopBetween) return stopBetween;
        const call = calls[idx];
        const def = this.deps.registry.get(call.tool);
        if (def && !liveProposed) {
          let label = def.name;
          try {
            label = String(def.label(call.args as never)).slice(0, 200) || def.name;
          } catch {
            label = def.name;
          }
          this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'tool', label } });
        }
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
          },
          newId: this.newId,
          forceRefusal,
        });
        this.guard(run);
        const afterSeq = run.lastSeq;
        const ref = `c${step}_${idx}`;
        const handled = await this.handleOutcome(run, outcome, ref, afterSeq, results);
        if (handled === 'rate_limited') {
          return this.end(run, 'failed', 'rate_limited', { kind: 'notice', body: HIKU_TEXT.slowDown });
        }
        if (handled === 'live') liveProposed = true;
        if (handled === 'limit') limitHit = true;
      }
      if (liveProposed) return this.end(run, 'awaiting_confirmation', null, null);
      if (limitHit) return this.end(run, 'done', 'turn_limit', { kind: 'notice', body: HIKU_TEXT.turnLimit });
    }
  }

  /** Cancel, wall clock or lost lease between steps and tool calls. */
  private async stopReason(run: TurnRun): Promise<HikuTurnOutcome | null> {
    this.guard(run);
    await this.refreshCancel(run);
    this.guard(run);
    if (run.cancelled) return this.end(run, 'cancelled', 'cancelled', { kind: 'notice', body: HIKU_TEXT.cancelled });
    if (run.wallExpired) return this.end(run, 'done', 'turn_wall_clock', { kind: 'notice', body: HIKU_TEXT.turnLimit });
    return null;
  }

  /** The recorder, refusing every write once the lease is lost (R29). */
  private guardedRecorder(run: TurnRun) {
    return {
      insertToolCall: async (row: Parameters<HikuStore['insertToolCall']>[0]) => {
        this.guard(run);
        return this.store.insertToolCall(row);
      },
      finishToolCall: async (finish: Parameters<HikuStore['finishToolCall']>[0]) => {
        this.guard(run);
        return this.store.finishToolCall(finish);
      },
    };
  }

  private async handleOutcome(
    run: TurnRun,
    outcome: HikuToolOutcome,
    ref: string,
    afterSeq: number,
    results: HikuRenderedToolResult[],
  ): Promise<'ok' | 'live' | 'limit' | 'rate_limited'> {
    switch (outcome.kind) {
      case 'refused':
        results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: outcome.code }, afterSeq });
        return outcome.code === 'turn_tool_limit' || outcome.code === 'live_limit' ? 'limit' : 'ok';
      case 'ok':
        if (outcome.cls !== 'read') run.changed = true;
        results.push({ callRef: ref, tool: outcome.tool, status: 'ok', data: outcome.result.data, untrusted: outcome.result.untrusted, afterSeq });
        return 'ok';
      case 'failed':
        results.push({ callRef: ref, tool: outcome.tool, status: 'failed', data: { status: 'failed', code: outcome.code, http_status: outcome.httpStatus }, afterSeq });
        return 'ok';
      case 'unknown_outcome':
        results.push({ callRef: ref, tool: outcome.tool, status: 'unknown_outcome', data: { status: 'unknown_outcome' }, afterSeq });
        return 'ok';
      case 'rate_limited':
        results.push({ callRef: ref, tool: outcome.tool, status: 'rate_limited', data: { status: 'rate_limited', retry_after_s: outcome.retryAfterS }, afterSeq });
        return 'rate_limited';
      case 'live_proposal': {
        this.guard(run);
        await this.store.expireStalePendingActions(run.turn.conversationId); // R27
        this.guard(run);
        const expiresAt = new Date(this.clock() + this.config.pendingActionTtlSeconds * 1000).toISOString();
        const inserted = await this.store.insertPendingAction({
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
        this.guard(run);
        if (!inserted.ok) {
          await this.store.finishToolCall({ id: outcome.callId, state: 'refused', refusalCode: 'pending_card_exists' });
          results.push({ callRef: ref, tool: outcome.tool, status: 'refused', data: { status: 'refused', code: 'pending_card_exists' }, afterSeq });
          return 'ok';
        }
        await this.store.finishToolCall({ id: outcome.callId, state: 'pending_confirmation', resultSummary: { status: 'awaiting_confirmation' } });
        await this.append(run, 'card', null, {
          type: 'confirm',
          pending_action_id: inserted.id,
          tool_call_id: outcome.callId,
          tool: outcome.tool,
          label: outcome.label,
          preview: outcome.preview,
          preview_hash: outcome.previewHash,
          expires_at: expiresAt,
        });
        results.push({ callRef: ref, tool: outcome.tool, status: 'awaiting_confirmation', data: { status: 'awaiting_confirmation' }, afterSeq });
        return 'live';
      }
      default:
        return 'ok';
    }
  }

  private async recordStep(run: TurnRun, step: number, kind: 'model' | 'repair', result: HikuStepResult, elapsedMs: number): Promise<void> {
    this.guard(run);
    const rl = result.ok ? result.rate_limit : null;
    await this.store.insertStep({
      turnId: run.turn.id,
      step,
      userId: run.user.id,
      kind,
      isError: !result.ok, // R13
      errorCode: result.ok ? null : result.code,
      modelReported: result.ok ? result.model_reported : null,
      costEstimateUsd: result.ok && typeof result.cost_usd === 'number' ? result.cost_usd : 0,
      inputTokens: result.ok ? result.usage.input_tokens : null,
      outputTokens: result.ok ? result.usage.output_tokens : null,
      cacheReadTokens: result.ok ? result.usage.cache_read_input_tokens : null,
      cacheWriteTokens: result.ok ? result.usage.cache_creation_input_tokens : null,
      durationMs: result.ok ? result.duration_ms : Math.max(0, Math.floor(elapsedMs)),
      safetyStops: result.ok && typeof result.safety_stops === 'number' ? result.safety_stops : 0,
      allowanceUtilization: rl?.utilization ?? null,
      allowanceType: rl?.type ?? null,
      allowanceResetsAt: rl?.resets_at ?? null,
      usingOverage: rl?.is_using_overage ?? null,
      overageStatus: rl?.overage_status ?? null,
    });
    if (result.ok) {
      const t = run.totals;
      t.steps = step;
      t.costEstimateUsd += typeof result.cost_usd === 'number' ? result.cost_usd : 0;
      t.inputTokens += result.usage.input_tokens;
      t.outputTokens += result.usage.output_tokens;
      t.cacheReadTokens += result.usage.cache_read_input_tokens;
      t.cacheWriteTokens += result.usage.cache_creation_input_tokens;
      t.safetyStops += typeof result.safety_stops === 'number' ? result.safety_stops : 0;
      t.modelReported = result.model_reported;
    } else {
      run.totals.steps = step;
    }
    this.guard(run);
    await this.store.updateTurnTotals(run.turn.id, this.deps.machineId, run.totals);
    if (result.ok) {
      this.guard(run);
      if (rl || result.credential_expires_at) {
        await this.store.recordObservation({
          utilization: rl?.utilization ?? null,
          type: rl?.type ?? null,
          resetsAt: rl?.resets_at ?? null,
          usingOverage: rl?.is_using_overage ?? null,
          overageStatus: rl?.overage_status ?? null,
          credentialExpiresAt: result.credential_expires_at,
          observedAt: this.nowIso(),
        });
      }
      const runtime = await this.store.getRuntimeState();
      this.guard(run);
      if (runtime.loginState !== 'ok') await this.store.setLoginState('ok');
    }
  }

  private async handleFailure(run: TurnRun, code: Exclude<HikuStepResult, { ok: true }>['code']): Promise<HikuTurnOutcome> {
    switch (code) {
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
        if (run.wallExpired) return this.end(run, 'done', 'turn_wall_clock', { kind: 'notice', body: HIKU_TEXT.turnLimit });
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
