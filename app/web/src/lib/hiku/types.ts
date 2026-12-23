/**
 * Ask Hiku (M047): every request and response shape the web client assumes, in ONE file.
 *
 * RECONCILED (2026-12-14) with the API builder's routes (M047 S3.2): conversations, messages, events,
 * cancel, progress, health, archive and confirm / decline below are the API's exact shapes (confirm /
 * decline and the pending card reconciled again after review, round 2). The reports slice (S7: report
 * card, report read, CSV and print export, digest card, digest opt-in) and the go-live `already_done`
 * answer (S8) are the API's exact shapes too. NOT built on the API yet, so as the design has them: the
 * agent draft and test call cards.
 *
 * Errors on every Hiku route are `{error: {code, message?}}` (lib/api-client.ts reads `code`; `message` is
 * fixed server wording). A chat that is not yours, a bad id or a missing chat is 404 `not_found`.
 *
 * Wire names are snake_case, as the API and the engine's card JSON write them. Every field the UI shows
 * on a card or a status line comes from the server (ruling R33). Model prose arrives only as `body` of a
 * Hiku `text` message and is rendered by `HikuText` alone (design 5.3).
 */

/* ── Conversations ─────────────────────────────────────────────────────── */

import type { HikuChoicesAnswerPayload } from './choices';

export type HikuConversationKind = 'setup_christy' | 'setup_lexy' | 'question' | 'report' | 'other';

/** The API's conversation view. */
export interface HikuConversationSummary {
  id: string;
  title: string;
  kind: HikuConversationKind;
  status: 'active' | 'archived';
  created_at: string;
  last_message_at: string;
  /** Setup slice: a server-built line under the title ("Agent saved · scorecard set"), or null. The list falls back to the kind. */
  status_line?: string | null;
  /** Setup slice: the agent this chat set up ("Open in Agents"), or null. */
  role_id?: string | null;
  /** NOT sent by the API today: a server-built line under the chat title. The page falls back to the kind. */
  subtitle?: string | null;
  /** The chat's "Morning digest" switch (S7 follow-up). Absent on older APIs: read as off. */
  digest_opt_in?: boolean;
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
  /** Reply feedback: the signed-in user's thumb on this Hiku reply, when the chat read says so. */
  rating?: HikuRatingValue | null;
  /** The note on a "not helpful" rating, when the chat read says so. */
  rating_note?: string | null;
}

/** A thumb on a Hiku reply: helpful or not helpful. */
export type HikuRatingValue = 'up' | 'down';

/**
 * `PUT /api/hiku/conversations/:id/messages/:messageId/rating` `{rating, note?}` and the matching DELETE: 200 with what is
 * stored now (`null` after a clear). 400 `invalid_request`; 404 for a chat or reply that is not yours or is gone.
 */
export interface HikuRatingResponse {
  rating: { value: HikuRatingValue; note: string | null; updated_at: string } | null;
}

/** The status of a running turn. At most one per events answer. */
export type HikuStatus =
  | { kind: 'queued'; position: number; text: string }
  | { kind: 'thinking' }
  /**
   * `label` is server wording ("Reading the agents"): shown verbatim. `note` (calibration slice 1) is what
   * Hiku wrote beside the call, checked by the server's guards: shown instead of the label when present.
   */
  | { kind: 'tool'; label: string; note?: string };

/** `GET /api/hiku/conversations/:id`: the last 50 messages, oldest first. */
export interface HikuConversationDetailResponse {
  conversation: HikuConversationSummary;
  messages: HikuMessage[];
  has_more: boolean;
  last_seq: number;
  turn: (HikuTurnInfo & { status?: HikuStatus | null }) | null;
  /** The chat's one pending confirmation card, if any (the same object a confirm card message carries). */
  pending_action: HikuPendingCard | null;
}

