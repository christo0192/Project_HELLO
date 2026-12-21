/**
 * Ask Hiku: the confirmation protocol for live actions (design section 4, 3.8 step 1; rulings R27,
 * R29, R30, R33, R36; the S4 adversarial review M1, M2, S4, F1-F6). The routes in
 * routes/hiku-actions.ts and routes/hiku.ts call it.
 *
 * CONFIRM (`confirmAction`), in this order, never inside one transaction (R30):
 *   (a) `hiku_decide_pending_action(…, 'confirm', preview_hash)` as its OWN committed call: single
 *       use, owner only, expiry by the wall clock, the hash must match. Only the answer `confirmed`
 *       goes on (review M2): another user's or an unknown action 404, already decided 409, a
 *       different hash 409, past its expiry 410, and any answer this code does not know 500 with
 *       nothing executed. The loaded row must then be `confirmed`, owned by this user, with no
 *       result, or nothing executes (500).
 *   (b) the decision is audited (`onDecision`, fail-closed: no audit, nothing executes). The
 *       confirm-time checks run again exactly as for a new call (kill switch, pilot list, chat role,
 *       automatic halt, the registry's role / switch / schema check with the CONFIRMING user's role
 *       and the switches as they are NOW), and the schema-parsed args must be canonically equal to
 *       the stored args (review F6). No other attempt at the same tool in this chat may still be
 *       unresolved. The preview is recomputed from the STORED args and the material fields are
 *       compared against the STORED preview (R36): a change supersedes the card (a fresh card, R27).
 *   (c) the ATOMIC claim (review M2): the tool call moves pending_confirmation -> executing in one
 *       conditional update, and the action row is re-read: only when the claim matched AND the
 *       action is still `confirmed` with no result does the handler run, once, with the stored
 *       args, under the confirming request's own route-client session (opened under a fresh key that
 *       is the context's `turnId`, closed in `finally`) and with a `deadline` signal its timeout
 *       aborts (review M1b). Every database call before the handler has a timeout; a timeout there
 *       means "do not execute".
 *   (d) the outcome (review M1). A DEFINITE failure is only a refusal before any request was sent
 *       or a 4xx from the wrapped route other than 408 / 429: the action is `failed`. Anything else
 *       that is not a success is INDETERMINATE (a throw, the timeout, a route-client `timeout`,
 *       `transport_error`, `bad_response`, `response_too_large`, any 5xx or other code, a 429 the
 *       route sent back): nothing is written to the action, it stays `confirmed` with no result, the
 *       answer is status `unknown` (`outcome_unknown`) with the fixed sentence, and the confirmation
 *       turn is told `unknown`. A success is read back (design 2.8) and recorded `executed`.
 *   (e) the confirmation turn starts with the synthetic result as its first input; a sentence about
 *       the outcome (an unknown outcome, a mismatch or an unanswered read-back) is posted as the
 *       turn's LAST message (review S1).
 * RECONCILE (`reconcileConfirmedActions`, at the start of every turn): `confirmed` actions with no
 * result are settled by READ-BACK ONLY (the handler is never called again), and only once they are
 * older than the grace (from the decision, and from the claim when the call is still `executing`):
 * a positive read-back (verified, or pending = applied and still settling) -> `executed`; a
 * read-back that shows it not applied -> `failed` / `not_applied`; no answer -> left as it is, logged
 * `reconcile_unresolved` with its age, retried with a backoff, at most two per turn, and the user is
 * told once (review S4).
 *
 * DECLINE (`declineAction`, the "Not yet" button) and the implicit decline of a new chat message
 * (`declinePendingForNewMessage`, design 3.8 step 1: THE one decline path, called by the message
 * route; audited fail-open, review F5).
 *
 * The model never confirms: it has no confirm tool; text such as "yes, go ahead" is a user message,
 * which DECLINES a pending card; only POST /actions/:id/confirm executes.
 */

import { randomUUID } from 'node:crypto';
import { canonicalCopy, canonicalHash, canonicalJson } from './canonical.js';
import { isPilotUser, type HikuConfig } from './config.js';
import type { HikuEngine, HikuTurnOutcome, HikuTurnUser } from './engine.js';
import type { HikuEventBus } from './events.js';
import { fillTemplate, HIKU_GUARD_TEXT, HIKU_TEXT } from './messages.js';
import { hasBadText, PG_CAPS, pgJsonbOctets } from './pg-limits.js';
import type { HikuRenderedToolResult } from './render.js';
import type { HikuRouteClient, HikuTurnSession } from './route-client.js';
import { HikuStoreError, type HikuPendingActionRow, type HikuStore } from './store.js';
import {
  fixedSentence,
  sameAttemptScope,
  storedArgs,
  storedSummary,
  type HikuHandlerResult,
  type HikuLiveTool,
  type HikuToolCallFinish,
  type HikuToolCallRow,
  type HikuToolContext,
  type HikuToolRegistry,
} from './tools/registry.js';
import { modelVerification, runVerify, storedVerification, verificationSentence, type HikuVerification } from './verify.js';
import type { HikuChangeLogStore, HikuChangeOutcome } from './change-log.js';
import { describeLiveChange } from './change-log-describe.js';

export type HikuActionUser = HikuTurnUser;

export interface HikuDecisionEvent {
  actionId: string;
  conversationId: string;
  tool: string;
  decision: 'confirmed' | 'declined' | 'expired';
  decidedBy: 'button' | 'new_message' | 'expiry';
}

/**
 * `after_run_error` (R45, R63, R65): a throw once the handler may have run (recording the outcome,
 * the read-back, starting the confirmation turn), or while recording a decline or a reconcile. Its
 * code only (a store code such as `hiku_store_pending_finish`, else `error`); never any content.
 */
export type HikuActionLog = (event: 'reconcile_unresolved' | 'reconcile_settled' | 'decision_audit_failed' | 'after_run_error', fields: { code?: string; age_ms?: number }) => void;

