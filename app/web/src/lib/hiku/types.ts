/**
 * Ask Hiku (M047): every request and response shape the web client assumes, in ONE file.
 *
 * RECONCILED (2026-12-14) with the API builder's routes (M047 S3.2): conversations, messages, events,
 * cancel, progress and health below are the API's exact shapes. NOT built on the API yet, so still as the
 * design has them (section 4, 6.2, 8.4) and to be checked again when they land: confirm / decline, the
 * report CSV, attachments, the digest, and every card body except the engine's confirmation card.
 *
 * Errors on every Hiku route are `{error: {code, message?}}` (lib/api-client.ts reads `code`; `message` is
 * fixed server wording). A chat that is not yours, a bad id or a missing chat is 404 `not_found`.
 *
 * Wire names are snake_case, as the API and the engine's card JSON write them. Every field the UI shows
 * on a card or a status line comes from the server (ruling R33). Model prose arrives only as `body` of a
 * Hiku `text` message and is rendered by `HikuText` alone (design 5.3).
 */

/* ── Conversations ─────────────────────────────────────────────────────── */

export type HikuConversationKind = 'setup_christy' | 'setup_lexy' | 'question' | 'report' | 'other';

/** The API's conversation view. */
export interface HikuConversationSummary {
  id: string;
  title: string;
  kind: HikuConversationKind;
  status: 'active' | 'archived';
  created_at: string;
  last_message_at: string;
  /** NOT sent by the API today: a server-built line under the title. The list falls back to the kind. */
  status_line?: string | null;
  /** NOT sent by the API today: the agent this chat set up ("Open in Agents"). */
  role_id?: string | null;
  /** NOT sent by the API today: a server-built line under the chat title. The page falls back to the kind. */
  subtitle?: string | null;
}

/** `GET /api/hiku/conversations?limit=1..100` (default 50), newest message first. */
export interface HikuConversationListResponse {
  conversations: HikuConversationSummary[];
}

/** `POST /api/hiku/conversations` body (title defaults to "New chat" on the server). */
export interface HikuCreateConversationInput {
  kind?: HikuConversationKind;
  title?: string;
}

/** 201 */
export interface HikuCreateConversationResponse {
  conversation: HikuConversationSummary;
}

/* ── Turns and messages ───────────────────────────────────────────────── */

export type HikuTurnState =
  | 'queued'
  | 'running'
  | 'awaiting_confirmation'
  | 'done'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

/** The API's turn view. */
export interface HikuTurnInfo {
  id: string;
  state: HikuTurnState;
  created_at?: string;
  started_at?: string | null;
}

export type HikuMessageAuthor = 'user' | 'hiku' | 'system';
export type HikuMessageKind = 'text' | 'card' | 'notice' | 'error';

/** The API's message view. */
export interface HikuMessage {
  id: string;
  /** Position in the conversation; the long-poll's `after` cursor. */
  seq: number;
  author: HikuMessageAuthor;
  kind: HikuMessageKind;
  body: string | null;
  /** A server-built card; an unknown `type` is shown as a neutral notice. */
  card: HikuCard | null;
  turn_id: string | null;
  created_at: string;
  /** Not in the API's view: set only on our own optimistic copy. */
  client_message_id?: string | null;
}

/** The status of a running turn. At most one per events answer. */
export type HikuStatus =
  | { kind: 'queued'; position: number; text: string }
  | { kind: 'thinking' }
  /** `label` is server wording ("Reading the agents"): shown verbatim. */
  | { kind: 'tool'; label: string };

/** `GET /api/hiku/conversations/:id`: the last 50 messages, oldest first. */
export interface HikuConversationDetailResponse {
  conversation: HikuConversationSummary;
  messages: HikuMessage[];
  has_more: boolean;
  last_seq: number;
  turn: (HikuTurnInfo & { status?: HikuStatus | null }) | null;
  /** The chat's one pending confirmation card's action, if any. */
  pending_action: { id: string; tool: string; expires_at: string } | null;
}

/** `POST /api/hiku/conversations/:id/messages` body (design 3.8). `text` 1..8000 characters. */
export interface HikuSendMessageInput {
  client_message_id: string;
  text: string;
}

/**
 * 202 `{status:'queued', duplicate:false|true, turn_id, message:{id, seq}}`; 200 `{status:'duplicate',
 * duplicate:true, turn_id:null, message}` when the same client id was already answered.
 */
export interface HikuSendMessageResponse {
  status: 'queued' | 'duplicate';
  duplicate: boolean;
  turn_id: string | null;
  message: { id: string; seq: number } & Partial<HikuMessage>;
}

/* ── Long-poll (design 3.8) ───────────────────────────────────────────── */

export type HikuWireEvent =
  | { type: 'message'; message: HikuMessage }
  | { type: 'status'; status: HikuStatus }
  | { type: 'turn_end'; turn_id: string; state: HikuTurnState };

/** `GET /api/hiku/conversations/:id/events?after=<seq>` */
export interface HikuEventsResponse {
  events: HikuWireEvent[];
  last_seq?: number;
  has_more?: boolean;
  /** The conversation's latest turn, or null when none is active. */
  turn?: HikuTurnInfo | null;
  /** No turn is active and nothing is new: the client stops polling. */
  idle?: boolean;
  /** Over the server's held-poll cap: wait at least this long. */
  retry_after_ms?: number;
}

/** `POST /api/hiku/turns/:id/cancel` → 202 (409 `turn_not_active`). */
export interface HikuCancelResponse {
  cancel_requested: boolean;
  turn_id: string;
}

/* ── Progress and action log ──────────────────────────────────────────── */

