/**
 * Ask Hiku: the store (design 3.4, migration 0196) — the interface the engine uses and its Supabase
 * implementation. The in-memory implementation with the same semantics is in `memory-store.ts`.
 *
 * Writes that carry an invariant go through 0196's functions: messages through
 * `hiku_append_message` (seq in commit order, idempotent client id), turns through
 * `hiku_enqueue_turn` / `hiku_claim_turn_slot` / `hiku_renew_turn_lease` (all limits inside one
 * advisory lock), budgets through `hiku_budget_usage`. A pending action is only ever INSERTED
 * pending (the 0196 guard refuses anything else); deciding it goes through
 * `hiku_decide_pending_action` only (single use, owner only, wall-clock expiry, hash check), and the
 * API's own moves after a decision are conditional updates that the guard allows: confirmed ->
 * executed | failed | superseded with a result, never anything else (S4, R30). Before inserting a
 * card the stale pending card of the chat is expired (R27).
 *
 * Errors are sanitised: a PostgREST error never propagates; every failure is a `HikuStoreError`
 * with a stable snake_case code and no interpolated value.
 */

import { HIKU_GUARD_TEXT } from './messages.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import type { HikuNewToolCall, HikuToolCallFinish, HikuToolCallRow, HikuToolClass, HikuToolRecorder } from './tools/registry.js';

export type HikuTurnState = 'queued' | 'running' | 'awaiting_confirmation' | 'done' | 'failed' | 'interrupted' | 'cancelled';
export type HikuFinalTurnState = Exclude<HikuTurnState, 'queued' | 'running'>;
export type HikuTurnTrigger = 'message' | 'confirmation' | 'digest';
export type HikuMessageAuthor = 'user' | 'hiku' | 'system';
export type HikuMessageKind = 'text' | 'card' | 'notice' | 'error';
export type HikuLoginState = 'unknown' | 'ok' | 'expired' | 'model_unavailable' | 'limited';

export type HikuEnqueueStatus = 'queued' | 'exists' | 'busy_conversation' | 'busy_user' | 'queue_full';
export type HikuClaimStatus =
  | 'claimed'
  | 'busy_global'
  | 'busy_user'
  | 'busy_conversation'
  | 'behind_queue'
  | 'not_found'
  | 'not_owner'
  | 'not_queued';

export const HIKU_ENQUEUE_STATUSES: readonly HikuEnqueueStatus[] = ['queued', 'exists', 'busy_conversation', 'busy_user', 'queue_full'];
export const HIKU_CLAIM_STATUSES: readonly HikuClaimStatus[] = [
  'claimed', 'busy_global', 'busy_user', 'busy_conversation', 'behind_queue', 'not_found', 'not_owner', 'not_queued',
];

export interface HikuConversation {
  id: string;
  ownerId: string;
  title: string;
  kind: string;
  status: 'active' | 'archived';
  lastSeq: number;
}

export interface HikuMessage {
  id: string;
  conversationId: string;
  seq: number;
  author: HikuMessageAuthor;
  kind: HikuMessageKind;
  body: string | null;
  card: Record<string, unknown> | null;
  turnId: string | null;
  createdAt: string;
}

export interface HikuNewMessage {
  conversationId: string;
  author: HikuMessageAuthor;
  kind: HikuMessageKind;
  body: string | null;
  card?: Record<string, unknown> | null;
  turnId?: string | null;
  clientMessageId?: string | null;
}

