/**
 * COPY of app/api/src/routes/whatsapp-knowledge-types.ts (M057), kept word for word so the web and the
 * API agree on the JSON. When the API file changes, copy it again. Types only.
 */
export type KnowledgeBot = 'christy' | 'lexy' | 'both';
export type KnowledgeHeading = 'pay' | 'location' | 'timings' | 'the_call' | 'the_interview' | 'after' | 'company' | 'other';
export type KnowledgeStatus = 'draft' | 'live' | 'archived';
export type KnowledgeKind = 'note' | 'qa';
export type KnowledgeBlockReason = 'money' | 'money_shorthand' | 'promise' | 'results' | 'contact' | 'link' | 'person_name' | 'to_the_bot' | 'source' | 'wrong_heading';
export type KnowledgeTopic = 'salary' | 'location' | 'work_hours' | 'job_details' | 'company' | 'interview' | 'booking' | 'process' | 'other';

export interface KnowledgeLiveCopy { bot: KnowledgeBot; job_mapping_id: string | null; heading: KnowledgeHeading; kind: KnowledgeKind; question: string | null; body: string; at: string; by_name: string | null }
export interface KnowledgeItem {
  id: string; bot: KnowledgeBot; job_mapping_id: string | null; job_title: string | null; heading: KnowledgeHeading;
  kind: KnowledgeKind; question: string | null; body: string; status: KnowledgeStatus; version: number;
  live: KnowledgeLiveCopy | null; has_changes: boolean; needs_admin: boolean; source_question_id: string | null;
  created_at: string; updated_at: string; updated_by_name: string | null;
}
export interface KnowledgeItemList { items: KnowledgeItem[]; total: number }
export interface KnowledgeItemWrite { bot: KnowledgeBot; job_mapping_id: string | null; heading: KnowledgeHeading; question: string | null; body: string; source_question_id?: string | null }
export interface KnowledgeItemEdit { bot: KnowledgeBot; job_mapping_id: string | null; heading: KnowledgeHeading; question: string | null; body: string; expected_version: number }
export interface KnowledgeVersionBody { expected_version: number }
export interface KnowledgeRestoreBody { revision_id: string; expected_version: number }
export interface KnowledgeItemResponse { item: KnowledgeItem; unchanged?: true }

export interface KnowledgeSettings { enabled: boolean; pay_allowed: boolean; website: string | null; ta_access: boolean; version: number; updated_at: string | null; updated_by_name: string | null }
export interface KnowledgeSettingsWrite { enabled: boolean; pay_allowed: boolean; website: string | null; ta_access: boolean; expected_version: number }
export interface KnowledgeJob { id: string; name: string; status: string }
export interface KnowledgePool { bot: 'christy' | 'lexy'; job_mapping_id: string | null; items: number; chars: number }
export interface KnowledgeLimits { max_items: number; max_chars: number; body_max: number; pay_body_max: number; question_max: number }
export type KnowledgeOverview =
  | { armed: false }
  | { armed: true; deployed: boolean; role: 'admin' | 'interviewer'; settings: KnowledgeSettings; counts: { draft: number; live: number; live_with_changes: number; archived: number };
      jobs: KnowledgeJob[]; pools: KnowledgePool[]; limits: KnowledgeLimits; open_questions: number;
      /** M067: admins only, and only while WHATSAPP_SOURCES_ENABLED is on. No key = no Sources tab. The same as `SourcesSummary` (whatsapp-sources-types.ts). */
      sources?: { armed: true; deployed: boolean; enabled: boolean; in_use: boolean; waiting: number | null; needs_review: number | null; page_changed: number | null; cannot_check: number | null } };

export interface KnowledgeRevision {
  id: string; item_id: string; item_version: number; action: 'create' | 'edit' | 'make_live' | 'archive' | 'restore'; at: string;
  actor_name: string | null; bot: KnowledgeBot; job_mapping_id: string | null; job_title: string | null; heading: KnowledgeHeading;
  question: string | null; body: string; status: KnowledgeStatus; restored_from: string | null;
  previous: { question: string | null; body: string } | null;
}
export interface KnowledgeHistory { items: KnowledgeRevision[]; next_cursor: string | null }

