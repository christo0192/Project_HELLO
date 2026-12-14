/**
 * Ask Hiku: the confirmation protocol for live actions (design section 4, 3.8 step 1; rulings R27,
 * R29, R30, R33, R36). A library: the routes in routes/hiku-actions.ts call it; nothing here is
 * reachable until those routes are mounted and HIKU_ENABLED is set.
 *
 * CONFIRM (`confirmAction`), in this order, never inside one transaction (R30):
 *   (a) `hiku_decide_pending_action(…, 'confirm', preview_hash)` as its OWN committed call: single
 *       use, owner only, expiry by the wall clock, the hash must match. Answers map to the HTTP
 *       contract: another user's or an unknown action 404, already decided 409 (`already_decided`),
 *       a different hash 409 (`hash_mismatch`, nothing changed), past its expiry 410 (`expired`; the
 *       function has marked it expired).
 *   (b) only on `confirmed`: the decision is audited (`onDecision`, fail-closed: no audit, nothing
 *       executes). Then the confirm-time checks run again exactly as for a new call (kill switch,
 *       pilot list, chat role, automatic halt, and the registry's role / switch / schema check with
 *       the CONFIRMING user's current role and the switches as they are NOW): a switch turned off,
 *       a halt, the kill switch or a role change between the card and the click refuses, and nothing
 *       executes. The preview is recomputed with the tool's own `preview` from the STORED canonical
 *       args (never anything from the model or the request body) and the tool's `materialFields`
 *       are compared against the STORED preview (R36): if any differs the action is `superseded`,
 *       nothing executes, and a fresh card is created (stale card expired first, R27).
 *   (c) the handler runs once with the stored args; the confirming request's own bearer token is held
 *       by the route client for this execution only (`openTurn` under a fresh session key that is
 *       the tool context's `turnId`, `closeTurn` in `finally`, on success, failure and throw), so
 *       the preview, the handler and the read-back reach their routes as the user; (d) the tool's `verify` reads back (design 2.8); (e) the tool call gets its final
 *       state, then the action becomes `executed` / `failed` with its result; (f) a `confirmation`
 *       turn starts whose first input is the synthetic tool result
 *       `{status: executed|declined|expired|superseded|failed, verification}`.
 * Crash safety (R30): a crash between (a) and (e) leaves `confirmed` with no result. Nothing ever
 * re-executes it: `reconcileConfirmedActions` (called at the start of every turn) finds such actions
 * once they are older than the handler could still be running, and settles them by READ-BACK ONLY
 * (the tool's verify spec): verified or pending -> executed; mismatch -> failed (`not_applied`); no
 * answer -> left as it is for the next turn. A handler that throws or times out is settled the same
 * way at once.
 *
 * DECLINE (`declineAction`, the "Not yet" button) and the implicit decline of a new chat message
 * (`declinePendingForNewMessage`, design 3.8 step 1, with the visible note "I've put the {action}
 * card aside. …" where {action} is the tool's constant `confirmLabel`, R33).
 *
 * The model never confirms: it has no confirm tool; text such as "yes, go ahead" is a user message,
 * which DECLINES a pending card; only POST /actions/:id/confirm executes.
 */

import { randomUUID } from 'node:crypto';
import { canonicalCopy, canonicalHash, canonicalJson } from './canonical.js';
import { isPilotUser, type HikuConfig } from './config.js';
import type { HikuEngine, HikuTurnOutcome, HikuTurnUser } from './engine.js';
import type { HikuEventBus } from './events.js';
import { fillTemplate, HIKU_GUARD_TEXT } from './messages.js';
import { hasBadText, PG_CAPS, pgJsonbOctets } from './pg-limits.js';
import type { HikuRenderedToolResult } from './render.js';
import type { HikuRouteClient, HikuTurnSession } from './route-client.js';
import type { HikuPendingActionRow, HikuStore } from './store.js';
import {
  storedArgs,
  storedSummary,
  type HikuHandlerResult,
  type HikuLiveTool,
  type HikuToolCallRow,
  type HikuToolContext,
  type HikuToolRegistry,
} from './tools/registry.js';
import { modelVerification, runVerify, storedVerification, verificationSentence, type HikuVerification } from './verify.js';