/** `POST /api/hiku/conversations/:id/messages` body (design 3.8). `text` 1..8000 characters. */
export interface HikuSendMessageInput {
  client_message_id: string;
  /** A typed message; absent when the message answers choices (the server writes the words). */
  text?: string;
  /** Calibration slice 1: the answer to the chat's open choices card. */
  choices_answer?: HikuChoicesAnswerPayload;
  /** M047 pasted pictures: ids of pictures uploaded to this chat (up to 4), shown in this order; `text` may then be absent. */
  picture_ids?: string[];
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

/** `POST /api/hiku/conversations/:id/archive` → 200 (409 `busy_conversation` while a turn is active). */
export interface HikuArchiveResponse {
  conversation: HikuConversationSummary;
}

/** `PATCH /api/hiku/conversations/:id` `{title}` → 200 (400 `invalid_request`; 404 for a chat that is not yours or is gone). */
export interface HikuRenameResponse {
  conversation: HikuConversationSummary;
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
  /** Setup slice: a short server line per step ("7 saved", "Default scorecard"), or null. Absent on older APIs. */
  progress_detail?: Partial<Record<HikuProgressKey, string | null>>;
  /** Setup slice: the chat's linked agent, for "Open in Agents". Absent on older APIs. */
  role_id?: string | null;
  actions: HikuActionLogEntry[];
}

/* ── Job description upload (setup slice) ─────────────────────────────── */

/** M047 pasted pictures: one picture as a user message's card records it (never the bytes). */
export interface HikuPictureRef {
  id: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  bytes: number;
}

/** The card on a user message that carries pictures. */
export interface HikuPicturesCard {
  type: 'pictures';
  pictures: HikuPictureRef[];
}

/** `POST /api/hiku/conversations/:id/pictures` (multipart, one field `file`) → 201. */
export interface HikuPictureUploadResponse {
  picture: HikuPictureRef;
}

/** `POST /api/hiku/conversations/:id/attachments` (multipart, one field `file`) → 201. */
export interface HikuUploadResponse {
  attachment: { id: string; filename: string; chars: number; truncated: boolean };
}

/**
 * The notice the server posts after an upload: the page shows the file's name from here (the notice's
 * text, which the model reads, never names it). `filename` is user-chosen: always text.
 */
export interface HikuAttachmentCard {
  type: 'attachment';
  attachment_id: string;
  filename: string;
  chars: number;
  truncated: boolean;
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
  /** `counts`, `runs_used` and `usd_needed_to_start` are absent on older APIs (steps and USD then). */
  today: {
    steps_used: number;
    steps_limit: number | null;
    usd_used: number;
    usd_limit: number;
    counts?: 'steps_and_usd' | 'usd_only';
    runs_used?: number;
    usd_needed_to_start?: number;
  } | null;
  capabilities_on: string[];
  /** Confirmed actions with no result yet (not shown). */
  unresolved_actions?: number;
  /** Whether the daily digest exists on this server (HIKU_DIGEST_ENABLED). Absent on older APIs: no. */
  digest_available?: boolean;
  /** HIKU_PICTURES_ENABLED: the page offers pictures only when this is true. */
  pictures_available?: boolean;
}

/* ── Confirmation cards and confirm / decline (design section 4) ──────── */

/**
 * `already_done` (S8): the confirm found the thing already done (another admin put the job live between
 * card and click); nothing ran. The confirm answer says so, and (S7 follow-up) so does a card read back
 * later, with the guard's `code`.
 * `confirmed`: the tool may still be running. `unknown` (confirm slice): confirmed, no result, and older than
 * the tool's timeout; nobody can tell yet whether it happened. It is neither a success nor a failure.
 */
export type HikuActionState = 'pending' | 'confirmed' | 'declined' | 'expired' | 'executed' | 'failed' | 'superseded' | 'unknown' | 'already_done';

/** What the page knows of one card's action. */
export interface HikuActionInfo {
  id: string;
  state: HikuActionState;
  expires_at: string;
  decided_by?: 'button' | 'new_message' | 'expiry' | null;
  /** Page-only: the server's fixed sentence that came with this state (an `unknown` confirm answer). */
  message?: string | null;
}

export interface HikuFact {
  label: string;
  value: string;
}

/** A server-built preview: the card body is drawn from these fields only. */
export interface HikuCardPreview {
  title?: string;
  facts?: HikuFact[];
  lines?: string[];
}

/**
 * The pending card, as the chat read (`pending_action`) and a card message (`card`) carry it. `label` is
 * the live tool's fixed action label ("Go live", "Call me", "Pause calls").
 */
export interface HikuPendingCard {
  id: string;
  tool: string;
  label: string;
  preview: HikuCardPreview;
  preview_hash: string;
  expires_at: string;
  state: HikuActionState;
  /** With state `already_done` (S7 follow-up): the guard's code (`already_live`, `already_paused`). */
  code?: string;
}

/** `POST /api/hiku/actions/:id/confirm` body. */
export interface HikuConfirmInput {
  preview_hash: string;
}

/**
 * Confirm → 200 (status `unknown`: the outcome cannot be told yet, see HikuActionState). 409
 * `already_decided` (also: settled elsewhere) / `hash_mismatch` (read the chat again), 410 `expired`,
 * 503 `audit_unavailable` (nothing was done; the card stays pending), 500 `hiku_error` (nothing was
 * executed).
 */
export interface HikuConfirmResponse {
  data: {
    action_id: string;
    status: 'executed' | 'failed' | 'superseded' | 'unknown' | 'already_done';
    /** `outcome_unknown` with status `unknown`; `already_live` / `already_paused` with `already_done`. */
    code: string | null;
    verification: { status: string } | null;
    new_action_id: string | null;
    confirmation_turn_id: string | null;
    /** The server's fixed sentence for status `unknown`; null for every other status (also `already_done`). */
    message?: string | null;
  };
}

/** Decline → 200. */
export interface HikuDeclineResponse {
  data: { action_id: string; status: 'declined'; confirmation_turn_id: string | null };
}

/* ── Other cards ───────────────────────────────────────────────────────── */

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

/**
 * One block of a report (S7, reports.ts `blockView`): every word is the server's fixed text (heading,
 * clock note, as-of line, row labels). A value is a count or score (number), a rate as
 * "61.0% (73 of 120)", or "not available".
 */
export interface HikuReportBlock {
  heading: string;
  note: string;
  as_of: string;
  rows: Array<{ label: string; value: number | string }>;
}

/** The report card (S7, reports.ts `buildReportCard`), built from the stored report row only (R33). */
export interface HikuReportCard {
  type: 'report';
  report_id: string;
  title: string;
  /** "All jobs", "One job: {name}" or "One agent: {name}" (the title, or the id when none was stored). */
  scope: string;
  /** The job's or agent's id; null for all jobs. Absent on older APIs. */
  scope_id?: string | null;
  blocks: HikuReportBlock[];
  /** The export formats the server offers (`csv`, `print`). */
  exports: string[];
}

export type HikuReportKind = 'job_week' | 'agent_performance' | 'funnel' | 'stakeholder_summary';

/** `GET /api/hiku/reports/:id` (404 while HIKU_REPORTS_ENABLED is off, or not yours). */
export interface HikuReportResponse {
  report: { id: string; kind: HikuReportKind; title: string; from: string; to: string; generated_at: string; card: HikuReportCard };
}

/**
 * `GET /api/hiku/documents/:id[?version=N]` (404 while HIKU_DOCUMENTS_ENABLED is off, or not yours, or its chat is
 * archived). `html` is the page the SERVER assembled (its own Content-Security-Policy first): drawn only inside a
 * sandboxed frame without scripts (lib/hiku/document.ts), never put in the page itself. `width_px` and `height_px` are
 * the page's box in CSS pixels (a picture's own size for `image`).
 */
export interface HikuDocumentResponse {
  document: {
    id: string;
    version: number;
    latest_version: number;
    title: string;
    summary: string;
    page: string;
    width_px: number;
    height_px: number;
    created_at: string;
    html: string;
  };
}

/**
 * `GET /api/hiku/reports/:id/export?format=print` → `{print}` (reports.ts `buildReportPrint`): plain data,
 * no HTML. `lines` holds "Prepared by HIKU on … (IST) from HIKU data you may see."; `footer` the fixed
 * closing sentence. `format=csv` answers text/csv with `Content-Disposition: attachment; filename="…"`.
 */
export interface HikuReportPrint {
  report_id: string;
  /** Not shown; a kind this page does not know is still drawn. */
  kind: string;
  title: string;
  scope: string;
  scope_id?: string | null;
  from: string;
  to: string;
  generated_at: string;
  lines: string[];
  blocks: HikuReportBlock[];
  footer: string;
}

export interface HikuReportPrintResponse {
  print: HikuReportPrint;
}

export type HikuDigestCode = 'dialler_halted' | 'ashby_operations_failed' | 'appointments_overdue' | 'hiku_actions_unresolved';

/**
 * The morning digest (S7, digest.ts): the words are the message `body` ("Today so far: … Ask me for
 * details."); the card carries the counts. A quiet day posts nothing.
 */
export interface HikuDigestCard {
  type: 'digest';
  items: Array<{ code: HikuDigestCode; count: number }>;
}

/**
 * `POST /api/hiku/conversations/:id/digest` (404 while HIKU_DIGEST_ENABLED is off, or the chat
 * was deleted). `posted:false` reasons: switched_off, too_early, not_due, unavailable,
 * nothing_to_report, not_posted. The page ignores every one of them.
 */
export type HikuDigestResponse = { posted: true; message: { seq: number } } | { posted: false; reason: string };

/** `PUT /api/hiku/conversations/:id/digest-opt-in` `{opt_in}` (404 while the digest is off). */
export interface HikuDigestOptInResponse {
  conversation_id: string;
  digest_opt_in: boolean;
}

/**
 * A notice about a confirmed action whose outcome is still unknown after the grace period (posted once;
 * the words are the server's, in the message `body`).
 */
export interface HikuUnresolvedCard {
  type: 'unresolved';
  pending_action_id: string;
}

/** A verify outcome (design 2.8): the words are the server template in the message `body`. */
export interface HikuVerifyCard {
  type: 'verify';
  status: 'verified' | 'mismatch' | 'check_unavailable' | 'pending';
}

/** A card message's `card`: the pending card shape, or one of the design's cards (by `type`). */
export type HikuCard =
  | HikuPendingCard
  | HikuAgentDraftCard
  | HikuTestCallCard
  | HikuReportCard
  | HikuDigestCard
  | HikuVerifyCard
  | HikuUnresolvedCard
  | HikuAttachmentCard
  /** Calibration slice 1: choices on a Hiku text message (checked by lib/hiku/choices.ts before drawing). */
  | { type: 'choices'; v?: number; questions?: unknown }
  /** Calibration slice 1: the card on the user's answer (what it answers). */
  | { type: 'choices_answer'; message_id: string; seq?: number; answers?: unknown }
  /** M047 pasted pictures: the pictures a user message carries. */
  | HikuPicturesCard;

/* ── Refusal codes on a send (409 unless noted) ───────────────────────── */

export type HikuRefusalCode =
  | 'busy_conversation'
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
  | 'invalid_request'
  /** 409 on `POST /api/hiku/conversations` */
  | 'too_many_conversations'
  /** The upload route (setup slice). */
  | 'attachment_limit'
  | 'file_too_large'
  | 'unsupported_file'
  | 'not_clean'
  | 'unreadable_file';