export type HikuProgressKey = 'role_and_jd' | 'questions' | 'scorecard' | 'test_call' | 'go_live';
/** `unknown` is a step the server cannot tell yet: shown neutral, never as an error. */
export type HikuProgressValue = 'done' | 'not_started' | 'unknown';

export interface HikuActionLogEntry {
  id: string;
  tool: string;
  /** Server label from the tool definition (never model text). */
  label: string | null;
  state: 'refused' | 'executing' | 'ok' | 'failed' | 'pending_confirmation' | 'unknown_outcome';
  http_status: number | null;
  started_at: string;
  finished_at: string | null;
}

/** `GET /api/hiku/conversations/:id/progress` */
export interface HikuProgressResponse {
  progress: Record<HikuProgressKey, HikuProgressValue>;
  actions: HikuActionLogEntry[];
}

/* ── Health ───────────────────────────────────────────────────────────── */

export type HikuLoginState = 'unknown' | 'ok' | 'expired' | 'model_unavailable' | 'limited';

/** `GET /api/hiku/health` (404 while the chat is off for this person). */
export interface HikuHealthResponse {
  enabled: boolean;
  brain_configured: boolean;
  login_state: HikuLoginState;
  halted: boolean;
  model: string;
  effort: string;
  allowance: { utilization: number | null; resets_at: string | null; using_overage: boolean | null; stop_at: number };
  today: { steps_used: number; steps_limit: number; usd_used: number; usd_limit: number } | null;
  capabilities_on: string[];
}

/* ── Confirm / decline (NOT on the API yet: design section 4) ─────────── */

export type HikuActionState = 'pending' | 'confirmed' | 'declined' | 'expired' | 'executed' | 'failed' | 'superseded';

export interface HikuActionInfo {
  id: string;
  state: HikuActionState;
  expires_at: string;
  decided_at?: string | null;
  decided_by?: 'button' | 'new_message' | 'expiry' | null;
}

/** `POST /api/hiku/actions/:id/confirm` body. */
export interface HikuConfirmInput {
  preview_hash: string;
  /** Go-live cards only: the morning digest checkbox (shown unchecked, ruling R2 / Q7). */
  digest_opt_in?: boolean;
}

/** Answer of confirm and decline (assumed): the action's new state and the follow-up turn, if any. */
export interface HikuActionResponse {
  action: HikuActionInfo;
  turn?: HikuTurnInfo | null;
}

/* ── Cards (all rendered from server data only) ───────────────────────── */

export interface HikuFact {
  label: string;
  value: string;
}

/**
 * A confirmation card's preview (server-computed, design 4). The engine's preview shape per tool is not
 * fixed yet; the card reads `kind` when present (`test_call`: design 2.3's wording with `job` and `stage`;
 * `go_live`: F3 with the digest checkbox), else `title` and `facts` when they are there, else only the
 * server's label.
 */
export type HikuConfirmPreview =
  | { kind: 'test_call'; job: string; stage: string; facts?: HikuFact[] }
  | { kind: 'go_live'; title?: string; facts: HikuFact[] }
  | { kind?: 'generic'; title?: string; facts?: HikuFact[]; lines?: string[] };

/** The engine's confirmation card (`engine.ts`, exact). */
export interface HikuConfirmCard {
  type: 'confirm';
  pending_action_id: string;
  tool_call_id: string;
  tool: string;
  /** The live tool's fixed action label: "Go live", "Call me", "Pause calls". */
  label: string;
  preview: HikuConfirmPreview;
  preview_hash: string;
  expires_at: string;
}

/** Design 8.2 / F2 (no API yet). */
export interface HikuAgentDraftCard {
  type: 'agent_draft';
  role_id: string;
  agent_name: string;
  subtitle: string;
  status: 'draft' | 'saved' | 'live';
  question_count: number;
  questions: Array<{ id?: string; text: string }>;
  more_topics?: string[];
}

/** Design 2.3 step 6 / F3 (no API yet). */
export interface HikuTestCallCard {
  type: 'test_call';
  candidate_id: string;
  state: 'waiting' | 'calling' | 'in_call' | 'scoring' | 'done' | 'failed';
  duration_s: number | null;
  verdict: 'select' | 'borderline' | 'reject' | null;
  overall_score: number | null;
  subtitle: string;
  metrics: Array<{ name: string; level: number; max: number }>;
}

/** Design 6.2 (no API yet). */
export interface HikuReportCard {
  type: 'report';
  report_id: string;
  title: string;
  range_label: string;
  data_as_of: string;
  metrics: Array<{ key: string; label: string; value: string; context?: string | null }>;
  proportions?: Array<{ key: string; label: string; value: number; total: number }>;
}

/** Design 7 (no API yet). */
export interface HikuDigestCard {
  type: 'digest';
  date_label: string;
  metrics: Array<{ key: string; label: string; value: string; context?: string | null }>;
  proportions?: Array<{ key: string; label: string; value: number; total: number }>;
}

/** A verify outcome (design 2.8): the words are the server template in the message `body`. */
export interface HikuVerifyCard {
  type: 'verify';
  status: 'verified' | 'mismatch' | 'check_unavailable' | 'pending';
}

export type HikuCard =
  | HikuConfirmCard
  | HikuAgentDraftCard
  | HikuTestCallCard
  | HikuReportCard
  | HikuDigestCard
  | HikuVerifyCard;

/* ── Refusal codes on a send (409 unless noted) ───────────────────────── */

export type HikuRefusalCode =
  | 'busy_conversation'
  | 'conversation_archived'
  | 'busy_user'
  | 'halted'
  | 'login_expired'
  | 'model_unavailable'
  | 'usage_limit'
  | 'allowance_stop'
  | 'overage'
  | 'user_daily_limit'
  | 'global_daily_limit'
  /** 503 */
  | 'queue_full'
  /** 400 */
  | 'invalid_request';