export interface HikuActionDeps {
  /** The config, or a getter read at decision time (a switch turned off since the card must refuse). */
  config: HikuConfig | (() => HikuConfig);
  store: HikuStore;
  registry: HikuToolRegistry;
  /** Queues (and, without `startTurn`, runs) the `confirmation` turn; `finishQueued` closes one that cannot run. */
  engine?: Pick<HikuEngine, 'enqueue' | 'runTurn'> & Partial<Pick<HikuEngine, 'finishQueued'>>;
  /**
   * Runs a queued confirmation turn on this machine with the request's session (the runtime's
   * `startTurn`, which opens and closes the route client's session for the turn). Without it the
   * engine's `runTurn` is called directly (tests).
   */
  startTurn?: (input: {
    turnId: string;
    conversationId: string;
    user: HikuActionUser;
    session: HikuTurnSession | undefined;
    initialResults: HikuRenderedToolResult[];
    closingNotice: string | null;
  }) => Promise<unknown>;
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
  /**
   * R71: the change log. Its row is written BEFORE the action runs (fail-closed like the audit: no row,
   * nothing runs, except the halt of all calling, R63, whose row is written after) and completed at every way
   * the click ends, and again when reconcile settles an unclear one. Absent: nothing is logged (tests).
   */
  changeLog?: HikuChangeLogStore;
  /** Handler / preview / read-back timeout (default: the config's tool timeout). */
  toolTimeoutMs?: number;
  /** A confirmed action younger than this (from its decision, and from its claim) is left alone by reconcile. */
  reconcileGraceMs?: number;
  /** Each database call before the handler; past it nothing executes (default 5 s). */
  dbTimeoutMs?: number;
  log?: HikuActionLog;
}

/** `already_done` (S8 review S6): the fresh preview found the thing already done ("already live"); nothing ran. */
export type HikuConfirmStatus = 'executed' | 'failed' | 'superseded' | 'unknown' | 'already_done';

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
      /** The fixed sentence the route answers as `message` (an unknown outcome's). */
      notice?: string | null;
    } & StartedTurn)
  | { ok: false; http: 404; code: 'not_found' }
  | { ok: false; http: 409; code: 'already_decided' | 'hash_mismatch' }
  | ({ ok: false; http: 410; code: 'expired'; actionId: string } & StartedTurn)
  | { ok: false; http: 500; code: 'hiku_error' }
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
/** Reconcile settles at most this many actions per turn (review S4). */
export const HIKU_RECONCILE_PER_TURN = 2;
const RECONCILE_BACKOFF_MAX_MS = 30 * 60 * 1000;
const BACKOFF_MAX_ENTRIES = 1_000;
const DEFAULT_DB_TIMEOUT_MS = 5_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMED_OUT = Symbol('timed_out');

/**
 * Route-client failure codes that are produced BEFORE a request leaves (the route never saw it), so
 * a failure with one of them is definite (review M1).
 */
export const HIKU_PRE_SEND_CODES: ReadonlySet<string> = new Set([
  'route_not_allowed', 'invalid_route_param', 'invalid_args', 'invalid_route_body', 'request_body_too_large', 'no_session', 'loopback_limit',
  // S10 review S1: a handler's own re-read just before its request found the state changed or unreadable.
  'state_changed', 'state_unreadable',
]);

/**
 * The outcome class of a confirm-time handler result (review M1): `definite` only for a refusal
 * before any request was sent or a 4xx other than 408 / 429 from the wrapped route; every other
 * non-success is `indeterminate` (the route may already have done the work).
 */
export function classifyHandlerResult(result: HikuHandlerResult): 'ok' | 'definite' | 'indeterminate' {
  if (result.status === 'ok') return 'ok';
  if (result.status === 'unknown') return 'indeterminate';
  if (result.status === 'rate_limited') return result.httpStatus === 429 ? 'indeterminate' : 'definite';
  if (HIKU_PRE_SEND_CODES.has(result.code)) return 'definite';
  const http = result.httpStatus;
  if (typeof http === 'number' && http >= 400 && http <= 499 && http !== 408 && http !== 429) return 'definite';
  return 'indeterminate';
}

/** Per-process backoff of unresolved read-backs (review S4); bounded. */
const reconcileBackoff = new Map<string, { attempts: number; nextAt: number }>();

function configOf(deps: HikuActionDeps): HikuConfig {
  return typeof deps.config === 'function' ? deps.config() : deps.config;
}

function nowMs(deps: HikuActionDeps): number {
  return (deps.clock ?? Date.now)();
}

function timeoutOf(deps: HikuActionDeps): number {
  return deps.toolTimeoutMs ?? configOf(deps).toolTimeoutMs;
}

