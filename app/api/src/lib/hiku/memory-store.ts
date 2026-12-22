/**
 * Ask Hiku: an in-memory `HikuStore` with the same semantics as migration 0196 and the Supabase store,
 * for the engine tests, fixtures and the offline evaluation harness. Never used in production.
 *
 * Mirrored from 0196: seq allocation and idempotent client ids (`hiku_append_message`, archived chats
 * refused); the enqueue limits (`hiku_enqueue_turn`); the claim rules, FIFO and live-lease counting
 * (`hiku_claim_turn_slot`); lease renewal only while live (`hiku_renew_turn_lease`); one step row per
 * (turn, step); one tool call per (turn, step, idx); a pending action inserted pending only, at most
 * one pending card per chat, expiry after creation and within a day (the GUARD and its CHECKs); IST
 * budget days (`hiku_budget_usage`). S4: `hiku_decide_pending_action` step by step (owner only,
 * already decided, expiry by the clock AFTER the row is found, hash check, single use) and the GUARD
 * trigger for every later move (forward-only transitions pending -> confirmed | declined | expired and
 * confirmed -> executed | failed | superseded; frozen decision; a positive decision before expiry);
 * the verification CHECK (status in the four, 16,384 octets) and the result CHECK (65,536 octets).
 *
 * Test seams: `clock` (ms), `renewFails` (the next renewals answer false), `failOn` (an operation
 * throws), and direct read access to every table.
 */

import { randomUUID } from 'node:crypto';
import type { HikuNewToolCall, HikuToolCallFinish, HikuToolCallRow } from './tools/registry.js';
import { hasBadText, isBadString, pgJsonbOctets } from './pg-limits.js';

/** The 0196 CHECK limits (the engine caps well below them; this store refuses what Postgres would). */
const PG_CHECK_OCTETS = 65_536;
const ARGS_CHECK_OCTETS = 262_144;
import {
  DEFAULT_RUNTIME_STATE,
  HikuStoreError,
  storableErrorCode,
  storableUtilization,
  type HikuBudgetUsage,
  type HikuDecideInput,
  type HikuDecideStatus,
  type HikuFinishPendingInput,
  type HikuFinishPendingToolCallInput,
  type HikuGroundingSources,
  groundedReplies,
  HIKU_GROUNDING_REPLIES_MAX,
  type HikuPendingActionRow,
  type HikuPendingState,
  type HikuClaimStatus,
  type HikuConversation,
  type HikuEnqueueStatus,
  type HikuLoginState,
  type HikuMessage,
  type HikuNewPendingAction,
  type HikuRuntimeState,
  type HikuStepRow,
  type HikuStore,
  type HikuSweptTurn,
  type HikuTurn,
  type HikuTurnTotals,
} from './store.js';

interface MemTurn extends HikuTurn {
  order: number;
  modelRequested: string;
  effortRequested: string;
  promptSha: string;
  totals: HikuTurnTotals | null;
}

export type MemPendingAction = HikuPendingActionRow;

/** The GUARD's allowed state changes (0196). */
const PENDING_TRANSITIONS: Readonly<Record<HikuPendingState, readonly HikuPendingState[]>> = Object.freeze({
  pending: ['confirmed', 'declined', 'expired'],
  confirmed: ['executed', 'failed', 'superseded'],
  declined: [],
  expired: [],
  executed: [],
  failed: [],
  superseded: [],
});
const VERIFICATION_STATUSES = new Set(['verified', 'mismatch', 'check_unavailable', 'pending']);
const TOOL_CALL_STATES = new Set(['refused', 'executing', 'ok', 'failed', 'pending_confirmation', 'unknown_outcome']);

export interface MemReport {
  id: string;
  conversationId: string | null;
  ownerId: string;
  data: Record<string, unknown>;
  generatedAt: string;
}