export type HikuActionUser = HikuTurnUser;

export interface HikuDecisionEvent {
  actionId: string;
  conversationId: string;
  tool: string;
  decision: 'confirmed' | 'declined' | 'expired';
  decidedBy: 'button' | 'new_message' | 'expiry';
}

export interface HikuActionDeps {
  /** The config, or a getter read at decision time (a switch turned off since the card must refuse). */
  config: HikuConfig | (() => HikuConfig);
  store: HikuStore;
  registry: HikuToolRegistry;
  /** Queues (and, without `startTurn`, runs) the `confirmation` turn (design 3.8). Without it no turn starts. */
  engine?: Pick<HikuEngine, 'enqueue' | 'runTurn'>;
  /**
   * Runs a queued confirmation turn on this machine with the request's session (the runtime's
   * `startTurn`, which opens and closes the route client's session for the turn). Without it the
   * engine's `runTurn` is called directly (tests).
   */
  startTurn?: (input: { turnId: string; conversationId: string; user: HikuActionUser; session: HikuTurnSession | undefined; initialResults: HikuRenderedToolResult[] }) => Promise<unknown>;
  /** The route client's session holder: the confirming request's token for one execution only. */
  sessions?: Pick<HikuRouteClient, 'openTurn' | 'closeTurn'>;
  events?: HikuEventBus;
  clock?: () => number;
  newId?: () => string;
  /** Runs the confirmation turn without awaiting it (default: fire and forget, errors swallowed). */
  runInBackground?: (work: Promise<unknown>) => void;
  /**
   * Called once a confirm decision is committed and BEFORE anything executes (the route's
   * fail-closed audit): a throw stops execution, the action is failed (`audit_unavailable`).
   */
  onDecision?: (event: HikuDecisionEvent) => Promise<void>;
  /** Handler / preview / read-back timeout (default: the config's tool timeout). */
  toolTimeoutMs?: number;
  /** A confirmed action younger than this may still be executing; reconcile leaves it alone. */
  reconcileGraceMs?: number;
}

export type HikuConfirmStatus = 'executed' | 'failed' | 'superseded';

interface StartedTurn {
  confirmationTurnId: string | null;
  /** The background confirmation turn (tests await it; routes never do). */
  turn: Promise<HikuTurnOutcome | null> | null;
}

export type HikuConfirmResult =
  | ({
      ok: true;
      http: 200;
      actionId: string;
      status: HikuConfirmStatus;
      code: string | null;
      verification: HikuVerification | null;
      newActionId: string | null;
    } & StartedTurn)
  | { ok: false; http: 404; code: 'not_found' }
  | { ok: false; http: 409; code: 'already_decided' | 'hash_mismatch' }
  | ({ ok: false; http: 410; code: 'expired'; actionId: string } & StartedTurn)
  | ({ ok: false; http: 503; code: 'audit_unavailable'; actionId: string } & StartedTurn);

export type HikuDeclineResult =
  | ({ ok: true; http: 200; actionId: string; status: 'declined' } & StartedTurn)
  | { ok: false; http: 404; code: 'not_found' }
  | { ok: false; http: 409; code: 'already_decided' }
  | { ok: false; http: 410; code: 'expired'; actionId: string };

export interface HikuReconciled {
  actionId: string;
  tool: string;
  status: 'executed' | 'failed' | 'unresolved';
  verification: HikuVerification | null;
}

/** The synthetic first input of a confirmation turn (its `callRef`, no `@`). */
export const HIKU_CONFIRMATION_CALL_REF = 'confirmation';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMED_OUT = Symbol('timed_out');

function configOf(deps: HikuActionDeps): HikuConfig {
  return typeof deps.config === 'function' ? deps.config() : deps.config;
}

function nowMs(deps: HikuActionDeps): number {
  return (deps.clock ?? Date.now)();
}