function graceOf(deps: HikuActionDeps): number {
  return deps.reconcileGraceMs ?? timeoutOf(deps) * 2 + 30_000;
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

/** A database call on the way to a handler: a timeout throws, which means "do not execute". */
async function db<T>(deps: HikuActionDeps, work: Promise<T>): Promise<T> {
  const answer = await withTimeout(work, deps.dbTimeoutMs ?? DEFAULT_DB_TIMEOUT_MS);
  if (answer === TIMED_OUT) throw new HikuStoreError('hiku_store_timeout');
  return answer;
}

/** A thrown error as a stable code: a store code, else `error` (never the message of anything else). */
export function errorCode(err: unknown): string {
  if (err instanceof HikuStoreError && typeof err.message === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(err.message)) return err.message;
  return 'error';
}

function logAfterRun(deps: Pick<HikuActionDeps, 'log'>, err: unknown): void {
  try {
    deps.log?.('after_run_error', { code: errorCode(err) });
  } catch {
    // logging never changes an answer
  }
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

function liveDef(registry: HikuToolRegistry, tool: string): HikuLiveTool | null {
  const def = registry.get(tool);
  return def && def.class === 'live' ? (def as HikuLiveTool) : null;
}

/** The tool context of a confirm-time call: `turnId` is the session key the route client holds the token under. */
function toolContext(action: HikuPendingActionRow, toolCall: HikuToolCallRow | null, user: HikuActionUser, sessionKey: string, deadline?: AbortSignal): HikuToolContext {
  return {
    userId: user.id,
    role: user.role,
    conversationId: action.conversationId,
    turnId: sessionKey,
    step: toolCall?.step ?? 1,
    idx: toolCall?.idx ?? 0,
    callId: toolCall?.id ?? action.toolCallId,
    signal: new AbortController().signal,
    deadline,
  };
}

async function notice(deps: Pick<HikuActionDeps, 'store' | 'events'>, conversationId: string, body: string, card: Record<string, unknown> | null = null): Promise<void> {
  const { seq } = await deps.store.appendMessage({ conversationId, author: 'hiku', kind: 'notice', body, card, turnId: null });
  deps.events?.emit(conversationId, { type: 'message', seq });
}

/** Finish a tool call that waited for a card, whether it was claimed (executing) or not yet. */
async function finalizeCall(deps: HikuActionDeps, finish: HikuToolCallFinish): Promise<boolean> {
  if (await deps.store.finishPendingToolCall({ ...finish, state: finish.state as 'ok' | 'failed' | 'refused' | 'unknown_outcome' })) return true;
  return deps.store.finishToolCall(finish);
}

interface Synthetic {
  status: 'executed' | 'declined' | 'expired' | 'superseded' | 'failed' | 'unknown' | 'already_done';
  code?: string | null;
  verification?: HikuVerification | null;
  result?: Record<string, unknown> | null;
  changed?: string[];
  newCard?: boolean;
}

function syntheticResult(tool: string, s: Synthetic, afterSeq: number, stopAgainNote?: string): HikuRenderedToolResult {
  const data: Record<string, unknown> = { status: s.status };
  if (s.code) data.code = s.code;
  if (s.verification) data.verification = modelVerification(s.verification);
  if (s.result) data.result = s.result;
  if (s.changed) data.changed = s.changed;
  if (s.newCard !== undefined) data.new_card = s.newCard;
  // Server text for the model (never shown): an unknown outcome is neither a success nor a failure.
  if (s.status === 'unknown') data.note = 'the outcome is not known yet; do not say it worked and do not say it failed';
  // Run-6 A1: for a stop (halt, pause) that is not confirmed, doing it again is the safe move.
  const unconfirmed = s.status === 'unknown' || s.status === 'failed' || s.verification?.status === 'mismatch' || s.verification?.status === 'check_unavailable';
  if (stopAgainNote && unconfirmed) data.stop_again = stopAgainNote;
  return { callRef: HIKU_CONFIRMATION_CALL_REF, tool, status: s.status, data, afterSeq };
}

/**
 * Queue the confirmation turn and run it in the background. `beforeRun` runs after the turn is
 * queued and before it starts (the fresh card of a superseded action goes there, so it precedes the
 * reply); `make` builds the synthetic result after `beforeRun`. `closingNotice` is posted as the
 * turn's last message (review S1), or at once when no turn can run.
 */
async function startConfirmationTurn(
  deps: HikuActionDeps,
  conversationId: string,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  make: () => Synthetic,
  tool: string,
  options: { beforeRun?: (turnId: string | null) => Promise<void>; closingNotice?: string | null } = {},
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
  if (options.beforeRun) {
    try {
      await options.beforeRun(turnId);
    } catch {
      // Review F3: the queued turn must not be left behind, and the user is told plainly.
      if (turnId && deps.engine?.finishQueued) await deps.engine.finishQueued(turnId, 'card_not_created').catch(() => false);
      await notice(deps, conversationId, HIKU_TEXT.cardNotCreated).catch(() => undefined);
      return { confirmationTurnId: null, turn: null };
    }
  }
  const closingNotice = options.closingNotice ?? null;
  if (!deps.engine || !turnId) {
    if (closingNotice) await notice(deps, conversationId, closingNotice);
    return { confirmationTurnId: null, turn: null };
  }
  const conversation = await deps.store.getConversation(conversationId);
  const def = deps.registry.get(tool);
  const synthetic = syntheticResult(tool, make(), conversation?.lastSeq ?? 0, def?.class === 'live' ? def.stopAgainNote : undefined);
  const queuedId = turnId;
  const turn: Promise<HikuTurnOutcome | null> = deps.startTurn
    ? deps.startTurn({ turnId: queuedId, conversationId, user, session, initialResults: [synthetic], closingNotice }).then(() => null, () => null)
    : deps.engine.runTurn({ turnId: queuedId, user, initialResults: [synthetic], closingNotice }).catch(() => null);
  (deps.runInBackground ?? defaultBackground)(turn);
  return { confirmationTurnId: turnId, turn };
}

/**
 * R45 / R65: the confirmation turn once the handler may have run (or a decline is committed). It never
 * throws: a failure is logged, and the closing sentence is posted directly instead (best effort; the
 * route also answers it), so the answer about what happened is never replaced by an error.
 */
async function startAfterRun(
  deps: HikuActionDeps,
  conversationId: string,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  make: () => Synthetic,
  tool: string,
  closingNotice: string | null,
): Promise<StartedTurn> {
  try {
    return await startConfirmationTurn(deps, conversationId, user, session, make, tool, { closingNotice });
  } catch (err) {
    logAfterRun(deps, err);
    if (closingNotice) await notice(deps, conversationId, closingNotice).catch(() => undefined);
    return { confirmationTurnId: null, turn: null };
  }
}

/**
 * The confirm-time checks (b): the same gates a new call meets, as they are NOW. On success the
 * registry's schema-parsed args (review F6: the caller requires them canonically equal to the stored ones).
 */
async function confirmTimeCheck(
  deps: HikuActionDeps,
  user: HikuActionUser,
  def: HikuLiveTool,
  args: Record<string, unknown>,
): Promise<{ code: string } | { args: Record<string, unknown> }> {
  const config = configOf(deps);
  if (!config.enabled) return { code: 'disabled' };
  if (!isPilotUser(config, user.id)) return { code: 'not_pilot' };
  if (user.role !== 'admin' && user.role !== 'interviewer') return { code: 'role_not_allowed' };
  const runtime = await db(deps, deps.store.getRuntimeState());
  if (runtime.halted) return { code: 'halted' };
  const checked = deps.registry.check({ tool: def.name, args }, { role: user.role, capabilities: config.capabilities });
  return checked.ok ? { args: checked.args } : { code: checked.code };
}

/** The fresh preview from the STORED args, validated the way a new card's preview is. */
async function freshPreview(
  def: HikuLiveTool,
  args: Record<string, unknown>,
  ctx: HikuToolContext,
  timeoutMs: number,
): Promise<{ preview: Record<string, unknown>; previewHash: string } | { code: string; notice: string | null; done: boolean }> {
  let answer: Awaited<ReturnType<HikuLiveTool['preview']>> | typeof TIMED_OUT;
  const fallback = fixedSentence(def.previewFailedNotice) ? def.previewFailedNotice : null;
  try {
    answer = await withTimeout(def.preview(args, ctx), timeoutMs);
  } catch {
    return { code: 'check_unavailable', notice: fallback, done: false };
  }
  if (answer === TIMED_OUT) return { code: 'preview_timeout', notice: fallback, done: false };
  // S8 review S6: a guard that refuses at confirm time keeps its own code and sentence.
  if ('status' in answer) {
    const code = typeof answer.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(answer.code) ? answer.code : 'preview_unavailable';
    return { code, notice: fixedSentence(answer.notice) ? answer.notice : null, done: answer.done === true };
  }
  try {
    const preview = canonicalCopy(answer.preview);
    if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return { code: 'preview_invalid', notice: null, done: false };
    if (hasBadText(preview) || pgJsonbOctets(preview) > PG_CAPS.previewOctets) return { code: 'preview_invalid', notice: null, done: false };
    for (const field of def.materialFields) {
      if (!Object.prototype.hasOwnProperty.call(preview, field)
        || canonicalJson(preview[field]) !== canonicalJson(answer.material?.[field] ?? null)) {
        return { code: 'preview_invalid', notice: null, done: false };
      }
    }
    return { preview, previewHash: canonicalHash(preview) };
  } catch {
    return { code: 'preview_invalid', notice: null, done: false };
  }
}

/** R36: the material fields whose value differs between the stored and the fresh preview. */
export function materialChanges(materialFields: readonly string[], stored: Record<string, unknown>, fresh: Record<string, unknown>): string[] {
  return materialFields.filter((f) => canonicalJson(stored[f] ?? null) !== canonicalJson(fresh[f] ?? null));
}

// ── confirm ──────────────────────────────────────────────────────────────

const HIKU_ERROR = { ok: false, http: 500, code: 'hiku_error' } as const;

export async function confirmAction(
  deps: HikuActionDeps,
  input: {
    actionId: string;
    user: HikuActionUser;
    previewHash: string;
    session?: HikuTurnSession;
    /** R71: the signed-in account as it is now (the change log stores it as it was then). */
    actor?: { email: string | null; ip?: string | null };
  },
): Promise<HikuConfirmResult> {
  if (typeof input.actionId !== 'string' || !UUID_RE.test(input.actionId)) return { ok: false, http: 404, code: 'not_found' };
  const previewHash = typeof input.previewHash === 'string' ? input.previewHash : '';
  // (a) the decision, alone and committed.
  const decision = await db(deps, deps.store.decidePendingAction({
    actionId: input.actionId,
    userId: input.user.id,
    decision: 'confirm',
    decidedBy: 'button',
    previewHash,
  }));
  if (decision === 'not_found') return { ok: false, http: 404, code: 'not_found' };
  if (decision === 'hash_mismatch') return { ok: false, http: 409, code: 'hash_mismatch' };
  if (decision === 'already_decided') return { ok: false, http: 409, code: 'already_decided' };

  if (decision === 'expired') {
    const loaded = await db(deps, deps.store.getPendingAction(input.actionId));
    if (!loaded || loaded.action.userId !== input.user.id) return HIKU_ERROR;
    const { action, toolCall } = loaded;
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'expired', resultSummary: { status: 'expired' } });
    try {
      await deps.onDecision?.({ actionId: action.id, conversationId: action.conversationId, tool: action.tool, decision: 'expired', decidedBy: 'expiry' });
    } catch {
      // The expiry is the safe direction and is already recorded on the row.
    }
    // S10 review M3: a tool may say in its own words what an expired card means (the halt: calls go on).
    const expiredNotice = liveDef(deps.registry, action.tool)?.expiredNotice ?? null;
    const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'expired' }), action.tool, { closingNotice: fixedSentence(expiredNotice) ? expiredNotice : null });
    return { ok: false, http: 410, code: 'expired', actionId: action.id, ...started };
  }
  // Review M2: only a positive answer goes on; anything else (a declined, an unknown word) stops here.
  if (decision !== 'confirmed') return HIKU_ERROR;

  const loaded = await db(deps, deps.store.getPendingAction(input.actionId));
  if (!loaded || loaded.action.state !== 'confirmed' || loaded.action.userId !== input.user.id || loaded.action.result !== null) return HIKU_ERROR;
  const { action, toolCall } = loaded;

  // (b) the audit gate: no audit row, nothing executes. S10 review S5 (R63): the halt of all calling
  // alone goes on (logged), because the phone route audits the halt in its own transaction.
  const failOpen = liveDef(deps.registry, action.tool)?.auditFailOpen === true;
  try {
    await deps.onDecision?.({ actionId: action.id, conversationId: action.conversationId, tool: action.tool, decision: 'confirmed', decidedBy: 'button' });
  } catch {
    if (failOpen) {
      deps.log?.('decision_audit_failed', { code: action.tool.slice(0, 64) });
      await startChangeLog(deps, action, toolCall, input, true);
      return await runConfirmed(deps, action, toolCall, input);
    }
    await finishWithoutExecuting(deps, action, toolCall, 'failed', 'audit_unavailable');
    const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'failed', code: 'audit_unavailable' }), action.tool);
    return { ok: false, http: 503, code: 'audit_unavailable', actionId: action.id, ...started };
  }
  // R71: the change-log row before anything runs; no row, nothing runs (the halt alone goes on, R63).
  if (!(await startChangeLog(deps, action, toolCall, input, failOpen))) {
    await finishWithoutExecuting(deps, action, toolCall, 'failed', 'change_log_unavailable');
    const started = await startConfirmationTurn(deps, action.conversationId, input.user, input.session, () => ({ status: 'failed', code: 'change_log_unavailable' }), action.tool);
    return { ok: false, http: 503, code: 'audit_unavailable', actionId: action.id, ...started };
  }

  return runConfirmed(deps, action, toolCall, input);
}