export interface MemStepRow extends HikuStepRow {
  createdAt: string;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class MemoryHikuStore implements HikuStore {
  clock: () => number;
  readonly conversations = new Map<string, HikuConversation & { lastMessageAt: string }>();
  readonly messages = new Map<string, Array<HikuMessage & { clientMessageId: string | null }>>();
  readonly turns = new Map<string, MemTurn>();
  readonly steps: MemStepRow[] = [];
  readonly toolCalls: HikuToolCallRow[] = [];
  readonly pendingActions: MemPendingAction[] = [];
  readonly reports: MemReport[] = [];
  runtime: HikuRuntimeState = { ...DEFAULT_RUNTIME_STATE };
  /** While > 0, each renewal answers false and decrements (or set to Infinity). */
  renewFails = 0;
  /** Operation names that throw a HikuStoreError (to test failure paths). */
  readonly failOn = new Set<string>();
  private order = 0;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  private maybeFail(op: string): void {
    if (this.failOn.has(op)) throw new HikuStoreError(`hiku_store_${op}`);
  }

  // ── fixtures ──

  addConversation(input: { id?: string; ownerId: string; title?: string; kind?: string; status?: 'active' | 'archived' }): HikuConversation {
    const conversation = {
      id: input.id ?? randomUUID(),
      ownerId: input.ownerId,
      title: input.title ?? 'New chat',
      kind: input.kind ?? 'other',
      status: input.status ?? 'active',
      lastSeq: 0,
      lastMessageAt: this.nowIso(),
    };
    this.conversations.set(conversation.id, conversation);
    this.messages.set(conversation.id, []);
    return { ...conversation };
  }

  messagesOf(conversationId: string): HikuMessage[] {
    return [...(this.messages.get(conversationId) ?? [])];
  }

  // ── conversations and messages ──

  async getConversation(id: string): Promise<HikuConversation | null> {
    this.maybeFail('conversation_read');
    const c = this.conversations.get(id);
    return c ? { id: c.id, ownerId: c.ownerId, title: c.title, kind: c.kind, status: c.status, lastSeq: c.lastSeq } : null;
  }

  async appendMessage(message: Parameters<HikuStore['appendMessage']>[0]) {
    this.maybeFail('append_message');
    const c = this.conversations.get(message.conversationId);
    if (!c) throw new HikuStoreError('hiku_conversation_not_found');
    if (c.status !== 'active') throw new HikuStoreError('hiku_conversation_archived');
    const list = this.messages.get(c.id) ?? [];
    if (message.clientMessageId) {
      const existing = list.find((m) => m.clientMessageId === message.clientMessageId);
      if (existing) return { messageId: existing.id, seq: existing.seq, inserted: false };
    }
    const body = message.body;
    if (body !== null && (body.length > 20_000 || !/\S/.test(body) || isBadString(body))) throw new HikuStoreError('hiku_store_append_message');
    if (message.kind === 'card' && !message.card) throw new HikuStoreError('hiku_store_append_message');
    if (body === null && !message.card) throw new HikuStoreError('hiku_store_append_message');
    if (message.clientMessageId && message.author !== 'user') throw new HikuStoreError('hiku_store_append_message');
    if (message.card && (hasBadText(message.card) || pgJsonbOctets(message.card) > PG_CHECK_OCTETS)) {
      throw new HikuStoreError('hiku_store_append_message');
    }
    c.lastSeq += 1;
    c.lastMessageAt = this.nowIso();
    const row = {
      id: randomUUID(),
      conversationId: c.id,
      seq: c.lastSeq,
      author: message.author,
      kind: message.kind,
      body,
      card: message.card ? JSON.parse(JSON.stringify(message.card)) : null,
      turnId: message.turnId ?? null,
      createdAt: this.nowIso(),
      clientMessageId: message.clientMessageId ?? null,
    };
    list.push(row);
    this.messages.set(c.id, list);
    return { messageId: row.id, seq: row.seq, inserted: true };
  }

  async listRecentMessages(conversationId: string, limit: number): Promise<HikuMessage[]> {
    this.maybeFail('messages_read');
    const list = this.messages.get(conversationId) ?? [];
    return list.slice(Math.max(0, list.length - limit)).map(({ clientMessageId: _c, ...m }) => ({ ...m }));
  }

  async listRecentToolCalls(conversationId: string, limit: number): Promise<HikuToolCallRow[]> {
    const rows = this.toolCalls.filter((t) => t.conversationId === conversationId);
    return rows.slice(Math.max(0, rows.length - limit)).map((r) => ({ ...r }));
  }

  // ── turns ──

  private live(turn: MemTurn, nowMs: number): boolean {
    return Date.parse(turn.leaseUntil) > nowMs;
  }

  private before(a: MemTurn, b: MemTurn): boolean {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    return ta < tb || (ta === tb && a.order < b.order);
  }

  async enqueueTurn(input: Parameters<HikuStore['enqueueTurn']>[0]): Promise<HikuEnqueueStatus> {
    this.maybeFail('enqueue_turn');
    if (input.leaseSeconds < 10 || input.leaseSeconds > 600 || input.queueMax < 1 || input.queueMax > 100
      || input.userQueuedMax < 1 || input.userQueuedMax > 10) {
      throw new HikuStoreError('hiku_store_enqueue_turn');
    }
    const nowMs = this.clock();
    if (this.turns.has(input.turnId)) return 'exists';
    const all = [...this.turns.values()];
    if (all.some((t) => t.conversationId === input.conversationId && (t.state === 'queued' || t.state === 'running'))) {
      return 'busy_conversation';
    }
    if (all.filter((t) => t.userId === input.userId && t.state === 'queued' && this.live(t, nowMs)).length >= input.userQueuedMax) {
      return 'busy_user';
    }
    if (all.filter((t) => t.state === 'queued' && this.live(t, nowMs)).length >= input.queueMax) return 'queue_full';
    this.order += 1;
    this.turns.set(input.turnId, {
      id: input.turnId,
      conversationId: input.conversationId,
      userId: input.userId,
      trigger: input.trigger,
      state: 'queued',
      steps: 0,
      machineId: input.machineId,
      leaseUntil: new Date(nowMs + input.leaseSeconds * 1000).toISOString(),
      cancelRequestedAt: null,
      errorCode: null,
      createdAt: new Date(nowMs).toISOString(),
      startedAt: null,
      finishedAt: null,
      order: this.order,
      modelRequested: input.modelRequested,
      effortRequested: input.effortRequested,
      promptSha: input.promptSha,
      totals: null,
    });
    return 'queued';
  }

  async claimTurnSlot(input: Parameters<HikuStore['claimTurnSlot']>[0]): Promise<HikuClaimStatus> {
    this.maybeFail('claim_turn_slot');
    const nowMs = this.clock();
    const turn = this.turns.get(input.turnId);
    if (!turn) return 'not_found';
    if (turn.machineId !== input.machineId) return 'not_owner';
    if (turn.state === 'running' && this.live(turn, nowMs)) {
      turn.leaseUntil = new Date(Math.max(Date.parse(turn.leaseUntil), nowMs + input.leaseSeconds * 1000)).toISOString();
      return 'claimed';
    }
    if (turn.state !== 'queued' || !this.live(turn, nowMs)) return 'not_queued';
    const all = [...this.turns.values()];
    if (all.some((t) => t.conversationId === turn.conversationId && t.state === 'running' && t.id !== turn.id)) return 'busy_conversation';
    const running = all.filter((t) => t.state === 'running' && this.live(t, nowMs));
    if (running.length >= input.globalMax) return 'busy_global';
    const runningFor = (userId: string) => running.filter((t) => t.userId === userId).length;
    if (runningFor(turn.userId) >= input.userMax) return 'busy_user';
    const ahead = all.some((q) => q.state === 'queued' && this.live(q, nowMs) && q.id !== turn.id
      && this.before(q, turn) && runningFor(q.userId) < input.userMax);
    if (ahead) return 'behind_queue';
    turn.state = 'running';
    turn.startedAt = turn.startedAt ?? new Date(nowMs).toISOString();
    turn.leaseUntil = new Date(nowMs + input.leaseSeconds * 1000).toISOString();
    return 'claimed';
  }

  async renewTurnLease(input: { turnId: string; machineId: string; leaseSeconds: number }): Promise<boolean> {
    this.maybeFail('renew_turn_lease');
    if (this.renewFails > 0) {
      this.renewFails -= 1;
      return false;
    }
    const nowMs = this.clock();
    const turn = this.turns.get(input.turnId);
    if (!turn || turn.machineId !== input.machineId) return false;
    if ((turn.state !== 'queued' && turn.state !== 'running') || !this.live(turn, nowMs)) return false;
    turn.leaseUntil = new Date(Math.max(Date.parse(turn.leaseUntil), nowMs + input.leaseSeconds * 1000)).toISOString();
    return true;
  }

  async getTurn(turnId: string): Promise<HikuTurn | null> {
    this.maybeFail('turn_read');
    const t = this.turns.get(turnId);
    if (!t) return null;
    const { order: _o, modelRequested: _m, effortRequested: _e, promptSha: _p, totals: _t, ...turn } = t;
    return { ...turn };
  }

  async lastSessionModel(conversationId: string, exceptTurnId: string): Promise<string | null> {
    this.maybeFail('last_session_model');
    let latest: MemTurn | null = null;
    for (const t of this.turns.values()) {
      if (t.conversationId !== conversationId || t.id === exceptTurnId || (t.state !== 'done' && t.state !== 'awaiting_confirmation')) continue;
      if (!latest || t.order > latest.order) latest = t;
    }
    if (!latest) return null;
    return latest.totals?.modelReported || latest.modelRequested || null;
  }

  turnRecord(turnId: string): MemTurn | undefined {
    return this.turns.get(turnId);
  }

  async queuePosition(turnId: string): Promise<number | null> {
    const nowMs = this.clock();
    const turn = this.turns.get(turnId);
    if (!turn || turn.state !== 'queued') return null;
    return [...this.turns.values()].filter((q) => q.state === 'queued' && this.live(q, nowMs) && this.before(q, turn)).length + 1;
  }

  async updateTurnTotals(turnId: string, machineId: string, totals: HikuTurnTotals): Promise<void> {
    this.maybeFail('turn_totals');
    const turn = this.turns.get(turnId);
    if (!turn || turn.machineId !== machineId || turn.state !== 'running') return;
    turn.steps = totals.steps;
    turn.totals = { ...totals };
  }

  async finishTurn(input: Parameters<HikuStore['finishTurn']>[0]): Promise<boolean> {
    this.maybeFail('turn_finish');
    const turn = this.turns.get(input.turnId);
    if (!turn || turn.machineId !== input.machineId || (turn.state !== 'queued' && turn.state !== 'running')) return false;
    turn.state = input.state;
    turn.errorCode = storableErrorCode(input.errorCode);
    turn.finishedAt = this.nowIso();
    return true;
  }

  async requestTurnCancel(turnId: string): Promise<boolean> {
    const turn = this.turns.get(turnId);
    if (!turn || (turn.state !== 'queued' && turn.state !== 'running') || turn.cancelRequestedAt) return false;
    turn.cancelRequestedAt = this.nowIso();
    return true;
  }

  // ── steps and tool calls ──

  async insertStep(row: HikuStepRow): Promise<void> {
    this.maybeFail('step_insert');
    if (row.step < 1 || row.step > 50) throw new HikuStoreError('hiku_store_step_insert');
    // Like the plain insert of the Supabase store: a duplicate is an explicit error (review F2).
    if (this.steps.some((s) => s.turnId === row.turnId && s.step === row.step)) throw new HikuStoreError('hiku_store_step_duplicate');
    this.steps.push({
      ...row,
      errorCode: storableErrorCode(row.errorCode),
      allowanceUtilization: storableUtilization(row.allowanceUtilization),
      costEstimateUsd: Math.max(0, Number.isFinite(row.costEstimateUsd) ? row.costEstimateUsd : 0),
      createdAt: this.nowIso(),
    });
  }

  async insertToolCall(row: HikuNewToolCall): Promise<{ inserted: boolean; row: HikuToolCallRow }> {
    this.maybeFail('tool_call_insert');
    const existing = this.toolCalls.find((t) => t.turnId === row.turnId && t.step === row.step && t.idx === row.idx);
    if (existing) return { inserted: false, row: { ...existing } };
    if (row.step < 1 || row.step > 50 || row.idx < 0 || row.idx > 50) throw new HikuStoreError('hiku_store_tool_call_insert');
    if (!/^[0-9a-f]{64}$/.test(row.argsHash)) throw new HikuStoreError('hiku_store_tool_call_insert');
    if ((row.state === 'refused') !== (row.refusalCode !== null)) throw new HikuStoreError('hiku_store_tool_call_insert');
    if (row.class === null && row.state !== 'refused') throw new HikuStoreError('hiku_store_tool_call_insert');
    if (row.label !== null && (row.label.length < 1 || row.label.length > 200 || isBadString(row.label))) throw new HikuStoreError('hiku_store_tool_call_insert');
    if (row.tool.length < 1 || row.tool.length > 100 || isBadString(row.tool)) throw new HikuStoreError('hiku_store_tool_call_insert');
    if (hasBadText(row.args) || pgJsonbOctets(row.args) > ARGS_CHECK_OCTETS) throw new HikuStoreError('hiku_store_tool_call_insert');
    const stored: HikuToolCallRow = {
      ...row,
      args: JSON.parse(JSON.stringify(row.args)),
      httpStatus: null,
      resultSummary: null,
      verification: null,
      startedAt: this.nowIso(),
      finishedAt: row.state === 'refused' ? this.nowIso() : null,
    };
    this.toolCalls.push(stored);
    return { inserted: true, row: { ...stored } };
  }

  async finishToolCall(finish: HikuToolCallFinish): Promise<boolean> {
    this.maybeFail('tool_call_finish');
    const row = this.toolCalls.find((t) => t.id === finish.id);
    if (!row) throw new HikuStoreError('hiku_store_tool_call_finish');
    if (finish.resultSummary && (hasBadText(finish.resultSummary) || pgJsonbOctets(finish.resultSummary) > PG_CHECK_OCTETS)) {
      throw new HikuStoreError('hiku_store_tool_call_finish');
    }
    // Only a call still executing is finished (review MUST 1).
    if (row.state !== 'executing') return false;
    row.state = finish.state;
    row.refusalCode = finish.state === 'refused' ? storableErrorCode(finish.refusalCode ?? 'refused') : null;
    row.httpStatus = finish.httpStatus ?? null;
    row.resultSummary = finish.resultSummary ? JSON.parse(JSON.stringify(finish.resultSummary)) : null;
    if (finish.verification !== undefined) {
      this.checkVerification(finish.verification);
      row.verification = finish.verification ? JSON.parse(JSON.stringify(finish.verification)) : null;
    }
    row.finishedAt = this.nowIso();
    return true;
  }

  // ── pending actions ──

  async expireStalePendingActions(conversationId: string): Promise<number> {
    this.maybeFail('pending_expire');
    return this.expireWhere((p) => p.conversationId === conversationId);
  }

  private expireWhere(match: (p: MemPendingAction) => boolean): number {
    const nowMs = this.clock();
    let count = 0;
    for (const p of this.pendingActions) {
      if (p.state === 'pending' && match(p) && Date.parse(p.expiresAt) <= nowMs) {
        this.movePending(p, 'expired', { by: 'expiry', at: this.nowIso() });
        count += 1;
      }
    }
    return count;
  }

  async insertPendingAction(action: HikuNewPendingAction): Promise<{ ok: true; id: string } | { ok: false; reason: 'pending_exists' }> {
    this.maybeFail('pending_insert');
    const nowMs = this.clock();
    const expires = Date.parse(action.expiresAt);
    // The 0196 guard and CHECKs: born pending, expiring after creation and within a day.
    if (!(expires > nowMs) || expires > nowMs + DAY_MS) throw new HikuStoreError('hiku_store_pending_insert');
    if (!/^[0-9a-f]{64}$/.test(action.argsHash) || !/^[0-9a-f]{64}$/.test(action.previewHash)) {
      throw new HikuStoreError('hiku_store_pending_insert');
    }
    if (!this.toolCalls.some((t) => t.id === action.toolCallId)) throw new HikuStoreError('hiku_store_pending_insert');
    if (hasBadText(action.args) || pgJsonbOctets(action.args) > ARGS_CHECK_OCTETS
      || hasBadText(action.preview) || pgJsonbOctets(action.preview) > PG_CHECK_OCTETS) {
      throw new HikuStoreError('hiku_store_pending_insert');
    }
    if (this.pendingActions.some((p) => p.toolCallId === action.toolCallId)) throw new HikuStoreError('hiku_store_pending_insert');
    if (this.pendingActions.some((p) => p.conversationId === action.conversationId && p.state === 'pending')) {
      return { ok: false, reason: 'pending_exists' };
    }
    const row: MemPendingAction = {
      ...JSON.parse(JSON.stringify(action)),
      id: randomUUID(),
      state: 'pending',
      decidedBy: null,
      decidedAt: null,
      result: null,
      createdAt: this.nowIso(),
    };
    this.pendingActions.push(row);
    return { ok: true, id: row.id };
  }

  /**
   * The GUARD (0196) for a state move: refuses anything but the decision graph, and a decision
   * change once decided. The shown columns are never touched by this store.
   */
  private movePending(p: MemPendingAction, to: HikuPendingState, decision?: { by: MemPendingAction['decidedBy']; at: string }): void {
    if (!PENDING_TRANSITIONS[p.state].includes(to)) throw new HikuStoreError('hiku_pending_action_bad_transition');
    if (p.state !== 'pending' && decision) throw new HikuStoreError('hiku_pending_action_decision_frozen');
    if (p.state === 'pending' && !decision) throw new HikuStoreError('hiku_pending_action_bad_transition');
    if (decision) {
      // CHECKs: expired <=> decided_by expiry; a positive decision by the button, before expires_at.
      if ((to === 'expired') !== (decision.by === 'expiry')) throw new HikuStoreError('hiku_pending_action_bad_transition');
      if (to === 'confirmed' && (decision.by !== 'button' || !(Date.parse(decision.at) < Date.parse(p.expiresAt)))) {
        throw new HikuStoreError('hiku_pending_action_bad_transition');
      }
      p.decidedBy = decision.by;
      p.decidedAt = decision.at;
    }
    p.state = to;
  }

  async decidePendingAction(input: HikuDecideInput): Promise<HikuDecideStatus> {
    this.maybeFail('decide_pending_action');
    // The function's argument check (SQLSTATE 22023).
    if ((input.decision === 'confirm' && input.decidedBy !== 'button')
      || (input.decision === 'decline' && input.decidedBy !== 'button' && input.decidedBy !== 'new_message')
      || (input.decision !== 'confirm' && input.decision !== 'decline')) {
      throw new HikuStoreError('hiku_store_decide_pending_action');
    }
    const p = this.pendingActions.find((a) => a.id === input.actionId);
    if (!p || p.userId !== input.userId) return 'not_found';
    if (p.state !== 'pending') return 'already_decided';
    const nowMs = this.clock(); // clock_timestamp(), after the row is found
    const at = new Date(nowMs).toISOString();
    if (Date.parse(p.expiresAt) <= nowMs) {
      this.movePending(p, 'expired', { by: 'expiry', at });
      return 'expired';
    }
    if (input.decision === 'confirm') {
      if (input.previewHash !== p.previewHash) return 'hash_mismatch';
      this.movePending(p, 'confirmed', { by: 'button', at });
      return 'confirmed';
    }
    this.movePending(p, 'declined', { by: input.decidedBy, at });
    return 'declined';
  }

  async getPendingAction(id: string): Promise<{ action: HikuPendingActionRow; toolCall: HikuToolCallRow | null } | null> {
    this.maybeFail('pending_read');
    const p = this.pendingActions.find((a) => a.id === id);
    if (!p) return null;
    const call = this.toolCalls.find((t) => t.id === p.toolCallId);
    return { action: JSON.parse(JSON.stringify(p)), toolCall: call ? { ...call } : null };
  }

  async pendingActionsByIds(ids: readonly string[], scope: { conversationId: string; userId: string }): Promise<HikuPendingActionRow[]> {
    this.maybeFail('pending_read');
    const wanted = new Set(ids);
    return this.pendingActions
      .filter((a) => wanted.has(a.id) && a.conversationId === scope.conversationId && a.userId === scope.userId)
      .map((a) => JSON.parse(JSON.stringify(a)));
  }

  async listConversationActions(conversationId: string, userId: string, limit: number): Promise<HikuPendingActionRow[]> {
    this.maybeFail('pending_read');
    return this.pendingActions
      .filter((a) => a.conversationId === conversationId && a.userId === userId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, Math.max(1, Math.min(100, Math.floor(limit))))
      .map((a) => JSON.parse(JSON.stringify(a)));
  }

  async countUnresolvedActions(userId: string): Promise<number> {
    return this.pendingActions.filter((a) => a.userId === userId && a.state === 'confirmed' && a.result === null).length;
  }

  async claimPendingToolCall(id: string): Promise<boolean> {
    this.maybeFail('tool_call_claim');
    const row = this.toolCalls.find((t) => t.id === id);
    if (!row || row.state !== 'pending_confirmation') return false;
    row.state = 'executing';
    row.startedAt = this.nowIso();
    row.finishedAt = null;
    return true;
  }

  async getOpenPendingAction(conversationId: string): Promise<HikuPendingActionRow | null> {
    this.maybeFail('pending_read');
    const p = this.pendingActions.find((a) => a.conversationId === conversationId && a.state === 'pending');
    return p ? JSON.parse(JSON.stringify(p)) : null;
  }

  async finishPendingAction(input: HikuFinishPendingInput): Promise<boolean> {
    this.maybeFail('pending_finish');
    const p = this.pendingActions.find((a) => a.id === input.id);
    if (!p || p.state !== 'confirmed') return false; // the conditional update matches no row
    if (!input.result || typeof input.result !== 'object' || hasBadText(input.result) || pgJsonbOctets(input.result) > PG_CHECK_OCTETS) {
      throw new HikuStoreError('hiku_store_pending_finish');
    }
    this.movePending(p, input.state);
    p.result = JSON.parse(JSON.stringify(input.result));
    return true;
  }

  async listConfirmedWithoutResult(conversationId: string, userId: string): Promise<HikuPendingActionRow[]> {
    this.maybeFail('pending_read');
    return this.pendingActions
      .filter((a) => a.conversationId === conversationId && a.userId === userId && a.state === 'confirmed' && a.result === null)
      .sort((a, b) => Date.parse(a.decidedAt ?? '') - Date.parse(b.decidedAt ?? ''))
      .slice(0, 20)
      .map((a) => JSON.parse(JSON.stringify(a)));
  }

  private checkVerification(verification: Record<string, unknown> | null | undefined): void {
    if (verification === null || verification === undefined) return;
    if (typeof verification !== 'object' || Array.isArray(verification) || !VERIFICATION_STATUSES.has(String(verification.status))
      || hasBadText(verification) || pgJsonbOctets(verification) > 16_384) {
      throw new HikuStoreError('hiku_store_tool_call_verification');
    }
  }

  async finishPendingToolCall(input: HikuFinishPendingToolCallInput): Promise<boolean> {
    this.maybeFail('tool_call_finish');
    const row = this.toolCalls.find((t) => t.id === input.id);
    if (!row) return false;
    if (!TOOL_CALL_STATES.has(input.state)) throw new HikuStoreError('hiku_store_tool_call_finish');
    if (input.resultSummary && (hasBadText(input.resultSummary) || pgJsonbOctets(input.resultSummary) > PG_CHECK_OCTETS)) {
      throw new HikuStoreError('hiku_store_tool_call_finish');
    }
    this.checkVerification(input.verification);
    if (row.state !== 'pending_confirmation') return false;
    row.state = input.state;
    row.refusalCode = input.state === 'refused' ? storableErrorCode(input.refusalCode ?? 'refused') : null;
    row.httpStatus = input.httpStatus ?? null;
    row.resultSummary = input.resultSummary ? JSON.parse(JSON.stringify(input.resultSummary)) : null;
    row.verification = input.verification ? JSON.parse(JSON.stringify(input.verification)) : null;
    row.finishedAt = this.nowIso();
    return true;
  }

  async setToolCallVerification(id: string, verification: Record<string, unknown>): Promise<boolean> {
    this.maybeFail('tool_call_verification');
    this.checkVerification(verification);
    const row = this.toolCalls.find((t) => t.id === id);
    if (!row || row.state !== 'ok') return false;
    row.verification = JSON.parse(JSON.stringify(verification));
    return true;
  }

  /** Test fixture: a stored report (`hiku_reports`). */
  addReport(input: { conversationId: string | null; ownerId: string; data: Record<string, unknown>; generatedAt?: string }): MemReport {
    const report: MemReport = { id: randomUUID(), conversationId: input.conversationId, ownerId: input.ownerId, data: JSON.parse(JSON.stringify(input.data)), generatedAt: input.generatedAt ?? this.nowIso() };
    this.reports.push(report);
    return report;
  }

  async listGroundingSources(conversationId: string, sinceIso: string, userTextLimit: number): Promise<HikuGroundingSources> {
    this.maybeFail('grounding_read');
    const since = Date.parse(sinceIso);
    const summaries = this.toolCalls
      .filter((t) => t.conversationId === conversationId && t.state === 'ok' && Date.parse(t.startedAt) >= since && t.resultSummary)
      .slice(-200)
      .map((t) => JSON.parse(JSON.stringify(t.resultSummary)) as Record<string, unknown>);
    const reports = this.reports
      .filter((r) => r.conversationId === conversationId && Date.parse(r.generatedAt) >= since)
      .slice(-20)
      .map((r) => JSON.parse(JSON.stringify(r.data)) as Record<string, unknown>);
    const userTexts = (this.messages.get(conversationId) ?? [])
      .filter((m) => m.author === 'user' && typeof m.body === 'string')
      .slice(-Math.max(1, Math.min(1000, Math.floor(userTextLimit))))
      .reverse()
      .map((m) => m.body as string);
    const cutTurns = new Set([...this.turns.values()].filter((t) => t.conversationId === conversationId && t.errorCode === 'grounding_removed').map((t) => t.id));
    const hikuTexts = groundedReplies(
      (this.messages.get(conversationId) ?? [])
        .filter((m) => m.author === 'hiku' && m.kind === 'text' && Date.parse(m.createdAt) >= since)
        .slice(-HIKU_GROUNDING_REPLIES_MAX)
        .reverse()
        .map((m) => ({ body: m.body, turnId: m.turnId })),
      cutTurns,
    );
    return { summaries, reports, userTexts, hikuTexts };
  }

  async countUserTurnErrorsSince(userId: string, errorCode: string, sinceIso: string): Promise<number> {
    const since = Date.parse(sinceIso);
    return [...this.turns.values()].filter((t) => t.userId === userId && t.errorCode === errorCode && Date.parse(t.createdAt) >= since).length;
  }

  async clearHalt(): Promise<{ cleared: boolean; previousReason: string | null }> {
    this.maybeFail('clear_halt');
    if (!this.runtime.halted) return { cleared: false, previousReason: null };
    const previousReason = this.runtime.haltedReason;
    this.runtime.halted = false;
    this.runtime.haltedReason = null;
    this.runtime.haltedAt = null;
    return { cleared: true, previousReason };
  }

  // ── runtime state and budgets ──

  async getRuntimeState(): Promise<HikuRuntimeState> {
    this.maybeFail('runtime_read');
    return { ...this.runtime };
  }

  async setLoginState(state: HikuLoginState): Promise<void> {
    this.maybeFail('login_state');
    this.runtime.loginState = state;
  }

  async setHalt(reason: string): Promise<boolean> {
    this.maybeFail('halt');
    if (this.runtime.halted) return false;
    this.runtime.halted = true;
    this.runtime.haltedReason = reason.slice(0, 500) || 'halted';
    this.runtime.haltedAt = this.nowIso();
    return true;
  }

  async recordObservation(o: Parameters<HikuStore['recordObservation']>[0]): Promise<void> {
    this.maybeFail('observation');
    this.runtime.allowanceUtilization = storableUtilization(o.utilization);
    this.runtime.allowanceType = o.type;
    this.runtime.allowanceResetsAt = o.resetsAt;
    this.runtime.allowanceUsingOverage = o.usingOverage;
    this.runtime.allowanceOverageStatus = o.overageStatus;
    this.runtime.allowanceObservedAt = o.observedAt;
    if (o.credentialExpiresAt) this.runtime.credentialExpiresAt = o.credentialExpiresAt;
  }

  async budgetUsage(userId: string, atIso: string): Promise<HikuBudgetUsage> {
    this.maybeFail('budget_usage');
    const at = Date.parse(atIso);
    const start = Math.floor((at + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
    const end = start + DAY_MS;
    const today = this.steps.filter((s) => {
      const t = Date.parse(s.createdAt);
      return t >= start && t < end;
    });
    const mine = today.filter((s) => s.userId === userId);
    const sum = (rows: MemStepRow[]) => rows.reduce((acc, s) => acc + s.costEstimateUsd, 0);
    return {
      dayStart: new Date(start).toISOString(),
      dayEnd: new Date(end).toISOString(),
      userSteps: mine.length,
      userCostUsd: sum(mine),
      globalSteps: today.length,
      globalCostUsd: sum(today),
    };
  }

  async countStepErrorsSince(errorCode: string, sinceIso: string): Promise<number> {
    const since = Date.parse(sinceIso);
    return this.steps.filter((s) => s.errorCode === errorCode && Date.parse(s.createdAt) >= since).length;
  }

  // ── sweeper ──

  async interruptLapsedTurns(): Promise<HikuSweptTurn[]> {
    const nowMs = this.clock();
    const swept: HikuSweptTurn[] = [];
    for (const turn of this.turns.values()) {
      if ((turn.state === 'queued' || turn.state === 'running') && Date.parse(turn.leaseUntil) < nowMs) {
        turn.state = 'interrupted';
        turn.errorCode = 'lease_expired';
        turn.finishedAt = this.nowIso();
        swept.push({ turnId: turn.id, conversationId: turn.conversationId });
      }
    }
    return swept;
  }

  async markExecutingToolCallsUnknown(turnIds: readonly string[], startedBeforeIso: string): Promise<number> {
    const before = Date.parse(startedBeforeIso);
    let count = 0;
    for (const row of this.toolCalls) {
      if (row.state === 'executing' && (turnIds.includes(row.turnId) || Date.parse(row.startedAt) < before)) {
        row.state = 'unknown_outcome';
        row.finishedAt = this.nowIso();
        count += 1;
      }
    }
    return count;
  }

  async expireOverduePendingActions(): Promise<number> {
    return this.expireWhere(() => true);
  }
}