function timeoutOf(deps: HikuActionDeps): number {
  return deps.toolTimeoutMs ?? configOf(deps).toolTimeoutMs;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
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

function defaultBackground(work: Promise<unknown>): void {
  work.catch(() => undefined);
}

/** The confirmation card (the engine writes the same shape). R33: label constant, body = preview. */
export function buildConfirmCard(input: {
  pendingActionId: string;
  toolCallId: string;
  tool: string;
  confirmLabel: string;
  preview: Record<string, unknown>;
  previewHash: string;
  expiresAt: string;
}): Record<string, unknown> {
  return {
    type: 'confirm',
    pending_action_id: input.pendingActionId,
    tool_call_id: input.toolCallId,
    tool: input.tool,
    label: input.confirmLabel,
    preview: input.preview,
    preview_hash: input.previewHash,
    expires_at: input.expiresAt,
  };
}

function liveDef(deps: HikuActionDeps, tool: string): HikuLiveTool | null {
  const def = deps.registry.get(tool);
  return def && def.class === 'live' ? (def as HikuLiveTool) : null;
}

/** The tool context of a confirm-time call: `turnId` is the session key the route client holds the token under. */
function toolContext(action: HikuPendingActionRow, toolCall: HikuToolCallRow | null, user: HikuActionUser, sessionKey: string): HikuToolContext {
  return {
    userId: user.id,
    role: user.role,
    conversationId: action.conversationId,
    turnId: sessionKey,
    step: toolCall?.step ?? 1,
    idx: toolCall?.idx ?? 0,
    callId: toolCall?.id ?? action.toolCallId,
    signal: new AbortController().signal,
  };
}

async function notice(deps: HikuActionDeps, conversationId: string, body: string, turnId: string | null = null): Promise<void> {
  const { seq } = await deps.store.appendMessage({ conversationId, author: 'hiku', kind: 'notice', body, turnId });
  deps.events?.emit(conversationId, { type: 'message', seq });
}

interface Synthetic {
  status: 'executed' | 'declined' | 'expired' | 'superseded' | 'failed';
  code?: string | null;
  verification?: HikuVerification | null;
  result?: Record<string, unknown> | null;
  changed?: string[];
  newCard?: boolean;
}

function syntheticResult(tool: string, s: Synthetic, afterSeq: number): HikuRenderedToolResult {
  const data: Record<string, unknown> = { status: s.status };
  if (s.code) data.code = s.code;
  if (s.verification) data.verification = modelVerification(s.verification);
  if (s.result) data.result = s.result;
  if (s.changed) data.changed = s.changed;
  if (s.newCard !== undefined) data.new_card = s.newCard;
  return { callRef: HIKU_CONFIRMATION_CALL_REF, tool, status: s.status, data, afterSeq };
}

/**
 * Queue the confirmation turn and run it in the background. `beforeRun` runs after the turn is
 * queued and before it starts (the fresh card of a superseded action goes there, so it precedes the
 * reply); `make` builds the synthetic result after `beforeRun`.
 */
async function startConfirmationTurn(
  deps: HikuActionDeps,
  conversationId: string,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  make: () => Synthetic,
  tool: string,
  beforeRun?: (turnId: string | null) => Promise<void>,
): Promise<StartedTurn> {
  let turnId: string | null = null;
  if (deps.engine) {
    try {
      const queued = await deps.engine.enqueue({ conversationId, userId: user.id, trigger: 'confirmation' });
      turnId = queued.status === 'queued' ? queued.turnId : null;
    } catch {
      turnId = null;
    }
  }
  if (beforeRun) await beforeRun(turnId);
  if (!deps.engine || !turnId) return { confirmationTurnId: null, turn: null };
  const conversation = await deps.store.getConversation(conversationId);
  const synthetic = syntheticResult(tool, make(), conversation?.lastSeq ?? 0);
  const queuedId = turnId;
  const turn: Promise<HikuTurnOutcome | null> = deps.startTurn
    ? deps.startTurn({ turnId: queuedId, conversationId, user, session, initialResults: [synthetic] }).then(() => null, () => null)
    : deps.engine.runTurn({ turnId: queuedId, user, initialResults: [synthetic] }).catch(() => null);
  (deps.runInBackground ?? defaultBackground)(turn);
  return { confirmationTurnId: turnId, turn };
}

/** The confirm-time checks (b): the same gates a new call meets, as they are NOW. */
async function confirmTimeRefusal(deps: HikuActionDeps, user: HikuActionUser, def: HikuLiveTool, args: Record<string, unknown>): Promise<string | null> {
  const config = configOf(deps);
  if (!config.enabled) return 'disabled';
  if (!isPilotUser(config, user.id)) return 'not_pilot';
  if (user.role !== 'admin' && user.role !== 'interviewer') return 'role_not_allowed';
  const runtime = await deps.store.getRuntimeState();
  if (runtime.halted) return 'halted';
  const checked = deps.registry.check({ tool: def.name, args }, { role: user.role, capabilities: config.capabilities });
  return checked.ok ? null : checked.code;
}

/** The fresh preview from the STORED args, validated the way a new card's preview is. */
async function freshPreview(
  def: HikuLiveTool,
  args: Record<string, unknown>,
  ctx: HikuToolContext,
  timeoutMs: number,
): Promise<{ preview: Record<string, unknown>; previewHash: string } | { code: string }> {
  let answer: Awaited<ReturnType<HikuLiveTool['preview']>> | typeof TIMED_OUT;
  try {
    answer = await withTimeout(def.preview(args, ctx), timeoutMs);
  } catch {
    return { code: 'preview_unavailable' };
  }
  if (answer === TIMED_OUT || 'status' in answer) return { code: 'preview_unavailable' };
  try {
    const preview = canonicalCopy(answer.preview);
    if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return { code: 'preview_invalid' };
    if (hasBadText(preview) || pgJsonbOctets(preview) > PG_CAPS.previewOctets) return { code: 'preview_invalid' };
    for (const field of def.materialFields) {
      if (!Object.prototype.hasOwnProperty.call(preview, field)
        || canonicalJson(preview[field]) !== canonicalJson(answer.material?.[field] ?? null)) {
        return { code: 'preview_invalid' };
      }
    }
    return { preview, previewHash: canonicalHash(preview) };
  } catch {
    return { code: 'preview_invalid' };
  }
}

/** R36: the material fields whose value differs between the stored and the fresh preview. */
export function materialChanges(materialFields: readonly string[], stored: Record<string, unknown>, fresh: Record<string, unknown>): string[] {
  return materialFields.filter((f) => canonicalJson(stored[f] ?? null) !== canonicalJson(fresh[f] ?? null));
}

// ── confirm ──────────────────────────────────────────────────────────────

export async function confirmAction(
  deps: HikuActionDeps,
  input: { actionId: string; user: HikuActionUser; previewHash: string; session?: HikuTurnSession },
): Promise<HikuConfirmResult> {
  if (typeof input.actionId !== 'string' || !UUID_RE.test(input.actionId)) return { ok: false, http: 404, code: 'not_found' };
  const previewHash = typeof input.previewHash === 'string' ? input.previewHash : '';
  // (a) the decision, alone and committed.
  const decision = await deps.store.decidePendingAction({
    actionId: input.actionId,
    userId: input.user.id,
    decision: 'confirm',
    decidedBy: 'button',
    previewHash,
  });
  if (decision === 'not_found') return { ok: false, http: 404, code: 'not_found' };
  if (decision === 'hash_mismatch') return { ok: false, http: 409, code: 'hash_mismatch' };
  if (decision === 'already_decided' || decision === 'declined') return { ok: false, http: 409, code: 'already_decided' };

  const loaded = await deps.store.getPendingAction(input.actionId);
  if (!loaded) throw new Error('hiku_confirm_action_missing');
  const { action, toolCall } = loaded;

  if (decision === 'expired') {
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'expired', resultSummary: { status: 'expired' } });
    try {
      await deps.onDecision?.({ actionId: action.id, conversationId: action.conversationId, tool: action.tool, decision: 'expired', decidedBy: 'expiry' });
    } catch {
      // The expiry is the safe direction and is already recorded on the row.
    }
    const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'expired' }), action.tool);
    return { ok: false, http: 410, code: 'expired', actionId: action.id, ...started };
  }

  // (b) the audit gate: no audit row, nothing executes.
  try {
    await deps.onDecision?.({ actionId: action.id, conversationId: action.conversationId, tool: action.tool, decision: 'confirmed', decidedBy: 'button' });
  } catch {
    await finishWithoutExecuting(deps, action, toolCall, 'failed', 'audit_unavailable');
    const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'failed', code: 'audit_unavailable' }), action.tool);
    return { ok: false, http: 503, code: 'audit_unavailable', actionId: action.id, ...started };
  }

  return executeConfirmed(deps, action, toolCall, input.user, input.session);
}

