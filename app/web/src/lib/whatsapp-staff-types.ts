/**
 * COPY of app/api/src/routes/whatsapp-staff-types.ts (M052), kept word for word so the web and the API
 * agree on the JSON. When the API file changes, copy it again. Types only.
 */
/**
 * routes/whatsapp-staff-types.ts: the JSON of the staff WhatsApp API (M052, design 6.1), one bot for
 * Christy (phone) and Lexy (Google Meet interview). Types only: no runtime code, no imports, so the
 * web can copy this file as it is.
 *
 * Mounted at /api/whatsapp (routes/whatsapp-staff.ts), plus the candidate page panel at
 * GET /api/candidates/:id/whatsapp.
 *
 * Roles: reads are viewer and up, with an interviewer limited to the candidates they own. Invites are
 * interviewer and up, on candidates the caller can see. Switches, approved answers, test numbers,
 * "invite again", dismissing a question and "mark done" are admin. A shared view-only visitor gets the
 * uniform 403 on every route here; signed out gets 401.
 *
 * Errors: every 4xx/5xx body is `WhatsappStaffError`. It never echoes input.
 *
 * Change log (newest first):
 *   v4 2026-12-18 fix round: invite state `waiting_christy` (shown "Waiting for Christy to finish"); invite
 *      outcome `waiting` (code christy_in_progress: stored, sent when Christy is done); refusal codes
 *      application_not_found and before_baseline; can_invite_again comes from the SQL view (expired, once).
 *   v3 2026-12-17 CandidateWhatsappPanel.lexy carries job_title (the invite preview).
 *   v2 2026-12-17 aligned with Builder 1's if-data.md: overview has no jobs list (the Invite tab's job
 *      picker uses the existing GET /api/candidates/ashby-jobs); jobs_without_r1 is a list; questions are
 *      open only; answer writes answer {status, id, version}; refusal codes for answers are
 *      contact_in_text and too_many; candidate panel lexy has no job_title/manual_on (hide a refusal
 *      line when code is lexy_off); invite results use
ef -> application_link_id kept as named here.
 *   v1 2026-12-17 first version.
 */

// ── Shared codes ───────────────────────────────────────────────────────────────────────────────

export type WhatsappBot = 'christy' | 'lexy';
export type WhatsappThreadLane = 'warm' | 'cold' | 'lexy';
export type WhatsappMessageFrom = 'christy' | 'lexy' | 'candidate' | 'staff';
export type WhatsappMessageKind = 'template' | 'text' | 'button' | 'media';

/** Lexy invite state (design 2.1), derived in SQL; first match wins in this order of precedence. */
export type LexyInviteState =
  | 'requested'
  | 'refused'
  | 'invited'
  | 'talking'
  | 'link_sent'
  | 'reminded'
  | 'booked'
  | 'interviewed'
  | 'not_interested'
  | 'stopped'
  | 'expired'
  | 'undeliverable'
  | 'application_closed'
  /** M052 fix F6: not sent yet because Christy is busy on the same number; sent when she is done. */
  | 'waiting_christy';

/** Why a person cannot be invited (design 2.4). `daily_cap` and `window` never refuse: they wait. */
export type LexyRefusalCode =
  | 'lexy_off'
  | 'paused'
  | 'public_booking_off'
  | 'no_mobile'
  | 'opted_out'
  | 'do_not_call'
  | 'dsar_hold'
  | 'candidate_ineligible'
  | 'already_booked'
  | 'r1_completed'
  | 'application_closed'
  | 'job_not_mapped'
  /** Not a refusal since the fix round: the outcome `waiting` carries it (F6). */
  | 'christy_in_progress'
  | 'invite_exists'
  // Ashby pre-flight at send (design 4.6)
  | 'do_not_contact'
  | 'fraud_flag'
  | 'no_on_file_email'
  | 'not_active'
  | 'stage_not_r1'
  // Automatic trigger (lexy-auto.ts)
  | 'application_not_found'
  | 'before_baseline'
  // Anything newer than this file: show the code as it is.
  | (string & {});

export type LexyInviteSource = 'manual' | 'bulk' | 'auto_r1';

export type WhatsappAnswerBot = 'lexy' | 'christy' | 'both';

export type WhatsappQuestionTopic =
  | 'salary'
  | 'location'
  | 'work_hours'
  | 'job_details'
  | 'company'
  | 'interview'
  | 'booking'
  | 'process'
  | 'other';

/** The switches POST /api/whatsapp/switches accepts. `cold_rule` can only be turned off (0216 F3).
 *  Resuming a held Lexy auto = turning `lexy_auto` on again (clears the hold, stamps a new baseline). */