export interface HikuTurn {
  id: string;
  conversationId: string;
  userId: string;
  trigger: HikuTurnTrigger;
  state: HikuTurnState;
  steps: number;
  machineId: string;
  leaseUntil: string;
  cancelRequestedAt: string | null;
  errorCode: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface HikuEnqueueInput {
  turnId: string;
  conversationId: string;
  userId: string;
  trigger: HikuTurnTrigger;
  modelRequested: string;
  effortRequested: string;
  promptSha: string;
  machineId: string;
  leaseSeconds: number;
  queueMax: number;
  userQueuedMax: number;
}

export interface HikuClaimInput {
  turnId: string;
  machineId: string;
  leaseSeconds: number;
  globalMax: number;
  userMax: number;
}

export interface HikuTurnTotals {
  steps: number;
  costEstimateUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  safetyStops: number;
  modelReported: string | null;
}

export interface HikuFinishTurnInput {
  turnId: string;
  machineId: string;
  state: HikuFinalTurnState;
  errorCode: string | null;
}

export interface HikuStepRow {
  turnId: string;
  step: number;
  userId: string;
  kind: 'model' | 'repair';
  isError: boolean;
  errorCode: string | null;
  modelReported: string | null;
  costEstimateUsd: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  durationMs: number | null;
  safetyStops: number;
  /** As reported, clamped to the column's 0..10 (R31: an odd reading never drops the row). */
  allowanceUtilization: number | null;
  allowanceType: string | null;
  allowanceResetsAt: string | null;
  usingOverage: boolean | null;
  overageStatus: string | null;
}

export interface HikuNewPendingAction {
  conversationId: string;
  toolCallId: string;
  userId: string;
  tool: string;
  args: Record<string, unknown>;
  argsHash: string;
  preview: Record<string, unknown>;
  previewHash: string;
  expiresAt: string;
}

export type HikuPendingState = 'pending' | 'confirmed' | 'declined' | 'expired' | 'executed' | 'failed' | 'superseded';
export type HikuDecision = 'confirm' | 'decline';
export type HikuDecidedBy = 'button' | 'new_message' | 'expiry';
/** `hiku_decide_pending_action`'s answers (0196). */
export type HikuDecideStatus = 'confirmed' | 'declined' | 'not_found' | 'already_decided' | 'expired' | 'hash_mismatch';
export const HIKU_DECIDE_STATUSES: readonly HikuDecideStatus[] = ['confirmed', 'declined', 'not_found', 'already_decided', 'expired', 'hash_mismatch'];

export interface HikuPendingActionRow extends HikuNewPendingAction {
  id: string;
  state: HikuPendingState;
  decidedBy: HikuDecidedBy | null;
  decidedAt: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
}

export interface HikuDecideInput {
  actionId: string;
  userId: string;
  decision: HikuDecision;
  /** 'button' for a confirm; 'button' or 'new_message' for a decline (0196 refuses anything else). */
  decidedBy: 'button' | 'new_message';
  /** Required for a confirm; ignored for a decline. */
  previewHash: string | null;
}

export interface HikuFinishPendingInput {
  id: string;
  state: 'executed' | 'failed' | 'superseded';
  result: Record<string, unknown>;
}

/** The final state of a tool call that waited for a card (S4). */
export interface HikuFinishPendingToolCallInput {
  id: string;
  state: 'ok' | 'failed' | 'refused' | 'unknown_outcome';
  refusalCode?: string | null;
  httpStatus?: number | null;
  resultSummary?: Record<string, unknown> | null;
  verification?: Record<string, unknown> | null;
}

/** The grounding check's stored sources for one chat (design 6.3). */
export interface HikuGroundingSources {
  /** `result_summary` of the chat's successful tool calls since the cut-off. */
  summaries: Record<string, unknown>[];
  /** `hiku_reports.data` of the chat since the cut-off. */
  reports: Record<string, unknown>[];
  /** The chat's user messages (most recent first). */
  userTexts: string[];
  /**
   * The chat's own earlier Hiku replies since the cut-off (most recent first), each already passed by
   * the guards when it was written; never a reply of a turn whose figures were cut (`grounding_removed`)
   * or one that carries the cut text. A figure Hiku stated from a candidate's words in an earlier turn
   * may be repeated (owner run, p2). Optional: a store without it gives none.
   */
  hikuTexts?: string[];
}

export interface HikuRuntimeState {
  halted: boolean;
  haltedReason: string | null;
  haltedAt: string | null;
  loginState: HikuLoginState;
  credentialExpiresAt: string | null;
  allowanceUtilization: number | null;
  allowanceType: string | null;
  allowanceResetsAt: string | null;
  allowanceUsingOverage: boolean | null;
  allowanceOverageStatus: string | null;
  allowanceObservedAt: string | null;
}

export interface HikuObservation {
  utilization: number | null;
  type: string | null;
  resetsAt: string | null;
  usingOverage: boolean | null;
  overageStatus: string | null;
  credentialExpiresAt: string | null;
  observedAt: string;
}

export interface HikuBudgetUsage {
  dayStart: string;
  dayEnd: string;
  userSteps: number;
  userCostUsd: number;
  globalSteps: number;
  globalCostUsd: number;
}

export interface HikuSweptTurn {
  turnId: string;
  conversationId: string;
}

export interface HikuStore extends HikuToolRecorder {
  getConversation(id: string): Promise<HikuConversation | null>;
  appendMessage(message: HikuNewMessage): Promise<{ messageId: string; seq: number; inserted: boolean }>;
  /** The last `limit` messages of a chat, oldest first. */
  listRecentMessages(conversationId: string, limit: number): Promise<HikuMessage[]>;
  /** The chat's most recent tool calls (at most `limit`), oldest first. */
  listRecentToolCalls(conversationId: string, limit: number): Promise<HikuToolCallRow[]>;

  enqueueTurn(input: HikuEnqueueInput): Promise<HikuEnqueueStatus>;
  claimTurnSlot(input: HikuClaimInput): Promise<HikuClaimStatus>;
  renewTurnLease(input: { turnId: string; machineId: string; leaseSeconds: number }): Promise<boolean>;
  getTurn(turnId: string): Promise<HikuTurn | null>;
  /**
   * The model the chat's most recent earlier turn that could have written its stored session ran on: the latest
   * turn of the conversation other than `exceptTurnId`, in state `done` or `awaiting_confirmation`; its reported
   * model, else the one requested. Null when there is no such turn.
   */
  lastSessionModel(conversationId: string, exceptTurnId: string): Promise<string | null>;
  /** 1-based position among live queued turns, or null when the turn is not queued. */
  queuePosition(turnId: string): Promise<number | null>;
  updateTurnTotals(turnId: string, machineId: string, totals: HikuTurnTotals): Promise<void>;
  /** Moves an active turn this machine holds to a final state; false when it was no longer active. */
  finishTurn(input: HikuFinishTurnInput): Promise<boolean>;
  requestTurnCancel(turnId: string): Promise<boolean>;

  insertStep(row: HikuStepRow): Promise<void>;
  insertToolCall(row: HikuNewToolCall): Promise<{ inserted: boolean; row: HikuToolCallRow }>;
  /** Finishes a call still `executing`; false when it was not (review MUST 1). */
  finishToolCall(finish: HikuToolCallFinish): Promise<boolean>;

  /** R27: expire this chat's pending cards past their expiry; answers how many. */
  expireStalePendingActions(conversationId: string): Promise<number>;
  insertPendingAction(action: HikuNewPendingAction): Promise<{ ok: true; id: string } | { ok: false; reason: 'pending_exists' }>;