/** A confirmed action that will not run: the tool call refused / failed, the action failed. */
async function finishWithoutExecuting(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  callState: 'refused' | 'failed',
  code: string,
): Promise<void> {
  if (toolCall) {
    await deps.store.finishPendingToolCall({
      id: toolCall.id,
      state: callState,
      refusalCode: callState === 'refused' ? code : null,
      resultSummary: { status: 'failed', code },
    });
  }
  await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code } });
}

async function executeConfirmed(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
): Promise<HikuConfirmResult> {
  // The confirming request's token, for this execution only: never stored, closed in finally.
  const sessionKey = (deps.newId ?? randomUUID)();
  if (deps.sessions && session) deps.sessions.openTurn(sessionKey, session);
  try {
    return await executeInSession(deps, action, toolCall, user, session, sessionKey);
  } finally {
    deps.sessions?.closeTurn(sessionKey);
  }
}

async function executeInSession(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  sessionKey: string,
): Promise<HikuConfirmResult> {
  const timeoutMs = timeoutOf(deps);
  const failed = async (callState: 'refused' | 'failed', code: string): Promise<HikuConfirmResult> => {
    await finishWithoutExecuting(deps, action, toolCall, callState, code);
    const started = await startConfirmationTurn(deps, action.conversationId, user, session, () => ({ status: 'failed', code }), action.tool);
    return { ok: true, http: 200, actionId: action.id, status: 'failed', code, verification: null, newActionId: null, ...started };
  };

  // Everything before the handler: a throw here may still mark the action failed (nothing ran).
  let mayHaveRun = false;
  try {
    const def = liveDef(deps, action.tool);
    if (!def || !toolCall) return await failed('failed', 'unknown_tool');
    if (canonicalHash(action.args) !== action.argsHash) return await failed('failed', 'args_mismatch');
    const refusal = await confirmTimeRefusal(deps, user, def, action.args);
    if (refusal) return await failed('refused', refusal);

    const ctx = toolContext(action, toolCall, user, sessionKey);
    const fresh = await freshPreview(def, action.args, ctx, timeoutMs);
    if ('code' in fresh) return await failed('failed', fresh.code);
    const changed = materialChanges(def.materialFields, action.preview, fresh.preview);
    if (changed.length > 0) return await supersede(deps, action, toolCall, def, fresh, changed, user, session);

    // (c) the handler, once. From here the action may have run: never re-execute, never fail blindly.
    mayHaveRun = true;
    let result: HikuHandlerResult | typeof TIMED_OUT | 'threw';
    try {
      result = await withTimeout(def.handler(action.args, ctx), timeoutMs);
    } catch {
      result = 'threw';
    }
    if (result === TIMED_OUT || result === 'threw') return await settleUnknown(deps, action, toolCall, def, user, session, sessionKey);
    if (result.status === 'rate_limited') {
      await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'failed', httpStatus: 429, resultSummary: { status: 'failed', code: 'rate_limited' } });
      await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code: 'rate_limited' } });
      const started = await startConfirmationTurn(deps, action.conversationId, user, session, () => ({ status: 'failed', code: 'rate_limited' }), action.tool);
      return { ok: true, http: 200, actionId: action.id, status: 'failed', code: 'rate_limited', verification: null, newActionId: null, ...started };
    }
    const httpStatus = Number.isInteger(result.httpStatus) && (result.httpStatus as number) >= 100 && (result.httpStatus as number) <= 599 ? (result.httpStatus as number) : null;
    if (result.status === 'failed') {
      const code = /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'failed';
      await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'failed', httpStatus, resultSummary: { status: 'failed', code } });
      await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code } });
      const started = await startConfirmationTurn(deps, action.conversationId, user, session, () => ({ status: 'failed', code }), action.tool);
      return { ok: true, http: 200, actionId: action.id, status: 'failed', code, verification: null, newActionId: null, ...started };
    }

    // It ran. Shape what the model may see, then (d) read back.
    let data: Record<string, unknown> = {};
    let summary: Record<string, unknown> = { status: 'executed' };
    let code: string | null = null;
    try {
      const shaped = def.shaper(result.raw, action.args);
      if (!shaped || typeof shaped.data !== 'object' || shaped.data === null || Array.isArray(shaped.data)) throw new Error('shape');
      data = shaped.data;
      summary = storedSummary(shaped.summary ?? shaped.data);
    } catch {
      code = 'shaper_error';
    }
    const verification = def.verify
      ? await runVerify(def.verify, { args: action.args, raw: result.raw, ctx, mode: 'after_execute' }, timeoutMs)
      : null;
    const stored = verification ? storedVerification(verification) : null;
    // (e) the tool call first, then the action: a crash between leaves `confirmed` with no result,
    // which reconcile settles by reading back (the tool call write then matches nothing).
    await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'ok', httpStatus, resultSummary: summary, verification: stored });
    await deps.store.finishPendingAction({
      id: action.id,
      state: 'executed',
      result: storedSummary({ status: 'executed', code, summary, verification: stored }),
    });
    const sentence = verification ? verificationSentence(verification) : null;
    if (sentence) await notice(deps, action.conversationId, sentence);
    // (f) the confirmation turn.
    const started = await startConfirmationTurn(
      deps,
      action.conversationId,
      user,
      session,
      () => ({ status: 'executed', code, verification, result: code ? null : data }),
      action.tool,
    );
    return { ok: true, http: 200, actionId: action.id, status: 'executed', code, verification, newActionId: null, ...started };
  } catch (err) {
    if (!mayHaveRun) {
      try {
        await finishWithoutExecuting(deps, action, toolCall, 'failed', 'internal_error');
      } catch {
        // Left confirmed; reconcile reads back and finds nothing was applied.
      }
    }
    throw err;
  }
}

