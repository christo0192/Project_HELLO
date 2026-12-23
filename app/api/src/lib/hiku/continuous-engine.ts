/**
 * Ask Hiku, calibration slice 2: one continuous model run per question (HIKU_ENGINE=continuous).
 *
 * The step engine (engine.ts) asks the model once per step and parses an actions block. Here the model runs
 * once per question in the brain (POST /v1/turn) and calls Hiku's tools itself over MCP; each call comes back
 * to this engine and goes through the very same path as before: executeToolCall (registry, role, capability,
 * argument checks, recorder, redaction, verify, change log) and handleOutcome (results, live proposals and
 * their Confirm card, R27 stale cards, the previous_attempt_unresolved guard). What is shared is inherited:
 * the claim and queue, the lease, cancel and wall clock, `end`, the recorder and the start-of-turn settling.
 *
 * What differs (design-calibration-2 and its decisions):
 *  - The chat's CLI session is stored (0220) and resumed: the prompt carries only what is new since the
 *    stored session (`last_seq`); a missing, unreadable or failed one is rebuilt from the chat's messages.
 *    A run that fails before any tool call on a resumed session is tried once more on a rebuilt one
 *    (decision 7: a session from another CLI version is tried first).
 *  - Text the model writes between lookups is the status line only, one plain line, no guard (decision 5).
 *  - A live proposal or ask_user ends the run: the model is told so, gets up to a minute to finish, and
 *    whatever it writes after that is dropped. The run is not killed mid-call, so the stored session never
 *    holds a cut-off call that a resume would repeat (the CLI repeats it, proven on 2.1.347).
 *  - The guards only log (`guard_would_replace`), except a sentence saying a live action has happened
 *    while that action's card in this chat was not executed: it is still corrected (decision 2).
 *  - Cost is the CLI's cumulative figure minus the stored one; the daily budget counts USD only (decision 4).
 *    Backstops: the run's wall clock (10 minutes), its USD cap (2, or what is left of today), and 2,550
 *    calls; per-question step, lookup, loopback and read caps are lifted. The per-user loopback limiter is
 *    waited out and never ends the run (decision 10).
 *  - One step row per model run (a retry is step 2); tool call n is numbered step floor(n/51)+1, idx n%51.
 *  - Pasted pictures (M047): the pictures of the messages this run's prompt carries go to the model as native image
 *    blocks, before the text, in the order they were attached. A resumed session already holds the earlier ones, so
 *    only the messages since it (the new question) bring pictures; a rebuilt session gets the newest four again and
 *    the older ones are named in the text as "attached earlier, not shown again". A brain that does not advertise
 *    pictures gets none: the question goes through as text and the user is told in one plain sentence.
 */

import { checkAdmission, type HikuAdmission } from './budget.js';
import type { HikuPictureStore } from './picture-store.js';
import { HIKU_PICTURE_NOTICE } from './picture-messages.js';
import { HIKU_PICTURES_MESSAGE_MAX_BYTES, HIKU_PICTURES_REBUILD_MAX, HIKU_PICTURES_REBUILD_MAX_BYTES, picturesOfCard, type HikuPictureRef } from './pictures.js';
import { sha256Hex } from './canonical.js';
import { choicesCard, choicesTexts, parseChoices } from './choices.js';
import { HIKU_CONTINUOUS_MIN_RUN_USD } from './config.js';
import type { HikuDriverCode } from './driver.js';
import { HikuEngine, LeaseLost, LIMITER_WAIT_MARGIN_MS, MAY_HAVE_RUN, type HikuEngineDeps, type HikuTurnOutcome, type HikuTurnUser, type TurnRun } from './engine.js';
import { checkClaims, claimKindsInData, replaceClaims, type HikuLiveClaim } from './guards/claims.js';
import { checkGrounding, groundingReasons } from './guards/grounding.js';
import { istDate, newBoundary, renderStepInput, renderToolResultText, type HikuRenderedToolResult, type HikuSystemPrompt } from './render.js';
import type { HikuSessionStore, HikuStoredSession } from './session-store.js';
import type { HikuConversation, HikuMessage } from './store.js';
import { normalizeContinuousText } from './text.js';
import { executeToolCall, HikuTurnToolLimits } from './tools/registry.js';
import {
  buildMcpCatalogue,
  fromMcpName,
  HIKU_ASK_USER_TOOL,
  toMcpName,
  type HikuTurnDriver,
  type HikuTurnImage,
  type HikuTurnResult,
  type HikuTurnToolAnswer,
  type HikuTurnToolCall,
} from './turn-client.js';