export type WhatsappSwitchName = 'warm' | 'cold' | 'tests' | 'pause' | 'cold_rule' | 'lexy_manual' | 'lexy_auto';

/** Every error body of this API. `error` is a stable code; `code` is a refusal code when there is one. */
export interface WhatsappStaffError {
  error:
    | 'invalid_request'
    | 'not_found'
    | 'version_conflict'
    | 'refused'
    | 'whatsapp_read_error'
    | 'whatsapp_write_error';
  /** Refusal code (422) or the current version (409 carries `version`). */
  code?: string;
  version?: number;
}

// ── GET /api/whatsapp/overview (viewer+) ──────────────────────────────────────────────────────────

/** An enabled job whose interview plan has no stage catalogued R1: Lexy auto ignores it. */
export interface WhatsappJobWithoutR1 {
  job_mapping_id: string;
  job_title: string | null;
}

export interface WhatsappOverview {
  switches: {
    christy: {
      warm: boolean;
      cold: boolean;
      tests: boolean;
      paused: boolean;
      pause_reason: string | null;
      cold_rule_in_force: boolean;
    };
    lexy: {
      manual: boolean;
      auto: boolean;
      auto_held: boolean;
      /** e.g. 'burst' (more than 50 auto requests in 10 minutes). */
      auto_held_reason: string | null;
      auto_held_at: string | null;
      test_numbers_count: number;
    };
    /** Compare-and-set token for POST /switches. */
    version: number;
  };
  sender: { healthy: boolean; last_beat_at: string | null };
  config: {
    /** A Meta token and number id are set. */
    can_send: boolean;
    /** The webhook may read deliveries. */
    webhook: boolean;
    /** WHATSAPP_CHAT_ENABLED. */
    chat_enabled: boolean;
    /** The public /book page is open (Lexy invites need it). */
    public_booking_on: boolean;
    /** A reminder template name is set (WHATSAPP_TEMPLATE_LEXY_REMINDER); without it no reminder is planned. */
    lexy_reminder_on: boolean;
  };
  today: {
    /** WHATSAPP_DAILY_CAP: first messages per IST day, both bots. */
    total_cap: number;
    used: number;
    christy: { warm: number; cold: number };
    lexy: { invites: number; reminders: number };
    lexy_cap: number;
    /** Part of the total Lexy may not use while a Christy lane is on. */
    reserve: number;
  };
  needs_team: number;
  open_questions: number;
  /** "Lexy cannot see R1 for this job". The Invite tab's job picker uses GET /api/candidates/ashby-jobs. */
  jobs_without_r1: WhatsappJobWithoutR1[];
  /** What the caller may do; the server checks again on every write. */
  caller: { role: 'admin' | 'interviewer' | 'viewer'; can_switch: boolean; can_invite: boolean; can_edit_answers: boolean };
  /** M053 "Call me now" button; null (or absent on an older API) when the read is not there. */
  tap?: WhatsappOverviewTap | null;
  /** M063 "book a call time" switch; null (or absent on an older API) when the read is not there. */
  book?: WhatsappOverviewBook | null;
  /** M066 "Natural chat" switch; null (or absent on an older API) when the read is not there. */
  natural?: WhatsappOverviewNatural | null;
}

/** M066: the "Natural chat" switch, both bots. `armed` = the server setting WHATSAPP_NATURAL_ENABLED is on. */
export interface WhatsappOverviewNatural {
  on: boolean;
  version: number;
  armed: boolean;
  /** Its part "Everyday times" (0261); absent while the database does not have it. Works only while `on`. */
  times?: boolean;
  /** Release C "Hinglish replies", which works only while natural chat is on. Absent before its migration. */
  hinglish?: boolean;
}

/** M063: the "book a call time" switch. `armed` = the server setting WHATSAPP_BOOK_ENABLED is on. */
export interface WhatsappOverviewBook {
  on: boolean;
  version: number;
  armed: boolean;
}

/** M053: the "Call me now" switch, its no-tap wait and today's counts (IST day). */
export interface WhatsappOverviewTap {
  on: boolean;
  /** Christy calls by herself this many minutes after the message when the candidate does not tap. */
  wait_minutes: number;
  /** Compare-and-set token for POST /switches `{switch: 'tap'}`. */
  version: number;
  /** The new warm template is set up; without it warm candidates get today's message. */
  template_ready: boolean;
  today: { taps: number; dialled_2min: number; missed: number; lapsed: number };
}