/** R36: a material fact changed. Nothing runs; the action is superseded and a fresh card is shown. */
async function supersede(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow,
  def: HikuLiveTool,
  fresh: { preview: Record<string, unknown>; previewHash: string },
  changed: string[],
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
): Promise<HikuConfirmResult> {
  await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'superseded', resultSummary: { status: 'superseded', changed } });
  await deps.store.finishPendingAction({ id: action.id, state: 'superseded', result: { status: 'superseded', changed } });
  let newActionId: string | null = null;
  const started = await startConfirmationTurn(
    deps,
    action.conversationId,
    user,
    session,
    () => ({ status: 'superseded', changed, newCard: newActionId !== null }),
    action.tool,
    async (turnId) => {
      newActionId = await createFreshCard(deps, action, toolCall, def, fresh, turnId);
    },
  );
  return { ok: true, http: 200, actionId: action.id, status: 'superseded', code: null, verification: null, newActionId, ...started };
}

/**
 * The updated card of a superseded action: same tool and stored args, the fresh preview. Its tool
 * call row gets its own id and turn id (the action record has no key to a turn), so it can never
 * collide with the confirmation turn's own calls.
 */
async function createFreshCard(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow,
  def: HikuLiveTool,
  fresh: { preview: Record<string, unknown>; previewHash: string },
  messageTurnId: string | null,
): Promise<string | null> {
  const newId = deps.newId ?? randomUUID;
  const callId = newId();
  await deps.store.insertToolCall({
    id: callId,
    turnId: newId(),
    conversationId: action.conversationId,
    userId: action.userId,
    step: 1,
    idx: 0,
    tool: action.tool,
    class: 'live',
    args: storedArgs(action.args),
    argsHash: action.argsHash,
    state: 'executing',
    refusalCode: null,
    label: toolCall.label ?? def.label,
  });
  await deps.store.finishToolCall({ id: callId, state: 'pending_confirmation', resultSummary: { status: 'awaiting_confirmation' } });
  await deps.store.expireStalePendingActions(action.conversationId); // R27
  const expiresAt = new Date(nowMs(deps) + configOf(deps).pendingActionTtlSeconds * 1000).toISOString();
  const inserted = await deps.store.insertPendingAction({
    conversationId: action.conversationId,
    toolCallId: callId,
    userId: action.userId,
    tool: action.tool,
    args: action.args,
    argsHash: action.argsHash,
    preview: fresh.preview,
    previewHash: fresh.previewHash,
    expiresAt,
  });
  if (!inserted.ok) {
    await deps.store.finishPendingToolCall({ id: callId, state: 'refused', refusalCode: 'pending_card_exists' });
    return null;
  }
  const { seq } = await deps.store.appendMessage({
    conversationId: action.conversationId,
    author: 'hiku',
    kind: 'card',
    body: null,
    card: buildConfirmCard({
      pendingActionId: inserted.id,
      toolCallId: callId,
      tool: action.tool,
      confirmLabel: def.confirmLabel,
      preview: fresh.preview,
      previewHash: fresh.previewHash,
      expiresAt,
    }),
    turnId: messageTurnId,
  });
  deps.events?.emit(action.conversationId, { type: 'message', seq });
  return inserted.id;
}