/** R71: rows whose start could not be written for a fail-open tool: written complete at the end instead. */
const unloggedStarts = new Map<string, Parameters<HikuChangeLogStore['insert']>[0]>();
/** Review NIT: the halt never waits for its log row; the insert runs alongside and its end is awaited first. */
const startsInFlight = new Map<string, Promise<void>>();

/**
 * R71: the change-log row of a confirmed card, `started`, before anything runs. True when written (or when
 * there is no log). A fail-open tool (the halt) goes on without it and its row is written when it ends.
 */
async function startChangeLog(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  input: { user: HikuActionUser; session?: HikuTurnSession; actor?: { email: string | null; ip?: string | null } },
  failOpen: boolean,
): Promise<boolean> {
  if (!deps.changeLog) return true;
  const entry = {
    source: 'confirm' as const,
    action: action.tool,
    pendingActionId: action.id,
    toolCallId: toolCall?.id ?? action.toolCallId,
    conversationId: action.conversationId,
    actor: { id: input.user.id, email: input.actor?.email ?? null, role: input.user.role, ip: input.actor?.ip ?? input.session?.clientIp ?? null },
    ...describeLiveChange(action.tool, action.args, action.preview),
    outcome: 'started' as const,
  };
  if (failOpen) {
    // The halt of all calling (R63) goes on at once; its row is written alongside, a failed one at the end.
    if (startsInFlight.size > 500) startsInFlight.clear();
    const log = deps.changeLog;
    startsInFlight.set(action.id, db(deps, log.insert(entry)).catch(() => {
      deps.log?.('after_run_error', { code: 'change_log_start_failed' });
      if (unloggedStarts.size > 500) unloggedStarts.clear();
      unloggedStarts.set(action.id, entry);
    }));
    return true;
  }
  try {
    await db(deps, deps.changeLog.insert(entry));
    return true;
  } catch {
    deps.log?.('after_run_error', { code: 'change_log_start_failed' });
    if (failOpen) {
      if (unloggedStarts.size > 500) unloggedStarts.clear();
      unloggedStarts.set(action.id, entry);
      return true;
    }
    return false;
  }
}