  // confirmation protocol (S4, design section 4, R27, R30, R36)
  /** `hiku_decide_pending_action`: its own committed call; single use, owner only, wall clock. */
  decidePendingAction(input: HikuDecideInput): Promise<HikuDecideStatus>;
  /** One pending action (any state) with the tool call that proposed it. */
  getPendingAction(id: string): Promise<{ action: HikuPendingActionRow; toolCall: HikuToolCallRow | null } | null>;
  /** Pending actions by id (any state; unknown ids are skipped): the card states of a page of messages. */
  pendingActionsByIds(ids: readonly string[], scope: { conversationId: string; userId: string }): Promise<HikuPendingActionRow[]>;
  /** This user's actions in a chat, newest first (the claims guard's live-card state, S4 review S2). */
  listConversationActions(conversationId: string, userId: string, limit: number): Promise<HikuPendingActionRow[]>;
  /** This user's `confirmed` actions with no result, in every chat (hiku.status, S4 review S4). */
  countUnresolvedActions(userId: string): Promise<number>;
  /**
   * The ATOMIC claim right before a confirm-time handler runs (S4 review M2): pending_confirmation
   * -> executing, started_at = now. False when the call is no longer waiting: do not execute.
   */
  claimPendingToolCall(id: string): Promise<boolean>;
  /** The chat's card still `pending` (at most one), if any. */
  getOpenPendingAction(conversationId: string): Promise<HikuPendingActionRow | null>;
  /** confirmed -> executed | failed | superseded with its result; false when it was not `confirmed`. */
  finishPendingAction(input: HikuFinishPendingInput): Promise<boolean>;
  /** The chat's `confirmed` actions with no result yet (a crash between decision and result, R30). */
  listConfirmedWithoutResult(conversationId: string, userId: string): Promise<HikuPendingActionRow[]>;
  /** Finishes a tool call still `pending_confirmation`; false when it was not. */
  finishPendingToolCall(input: HikuFinishPendingToolCallInput): Promise<boolean>;
  /** Stores the verification of a call that finished `ok` (design 2.8); false when it is not `ok`. */
  setToolCallVerification(id: string, verification: Record<string, unknown>): Promise<boolean>;

  // guards (design 6.3)
  listGroundingSources(conversationId: string, sinceIso: string, userTextLimit: number): Promise<HikuGroundingSources>;
  /** Turns of one user that ended with `errorCode` since the cut-off (the guards' daily counter). */
  countUserTurnErrorsSince(userId: string, errorCode: string, sinceIso: string): Promise<number>;
  /** Clears the automatic halt (admin route, design 3.9); answers the halt it cleared, if any. */
  clearHalt(): Promise<{ cleared: boolean; previousReason: string | null }>;

  getRuntimeState(): Promise<HikuRuntimeState>;
  setLoginState(state: HikuLoginState): Promise<void>;
  /** Automatic halt (halted_by null); true when this call halted it. */
  setHalt(reason: string): Promise<boolean>;
  recordObservation(observation: HikuObservation): Promise<void>;
  budgetUsage(userId: string, atIso: string): Promise<HikuBudgetUsage>;
  countStepErrorsSince(errorCode: string, sinceIso: string): Promise<number>;

  // sweeper (R26)
  interruptLapsedTurns(): Promise<HikuSweptTurn[]>;
  markExecutingToolCallsUnknown(turnIds: readonly string[], startedBeforeIso: string): Promise<number>;
  expireOverduePendingActions(): Promise<number>;
}

/** Earlier Hiku replies read as grounding sources, at most (most recent first). */
export const HIKU_GROUNDING_REPLIES_MAX = 200;

/**
 * The replies that may ground a later figure: text with a body, not of a turn whose figures were cut,
 * and not holding the cut text itself (a reply repaired down never vouches for anything).
 */
export function groundedReplies(rows: ReadonlyArray<{ body: string | null; turnId: string | null }>, cutTurns: ReadonlySet<string>): string[] {
  return rows
    .filter((r) => typeof r.body === 'string' && r.body !== '' && !(r.turnId && cutTurns.has(r.turnId)) && !r.body.includes(HIKU_GUARD_TEXT.notInData))
    .map((r) => r.body as string);
}

export class HikuStoreError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'HikuStoreError';
  }
}

export const DEFAULT_RUNTIME_STATE: HikuRuntimeState = Object.freeze({
  halted: false,
  haltedReason: null,
  haltedAt: null,
  loginState: 'unknown',
  credentialExpiresAt: null,
  allowanceUtilization: null,
  allowanceType: null,
  allowanceResetsAt: null,
  allowanceUsingOverage: null,
  allowanceOverageStatus: null,
  allowanceObservedAt: null,
}) as HikuRuntimeState;

/** Clamp a reported utilization into the 0..10 the columns accept (R31); NaN / missing -> null. */
export function storableUtilization(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.min(10, Math.max(0, value)) * 10_000) / 10_000;
}

function shortText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function isoOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

export function storableErrorCode(code: string | null | undefined): string | null {
  if (typeof code !== 'string') return null;
  return ERROR_CODE_RE.test(code) ? code : 'unknown_error';
}

// ── Supabase implementation ─────────────────────────────────────────────

/** RPC names and argument names this store sends (pinned against 0196 by a test). */
export const HIKU_RPC_ARGS = Object.freeze({
  hiku_append_message: ['p_conversation_id', 'p_author', 'p_kind', 'p_body', 'p_card', 'p_turn_id', 'p_client_message_id'],
  hiku_enqueue_turn: [
    'p_turn_id', 'p_conversation_id', 'p_user_id', 'p_trigger', 'p_model_requested', 'p_effort_requested',
    'p_prompt_sha', 'p_machine', 'p_lease_seconds', 'p_queue_max', 'p_user_queued_max',
  ],
  hiku_claim_turn_slot: ['p_turn_id', 'p_machine', 'p_lease_seconds', 'p_global_max', 'p_user_max'],
  hiku_renew_turn_lease: ['p_turn_id', 'p_machine', 'p_lease_seconds'],
  hiku_budget_usage: ['p_user_id', 'p_at'],
  hiku_decide_pending_action: ['p_action_id', 'p_user_id', 'p_decision', 'p_decided_by', 'p_preview_hash'],
} as const);

/** Exported for the chat store (lib/hiku/chat-store.ts), which reads the same rows. */
export const TURN_COLUMNS = 'id, conversation_id, user_id, trigger, state, steps, machine_id, lease_until, cancel_requested_at, error_code, created_at, started_at, finished_at';
export const MESSAGE_COLUMNS = 'id, conversation_id, seq, author, kind, body, card, turn_id, created_at';
const TOOL_CALL_COLUMNS = 'id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state, refusal_code, http_status, result_summary, verification, label, started_at, finished_at';
const PENDING_COLUMNS = 'id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, state, decided_by, expires_at, decided_at, result, created_at';
const RUNTIME_COLUMNS = 'halted, halted_reason, halted_at, login_state, credential_expires_at, allowance_utilization, allowance_type, allowance_resets_at, allowance_using_overage, allowance_overage_status, allowance_observed_at';