/** A handler that threw or timed out may have done its work: settle by reading back, at once. */
async function settleUnknown(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow,
  def: HikuLiveTool,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  sessionKey: string,
): Promise<HikuConfirmResult> {
  const settled = await reconcileOne(deps, action, toolCall, def, user, sessionKey);
  const status: HikuConfirmStatus = settled.status === 'executed' ? 'executed' : 'failed';
  const code = settled.status === 'executed' ? 'reconciled' : settled.status === 'failed' ? 'not_applied' : 'outcome_unknown';
  const started = await startConfirmationTurn(
    deps,
    action.conversationId,
    user,
    session,
    () => ({ status, code, verification: settled.verification }),
    action.tool,
  );
  return { ok: true, http: 200, actionId: action.id, status, code, verification: settled.verification, newActionId: null, ...started };
}

/** Read-back only (R30): never calls the handler. */
async function reconcileOne(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  def: HikuLiveTool | null,
  user: HikuActionUser,
  sessionKey: string,
): Promise<HikuReconciled> {
  if (!def || !def.verify) return { actionId: action.id, tool: action.tool, status: 'unresolved', verification: null };
  const ctx = toolContext(action, toolCall, user, sessionKey);
  const verification = await runVerify(def.verify, { args: action.args, raw: null, ctx, mode: 'reconcile' }, timeoutOf(deps));
  const stored = storedVerification(verification);
  if (verification.status === 'verified' || verification.status === 'pending') {
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'ok', resultSummary: { status: 'executed', reconciled: true }, verification: stored });
    await deps.store.finishPendingAction({ id: action.id, state: 'executed', result: { status: 'executed', reconciled: true, verification: stored } });
    return { actionId: action.id, tool: action.tool, status: 'executed', verification };
  }
  if (verification.status === 'mismatch') {
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'failed', resultSummary: { status: 'failed', code: 'not_applied', reconciled: true }, verification: stored });
    await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code: 'not_applied', reconciled: true, verification: stored } });
    return { actionId: action.id, tool: action.tool, status: 'failed', verification };
  }
  return { actionId: action.id, tool: action.tool, status: 'unresolved', verification };
}