/** R71: complete the card's change-log row. Never throws: a lost completion is logged, the action stands. */
async function finishChangeLog(deps: HikuActionDeps, actionId: string, outcome: Exclude<HikuChangeOutcome, 'started'>, code: string | null): Promise<void> {
  if (!deps.changeLog) return;
  try {
    const inFlight = startsInFlight.get(actionId);
    if (inFlight) {
      startsInFlight.delete(actionId);
      await inFlight;
    }
    const unlogged = unloggedStarts.get(actionId);
    if (unlogged) {
      unloggedStarts.delete(actionId);
      await deps.changeLog.insert({ ...unlogged, outcome, outcomeCode: code });
      return;
    }
    await deps.changeLog.finish(actionId, outcome, code && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null);
  } catch {
    deps.log?.('after_run_error', { code: 'change_log_finish_failed' });
  }
}

/** The change-log outcome of an executed action, from its read-back. */
function executedOutcome(verification: HikuVerification | null): 'done' | 'different' | 'unclear' {
  if (!verification || verification.status === 'verified' || verification.status === 'pending') return 'done';
  if (verification.status === 'mismatch') return 'different';
  return 'unclear';
}

/** A started change-log row this old with nothing running is a crash in the middle (review S1). */
export const HIKU_CHANGE_LOG_STALE_MS = 15 * 60_000;

/** The confirming request's token, for this execution only: never stored, closed in finally. */
async function runConfirmed(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  input: { user: HikuActionUser; session?: HikuTurnSession },
): Promise<HikuConfirmResult> {
  const sessionKey = (deps.newId ?? randomUUID)();
  if (deps.sessions && input.session) deps.sessions.openTurn(sessionKey, input.session);
  try {
    return await executeConfirmed(deps, action, toolCall, input.user, input.session, sessionKey);
  } finally {
    deps.sessions?.closeTurn(sessionKey);
  }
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
    await finalizeCall(deps, { id: toolCall.id, state: callState, refusalCode: callState === 'refused' ? code : null, resultSummary: { status: 'failed', code } });
  }
  await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code } });
  await finishChangeLog(deps, action.id, 'not_run', code);
}