export interface KnowledgeCheckBody { heading: KnowledgeHeading; bot: KnowledgeBot; question: string | null; body: string }
/** `about`: only on the database's own `person_name` (API fix round): the name is the source candidate's, not a team member's. */
export interface KnowledgeBlock { reason: KnowledgeBlockReason; field: 'question' | 'body'; message: string; about?: 'candidate_name' }
export interface KnowledgeCheckResult { blocked: KnowledgeBlock[] }

export interface KnowledgeQuestionRef { id: string; bot: 'christy' | 'lexy'; job_mapping_id: string | null; job_title: string | null; created_at: string }
export interface KnowledgeQuestionGroup { topic: KnowledgeTopic; heading: KnowledgeHeading; count: number; candidates: number; christy: number; lexy: number; last_at: string; questions: KnowledgeQuestionRef[] }
export interface KnowledgeQuestionList { since: string; total: number; groups: KnowledgeQuestionGroup[] }
export interface KnowledgeQuestionWords { id: string; bot: 'christy' | 'lexy'; topic: KnowledgeTopic; heading: KnowledgeHeading; job_title: string | null; created_at: string; text: string | null }

export interface KnowledgeTryRequest {
  bot: 'christy' | 'lexy'; job_mapping_id: string | null; use: 'draft' | 'live';
  christy_situation?: 'warm_before_call' | 'cold_waiting' | 'cold_said_yes'; tap?: boolean;
  lexy_status?: 'not_booked' | 'booked' | 'interviewed';
  chat: Array<{ from: 'candidate' | 'bot'; text: string }>;
}
/**
 * One WhatsApp message exactly as the candidate gets it (API fix round). `by`: 'bot' = it holds the model's
 * checked words (code may have added a no-detail, pay or website line to it), 'code' = the system wrote all
 * of it (a fixed line). `kind`: what it is. `buttons`: labels under it. `sample`: it holds a sample value (the
 * booking page address) and `note` says so. `note`: a plain line for the tester. `added`: lines the system
 * added at its end.
 */
export interface KnowledgeTryMessage {
  by: 'bot' | 'code'; text: string;
  kind: 'chat' | 'no_detail' | 'fallback' | 'confirm' | 'call_now_offer' | 'booking_link';
  buttons?: string[]; sample?: true; note?: string; added?: Array<'pay' | 'website'>;
}
export interface KnowledgeTryResponse {
  outcome: 'reply' | 'no_detail' | 'buttons' | 'call_now_offer' | 'booking_link' | 'fallback';
  messages: KnowledgeTryMessage[];
  items_given: Array<{ id: string; heading: KnowledgeHeading; label: string }>;
  pay_item_id: string | null; website_sent: boolean;
  dropped: Array<{ text: string; reason: string; message: string }>;
  would_list_question: boolean; ms: number; prompt_version: string; enabled: boolean;
  /** Plain words: why the Pay text went or did not go (pay off in Settings, no Pay text for this job, not a pay question, already sent). */
  pay_reason: string;
  /** Plain words: why the website line went or did not go. */
  website_reason: string;
  /** Plain words: why the bot sent its standard fallback line; null when it did not. */
  fallback_reason: string | null;
  /**
   * Quality round: `pay_reason` as a stable code. 'sent'; 'off' (pay off in Settings); 'no_item' (no Pay text for
   * this bot and job); 'repeat' (an earlier bot message had it); 'held' (a pay question, but the bot answered with
   * a confirmation or its standard line); 'not_asked' (not a pay question).
   */
  pay_code: 'sent' | 'off' | 'no_item' | 'repeat' | 'held' | 'not_asked';
  /** Quality round: the candidate's last message is a pay question (whatever the settings). */
  pay_asked: boolean;
  /** M067, admins while Sources is on: the source and section the bot says it used. Empty: none. Absent: no sources were read. */
  answer_from?: Array<{ source: string; section: string }>;
  /** M067: the sources could not be read this time, so the bot answered without them. */
  sources_unread?: true;
}

export interface KnowledgeError {
  error: 'invalid_request' | 'admin_only' | 'forbidden_scope' | 'not_found' | 'version_conflict' | 'invalid_state'
    | 'blocked_text' | 'over_limit' | 'not_armed' | 'knowledge_unavailable';
  field?: 'website'; needs?: 'admin'; what?: 'item' | 'job' | 'revision' | 'question'; version?: number;
  reasons?: KnowledgeBlock[]; reason?: 'pool' | 'too_many_items'; bot?: 'christy' | 'lexy'; job_mapping_id?: string | null;
  items?: number; chars?: number; max_items?: number; max_chars?: number;
}