/**
 * R30: settle this chat's `confirmed` actions that have no result, by READ-BACK only, once they are
 * older than the handler could still be running. The engine calls it at the start of every turn.
 */
export async function reconcileConfirmedActions(
  deps: HikuActionDeps,
  /** `turnId`: the running turn whose route-client session the read-backs use (the engine's own). */
  input: { conversationId: string; user: HikuActionUser; turnId: string },
): Promise<HikuReconciled[]> {
  const grace = deps.reconcileGraceMs ?? timeoutOf(deps) * 2 + 30_000;
  const now = nowMs(deps);
  const out: HikuReconciled[] = [];
  for (const action of await deps.store.listConfirmedWithoutResult(input.conversationId)) {
    if (action.userId !== input.user.id) continue;
    const decided = action.decidedAt ? Date.parse(action.decidedAt) : Number.NaN;
    if (!Number.isFinite(decided) || now - decided < grace) continue;
    const loaded = await deps.store.getPendingAction(action.id);
    out.push(await reconcileOne(deps, action, loaded?.toolCall ?? null, liveDef(deps, action.tool), input.user, input.turnId));
  }
  return out;
}

// ── decline ──────────────────────────────────────────────────────────────

/** "Not yet" (design 4 step 4). */
export async function declineAction(
  deps: HikuActionDeps,
  input: { actionId: string; user: HikuActionUser; reason?: 'button'; session?: HikuTurnSession },
): Promise<HikuDeclineResult> {
  if (typeof input.actionId !== 'string' || !UUID_RE.test(input.actionId)) return { ok: false, http: 404, code: 'not_found' };
  const decision = await deps.store.decidePendingAction({ actionId: input.actionId, userId: input.user.id, decision: 'decline', decidedBy: 'button', previewHash: null });
  if (decision === 'not_found') return { ok: false, http: 404, code: 'not_found' };
  if (decision !== 'declined' && decision !== 'expired') return { ok: false, http: 409, code: 'already_decided' };
  const loaded = await deps.store.getPendingAction(input.actionId);
  if (!loaded) throw new Error('hiku_decline_action_missing');
  const { action, toolCall } = loaded;
  if (decision === 'expired') {
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'expired', resultSummary: { status: 'expired' } });
    return { ok: false, http: 410, code: 'expired', actionId: action.id };
  }
  if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'declined', resultSummary: { status: 'declined' } });
  const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'declined' }), action.tool);
  return { ok: true, http: 200, actionId: action.id, status: 'declined', ...started };
}