async function executeConfirmed(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow | null,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
  sessionKey: string,
): Promise<HikuConfirmResult> {
  const timeoutMs = timeoutOf(deps);
  // S10 review M3: the tool's own sentence when it ends without running (or with a definite failure).
  const ownFailed = liveDef(deps.registry, action.tool)?.failedNotice;
  const failedNotice = fixedSentence(ownFailed) ? ownFailed : null;
  const failed = async (callState: 'refused' | 'failed', code: string, closingNotice: string | null = null): Promise<HikuConfirmResult> => {
    await finishWithoutExecuting(deps, action, toolCall, callState, code);
    const started = await startConfirmationTurn(deps, action.conversationId, user, session, () => ({ status: 'failed', code }), action.tool, { closingNotice: closingNotice ?? failedNotice });
    return { ok: true, http: 200, actionId: action.id, status: 'failed', code, verification: null, newActionId: null, ...started };
  };

  // Everything before the handler: a throw here leaves nothing run (the action may be failed).
  let mayHaveRun = false;
  try {
    const def = liveDef(deps.registry, action.tool);
    if (!def || !toolCall) return await failed('failed', 'unknown_tool');
    if (canonicalHash(action.args) !== action.argsHash) return await failed('failed', 'args_mismatch');
    const checked = await confirmTimeCheck(deps, user, def, action.args);
    if ('code' in checked) return await failed('refused', checked.code);
    // Review F6: the handler gets the schema-parsed args only when they ARE the stored args.
    if (canonicalJson(checked.args) !== canonicalJson(action.args)) return await failed('failed', 'args_mismatch');
    // Review M1: no second attempt at the same tool while an earlier one is still unresolved.
    const unresolved = await db(deps, deps.store.listConfirmedWithoutResult(action.conversationId, user.id));
    // S8 review S9: narrowed to the same target when the tool says how.
    if (unresolved.some((other) => other.id !== action.id && other.tool === action.tool && sameAttemptScope(def, other.args, action.args))) {
      return await failed('refused', 'previous_attempt_unresolved');
    }

    const previewCtx = toolContext(action, toolCall, user, sessionKey);
    const fresh = await freshPreview(def, action.args, previewCtx, timeoutMs);
    if ('code' in fresh) {
      if (fresh.done && toolCall) return await alreadyDone(deps, action, toolCall, fresh.code, fresh.notice, user, session);
      return await failed('failed', fresh.code, fresh.notice);
    }
    const changed = materialChanges(def.materialFields, action.preview, fresh.preview);
    if (changed.length > 0) return await supersede(deps, action, toolCall, def, fresh, changed, user, session);

    // (c) the ATOMIC claim, then the row once more (review M2): a reconcile that settled the action
    // while the audit was being written makes the claim miss, and nothing runs.
    const claimed = await db(deps, deps.store.claimPendingToolCall(toolCall.id));
    if (!claimed) return { ok: false, http: 409, code: 'already_decided' };
    const again = await db(deps, deps.store.getPendingAction(action.id));
    if (!again || again.action.state !== 'confirmed' || again.action.result !== null || again.action.userId !== user.id) {
      await deps.store.finishToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'settled_elsewhere' });
      return { ok: false, http: 409, code: 'already_decided' };
    }

    // The handler, once, with its own deadline (review M1b). From here it may have run.
    mayHaveRun = true;
    const deadline = new AbortController();
    const ctx = toolContext(action, toolCall, user, sessionKey, deadline.signal);
    let result: HikuHandlerResult | typeof TIMED_OUT | 'threw';
    try {
      result = await withTimeout(def.handler(action.args, ctx), timeoutMs);
    } catch {
      result = 'threw';
    }
    if (result === TIMED_OUT) deadline.abort();
    if (result === TIMED_OUT || result === 'threw' || classifyHandlerResult(result) === 'indeterminate') {
      return await answerUnknown(deps, action, user, session);
    }
    const httpStatus = Number.isInteger(result.httpStatus) && (result.httpStatus as number) >= 100 && (result.httpStatus as number) <= 599 ? (result.httpStatus as number) : null;
    if (result.status !== 'ok') {
      // A definite failure: refused before sending, or a 4xx (not 408 / 429) from the route.
      const code = result.status === 'rate_limited' ? 'rate_limited' : /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'failed';
      // R45: `failed` is said only once it is recorded; a throw while recording it reaches the catch
      // below, which answers unknown, and the action (left `confirmed`) is settled by read-back.
      await deps.store.finishToolCall({ id: toolCall.id, state: 'failed', httpStatus, resultSummary: { status: 'failed', code } });
      await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code } });
      await finishChangeLog(deps, action.id, 'failed', code);
      // A route's own reason may have its own sentence (the bucket tools: a taken name, a full bucket).
      const ownForCode = def.failedNotices?.[code];
      const started = await startAfterRun(deps, action.conversationId, user, session, () => ({ status: 'failed', code }), action.tool, fixedSentence(ownForCode) ? ownForCode : failedNotice);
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
    // The read-back. R45: a throw here reaches the catch below (nobody can tell yet): nothing is
    // recorded, the answer is unknown, and reconcile settles it.
    const verification: HikuVerification | null = def.verify ? await runVerify(def.verify, { args: action.args, raw: result.raw, ctx, preview: action.preview, mode: 'after_execute' }, timeoutMs) : null;
    const stored: Record<string, unknown> | null = verification ? storedVerification(verification) : null;
    // (e) the tool call first, then the action: a crash between leaves `confirmed` with no result,
    // which reconcile settles by reading back. A throw recording either is logged, never answered as an
    // error (R45): the answer is `executed` when the action is recorded or the read-back verified it,
    // else `unknown`; a row left `confirmed` is settled by read-back (never run again).
    try {
      await deps.store.finishToolCall({ id: toolCall.id, state: 'ok', httpStatus, resultSummary: summary, verification: stored });
    } catch (err) {
      logAfterRun(deps, err);
    }
    let recorded = false;
    try {
      await deps.store.finishPendingAction({ id: action.id, state: 'executed', result: storedSummary({ status: 'executed', code, summary, verification: stored }) });
      recorded = true;
    } catch (err) {
      logAfterRun(deps, err);
    }
    if (!recorded && verification?.status !== 'verified') return await answerUnknown(deps, action, user, session);
    // A tool may keep what really happened (counts) as the row's outcome code (never model text).
    let ownCode: string | null = null;
    try {
      const c = def.outcomeCode ? def.outcomeCode(result.raw, action.args) : null;
      ownCode = typeof c === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(c) ? c : null;
    } catch {
      ownCode = null;
    }
    await finishChangeLog(deps, action.id, executedOutcome(verification), verification?.status === 'mismatch' ? 'read_back_different' : code ?? ownCode);
    let closing: string | null = null;
    try {
      closing = verification ? verificationSentence(verification) : null;
    } catch {
      closing = null;
    }
    const started = await startAfterRun(
      deps,
      action.conversationId,
      user,
      session,
      () => ({ status: 'executed', code, verification, result: code ? null : data }),
      action.tool,
      closing,
    );
    return { ok: true, http: 200, actionId: action.id, status: 'executed', code, verification, newActionId: null, ...started };
  } catch (err) {
    if (!mayHaveRun) {
      // Nothing was sent: the error stands (the route answers 500), and the action is failed.
      try {
        await finishWithoutExecuting(deps, action, toolCall, 'failed', 'internal_error');
      } catch {
        // Left confirmed; reconcile reads back after the grace.
      }
      throw err;
    }
    // R45 / R65: the handler may have run. Never an error that reads as "nothing was done".
    logAfterRun(deps, err);
    return answerUnknown(deps, action, user, session);
  }
}

/**
 * S8 review S6: the fresh preview found the thing already done (another admin enabled the job between
 * card and click). Nothing runs; it is recorded apart from a failure (`already_done`, with the guard's
 * code) and the guard's sentence closes the turn.
 */
async function alreadyDone(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  toolCall: HikuToolCallRow,
  code: string,
  notice: string | null,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
): Promise<HikuConfirmResult> {
  await finalizeCall(deps, { id: toolCall.id, state: 'refused', refusalCode: code, resultSummary: { status: 'already_done', code } });
  await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'already_done', code } });
  await finishChangeLog(deps, action.id, 'not_run', code);
  const started = await startConfirmationTurn(deps, action.conversationId, user, session, () => ({ status: 'already_done', code }), action.tool, { closingNotice: notice });
  return { ok: true, http: 200, actionId: action.id, status: 'already_done', code, verification: null, newActionId: null, ...started };
}