/** What the model is told after a tool call (fixed server text; no user or model words). */
export const HIKU_CONTINUOUS_NOTE = Object.freeze({
  // Review finding 8: the model writes its message for the card after it is shown (that is how it works), so it is
  // asked for exactly that, and the text goes beside the card.
  liveShown: 'Card shown, nothing has run. Now write your short message to the user: answer what they asked, say what the card does and anything to check first. Do not say it has happened. No more tool calls.',
  askShown: 'Shown to the user. Their answer comes as the next message. End your turn now: write nothing more.',
  ended: 'This turn has ended. Write nothing more.',
  calls: 'This question has used all its lookups. Answer now with what you have found. If something is still unknown, say what in a few words.',
  time: 'This question is nearly out of time. Answer now with what you have found. If something is still unknown, say what in a few words.',
  badChoices: 'Those choices could not be shown: one to three questions, two to four options each, short labels. Fix them and call ask_user again, or answer in text.',
});

/** Review finding 8: the sentence beside a Confirm card when the model wrote nothing for it (a card is never alone). */
export const HIKU_CONTINUOUS_CARD_ALONE = 'The card shows what would change. Nothing has run: it runs only if you confirm.';

/** A run needs at least this much of the day's USD left to start (its own cap is then what is left). */
export const CONTINUOUS_MIN_RUN_USD = HIKU_CONTINUOUS_MIN_RUN_USD;
/** After a live proposal or ask_user, the run gets this long to end on its own before it is stopped. */
export const CONTINUOUS_WRAP_UP_MS = 60_000;
/** Tool calls stop with the time note when less than this is left of the run's wall clock. */
export const CONTINUOUS_TIME_NOTE_MS = 60_000;
/** The longest a per-user limiter wait may take inside one call (decision 10). */
const LIMITER_WAIT_MAX_MS = 60_000;
const CALLS_PER_STEP_ROW = 51;
/** Failures of the stream itself (the brain restarted, the connection dropped): `brain_lost`. */
const BRAIN_LOST = new Set(['brain_connection', 'stream_ended_without_result', 'stream_silent', 'tool_result_not_delivered']);

export interface HikuContinuousDeps {
  driver: HikuTurnDriver;
  sessions: HikuSessionStore;
  systemPrompt: HikuSystemPrompt;
  /** Pasted pictures (M047): where their bytes are read from. Absent: no picture is ever handed to the model. */
  pictures?: HikuPictureStore;
}

/** The prompt of one run and the pictures that go with it. */
interface HikuRunPrompt {
  text: string;
  images: HikuTurnImage[];
  /** The ids of the pictures in `images`, in the same order. */
  imageIds: string[];
}

/**
 * A failure detail as it may be logged: a short `word` or `word:value` of plain characters, never a tool name the
 * model chose (an isolation breach) or anything longer; otherwise `detail_redacted`.
 */
export function loggableDetail(detail: string): string {
  if (detail.startsWith('tool_use:')) return 'tool_use_foreign';
  return /^[a-z_]{1,40}(?::[A-Za-z0-9_.,-]{1,60})?$/.test(detail) ? detail : 'detail_redacted';
}