/**
 * Design 3.8 step 1: a new message in a chat with a pending card declines it (decided_by
 * 'new_message') and a notice is posted above the reply. Idempotent: answers null when there is no
 * card of this user's to decline. The engine calls it at the start of a `message` turn; the message
 * route may call it too.
 */
export async function declinePendingForNewMessage(
  deps: Pick<HikuActionDeps, 'store' | 'registry' | 'events'>,
  input: { conversationId: string; user: HikuActionUser; turnId?: string | null },
): Promise<{ actionId: string; status: 'declined' | 'expired' } | null> {
  const open = await deps.store.getOpenPendingAction(input.conversationId);
  if (!open || open.userId !== input.user.id) return null;
  const decision = await deps.store.decidePendingAction({ actionId: open.id, userId: input.user.id, decision: 'decline', decidedBy: 'new_message', previewHash: null });
  if (decision !== 'declined' && decision !== 'expired') return null;
  const loaded = await deps.store.getPendingAction(open.id);
  const refusalCode = decision === 'declined' ? 'declined' : 'expired';
  if (loaded?.toolCall) {
    await deps.store.finishPendingToolCall({ id: loaded.toolCall.id, state: 'refused', refusalCode, resultSummary: { status: refusalCode } });
  }
  if (decision === 'declined') {
    const def = deps.registry.get(open.tool);
    const label = def && def.class === 'live' ? (def as HikuLiveTool).confirmLabel : 'confirmation';
    const { seq } = await deps.store.appendMessage({
      conversationId: input.conversationId,
      author: 'hiku',
      kind: 'notice',
      body: fillTemplate(HIKU_GUARD_TEXT.cardPutAside, { action: label }),
      turnId: input.turnId ?? null,
    });
    deps.events?.emit(input.conversationId, { type: 'message', seq });
  }
  return { actionId: open.id, status: decision };
}