/** Review M1: an outcome nobody can tell yet. Nothing is written to the action; the turn is told `unknown`. */
async function answerUnknown(
  deps: HikuActionDeps,
  action: HikuPendingActionRow,
  user: HikuActionUser,
  session: HikuTurnSession | undefined,
): Promise<HikuConfirmResult> {
  await finishChangeLog(deps, action.id, 'unclear', 'outcome_unknown');
  // S10 review M3: a tool's own unknown-outcome sentence (the halt: treat calls as still going out).
  let notice: string = HIKU_GUARD_TEXT.outcomeUnknown;
  try {
    const own = liveDef(deps.registry, action.tool)?.unknownNotice;
    if (fixedSentence(own)) notice = own as string;
  } catch {
    // the general sentence
  }
  // Never throws (R65): a turn that cannot start posts the sentence directly; the route answers it too.
  const started = await startAfterRun(deps, action.conversationId, user, session, () => ({ status: 'unknown', code: 'outcome_unknown' }), action.tool, notice);
  return { ok: true, http: 200, actionId: action.id, status: 'unknown', code: 'outcome_unknown', verification: null, newActionId: null, notice, ...started };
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
  await finishChangeLog(deps, action.id, 'not_run', 'superseded');
  let newActionId: string | null = null;
  const started = await startConfirmationTurn(
    deps,
    action.conversationId,
    user,
    session,
    () => ({ status: 'superseded', changed, newCard: newActionId !== null }),
    action.tool,
    {
      beforeRun: async (turnId) => {
        newActionId = await createFreshCard(deps, action, toolCall, def, fresh, turnId);
      },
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
  const ttl = def.pendingTtlSeconds ? Math.min(def.pendingTtlSeconds, configOf(deps).pendingActionTtlSeconds) : configOf(deps).pendingActionTtlSeconds;
  const expiresAt = new Date(nowMs(deps) + ttl * 1000).toISOString();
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

// ── reconcile ────────────────────────────────────────────────────────────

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
  const verification = await runVerify(def.verify, { args: action.args, raw: null, ctx, preview: action.preview, mode: 'reconcile' }, timeoutOf(deps));
  const stored = storedVerification(verification);
  // F4: in mode 'reconcile' a spec reports `pending` only when the change IS applied and settling.
  if (verification.status === 'verified' || verification.status === 'pending') {
    // R45: the read-back is the truth; a throw recording it is logged and the row is settled again
    // (by read-back) next time, never run again.
    try {
      if (toolCall) await finalizeCall(deps, { id: toolCall.id, state: 'ok', resultSummary: { status: 'executed', reconciled: true }, verification: stored });
      await deps.store.finishPendingAction({ id: action.id, state: 'executed', result: { status: 'executed', reconciled: true, verification: stored } });
    } catch (err) {
      logAfterRun(deps, err);
    }
    return { actionId: action.id, tool: action.tool, status: 'executed', verification };
  }
  if (verification.status === 'mismatch') {
    try {
      if (toolCall) await finalizeCall(deps, { id: toolCall.id, state: 'failed', resultSummary: { status: 'failed', code: 'not_applied', reconciled: true }, verification: stored });
      await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'failed', code: 'not_applied', reconciled: true, verification: stored } });
    } catch (err) {
      logAfterRun(deps, err);
      // Not recorded: it stays open and is read back again; nothing is said about it yet.
      return { actionId: action.id, tool: action.tool, status: 'unresolved', verification };
    }
    return { actionId: action.id, tool: action.tool, status: 'failed', verification };
  }
  return { actionId: action.id, tool: action.tool, status: 'unresolved', verification };
}

/**
 * A tool that opted in (`reconcileGiveUpAfter`): its read-backs are used up. The action is closed (state failed, result
 * status `unclear`, so it no longer blocks a new action of the same tool), the change-log row ends `unclear`, and the
 * user gets the tool's own plain sentence once. Nothing is run again.
 */
async function giveUp(deps: HikuActionDeps, action: HikuPendingActionRow, toolCall: HikuToolCallRow | null, def: HikuLiveTool): Promise<void> {
  if (toolCall) await finalizeCall(deps, { id: toolCall.id, state: 'unknown_outcome', resultSummary: { status: 'unclear', code: 'reconcile_gave_up' } });
  await deps.store.finishPendingAction({ id: action.id, state: 'failed', result: { status: 'unclear', code: 'reconcile_gave_up' } });
  await finishChangeLog(deps, action.id, 'unclear', 'reconcile_gave_up');
  await notice(deps, action.conversationId, def.giveUpNotice!, { type: 'unresolved', pending_action_id: action.id });
}

/** Review S4: the user is told ONCE that an outcome still cannot be confirmed. */
async function tellUnresolvedOnce(deps: HikuActionDeps, action: HikuPendingActionRow, def: HikuLiveTool | null): Promise<void> {
  const recent = await deps.store.listRecentMessages(action.conversationId, 100);
  if (recent.some((m) => m.card?.type === 'unresolved' && m.card.pending_action_id === action.id)) return;
  const body = fillTemplate(HIKU_GUARD_TEXT.stillUnknown, { label: def?.confirmLabel ?? 'that action', where: def?.checkWhere ?? HIKU_GUARD_TEXT.checkWhereDefault });
  await notice(deps, action.conversationId, body, { type: 'unresolved', pending_action_id: action.id });
}

function backoffAllows(actionId: string, now: number): boolean {
  const b = reconcileBackoff.get(actionId);
  return !b || b.nextAt <= now;
}

function recordBackoff(actionId: string, now: number, grace: number): void {
  const prev = reconcileBackoff.get(actionId);
  const attempts = (prev?.attempts ?? 0) + 1;
  if (!prev && reconcileBackoff.size >= BACKOFF_MAX_ENTRIES) {
    const oldest = reconcileBackoff.keys().next().value;
    if (oldest !== undefined) reconcileBackoff.delete(oldest);
  }
  reconcileBackoff.set(actionId, { attempts, nextAt: now + Math.min(RECONCILE_BACKOFF_MAX_MS, Math.max(1_000, grace) * 2 ** (attempts - 1)) });
}