/** M053: POST /api/whatsapp/switches for the tap switch. 409 `not_armed` while the server setting is off. */
export interface WhatsappTapSwitchRequest {
  switch: 'tap';
  on: boolean;
  wait_minutes?: number;
  expected_version: number;
}

/** M063: POST /api/whatsapp/switches for the book switch. 409 `not_armed` while the server setting is off. */
export interface WhatsappBookSwitchRequest {
  switch: 'book';
  on: boolean;
  expected_version: number;
}

/** M066: POST /api/whatsapp/switches for the natural chat switch. 409 `not_armed` while the server setting is off. */
export interface WhatsappNaturalSwitchRequest {
  switch: 'natural' | 'natural_times' | 'natural_hinglish';
  on: boolean;
  expected_version: number;
}

// ── POST /api/whatsapp/switches (admin) ───────────────────────────────────────────────────────────

export interface WhatsappSwitchRequest {
  switch: WhatsappSwitchName;
  on: boolean;
  expected_version: number;
}
/** 200. 409 `version_conflict` (with `version`); 422 `refused` with code, e.g. sender_not_running,
 *  switch_still_on. */
export interface WhatsappSwitchResponse {
  status: 'ok';
  version: number;
}

// ── GET /api/whatsapp/conversations (viewer+) ─────────────────────────────────────────────────────
// Query: bot=christy|lexy, state=<code>, needs_team=true|false, q=<name search, 2..80 chars>,
// cursor=<opaque>, limit=1..100 (default 50). No message text in the list.

export interface WhatsappConversationListItem {
  thread_id: string;
  candidate_id: string | null;
  name: string | null;
  job_title: string | null;
  bot: WhatsappBot;
  lane: WhatsappThreadLane;
  /** Christy: the 0216 state code; Lexy: LexyInviteState. */
  state: string;
  needs_team: boolean;
  last_activity_at: string | null;
  last_from: 'us' | 'candidate' | null;
}

export interface WhatsappConversationList {
  items: WhatsappConversationListItem[];
  next_cursor: string | null;
}

// ── GET /api/whatsapp/conversations/:threadId (viewer+) ───────────────────────────────────────────

export interface WhatsappStaffMessage {
  id: string;
  at: string;
  from: WhatsappMessageFrom;
  kind: WhatsappMessageKind;
  /** Our messages rendered from their codes; the candidate's words as sent. */
  text: string;
  /** Delivery status of our messages (queued, sent, delivered, read, failed, ...); null for the candidate's. */
  status: string | null;
  /** M054 (from 'staff' only): the sending TA's first name, or null when none can be shown. */
  by?: string | null;
  /** M054 (from 'staff' only): why it was not delivered (failed), e.g. window_closed, meta_131047. */
  failure_code?: string | null;
}

export interface LexyInviteDetail {
  id: string;
  state: LexyInviteState;
  source: LexyInviteSource;
  refused_code: string | null;
  requested_at: string | null;
  invite_sent_at: string | null;
  reminder_sent_at: string | null;
  link_sent_at: string | null;
  booked_at: string | null;
  closed_reason: string | null;
  closed_at: string | null;
  /** Admin may "invite again": expired and not re-sent yet (once). From the SQL view; false for non-admins. */
  can_invite_again: boolean;
}

export interface WhatsappConversation {
  thread: {
    id: string;
    bot: WhatsappBot;
    lane: WhatsappThreadLane;
    candidate_id: string | null;
    name: string | null;
    job_title: string | null;
    state: string;
    needs_team: boolean;
    opted_out: boolean;
  };
  invite: LexyInviteDetail | null;
  messages: WhatsappStaffMessage[];
  /** Free replies are possible until this time (24 h after the candidate's last message). */
  window_open_until: string | null;
}

// POST /api/whatsapp/conversations/:threadId/done (admin): body {} → { status: 'ok' }.

// ── Questions the bot could not answer ────────────────────────────────────────────────────────────
// GET /api/whatsapp/questions?cursor= (viewer+): the OPEN questions, newest first, 50 a page.

export interface WhatsappOpenQuestion {
  id: string;
  thread_id: string;
  candidate_id: string | null;
  bot: WhatsappBot;
  job_mapping_id: string | null;
  job_title: string | null;
  topic: WhatsappQuestionTopic;
  /** The candidate's own words, from the chat (staff read them to write an answer). */
  text: string;
  created_at: string;
}

export interface WhatsappQuestionList {
  items: WhatsappOpenQuestion[];
  next_cursor: string | null;
}

// POST /api/whatsapp/questions/:id/dismiss (admin): body {} → { status: 'ok' }.