type Row = Record<string, unknown>;

function s(row: Row, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') throw new HikuStoreError('hiku_store_bad_row');
  return v;
}
function sn(row: Row, key: string): string | null {
  const v = row[key];
  return typeof v === 'string' ? v : null;
}
function n(row: Row, key: string): number {
  const v = typeof row[key] === 'string' ? Number(row[key]) : row[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new HikuStoreError('hiku_store_bad_row');
  return v;
}
function nn(row: Row, key: string): number | null {
  const v = typeof row[key] === 'string' ? Number(row[key]) : row[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function obj(row: Row, key: string): Record<string, unknown> | null {
  const v = row[key];
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function toTurn(row: Row): HikuTurn {
  return {
    id: s(row, 'id'),
    conversationId: s(row, 'conversation_id'),
    userId: s(row, 'user_id'),
    trigger: s(row, 'trigger') as HikuTurnTrigger,
    state: s(row, 'state') as HikuTurnState,
    steps: n(row, 'steps'),
    machineId: s(row, 'machine_id'),
    leaseUntil: s(row, 'lease_until'),
    cancelRequestedAt: sn(row, 'cancel_requested_at'),
    errorCode: sn(row, 'error_code'),
    createdAt: s(row, 'created_at'),
    startedAt: sn(row, 'started_at'),
    finishedAt: sn(row, 'finished_at'),
  };
}

export function toMessage(row: Row): HikuMessage {
  return {
    id: s(row, 'id'),
    conversationId: s(row, 'conversation_id'),
    seq: n(row, 'seq'),
    author: s(row, 'author') as HikuMessageAuthor,
    kind: s(row, 'kind') as HikuMessageKind,
    body: sn(row, 'body'),
    card: obj(row, 'card'),
    turnId: sn(row, 'turn_id'),
    createdAt: s(row, 'created_at'),
  };
}

function toToolCall(row: Row): HikuToolCallRow {
  return {
    id: s(row, 'id'),
    turnId: s(row, 'turn_id'),
    conversationId: s(row, 'conversation_id'),
    userId: s(row, 'user_id'),
    step: n(row, 'step'),
    idx: n(row, 'idx'),
    tool: s(row, 'tool'),
    class: sn(row, 'class') as HikuToolClass | null,
    args: obj(row, 'args') ?? {},
    argsHash: s(row, 'args_hash'),
    state: s(row, 'state') as HikuToolCallRow['state'],
    refusalCode: sn(row, 'refusal_code'),
    httpStatus: nn(row, 'http_status'),
    resultSummary: obj(row, 'result_summary'),
    verification: obj(row, 'verification'),
    label: sn(row, 'label'),
    startedAt: s(row, 'started_at'),
    finishedAt: sn(row, 'finished_at'),
  };
}

function toPendingAction(row: Row): HikuPendingActionRow {
  return {
    id: s(row, 'id'),
    conversationId: s(row, 'conversation_id'),
    toolCallId: s(row, 'tool_call_id'),
    userId: s(row, 'user_id'),
    tool: s(row, 'tool'),
    args: obj(row, 'args') ?? {},
    argsHash: s(row, 'args_hash'),
    preview: obj(row, 'preview') ?? {},
    previewHash: s(row, 'preview_hash'),
    state: s(row, 'state') as HikuPendingState,
    decidedBy: sn(row, 'decided_by') as HikuDecidedBy | null,
    expiresAt: s(row, 'expires_at'),
    decidedAt: sn(row, 'decided_at'),
    result: obj(row, 'result'),
    createdAt: s(row, 'created_at'),
  };
}

function firstRow(data: unknown): Row | null {
  if (Array.isArray(data)) return (data[0] as Row | undefined) ?? null;
  return data && typeof data === 'object' ? (data as Row) : null;
}

/**
 * The Supabase store. `client` is the service-role client bound to schema screening_v2
 * (lib/supabase.ts); `now` is used only for timestamps this side writes (finished_at, decided_at,
 * observed_at) and for the sweeper's cut-offs — every invariant runs on the database clock.
 */
export function createSupabaseHikuStore(client: SupabaseClient, now: () => Date = () => new Date()): HikuStore {
  const iso = () => now().toISOString();

  async function rpc<T>(name: keyof typeof HIKU_RPC_ARGS, args: Record<string, unknown>, code: string): Promise<T> {
    const { data, error } = await client.rpc(name, args);
    if (error) {
      const pgCode = (error as { code?: unknown }).code;
      if (pgCode === '55000') throw new HikuStoreError('hiku_conversation_archived');
      if (pgCode === 'P0002') throw new HikuStoreError('hiku_conversation_not_found');
      throw new HikuStoreError(code);
    }
    return data as T;
  }

  const store: HikuStore = {
    async getConversation(id) {
      const { data, error } = await client
        .from('hiku_conversations')
        .select('id, owner_id, title, kind, status, last_seq')
        .eq('id', id)
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_conversation_read');
      if (!data) return null;
      const row = data as Row;
      return {
        id: s(row, 'id'),
        ownerId: s(row, 'owner_id'),
        title: s(row, 'title'),
        kind: s(row, 'kind'),
        status: s(row, 'status') as HikuConversation['status'],
        lastSeq: n(row, 'last_seq'),
      };
    },

    async appendMessage(message) {
      const data = await rpc<unknown>('hiku_append_message', {
        p_conversation_id: message.conversationId,
        p_author: message.author,
        p_kind: message.kind,
        p_body: message.body,
        p_card: message.card ?? null,
        p_turn_id: message.turnId ?? null,
        p_client_message_id: message.clientMessageId ?? null,
      }, 'hiku_store_append_message');
      const row = firstRow(data);
      if (!row) throw new HikuStoreError('hiku_store_append_message');
      return { messageId: s(row, 'message_id'), seq: n(row, 'seq'), inserted: row.inserted === true };
    },

    async listRecentMessages(conversationId, limit) {
      const { data, error } = await client
        .from('hiku_messages')
        .select(MESSAGE_COLUMNS)
        .eq('conversation_id', conversationId)
        .order('seq', { ascending: false })
        .limit(limit);
      if (error) throw new HikuStoreError('hiku_store_messages_read');
      return ((data ?? []) as Row[]).map(toMessage).reverse();
    },

    async listRecentToolCalls(conversationId, limit) {
      const { data, error } = await client
        .from('hiku_tool_calls')
        .select(TOOL_CALL_COLUMNS)
        .eq('conversation_id', conversationId)
        .order('started_at', { ascending: false })
        .limit(limit);
      if (error) throw new HikuStoreError('hiku_store_tool_calls_read');
      return ((data ?? []) as Row[]).map(toToolCall).reverse();
    },

    async enqueueTurn(input) {
      const data = await rpc<unknown>('hiku_enqueue_turn', {
        p_turn_id: input.turnId,
        p_conversation_id: input.conversationId,
        p_user_id: input.userId,
        p_trigger: input.trigger,
        p_model_requested: input.modelRequested,
        p_effort_requested: input.effortRequested,
        p_prompt_sha: input.promptSha,
        p_machine: input.machineId,
        p_lease_seconds: input.leaseSeconds,
        p_queue_max: input.queueMax,
        p_user_queued_max: input.userQueuedMax,
      }, 'hiku_store_enqueue_turn');
      if (typeof data !== 'string' || !(HIKU_ENQUEUE_STATUSES as readonly string[]).includes(data)) {
        throw new HikuStoreError('hiku_store_enqueue_unknown_status');
      }
      return data as HikuEnqueueStatus;
    },

    async claimTurnSlot(input) {
      const data = await rpc<unknown>('hiku_claim_turn_slot', {
        p_turn_id: input.turnId,
        p_machine: input.machineId,
        p_lease_seconds: input.leaseSeconds,
        p_global_max: input.globalMax,
        p_user_max: input.userMax,
      }, 'hiku_store_claim_turn_slot');
      if (typeof data !== 'string' || !(HIKU_CLAIM_STATUSES as readonly string[]).includes(data)) {
        throw new HikuStoreError('hiku_store_claim_unknown_status');
      }
      return data as HikuClaimStatus;
    },

    async renewTurnLease(input) {
      const data = await rpc<unknown>('hiku_renew_turn_lease', {
        p_turn_id: input.turnId,
        p_machine: input.machineId,
        p_lease_seconds: input.leaseSeconds,
      }, 'hiku_store_renew_turn_lease');
      return data === true;
    },

    async getTurn(turnId) {
      const { data, error } = await client.from('hiku_turns').select(TURN_COLUMNS).eq('id', turnId).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_turn_read');
      return data ? toTurn(data as Row) : null;
    },

    async lastSessionModel(conversationId, exceptTurnId) {
      const { data, error } = await client
        .from('hiku_turns')
        .select('model_reported, model_requested')
        .eq('conversation_id', conversationId)
        .in('state', ['done', 'awaiting_confirmation'])
        .neq('id', exceptTurnId)
        .order('created_at', { ascending: false })
        .limit(1);
      if (error) throw new HikuStoreError('hiku_store_turn_read');
      const row = ((data ?? []) as Row[])[0];
      if (!row) return null;
      const reported = typeof row.model_reported === 'string' ? row.model_reported : '';
      const requested = typeof row.model_requested === 'string' ? row.model_requested : '';
      return reported !== '' ? reported : requested !== '' ? requested : null;
    },

    async queuePosition(turnId) {
      const turn = await store.getTurn(turnId);
      if (!turn || turn.state !== 'queued') return null;
      const { count, error } = await client
        .from('hiku_turns')
        .select('id', { count: 'exact', head: true })
        .eq('state', 'queued')
        .gt('lease_until', iso())
        .lt('created_at', turn.createdAt);
      if (error) throw new HikuStoreError('hiku_store_queue_position');
      return (count ?? 0) + 1;
    },

    async updateTurnTotals(turnId, machineId, totals) {
      const { error } = await client
        .from('hiku_turns')
        .update({
          steps: totals.steps,
          cost_estimate_usd: Math.round(totals.costEstimateUsd * 10_000) / 10_000,
          input_tokens: totals.inputTokens,
          output_tokens: totals.outputTokens,
          cache_read_tokens: totals.cacheReadTokens,
          cache_write_tokens: totals.cacheWriteTokens,
          safety_stops: totals.safetyStops,
          model_reported: shortText(totals.modelReported, 100),
        })
        .eq('id', turnId)
        .eq('machine_id', machineId)
        .eq('state', 'running');
      if (error) throw new HikuStoreError('hiku_store_turn_totals');
    },

    async finishTurn(input) {
      const { data, error } = await client
        .from('hiku_turns')
        .update({ state: input.state, error_code: storableErrorCode(input.errorCode), finished_at: iso() })
        .eq('id', input.turnId)
        .eq('machine_id', input.machineId)
        .in('state', ['queued', 'running'])
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_turn_finish');
      return Array.isArray(data) && data.length > 0;
    },

    async requestTurnCancel(turnId) {
      const { data, error } = await client
        .from('hiku_turns')
        .update({ cancel_requested_at: iso() })
        .eq('id', turnId)
        .in('state', ['queued', 'running'])
        .is('cancel_requested_at', null)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_turn_cancel');
      return Array.isArray(data) && data.length > 0;
    },

    async insertStep(row) {
      // A plain insert: a duplicate (turn, step) is an explicit error, never a silently dropped
      // cost (review F2).
      const { error } = await client.from('hiku_turn_steps').insert(
        {
          turn_id: row.turnId,
          step: row.step,
          user_id: row.userId,
          kind: row.kind,
          is_error: row.isError,
          error_code: storableErrorCode(row.errorCode),
          model_reported: shortText(row.modelReported, 100),
          cost_estimate_usd: Math.max(0, Math.round((Number.isFinite(row.costEstimateUsd) ? row.costEstimateUsd : 0) * 10_000) / 10_000),
          input_tokens: row.inputTokens,
          output_tokens: row.outputTokens,
          cache_read_tokens: row.cacheReadTokens,
          cache_write_tokens: row.cacheWriteTokens,
          duration_ms: row.durationMs,
          safety_stops: row.safetyStops,
          allowance_utilization: storableUtilization(row.allowanceUtilization),
          allowance_type: shortText(row.allowanceType, 64),
          allowance_resets_at: isoOrNull(row.allowanceResetsAt),
          using_overage: row.usingOverage,
          overage_status: shortText(row.overageStatus, 64),
        },
      );
      if (error) {
        throw new HikuStoreError((error as { code?: unknown }).code === '23505' ? 'hiku_store_step_duplicate' : 'hiku_store_step_insert');
      }
    },

    async insertToolCall(row) {
      const { data, error } = await client
        .from('hiku_tool_calls')
        .insert({
          id: row.id,
          turn_id: row.turnId,
          conversation_id: row.conversationId,
          user_id: row.userId,
          step: row.step,
          idx: row.idx,
          tool: row.tool,
          class: row.class,
          args: row.args,
          args_hash: row.argsHash,
          state: row.state,
          refusal_code: row.refusalCode,
          label: row.label,
        })
        .select(TOOL_CALL_COLUMNS)
        .single();
      if (!error && data) return { inserted: true, row: toToolCall(data as Row) };
      if ((error as { code?: unknown } | null)?.code !== '23505') throw new HikuStoreError('hiku_store_tool_call_insert');
      const existing = await client
        .from('hiku_tool_calls')
        .select(TOOL_CALL_COLUMNS)
        .eq('turn_id', row.turnId)
        .eq('step', row.step)
        .eq('idx', row.idx)
        .maybeSingle();
      if (existing.error || !existing.data) throw new HikuStoreError('hiku_store_tool_call_insert');
      return { inserted: false, row: toToolCall(existing.data as Row) };
    },

    async finishToolCall(finish) {
      // Only a call still `executing` is finished: a call the sweeper already made unknown_outcome is
      // never overwritten (review MUST 1).
      const { data, error } = await client
        .from('hiku_tool_calls')
        .update({
          state: finish.state,
          refusal_code: finish.state === 'refused' ? storableErrorCode(finish.refusalCode ?? 'refused') : null,
          http_status: finish.httpStatus ?? null,
          result_summary: finish.resultSummary ?? null,
          ...(finish.verification !== undefined ? { verification: finish.verification } : {}),
          finished_at: iso(),
        })
        .eq('id', finish.id)
        .eq('state', 'executing')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_tool_call_finish');
      return Array.isArray(data) && data.length > 0;
    },

    async expireStalePendingActions(conversationId) {
      const at = iso();
      const { data, error } = await client
        .from('hiku_pending_actions')
        .update({ state: 'expired', decided_by: 'expiry', decided_at: at })
        .eq('conversation_id', conversationId)
        .eq('state', 'pending')
        .lte('expires_at', at)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_pending_expire');
      return Array.isArray(data) ? data.length : 0;
    },

    async insertPendingAction(action) {
      const { data, error } = await client
        .from('hiku_pending_actions')
        .insert({
          conversation_id: action.conversationId,
          tool_call_id: action.toolCallId,
          user_id: action.userId,
          tool: action.tool,
          args: action.args,
          args_hash: action.argsHash,
          preview: action.preview,
          preview_hash: action.previewHash,
          expires_at: action.expiresAt,
        })
        .select('id')
        .single();
      if (error) {
        if ((error as { code?: unknown }).code === '23505') return { ok: false, reason: 'pending_exists' };
        throw new HikuStoreError('hiku_store_pending_insert');
      }
      return { ok: true, id: s(data as Row, 'id') };
    },

    async decidePendingAction(input) {
      const data = await rpc<unknown>('hiku_decide_pending_action', {
        p_action_id: input.actionId,
        p_user_id: input.userId,
        p_decision: input.decision,
        p_decided_by: input.decidedBy,
        p_preview_hash: input.decision === 'confirm' ? input.previewHash : null,
      }, 'hiku_store_decide_pending_action');
      if (typeof data !== 'string' || !(HIKU_DECIDE_STATUSES as readonly string[]).includes(data)) {
        throw new HikuStoreError('hiku_store_decide_unknown_status');
      }
      return data as HikuDecideStatus;
    },

    async getPendingAction(id) {
      const { data, error } = await client.from('hiku_pending_actions').select(PENDING_COLUMNS).eq('id', id).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      if (!data) return null;
      const action = toPendingAction(data as Row);
      const call = await client.from('hiku_tool_calls').select(TOOL_CALL_COLUMNS).eq('id', action.toolCallId).maybeSingle();
      if (call.error) throw new HikuStoreError('hiku_store_pending_read');
      return { action, toolCall: call.data ? toToolCall(call.data as Row) : null };
    },

    async pendingActionsByIds(ids, scope) {
      const out: HikuPendingActionRow[] = [];
      // Batched (lib/id-batches.ts, scale guard); scoped to the chat and its owner in SQL.
      for (const chunk of chunkIds([...new Set(ids)])) {
        const { data, error } = await client
          .from('hiku_pending_actions')
          .select(PENDING_COLUMNS)
          .eq('conversation_id', scope.conversationId)
          .eq('user_id', scope.userId)
          .in('id', chunk);
        if (error) throw new HikuStoreError('hiku_store_pending_read');
        out.push(...((data ?? []) as Row[]).map(toPendingAction));
      }
      return out;
    },

    async listConversationActions(conversationId, userId, limit) {
      const { data, error } = await client
        .from('hiku_pending_actions')
        .select(PENDING_COLUMNS)
        .eq('conversation_id', conversationId)
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(100, Math.floor(limit))));
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      return ((data ?? []) as Row[]).map(toPendingAction);
    },

    async countUnresolvedActions(userId) {
      const { count, error } = await client
        .from('hiku_pending_actions')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('state', 'confirmed')
        .is('result', null);
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      return count ?? 0;
    },

    async claimPendingToolCall(id) {
      const { data, error } = await client
        .from('hiku_tool_calls')
        .update({ state: 'executing', started_at: iso(), finished_at: null })
        .eq('id', id)
        .eq('state', 'pending_confirmation')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_tool_call_claim');
      return Array.isArray(data) && data.length > 0;
    },

    async getOpenPendingAction(conversationId) {
      const { data, error } = await client
        .from('hiku_pending_actions')
        .select(PENDING_COLUMNS)
        .eq('conversation_id', conversationId)
        .eq('state', 'pending')
        .maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      return data ? toPendingAction(data as Row) : null;
    },

    async finishPendingAction(input) {
      // Only from confirmed (the 0196 guard's confirmed -> executed | failed | superseded); the
      // decision columns are never written here.
      const { data, error } = await client
        .from('hiku_pending_actions')
        .update({ state: input.state, result: input.result })
        .eq('id', input.id)
        .eq('state', 'confirmed')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_pending_finish');
      return Array.isArray(data) && data.length > 0;
    },

    async listConfirmedWithoutResult(conversationId, userId) {
      const { data, error } = await client
        .from('hiku_pending_actions')
        .select(PENDING_COLUMNS)
        .eq('conversation_id', conversationId)
        .eq('user_id', userId)
        .eq('state', 'confirmed')
        .is('result', null)
        .order('decided_at', { ascending: true })
        .limit(20);
      if (error) throw new HikuStoreError('hiku_store_pending_read');
      return ((data ?? []) as Row[]).map(toPendingAction);
    },

    async finishPendingToolCall(input) {
      const { data, error } = await client
        .from('hiku_tool_calls')
        .update({
          state: input.state,
          refusal_code: input.state === 'refused' ? storableErrorCode(input.refusalCode ?? 'refused') : null,
          http_status: input.httpStatus ?? null,
          result_summary: input.resultSummary ?? null,
          verification: input.verification ?? null,
          finished_at: iso(),
        })
        .eq('id', input.id)
        .eq('state', 'pending_confirmation')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_tool_call_finish');
      return Array.isArray(data) && data.length > 0;
    },

    async setToolCallVerification(id, verification) {
      const { data, error } = await client
        .from('hiku_tool_calls')
        .update({ verification })
        .eq('id', id)
        .eq('state', 'ok')
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_tool_call_verification');
      return Array.isArray(data) && data.length > 0;
    },

    async listGroundingSources(conversationId, sinceIso, userTextLimit) {
      const calls = await client
        .from('hiku_tool_calls')
        .select('result_summary')
        .eq('conversation_id', conversationId)
        .eq('state', 'ok')
        .gte('started_at', sinceIso)
        .order('started_at', { ascending: false })
        .limit(200);
      if (calls.error) throw new HikuStoreError('hiku_store_grounding_read');
      const reports = await client
        .from('hiku_reports')
        .select('data')
        .eq('conversation_id', conversationId)
        .gte('generated_at', sinceIso)
        .order('generated_at', { ascending: false })
        .limit(20);
      if (reports.error) throw new HikuStoreError('hiku_store_grounding_read');
      const users = await client
        .from('hiku_messages')
        .select('body')
        .eq('conversation_id', conversationId)
        .eq('author', 'user')
        .order('seq', { ascending: false })
        .limit(Math.max(1, Math.min(1000, Math.floor(userTextLimit))));
      if (users.error) throw new HikuStoreError('hiku_store_grounding_read');
      const replies = await client
        .from('hiku_messages')
        .select('body, turn_id')
        .eq('conversation_id', conversationId)
        .eq('author', 'hiku')
        .eq('kind', 'text')
        .gte('created_at', sinceIso)
        .order('seq', { ascending: false })
        .limit(HIKU_GROUNDING_REPLIES_MAX);
      if (replies.error) throw new HikuStoreError('hiku_store_grounding_read');
      const cut = await client
        .from('hiku_turns')
        .select('id')
        .eq('conversation_id', conversationId)
        .eq('error_code', 'grounding_removed')
        .gte('created_at', sinceIso)
        .limit(1000);
      if (cut.error) throw new HikuStoreError('hiku_store_grounding_read');
      const cutTurns = new Set(((cut.data ?? []) as Row[]).map((r) => sn(r, 'id')).filter((v): v is string => v !== null));
      return {
        summaries: ((calls.data ?? []) as Row[]).map((r) => obj(r, 'result_summary')).filter((v): v is Record<string, unknown> => v !== null),
        reports: ((reports.data ?? []) as Row[]).map((r) => obj(r, 'data')).filter((v): v is Record<string, unknown> => v !== null),
        userTexts: ((users.data ?? []) as Row[]).map((r) => sn(r, 'body')).filter((v): v is string => v !== null),
        hikuTexts: groundedReplies(((replies.data ?? []) as Row[]).map((r) => ({ body: sn(r, 'body'), turnId: sn(r, 'turn_id') })), cutTurns),
      };
    },

    async countUserTurnErrorsSince(userId, errorCode, sinceIso) {
      const { count, error } = await client
        .from('hiku_turns')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('error_code', errorCode)
        .gte('created_at', sinceIso);
      if (error) throw new HikuStoreError('hiku_store_turn_errors');
      return count ?? 0;
    },

    async clearHalt() {
      const before = await store.getRuntimeState();
      const { data, error } = await client
        .from('hiku_runtime_state')
        .update({ halted: false, halted_reason: null, halted_at: null, halted_by: null, updated_at: iso() })
        .eq('singleton', true)
        .eq('halted', true)
        .select('singleton');
      if (error) throw new HikuStoreError('hiku_store_clear_halt');
      const cleared = Array.isArray(data) && data.length > 0;
      return { cleared, previousReason: cleared ? before.haltedReason : null };
    },

    async getRuntimeState() {
      const { data, error } = await client.from('hiku_runtime_state').select(RUNTIME_COLUMNS).eq('singleton', true).maybeSingle();
      if (error) throw new HikuStoreError('hiku_store_runtime_read');
      if (!data) return { ...DEFAULT_RUNTIME_STATE };
      const row = data as Row;
      return {
        halted: row.halted === true,
        haltedReason: sn(row, 'halted_reason'),
        haltedAt: sn(row, 'halted_at'),
        loginState: (sn(row, 'login_state') ?? 'unknown') as HikuLoginState,
        credentialExpiresAt: sn(row, 'credential_expires_at'),
        allowanceUtilization: nn(row, 'allowance_utilization'),
        allowanceType: sn(row, 'allowance_type'),
        allowanceResetsAt: sn(row, 'allowance_resets_at'),
        allowanceUsingOverage: typeof row.allowance_using_overage === 'boolean' ? row.allowance_using_overage : null,
        allowanceOverageStatus: sn(row, 'allowance_overage_status'),
        allowanceObservedAt: sn(row, 'allowance_observed_at'),
      };
    },

    async setLoginState(state) {
      const { error } = await client.from('hiku_runtime_state').update({ login_state: state, updated_at: iso() }).eq('singleton', true);
      if (error) throw new HikuStoreError('hiku_store_login_state');
    },

    async setHalt(reason) {
      const at = iso();
      const { data, error } = await client
        .from('hiku_runtime_state')
        .update({ halted: true, halted_reason: reason.slice(0, 500) || 'halted', halted_at: at, halted_by: null, updated_at: at })
        .eq('singleton', true)
        .eq('halted', false)
        .select('singleton');
      if (error) throw new HikuStoreError('hiku_store_halt');
      return Array.isArray(data) && data.length > 0;
    },

    async recordObservation(o) {
      const update: Row = {
        allowance_utilization: storableUtilization(o.utilization),
        allowance_type: shortText(o.type, 64),
        allowance_resets_at: isoOrNull(o.resetsAt),
        allowance_using_overage: o.usingOverage,
        allowance_overage_status: shortText(o.overageStatus, 64),
        allowance_observed_at: isoOrNull(o.observedAt),
        brain_last_ok_at: isoOrNull(o.observedAt),
        updated_at: iso(),
      };
      const expires = isoOrNull(o.credentialExpiresAt);
      if (expires) update.credential_expires_at = expires;
      const { error } = await client.from('hiku_runtime_state').update(update).eq('singleton', true);
      if (error) throw new HikuStoreError('hiku_store_observation');
    },

    async budgetUsage(userId, atIso) {
      const data = await rpc<unknown>('hiku_budget_usage', { p_user_id: userId, p_at: atIso }, 'hiku_store_budget_usage');
      const row = firstRow(data);
      if (!row) throw new HikuStoreError('hiku_store_budget_usage');
      return {
        dayStart: s(row, 'day_start'),
        dayEnd: s(row, 'day_end'),
        userSteps: n(row, 'user_steps'),
        userCostUsd: n(row, 'user_cost_usd'),
        globalSteps: n(row, 'global_steps'),
        globalCostUsd: n(row, 'global_cost_usd'),
      };
    },

    async countStepErrorsSince(errorCode, sinceIso) {
      const { count, error } = await client
        .from('hiku_turn_steps')
        .select('turn_id', { count: 'exact', head: true })
        .eq('error_code', errorCode)
        .gte('created_at', sinceIso);
      if (error) throw new HikuStoreError('hiku_store_step_errors');
      return count ?? 0;
    },

    async interruptLapsedTurns() {
      const at = iso();
      const { data, error } = await client
        .from('hiku_turns')
        .update({ state: 'interrupted', error_code: 'lease_expired', finished_at: at })
        .in('state', ['queued', 'running'])
        .lt('lease_until', at)
        .select('id, conversation_id');
      if (error) throw new HikuStoreError('hiku_store_sweep_turns');
      return ((data ?? []) as Row[]).map((row) => ({ turnId: s(row, 'id'), conversationId: s(row, 'conversation_id') }));
    },

    async markExecutingToolCallsUnknown(turnIds, startedBeforeIso) {
      let total = 0;
      // One sweep can close many turns: the list goes in batches (lib/id-batches.ts, scale guard).
      for (const chunk of chunkIds(turnIds)) {
        const { data, error } = await client
          .from('hiku_tool_calls')
          .update({ state: 'unknown_outcome', finished_at: iso() })
          .eq('state', 'executing')
          .in('turn_id', chunk)
          .select('id');
        if (error) throw new HikuStoreError('hiku_store_sweep_tool_calls');
        total += Array.isArray(data) ? data.length : 0;
      }
      const { data, error } = await client
        .from('hiku_tool_calls')
        .update({ state: 'unknown_outcome', finished_at: iso() })
        .eq('state', 'executing')
        .lt('started_at', startedBeforeIso)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_sweep_tool_calls');
      return total + (Array.isArray(data) ? data.length : 0);
    },

    async expireOverduePendingActions() {
      const at = iso();
      const { data, error } = await client
        .from('hiku_pending_actions')
        .update({ state: 'expired', decided_by: 'expiry', decided_at: at })
        .eq('state', 'pending')
        .lte('expires_at', at)
        .select('id');
      if (error) throw new HikuStoreError('hiku_store_sweep_pending');
      return Array.isArray(data) ? data.length : 0;
    },
  };
  return store;
}