/** One line for the status line: markdown marks out, spaces folded, at most 80 characters. */
export function statusLine(text: string): string | null {
  const line = text.replace(/\*\*|__|^#+\s*/gm, '').replace(/\s+/g, ' ').trim();
  if (line === '') return null;
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

interface RunState {
  calls: number;
  /** Text since the last tool call (the reply written beside a live proposal or ask_user). */
  pendingText: string;
  statusNote: string | null;
  ended: 'live' | 'ask' | null;
  /** The text written beside the live proposal that ended the run, normalised. */
  endingBeside: string;
  /** The turn already ended inside a tool call (cancel, wall clock, a card that could not be made). */
  outcome: HikuTurnOutcome | null;
  /** Review finding 3: the erasure epoch read at the start of the run (null: unknown, so nothing is stored). */
  epoch: number | null;
}

export class HikuContinuousEngine extends HikuEngine {
  /** Turns that already told the user their pictures could not be shown (M047). */
  private readonly pictureNoticed = new WeakSet<TurnRun>();

  constructor(deps: HikuEngineDeps, private readonly continuous: HikuContinuousDeps) {
    super(deps);
    if (continuous.systemPrompt.text.includes('@')) throw new Error('hiku_system_prompt_contains_at_sign');
  }

  /** Decision 4: USD only (a question is not a step), with a run's minimum left. */
  override async checkTurnAdmission(user: HikuTurnUser): Promise<HikuAdmission> {
    const runtime = await this.store.getRuntimeState();
    const nowMs = this.clock();
    const first = checkAdmission({ config: this.config, userId: user.id, role: user.role, runtime, usage: null, nowMs });
    if (!first.ok) return first;
    const usage = await this.store.budgetUsage(user.id, this.nowIso());
    return checkAdmission({ config: this.config, userId: user.id, role: user.role, runtime, usage, nowMs, usdOnly: { reserveUsd: CONTINUOUS_MIN_RUN_USD } });
  }

  protected override async execute(run: TurnRun, progress: Record<string, unknown> | null, chatKindOverride?: string): Promise<HikuTurnOutcome> {
    const conversation = await this.store.getConversation(run.turn.conversationId);
    if (!conversation || conversation.ownerId !== run.user.id) return this.end(run, 'failed', 'conversation_not_found', null);
    run.lastSeq = conversation.lastSeq;

    const claimed = await this.claim(run);
    if (claimed !== 'claimed') return claimed;
    this.log('turn_claimed', { turn_id: run.turn.id });
    const maxMs = this.config.continuous.maxMs;
    run.wallDeadline = this.clock() + maxMs;
    run.wallTimer = setTimeout(() => {
      run.wallExpired = true;
      run.wallCtrl.abort();
    }, maxMs);
    (run.wallTimer as { unref?: () => void }).unref?.();

    const results: HikuRenderedToolResult[] = [...run.initialResults];
    const allowTool = run.user.personal?.allowTool;
    const access = { role: run.user.role, capabilities: this.config.capabilities, ...(allowTool ? { allowTool } : {}) };
    const enabled = this.deps.registry.enabledFor(access);
    await this.startOfTurn(run, results);
    const stop = await this.stopReason(run);
    if (stop) return stop;

    const runtime = await this.store.getRuntimeState();
    const usage = await this.store.budgetUsage(run.user.id, this.nowIso());
    const admission = checkAdmission({ config: this.config, userId: run.user.id, role: run.user.role, runtime, usage, nowMs: this.clock(), usdOnly: { reserveUsd: CONTINUOUS_MIN_RUN_USD } });
    if (!admission.ok) return this.end(run, 'failed', admission.code, { kind: 'notice', body: admission.message });
    const left = Math.min(this.config.budgets.userDailyUsd - usage.userCostUsd, this.config.budgets.globalDailyUsd - usage.globalCostUsd);
    const maxUsd = Math.floor(Math.max(CONTINUOUS_MIN_RUN_USD, Math.min(this.config.continuous.maxUsd, left)) * 100) / 100;

    // Review finding 3: the erasure epoch first, then the session; a session is stored at the end only if no
    // candidate erasure happened in between.
    const epoch = await this.continuous.sessions.epoch().catch(() => null);
    let stored = await this.readSession(run);
    const tools = buildMcpCatalogue(enabled.map((name) => this.deps.registry.get(name)).filter((d) => d !== undefined));
    const state: RunState = { calls: 0, pendingText: '', statusNote: null, ended: null, outcome: null, epoch, endingBeside: '' };
    const limits = new HikuTurnToolLimits({ toolCallsPerStep: Number.MAX_SAFE_INTEGER, toolCallsPerTurn: Number.MAX_SAFE_INTEGER, liveProposalsPerTurn: this.config.limits.liveProposalsPerTurn });

    let result: HikuTurnResult;
    let attempt = 0;
    // Set when a run that carried pictures failed before any tool call: the question is asked again as text.
    let noPictures = false;
    for (;;) {
      attempt += 1;
      const sent = stored;
      const rendered = await this.renderPrompt(run, { conversation, chatKind: chatKindOverride ?? conversation.kind, progress, enabled, results, since: sent?.lastSeq ?? null, noPictures });
      const prompt = rendered.text;
      const wrapUp = new AbortController();
      const wrap: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
      const started = this.clock();
      this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'thinking' } });
      this.guard(run);
      try {
        result = await this.continuous.driver.turn({
          requestId: `h${run.turn.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}r${attempt}`,
          system: this.continuous.systemPrompt.text,
          prompt,
          ...(rendered.images.length > 0 ? { images: rendered.images } : {}),
          tools,
          session: sent ? { id: sent.sessionId, data: sent.dataB64 } : null,
          maxUsd,
          timeoutMs: Math.max(10_000, run.wallDeadline - this.clock()),
          effort: this.config.effort,
          signal: AbortSignal.any([run.stepSignal, wrapUp.signal]),
        }, {
          onStatus: (text) => {
            if (state.ended || state.outcome) return;
            state.pendingText = state.pendingText === '' ? text : `${state.pendingText}\n${text}`;
            state.statusNote = statusLine(text);
          },
          onRateLimit: () => undefined,
          onRetry: (reason) => this.log('turn_retry', { turn_id: run.turn.id, code: `brain:${reason}` }),
          onToolCall: async (call) => {
            const answer = await this.toolCall(run, call, { state, limits, access, results });
            if ((state.ended || state.outcome) && !wrap.timer) {
              wrap.timer = setTimeout(() => wrapUp.abort(), state.outcome ? 0 : CONTINUOUS_WRAP_UP_MS);
            }
            return answer;
          },
        });
      } catch (err) {
        if (err instanceof LeaseLost || run.leaseLost) throw err;
        result = { ok: false, code: 'spawn_failed', detail: 'driver_threw', usage: null, costCumulative: null, session: null, toolCalls: state.calls };
      } finally {
        if (wrap.timer) clearTimeout(wrap.timer);
      }
      this.guard(run);
      if (state.outcome) {
        await this.recordRun(run, attempt, result, sent, maxUsd, this.clock() - started);
        return state.outcome;
      }
      if (result.ok && result.model !== this.config.model) {
        await this.recordRun(run, attempt, result, sent, maxUsd, this.clock() - started);
        result = { ok: false, code: 'model_mismatch', detail: `usage_models:${result.model}`, usage: null, costCumulative: null, session: null, toolCalls: result.toolCalls };
      } else {
        await this.recordRun(run, attempt, result, sent, maxUsd, this.clock() - started);
      }
      // Pasted pictures: a run that carried them and failed before any tool call with a bad-output style error (the model
      // API can refuse an image) is asked once more as text, with the "not shown" sentence; and the pictures that were in
      // that run are marked refused, so a later rebuild does not send them again.
      if (!result.ok && rendered.images.length > 0 && !noPictures && result.toolCalls === 0 && !state.ended && result.code === 'bad_output' && !BRAIN_LOST.has(result.detail)) {
        this.log('pictures_not_sent', { turn_id: run.turn.id, code: `run_failed:${loggableDetail(result.detail)}` });
        await this.continuous.pictures?.markRefused(rendered.imageIds, run.user.id, run.turn.conversationId).catch(() => undefined);
        noPictures = true;
        continue;
      }
      // Decision 7: a resumed session that fails before any tool call is rebuilt once (another CLI version,
      // a file the CLI cannot read). Never after a live proposal or a question to the user.
      if (!result.ok && sent && attempt === 1 && result.toolCalls === 0 && !state.ended && (result.code === 'bad_output' || result.code === 'spawn_failed') && !BRAIN_LOST.has(result.detail)) {
        this.log('session_rebuilt', { turn_id: run.turn.id, code: `${result.code}:${loggableDetail(result.detail)}` });
        await this.continuous.sessions.drop(run.turn.conversationId, run.user.id).catch(() => undefined);
        stored = null;
        continue;
      }
      break;
    }

    if (state.ended === 'live') {
      // Review finding 8: one text beside the card, never a card alone. The model's message written after the card
      // (it was asked for it), else what it wrote before the call, else a fixed sentence; through the live-action
      // correction. The session is stored only when it ends with exactly the text the user saw.
      const written = result.ok ? normalizeContinuousText(result.text) : '';
      const chosen = written !== '' ? written : state.endingBeside;
      const body = chosen === '' ? '' : await this.guardFinal(run, chosen, results, [], true);
      await this.append(run, 'text', body === '' ? HIKU_CONTINUOUS_CARD_ALONE : body, null);
      if (result.ok && written !== '' && body === written) await this.saveSession(run, result, state);
      else this.log('session_saved', { turn_id: run.turn.id, code: 'kept_previous', bytes: 0 });
      return this.end(run, 'awaiting_confirmation', null, null);
    }
    if (state.ended === 'ask') {
      // The choices carry the question; anything written after them is dropped. Review finding 12: the session is
      // stored whenever the run finished (a line such as "I've sent you a question" is harmless), so the turn's
      // lookups stay in view for the answer.
      if (result.ok) await this.saveSession(run, result, state);
      else this.log('session_saved', { turn_id: run.turn.id, code: 'kept_previous', bytes: 0 });
      return this.end(run, 'done', null, null);
    }
    if (!result.ok) {
      if (BRAIN_LOST.has(result.detail) && !run.cancelled && !run.wallExpired) return this.end(run, 'failed', 'brain_lost', { kind: 'error', body: this.wentWrongText(run) });
      return this.handleFailure(run, result.code);
    }

    const reply = await this.guardFinal(run, normalizeContinuousText(result.text), results);
    if (reply === '') return this.end(run, 'failed', 'bad_output', { kind: 'error', body: this.wentWrongText(run) });
    await this.append(run, 'text', reply, null);
    await this.saveSession(run, result, state);
    return this.end(run, 'done', null, null);
  }

  // ── one tool call ──

  private async toolCall(
    run: TurnRun,
    call: HikuTurnToolCall,
    c: { state: RunState; limits: HikuTurnToolLimits; access: Parameters<typeof executeToolCall>[0]['access']; results: HikuRenderedToolResult[] },
  ): Promise<HikuTurnToolAnswer> {
    const { state } = c;
    if (state.ended || state.outcome) return { text: HIKU_CONTINUOUS_NOTE.ended, isError: true, endRun: true };
    const stop = await this.stopReason(run);
    if (stop) {
      state.outcome = stop;
      return { text: HIKU_CONTINUOUS_NOTE.ended, isError: true, endRun: true };
    }
    const beside = state.pendingText;
    state.pendingText = '';
    if (state.calls >= this.config.continuous.maxCalls) return { text: HIKU_CONTINUOUS_NOTE.calls, isError: true, endRun: false };
    if (run.wallDeadline - this.clock() < CONTINUOUS_TIME_NOTE_MS) return { text: HIKU_CONTINUOUS_NOTE.time, isError: true, endRun: false };

    if (call.name === HIKU_ASK_USER_TOOL) {
      const choices = parseChoices(call.args);
      if (!choices) return { text: HIKU_CONTINUOUS_NOTE.badChoices, isError: true, endRun: false };
      const body = await this.guardFinal(run, normalizeContinuousText(beside), c.results, choicesTexts(choices));
      // A choice that claims a live action happened is not offered at all (decision 2's one correction).
      const claimsInChoices = (await this.liveCorrection(run, choicesTexts(choices).join('\n'), c.results)).corrected;
      await this.append(run, 'text', body === '' ? null : body, claimsInChoices ? null : choicesCard(choices));
      state.ended = 'ask';
      return { text: HIKU_CONTINUOUS_NOTE.askShown, isError: false, endRun: true };
    }

    const tool = fromMcpName(call.name);
    const n = state.calls;
    state.calls += 1;
    const step = Math.floor(n / CALLS_PER_STEP_ROW) + 1;
    const idx = n % CALLS_PER_STEP_ROW;
    const def = this.deps.registry.get(tool);
    // Review finding 8: the text beside a live proposal is kept for the one message that goes with its card.
    run.heldLiveText = null;
    if (def?.class === 'live') state.endingBeside = normalizeContinuousText(beside);
    c.limits.startStep();
    const startedAt = this.clock();
    const outcome = await executeToolCall({
      registry: this.deps.registry,
      limits: c.limits,
      recorder: this.guardedRecorder(run),
      access: c.access,
      call: { tool, args: call.args },
      ctx: {
        userId: run.user.id,
        role: run.user.role,
        conversationId: run.turn.conversationId,
        turnId: run.turn.id,
        step,
        idx,
        signal: run.cancelCtrl.signal,
        grounding: await this.groundingFor(run),
        notice: async (text: string) => {
          await this.append(run, 'notice', text);
        },
        guard: () => this.guard(run),
        // Decision 10: the per-user limiter is waited out (up to a minute a call) while the run has time.
        limiterWaitMs: () => (run.cancelled || run.leaseLost ? 0 : Math.min(LIMITER_WAIT_MAX_MS, run.wallDeadline - this.clock() - LIMITER_WAIT_MARGIN_MS) - (this.clock() - startedAt)),
      },
      newId: this.newId,
      beforeRun: () => {
        this.guard(run);
        return run.cancelled || this.checkWall(run) ? 'stop' : null;
      },
      timeoutMs: Math.max(0, Math.min(this.toolTimeoutMs + LIMITER_WAIT_MAX_MS, run.wallDeadline - this.clock())),
      onStart: (label) => this.events.emit(run.turn.conversationId, { type: 'status', status: { kind: 'tool', label, ...(state.statusNote ? { note: state.statusNote } : {}) } }),
      onDraftSaved: this.deps.changeLog ? (saved) => this.logDraft(run, saved) : undefined,
    });
    this.guard(run);
    const before = c.results.length;
    const handled = await this.handleOutcome(run, outcome, `c${step}_${idx}`, run.lastSeq, c.results);
    run.heldLiveText = null;
    if (typeof handled === 'object') {
      state.outcome = handled;
      return { text: HIKU_CONTINUOUS_NOTE.ended, isError: true, endRun: true };
    }
    if (handled === 'stopped') {
      const stopped = await this.stopReason(run);
      if (stopped) {
        state.outcome = stopped;
        return { text: HIKU_CONTINUOUS_NOTE.ended, isError: true, endRun: true };
      }
    }
    if (handled === 'live') {
      state.ended = 'live';
      return { text: HIKU_CONTINUOUS_NOTE.liveShown, isError: false, endRun: true };
    }
    const r = c.results.length > before ? c.results[c.results.length - 1] : null;
    if (!r) return { text: '{"status":"failed"}', isError: true, endRun: false };
    return { text: renderToolResultText(r, newBoundary(), this.config.context.untrustedMaxChars), isError: r.status !== 'ok', endRun: false };
  }

  // ── guards: log only, except the live-action correction (decision 2) ──

  /** Claims of a live action happening whose card in this chat was not executed, replaced. */
  private async liveCorrection(run: TurnRun, text: string, results: readonly HikuRenderedToolResult[], turnPutUpCard = false): Promise<{ text: string; corrected: boolean }> {
    if (text === '') return { text, corrected: false };
    const state = await this.claimState(run, results, []);
    const found = checkClaims(text, state);
    if (found.ok) return { text, corrected: false };
    // Slice 2 review finding 11: only a sentence that says a live action happened while its card in this chat was
    // not executed. A first-person claim ("I've paused it") is corrected; a third-person one ("the job is now
    // live") only in a turn that put up no card itself and in which no read returned that state (a reply beside
    // a card that reports what a read said, "the halt state says calling is halted", is true and stays).
    const readKinds = new Set<string>();
    for (const r of results) {
      if (r.status === 'ok' && this.deps.registry.get(r.tool)?.class === 'read') for (const k of claimKindsInData(r.data)) readKinds.add(k);
    }
    const corrects = (c: HikuLiveClaim): boolean => state.stateful.has(c.kind)
      && (c.level === 'always' || (!turnPutUpCard && !readKinds.has(c.kind)));
    const correct = found.claims.filter(corrects);
    const rest = found.claims.filter((c) => !corrects(c));
    if (rest.length > 0) this.log('guard_would_replace', { turn_id: run.turn.id, code: [...new Set(rest.map((c) => `claims:${c.pattern}`))].join(',').slice(0, 200) });
    if (correct.length === 0) return { text, corrected: false };
    run.claimsReplaced = true;
    this.log('claims_replaced', { turn_id: run.turn.id, code: [...new Set(correct.map((c) => `claims:${c.pattern}`))].join(',').slice(0, 200) });
    return { text: replaceClaims(text, correct), corrected: true };
  }

  /** The reply as it is stored: grounding logged only, the one live-action correction applied. */
  private async guardFinal(run: TurnRun, text: string, results: readonly HikuRenderedToolResult[], extra: readonly string[] = [], turnPutUpCard = false): Promise<string> {
    if (text === '' && extra.length === 0) return text;
    const allowed = await this.groundingFor(run);
    const grounding = [text, ...extra].map((part) => checkGrounding(part, allowed));
    if (grounding.some((g) => !g.ok)) this.log('guard_would_replace', { turn_id: run.turn.id, code: groundingReasons(grounding).join(',').slice(0, 200) });
    return (await this.liveCorrection(run, text, results, turnPutUpCard)).text;
  }

  // ── the prompt ──

  private async renderPrompt(
    run: TurnRun,
    p: { conversation: HikuConversation; chatKind: string; progress: Record<string, unknown> | null; enabled: readonly string[]; results: readonly HikuRenderedToolResult[]; since: number | null; noPictures: boolean },
  ): Promise<HikuRunPrompt> {
    const all = await this.store.listRecentMessages(run.turn.conversationId, this.config.context.maxMessages);
    const history = p.since === null ? all : all.filter((m) => m.seq > (p.since as number));
    const pictures = await this.pictureBlocks(run, history, { resumed: p.since !== null, refused: p.noPictures });
    const older = p.since === null ? (await this.store.listRecentToolCalls(run.turn.conversationId, 60)).filter((c) => c.turnId !== run.turn.id) : [];
    const rendered = renderStepInput({
      context: {
        todayIst: istDate(this.clock()),
        firstName: run.user.firstName,
        role: run.user.role,
        chatKind: p.chatKind,
        enabledTools: [...p.enabled.map(toMcpName), HIKU_ASK_USER_TOOL],
        progress: p.progress,
        notes: [
          ...(p.conversation.lastSeq > this.config.context.longChatMessages ? ['chat length: long'] : []),
          p.since === null ? 'session: new (the transcript is the chat so far)' : 'session: resumed (the transcript is what is new since your last reply)',
        ],
      },
      personal: run.user.personal?.block ?? null,
      history,
      olderToolCalls: older,
      currentResults: p.results,
      ...(pictures.mentioned ? { pictures: { shown: pictures.shown } } : {}),
      boundary: this.boundary(),
      maxMessages: this.config.context.maxMessages,
      maxChars: this.config.context.maxChars,
      untrustedMaxChars: this.config.context.untrustedMaxChars,
    });
    const contextBlock = /<hiku_context>[\s\S]*?<\/hiku_context>/.exec(rendered.text);
    if (contextBlock) (await this.groundingFor(run)).addText(contextBlock[0]);
    if (run.user.personal?.ground) (await this.groundingFor(run)).addText(run.user.personal.ground);
    return { text: rendered.text, images: pictures.images, imageIds: pictures.ids };
  }

  /**
   * Pasted pictures (M047): which pictures of these messages go to the model on this run, and their bytes. Newest
   * first up to four pictures and 16 MiB (the model's request must stay under its own cap); the older ones are named
   * in the text only. Nothing is handed over when the driver cannot take pictures, the store is missing or a read
   * fails: the question then goes as text and, when the user's newest message carried pictures, they are told once.
   */
  private async pictureBlocks(run: TurnRun, history: readonly HikuMessage[], opts: { resumed: boolean; refused: boolean }): Promise<{ mentioned: boolean; shown: Set<string> | null; images: HikuTurnImage[]; ids: string[] }> {
    const resumed = opts.resumed;
    const carriers = history.filter((m) => m.author === 'user').map((m) => ({ m, refs: picturesOfCard(m.card) })).filter((c) => c.refs.length > 0);
    if (carriers.length === 0) return { mentioned: false, shown: new Set(), images: [], ids: [] };
    const newest = history.filter((m) => m.author === 'user').at(-1);
    const newestHasPictures = newest !== undefined && carriers.some((c) => c.m.id === newest.id);
    const none = async (sentence: string) => {
      // Once per turn, however many times the prompt is built (a rebuilt session builds it again).
      if (newestHasPictures && !this.pictureNoticed.has(run)) {
        this.pictureNoticed.add(run);
        await this.append(run, 'notice', sentence).catch(() => undefined);
      }
      return { mentioned: true, shown: null, images: [] as HikuTurnImage[], ids: [] as string[] };
    };
    // A run that carried pictures was refused by the model API: this question goes as text.
    if (opts.refused) return none(HIKU_PICTURE_NOTICE.refused);
    const store = this.continuous.pictures;
    let capable = false;
    try {
      capable = this.config.picturesEnabled && store !== undefined && (await this.continuous.driver.supportsImages?.(run.stepSignal)) === true;
    } catch {
      capable = false;
    }
    if (!store || !capable) {
      this.log('pictures_not_sent', { turn_id: run.turn.id, code: 'brain_without_pictures' });
      return none(HIKU_PICTURE_NOTICE.brainNotReady);
    }
    // What goes: the pictures of the question itself (the newest message, or every message since the stored session)
    // first, newest first, then older ones only while the whole stays within what a stored session can hold. A picture
    // sent again (Retry) is one image however many messages carry it.
    const asking = resumed ? carriers : carriers.filter((c) => c.m.id === newest?.id);
    const older = resumed ? [] : carriers.filter((c) => c.m.id !== newest?.id);
    const chosen: HikuPictureRef[] = [];
    let bytes = 0;
    let leftOut = 0;
    const take = (ref: HikuPictureRef, byteLimit: number): void => {
      if (chosen.some((c) => c.id === ref.id)) return;
      if (chosen.length >= HIKU_PICTURES_REBUILD_MAX || bytes + ref.bytes > byteLimit) {
        leftOut += 1;
        return;
      }
      chosen.push(ref);
      bytes += ref.bytes;
    };
    for (const c of [...asking].reverse()) for (const ref of [...c.refs].reverse()) take(ref, HIKU_PICTURES_MESSAGE_MAX_BYTES);
    for (const c of [...older].reverse()) for (const ref of [...c.refs].reverse()) take(ref, HIKU_PICTURES_REBUILD_MAX_BYTES);
    // The transcript names them: "[picture attached earlier, not shown again]". The log says why, by a code.
    if (leftOut > 0) this.log('pictures_not_sent', { turn_id: run.turn.id, code: 'size_or_count' });
    let stored: Awaited<ReturnType<HikuPictureStore['readMany']>>;
    try {
      stored = await store.readMany(chosen.map((r) => r.id), run.user.id, run.turn.conversationId);
    } catch {
      this.log('pictures_not_sent', { turn_id: run.turn.id, code: 'read_failed' });
      return none(HIKU_PICTURE_NOTICE.readFailed);
    }
    // Chronological: the order the user attached them (message by message, picture by picture).
    const order = new Map<string, number>();
    let n = 0;
    for (const c of carriers) for (const ref of c.refs) order.set(ref.id, n++);
    const refusedIds = chosen.filter((r) => stored.get(r.id)?.refused === true).map((r) => r.id);
    if (refusedIds.length > 0) this.log('pictures_not_sent', { turn_id: run.turn.id, code: 'refused_earlier' });
    const found = chosen.filter((r) => stored.has(r.id) && !refusedIds.includes(r.id)).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    if (found.length < chosen.length) this.log('pictures_not_sent', { turn_id: run.turn.id, code: 'missing' });
    if (found.length === 0) return none(refusedIds.length > 0 ? HIKU_PICTURE_NOTICE.refused : HIKU_PICTURE_NOTICE.readFailed);
    const images: HikuTurnImage[] = found.map((r) => ({ mediaType: r.mime, data: (stored.get(r.id) as { data: Buffer }).data.toString('base64') }));
    return { mentioned: true, shown: new Set(found.map((r) => r.id)), images, ids: found.map((r) => r.id) };
  }

  // ── the session ──

  private async readSession(run: TurnRun): Promise<HikuStoredSession | null> {
    try {
      const s = await this.continuous.sessions.get(run.turn.conversationId, run.user.id);
      if (!s) return null;
      if (sha256Hex(s.dataB64) !== s.sha256) {
        this.log('session_rebuilt', { turn_id: run.turn.id, code: 'sha_mismatch' });
        await this.continuous.sessions.drop(run.turn.conversationId, run.user.id).catch(() => undefined);
        return null;
      }
      return s;
    } catch {
      // A store that cannot be read rebuilds from the messages: the chat never fails for this.
      this.log('session_rebuilt', { turn_id: run.turn.id, code: 'read_failed' });
      return null;
    }
  }

  private async saveSession(run: TurnRun, result: Extract<HikuTurnResult, { ok: true }>, state: RunState): Promise<void> {
    const s = result.session;
    try {
      this.guard(run);
      if (!s || !s.data || !s.cliVersion || !/^\d+\.\d+\.\d+$/.test(s.cliVersion)) {
        // No usable session came back (too large, say): the stored one is older than this question, so it goes.
        await this.continuous.sessions.drop(run.turn.conversationId, run.user.id);
        this.log('session_saved', { turn_id: run.turn.id, code: 'dropped', bytes: s?.bytes ?? 0 });
        return;
      }
      if (state.epoch === null) {
        this.log('session_saved', { turn_id: run.turn.id, code: 'no_epoch', bytes: s.bytes });
        return;
      }
      const stored = await this.continuous.sessions.put({
        conversationId: run.turn.conversationId,
        ownerId: run.user.id,
        sessionId: s.id,
        cliVersion: s.cliVersion,
        dataB64: s.data,
        bytes: s.bytes,
        sha256: sha256Hex(s.data),
        cumulativeUsd: result.costCumulative ?? 0,
        lastSeq: run.lastSeq,
      }, state.epoch);
      // Decision 1: the size is logged, so the egress is seen as it grows (never the content). `stale`: a
      // candidate erasure happened during the run, so nothing was stored.
      this.log('session_saved', { turn_id: run.turn.id, code: stored === 'stored' ? 'saved' : stored, bytes: s.bytes });
    } catch (err) {
      if (err instanceof LeaseLost) throw err;
      this.log('engine_error', { turn_id: run.turn.id, code: 'session_save_failed' });
    }
  }

  // ── the step row and cost ──

  private billed(result: HikuTurnResult, sent: HikuStoredSession | null, maxUsd: number, run: TurnRun): number {
    const resumed = sent !== null && (result.session === null || result.session.id === sent.sessionId);
    const baseline = resumed ? sent.cumulativeUsd : 0;
    if (result.costCumulative !== null) {
      if (result.costCumulative + 1e-9 < baseline) {
        this.log('cost_baseline_unknown', { turn_id: run.turn.id, code: 'below_stored' });
        return result.costCumulative;
      }
      return result.costCumulative - baseline;
    }
    if (result.ok) {
      this.log('cost_baseline_unknown', { turn_id: run.turn.id, code: 'no_cost' });
      return maxUsd;
    }
    // R32 for a run: a failed run that may have reached the model counts at its cap.
    if (result.code === 'cancelled' && result.detail === 'aborted_before_send') return 0;
    return MAY_HAVE_RUN.has(result.code as HikuDriverCode) || result.toolCalls > 0 ? maxUsd : 0;
  }

  private async recordRun(run: TurnRun, step: number, result: HikuTurnResult, sent: HikuStoredSession | null, maxUsd: number, elapsedMs: number): Promise<void> {
    this.guard(run);
    const cost = Math.round(this.billed(result, sent, maxUsd, run) * 1e6) / 1e6;
    const usage = result.usage;
    const rl = result.ok ? result.rateLimit : null;
    const modelReported = result.ok ? result.model : null;
    await this.store.insertStep({
      turnId: run.turn.id,
      step,
      userId: run.user.id,
      kind: 'model',
      isError: !result.ok,
      errorCode: result.ok ? null : result.code,
      modelReported,
      costEstimateUsd: cost,
      inputTokens: usage?.input_tokens ?? null,
      outputTokens: usage?.output_tokens ?? null,
      cacheReadTokens: usage?.cache_read_input_tokens ?? null,
      cacheWriteTokens: usage?.cache_creation_input_tokens ?? null,
      durationMs: result.ok ? result.durationMs : Math.max(0, Math.floor(elapsedMs)),
      safetyStops: 0,
      allowanceUtilization: rl?.utilization ?? null,
      allowanceType: rl?.type ?? null,
      allowanceResetsAt: rl?.resets_at ?? null,
      usingOverage: rl?.is_using_overage ?? null,
      overageStatus: rl?.overage_status ?? null,
    });
    const t = run.totals;
    t.steps = step;
    run.steps = step;
    t.costEstimateUsd += cost;
    if (usage) {
      t.inputTokens += usage.input_tokens;
      t.outputTokens += usage.output_tokens;
      t.cacheReadTokens += usage.cache_read_input_tokens;
      t.cacheWriteTokens += usage.cache_creation_input_tokens;
    }
    if (modelReported) t.modelReported = modelReported;
    this.guard(run);
    await this.store.updateTurnTotals(run.turn.id, this.deps.machineId, run.totals);
    this.log('step_end', { turn_id: run.turn.id, step, code: result.ok ? 'ok' : result.code, duration_ms: Math.floor(elapsedMs) });
    if (result.ok && (!rl || rl.utilization === null)) this.log('allowance_reading_missing', { turn_id: run.turn.id, step });
    if (result.ok) {
      if (rl) {
        this.guard(run);
        await this.store.recordObservation({
          utilization: rl.utilization,
          type: rl.type,
          resetsAt: rl.resets_at,
          usingOverage: rl.is_using_overage,
          overageStatus: rl.overage_status,
          credentialExpiresAt: null,
          observedAt: this.nowIso(),
        });
      }
      const runtime = await this.store.getRuntimeState();
      this.guard(run);
      if (runtime.loginState !== 'ok') await this.store.setLoginState('ok');
    }
  }
}

export function createHikuContinuousEngine(deps: HikuEngineDeps, continuous: HikuContinuousDeps): HikuContinuousEngine {
  return new HikuContinuousEngine(deps, continuous);
}