/** Test seam: forget the per-process backoff. */
export function resetReconcileBackoff(): void {
  reconcileBackoff.clear();
}

/**
 * R30 + review M1 / S4: settle this chat's `confirmed` actions with no result, by READ-BACK only,
 * once they are past the grace (from the decision, and from the claim while the call is still
 * `executing`), at most two per turn, with a backoff for those whose read-back does not answer.
 */
export async function reconcileConfirmedActions(
  deps: HikuActionDeps,
  /** `turnId`: the running turn whose route-client session the read-backs use (the engine's own). */
  input: { conversationId: string; user: HikuActionUser; turnId: string },
): Promise<HikuReconciled[]> {
  const grace = graceOf(deps);
  const now = nowMs(deps);
  const out: HikuReconciled[] = [];
  let attempts = 0;
  // Review S1: a change-log row still `started` 15 minutes on (a crash in the middle) becomes `unclear`; the
  // read-back below may still settle it to done / different / failed.
  if (deps.changeLog) {
    try {
      await deps.changeLog.markStale(input.user.id, new Date(now - HIKU_CHANGE_LOG_STALE_MS).toISOString());
    } catch (err) {
      logAfterRun(deps, err);
    }
  }
  // A reconcile that cannot read never fails the turn it starts (it would fail every turn of the chat).
  let open: HikuPendingActionRow[];
  try {
    open = await deps.store.listConfirmedWithoutResult(input.conversationId, input.user.id);
  } catch (err) {
    logAfterRun(deps, err);
    return out;
  }
  for (const action of open) {
    if (attempts >= HIKU_RECONCILE_PER_TURN) break;
    if (action.userId !== input.user.id) continue;
    const decided = action.decidedAt ? Date.parse(action.decidedAt) : Number.NaN;
    if (!Number.isFinite(decided) || now - decided < grace) continue;
    try {
      const loaded = await deps.store.getPendingAction(action.id);
      const toolCall = loaded?.toolCall ?? null;
      // A claimed call is in flight until the grace has passed since its claim.
      if (toolCall?.state === 'executing' && now - Date.parse(toolCall.startedAt) < grace) continue;
      if (!backoffAllows(action.id, now)) continue;
      attempts += 1;
      const def = liveDef(deps.registry, action.tool);
      const settled = await reconcileOne(deps, action, toolCall, def, input.user, input.turnId);
      // R71: an unclear change settles in the log too (done / different / failed), never run again.
      if (settled.status === 'executed') await finishChangeLog(deps, action.id, executedOutcome(settled.verification), null);
      if (settled.status === 'failed') await finishChangeLog(deps, action.id, 'failed', 'not_applied');
      if (settled.status === 'unresolved') {
        deps.log?.('reconcile_unresolved', { code: action.tool.slice(0, 64), age_ms: Math.max(0, now - decided) });
        recordBackoff(action.id, now, grace);
        if (def?.reconcileGiveUpAfter !== undefined && (reconcileBackoff.get(action.id)?.attempts ?? 0) >= def.reconcileGiveUpAfter) {
          // This tool's attempts are used up: close the action as unclear, say so plainly, and stop blocking the chat.
          await giveUp(deps, action, toolCall, def).catch((err) => logAfterRun(deps, err));
          reconcileBackoff.delete(action.id);
          out.push({ actionId: action.id, tool: action.tool, status: 'unresolved', verification: settled.verification });
          continue;
        }
        await tellUnresolvedOnce(deps, action, def).catch((err) => logAfterRun(deps, err));
      } else {
        reconcileBackoff.delete(action.id);
        deps.log?.('reconcile_settled', { code: settled.status, age_ms: Math.max(0, now - decided) });
      }
      out.push(settled);
    } catch (err) {
      // Read-back only, never the handler: an action whose settling threw stays open with a backoff.
      logAfterRun(deps, err);
      recordBackoff(action.id, now, grace);
    }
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
  // The decision is committed: what follows is bookkeeping, and a throw in it never turns the answer
  // into an error (R65); the row already says declined / expired.
  let loaded: Awaited<ReturnType<HikuStore['getPendingAction']>>;
  try {
    loaded = await deps.store.getPendingAction(input.actionId);
  } catch (err) {
    logAfterRun(deps, err);
    loaded = null;
  }
  const toolCall = loaded?.toolCall ?? null;
  if (decision === 'expired') {
    if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'expired', resultSummary: { status: 'expired' } }).catch((err) => logAfterRun(deps, err));
    return { ok: false, http: 410, code: 'expired', actionId: input.actionId };
  }
  if (toolCall) await deps.store.finishPendingToolCall({ id: toolCall.id, state: 'refused', refusalCode: 'declined', resultSummary: { status: 'declined' } }).catch((err) => logAfterRun(deps, err));
  const started = loaded
    ? await startAfterRun(deps, loaded.action.conversationId, input.user, input.session, () => ({ status: 'declined' }), loaded.action.tool, null)
    : { confirmationTurnId: null, turn: null };
  return { ok: true, http: 200, actionId: input.actionId, status: 'declined', ...started };
}

/**
 * Design 3.8 step 1: a new message in a chat with a pending card declines it (decided_by
 * 'new_message') and a notice is posted above the reply. THE one decline path for a new message
 * (the message route calls it after storing the message). Idempotent: answers null when there is no
 * card of this user's to decline. `onDeclined` is the route's audit (review F5): fail-open, a failed
 * audit never blocks the message.
 */
export async function declinePendingForNewMessage(
  deps: Pick<HikuActionDeps, 'store' | 'registry' | 'events'> & { onDeclined?: (event: HikuDecisionEvent) => Promise<void> },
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
    try {
      await deps.onDeclined?.({ actionId: open.id, conversationId: open.conversationId, tool: open.tool, decision: 'declined', decidedBy: 'new_message' });
    } catch {
      // Fail-open (review F5): the decline is the safe direction and is already on the row.
    }
    const def = liveDef(deps.registry, open.tool);
    const label = def ? def.confirmLabel : 'confirmation';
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