// ── Approved answers ──────────────────────────────────────────────────────────────────────────────
// GET /api/whatsapp/answers?archived=true|false (viewer+; default active only)
// POST /api/whatsapp/answers (admin)             WhatsappAnswerWrite                    → WhatsappAnswerWriteResponse
// PUT  /api/whatsapp/answers/:id (admin)         WhatsappAnswerWrite + expected_version → WhatsappAnswerWriteResponse
// POST /api/whatsapp/answers/:id/archive (admin) {}                                     → WhatsappAnswerWriteResponse
// Text rules (also in SQL): question 1..300, answer 1..600 characters, no URL, email or phone
// number (422 refused, code contact_in_text). At most 200 active (422 code too_many).
// With `question_id` the open question is marked answered after the add.

export interface WhatsappAnswer {
  id: string;
  bot: WhatsappAnswerBot;
  /** null = every job. */
  job_mapping_id: string | null;
  job_title: string | null;
  question: string;
  answer: string;
  status: 'active' | 'archived';
  version: number;
  updated_at: string;
}

export interface WhatsappAnswerList {
  items: WhatsappAnswer[];
  max_active: number;
}

export interface WhatsappAnswerWrite {
  bot: WhatsappAnswerBot;
  job_mapping_id: string | null;
  question: string;
  answer: string;
  /** Optional: an open question this answer resolves. */
  question_id?: string | null;
}

export interface WhatsappAnswerWriteResponse {
  status: 'ok';
  id: string;
  version: number;
}

// ── Lexy invites ──────────────────────────────────────────────────────────────────────────────────
// POST /api/whatsapp/lexy/invites (interviewer+, only candidates the caller can see)

export interface LexyInviteRequest {
  /** HIKU application links (candidate page button, Invite tab). 1..50. */
  application_link_ids: string[];
}

export interface LexyInviteItemResult {
  application_link_id: string;
  /** `waiting` (fix F6): stored, held while Christy is busy on the number, sent when she is done. */
  outcome: 'queued' | 'exists' | 'waiting' | 'refused';
  /** The refusal code when refused, `christy_in_progress` when waiting; null otherwise. */
  code: string | null;
  invite_id: string | null;
}

export interface LexyInviteResponse {
  results: LexyInviteItemResult[];
}

// GET /api/whatsapp/lexy/eligible?job_mapping_id=<uuid>&cursor= (interviewer+; screening jobs only
// in this release, ruling R4: an AI Interview job answers { items: [], next_cursor: null,
// unsupported: 'ai_interview' }).

export interface LexyEligibleItem {
  application_link_id: string;
  candidate_id: string;
  name: string | null;
  can_invite: boolean;
  /** Why not, when can_invite is false (LexyRefusalCode). */
  code: string | null;
}

export interface LexyEligibleList {
  items: LexyEligibleItem[];
  next_cursor: string | null;
  unsupported?: 'ai_interview';
}

// POST /api/whatsapp/lexy/invites/:inviteId/again (admin): body {} → { status: 'ok' }; 422 refused
// (code not_allowed | already_again).

// POST /api/whatsapp/lexy/test-numbers (admin): body { phone: '+91XXXXXXXXXX', expected_version }
//   → LexyTestNumbersResponse. Only the sha256 digest is stored; the number is never returned.
//   At most 10 (422 too_many); 409 version_conflict.
// POST /api/whatsapp/lexy/test-numbers/clear (admin): body { expected_version } → LexyTestNumbersResponse.

export interface LexyTestNumbersResponse {
  status: 'ok';
  count: number;
  version: number;
}

// ── GET /api/candidates/:id/whatsapp (viewer+, the candidate page panel) ─────────────────────────

export interface CandidateWhatsappThread {
  id: string;
  job_title: string;
  lane: WhatsappThreadLane;
  /** Christy: the 0216 state; Lexy: LexyInviteState. */
  state: string;
  needs_team: boolean;
  messages: WhatsappStaffMessage[];
}

export interface CandidateWhatsappPanel {
  threads: CandidateWhatsappThread[];
  /** Lexy's invite button (the candidate's newest open application). Shown only when can_invite; a
   *  refusal is one quiet line, and none when code is `lexy_off` (manual switch off). Null when the
   *  0222 read is not deployed yet. */
  lexy: {
    can_invite: boolean;
    code: string | null;
    /** The application the button invites (POST /api/whatsapp/lexy/invites). */
    application_link_id: string | null;
    /** v3: that application's job title, for the message preview; null when unknown. */
    job_title: string | null;
  } | null;
}
