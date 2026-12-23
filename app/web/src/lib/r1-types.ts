/**
 * Wire types for the R1 (WebRTC sales role-play) HR surfaces.
 *
 * Kept out of `types.ts` so the R1 lane stays one self-contained unit: the
 * routes they describe live in `app/api/src/routes/r1.ts` (PR-2) and
 * `r1-hr.ts` (PR-7). Every field the API may add later is optional here, so
 * an older or newer API never makes the page throw.
 */
import type { ReviewMark } from '../types';

/** `interview_rounds.status` (0115 CHECK). */
export type R1RoundStatus = 'invited' | 'in_progress' | 'completed' | 'expired' | 'cancelled';

/** `interview_rounds.channel` (0142): how the candidate joins, our browser link or Google Meet. */
export type R1RoundChannel = 'browser' | 'meet';

/** `interview_rounds.recommendation` (0115 CHECK). Written by the scorer (PR-5). */
export type R1Recommendation = 'advance' | 'hold' | 'reject';

/**
 * What a recording is, as the API reports it (IMPLEMENTER-RULES C6). `none` is "no row": nothing was
 * recorded (or nothing is known yet). A value this build does not know is read as unknown and never
 * becomes a player (see `lib/r1-recording.ts`).
 */
export type R1RecordingState =
  | 'none'
  | 'recording'
  | 'processing'
  | 'ready'
  | 'partial'
  | 'failed'
  | 'deleted';

/**
 * One attempt's recording as shown WITHOUT minting a URL. Never carries a URL, key, bucket or hash.
 * Every field the API may add later is optional, so an older or newer API never makes the page throw.
 */
export interface R1RecordingSummary {
  state: R1RecordingState;
  /** Why the recording is not a plain full one (vocabulary: `lib/r1-recording.ts`); null when nothing to say. */
  reason?: string | null;
  /** `split` = a recovered video file plus a separate audio file. Null unless ready or partial. */
  mode?: 'single' | 'split' | null;
  /** False = audio only (render an audio element, never a black video box). */
  has_video?: boolean | null;
  /** Epoch ms of media time 0, the anchor for transcript click-to-seek. */
  started_at_ms?: number | null;
  duration_ms?: number | null;
  camera_off_ms?: number | null;
  degraded_at_ms?: number | null;
  /** ISO. When the recording is deleted for retention. */
  retention_until?: string | null;
  /** ISO. */
  deleted_at?: string | null;
  /**
   * A Google Meet interview's video (0155): `ready` (it is what plays), `pending` (still being saved;
   * the audio plays meanwhile) or `unavailable` (the audio plays instead). Absent when there is none.
   */
  meet_video?: 'pending' | 'ready' | 'unavailable';
  /**
   * M044 (0174): what the stored Meet video shows, sent only with a ready one, and only once the
   * recording lane has said it. Absent for every interview before it. Read by `meetVideoLine`, which
   * says nothing about a word this build does not know.
   */
  meet_video_content?: string | null;
  /**
   * The stored Meet video's own size in pixels (0155 facts scan); null when unknown. Not shown on the
   * Recording tab: every stored file is 1280x720 (the Integrity tab says the stored size beside the source).
   */
  meet_video_width?: number | null;
  meet_video_height?: number | null;
  /** Reserved: a measured correction to the media timeline, in ms. The API omits it today. */
  timeline_offset_ms?: number | null;
}

/** One attempt of an R1 round (`attempts[]` of the rounds list), ordered by attempt number. */
export interface R1AttemptSummary {
  session_id: string;
  attempt_number: number;
  /** Whether the attempt counts against the candidate's allowance. */
  counted: boolean;
  outcome?: string | null;
  recording: R1RecordingSummary;
}

/* ── The review page: `GET /api/interview-rounds/:id/review` ──────────── */

/**
 * `transcript_turns.phase` (0116). Null on a turn from before phases, or one the worker did not tag.
 * `intro`, `qualify` and `core` are a structured interview's own phases (0234).
 */
export type R1TurnPhase =
  | 'opening'
  | 'icebreaker'
  | 'transition'
  | 'roleplay'
  | 'aside'
  | 'roleplay_exit'
  | 'wrapup'
  | 'closing'
  | 'intro'
  | 'qualify'
  | 'core';

export interface R1ReviewTurn {
  turn_index: number;
  speaker: 'bot' | 'candidate';
  text: string;
  /** Epoch ms, worker clock. Null: the turn was saved without a time. */
  turn_started_at_ms: number | null;
  /**
   * 0136. Epoch ms, same clock. Null on an older turn, and whenever the end was not known. Not exact on a
   * cut AI line: it is the latest the audio can have stopped, so it can run late by the line's silence.
   */
  turn_ended_at_ms?: number | null;
  /** 0136. Which voice spoke an AI turn. Null on an older turn, or one the worker could not tie to a voice. */
  ai_voice?: 'interviewer' | 'learner' | null;
  /** 0136. Audio played for an AI turn. Never a way to work out its end. */
  ai_played_ms?: number | null;
  is_gate: boolean;
  phase: R1TurnPhase | null;
  interrupted: boolean;
}

export interface R1ReviewAttempt extends R1AttemptSummary {
  persona_id: string;
  persona_label: string | null;
  /** Null when the worker's log does not name the learner: the page says "AI learner". */
  learner_name: string | null;
  session_status: string | null;
  started_at: string | null;
  ended_at: string | null;
  /** Consent was withdrawn or declined after this attempt: its recording is gone and its transcript hidden. */
  consent_withdrawn: boolean;
  transcript_hidden: boolean;
  /** The interview has not ended: `turns` stays empty until it has. */
  in_progress: boolean;
  turns: R1ReviewTurn[];
}

export interface R1ReviewEvidence {
  turn_index: number;
  quote: string;
}

export interface R1ReviewMetric {
  metric_id: string;
  name: string | null;
  weight_bps: number | null;
  /** 1-4. Null: insufficient evidence. */
  score: number | null;
  evidence_status: string | null;
  rationale: string | null;
  evidence: R1ReviewEvidence[];
}

/**
 * What a result reads as (API lib/r1/verdict.ts `r1ShownVerdict`, owner 2026-11-26 / 2026-12-02): a verdict
 * and overall (with a has-warnings flag when a check failed), "not enough role-play" below the floor of
 * `min_turns` qualifying candidate turns, or not scored. `source` `stored`: a result written before the
 * rule, shown by display only.
 */
export interface R1ShownResult {
  /** `cut_short`: a structured interview with too little answered to rate (no verdict, no overall). */
  state: 'verdict' | 'not_enough_roleplay' | 'not_scored' | 'cut_short';
  recommendation: R1Recommendation | null;
  overall: number | null;
  source: 'decided' | 'stored' | null;
  has_warnings: boolean;
  qualifying_turns: number | null;
  min_turns: number;
  /**
   * Present (true) only on a structured interview's result: the lists show its verdict word, never a
   * number (design v3, m15). Absent on every role-play result.
   */
  structured?: true;
}

export interface R1ReviewAssessment {
  id: string;
  /** The attempt this was scored from: evidence turns belong to that attempt. */
  session_id: string;
  recommendation: R1Recommendation | null;
  /** `human_review` is stored as NULL in the column, so it is only here. */
  raw_recommendation: string | null;
  /** What the page shows. Absent from an older API: the page then reads the round as before. */
  shown?: R1ShownResult;
  overall_score: number | null;
  scoring_status: string | null;
  score_scale_max: number | null;
  created_at: string | null;
  metric_results: R1ReviewMetric[];
  r1: {
    outcome: string | null;
    valid: boolean | null;
    code: string | null;
    gate: { passed?: boolean; failures?: string[] } | null;
    administration_quality: { status?: string; failures?: string[] } | null;
    agreement: { runs_agree?: boolean; disagreement?: number | null } | null;
    thresholds: { advance?: number; hold?: number } | null;
    /**
     * M037: the staged role-play's second, uncalibrated score (`raw.r1.staged_score`). Absent on a
     * legacy attempt and from an older API. It is read through `stagedScoreOf` (`lib/r1-staged-review.ts`):
     * anything malformed is read as absent, so the page renders exactly as it does today.
     */
    staged_score?: unknown;
  };
}

export interface R1ReviewEvent {
  session_id: string;
  event_type: string;
  turn_index: number | null;
  family_id: string | null;
  need: string | null;
  kind: string | null;
  created_at: string | null;
}

export interface R1ReviewResumeRole {
  title?: string;
  employer?: string;
  period?: string;
  highlights?: string[];
}

export interface R1ReviewResume {
  summary?: string;
  current_role?: string;
  recent_role?: R1ReviewResumeRole;
  prior_roles?: R1ReviewResumeRole[];
  career_highlights?: string[];
  education?: string[];
  certifications?: string[];
}

export interface R1ReviewRubricMetric {
  key: string;
  name: string;
  weight_bps: number;
  levels: Record<string, string>;
}

export interface R1ReviewRound {
  id: string;
  candidate_id: string;
  status: R1RoundStatus;
  expires_at: string;
  attempts_allowed: number;
  attempts_counted: number;
  recommendation: R1Recommendation | null;
  overall: number | null;
  status_write: string | null;
  pending_reject_until: string | null;
  /** True while an appeal blocks decision use: the nulls mean withheld, not unscored. */
  scores_withheld: boolean;
  is_staff_dry_run: boolean;
  created_at: string;
  created_by: string;
  /** How the candidate joins (0142). Absent until the API sends it, and read as a browser round then. */
  channel?: R1RoundChannel | null;
  /**
   * 0171: who marked the round reviewed. `stale`: made before a newer attempt finished, so the page reads
   * it as not reviewed. Absent on an older API or when it could not be read: no review control then.
   */
  review_mark?: R1ReviewMark | null;
}

export interface R1ReviewMark extends ReviewMark {
  attempt_session_id: string | null;
  stale: boolean;
}

export interface R1ReviewResponse {
  round: R1ReviewRound;
  candidate: {
    id: string;
    name: string | null;
    role_title: string | null;
    skills: string[];
    experience_years: number | null;
    resume: R1ReviewResume | null;
  };
  /** In the order they started. A restart shares its `attempt_number`, so `session_id` tells them apart. */
  attempts: R1ReviewAttempt[];
  /** The assessment that decided the round: a later attempt replaces an earlier one (0122). */
  assessment: R1ReviewAssessment | null;
  /** The newest scorecard of each attempt `assessment` is not from. Absent from an older API. */
  replaced_assessments?: R1ReviewAssessment[];
  events: R1ReviewEvent[];
  /** The candidate's newest phone assessment: one line of context. Null when there is none to show. */
  phone_screening: {
    recommendation: string | null;
    overall_score: number | null;
    created_at: string | null;
    /** `insufficient`: the score is held. */
    evidence_grade: string | null;
    /** `incomplete_evidence`: the score is provisional. */
    scoring_status: string | null;
  } | null;
  rubric: R1ReviewRubricMetric[];
  /**
   * M037: one entry per staged attempt, keyed by session. Absent (or no entry for an attempt) means that
   * attempt is legacy. Read only through `stagedCallMapFor` (`lib/r1-staged-review.ts`), which checks every
   * field and reads anything it does not understand as "unavailable", never as a crash.
   */
  call_maps?: unknown;
  /**
   * Structured Lexy bots (design v3, 1.3 and 6.6): present only for a round tied or pinned to a
   * structured interview bot; absent for every role-play round. Read only through
   * `readStructuredReview` (`lib/r1-review.ts`), which checks every field and skips what it does not
   * understand, never as a crash.
   */
  structured?: R1StructuredReview;
}

/* ── A structured interview's result (`structured` on the review) ────── */

/** A topic's five-level signal. */
export type R1StructuredSignal = 'strong_no' | 'no' | 'mixed' | 'yes' | 'strong_yes';

export interface R1StructuredEvidence {
  turn_index: number;
  quote: string;
  /** A candidate turn of the same block, outside the topic's own turns. */
  outside_topic?: boolean;
}

/**
 * One topic as the review sends it (API `lib/r1/structured/review.ts`). `weight_bps`, `requirements`,
 * `pass_rule`, `question`, `levels` and `levels_source` are sent to staff only.
 */
export interface R1StructuredTopic {
  topic_id: string;
  title: string;
  kind?: string | null;
  block?: 'qualify' | 'core';
  section_id?: string | null;
  section_title?: string | null;
  status?: string | null;
  rated?: boolean;
  level?: number | null;
  signal?: R1StructuredSignal | null;
  signal_word?: string | null;
  criteria?: string | null;
  confirmed?: boolean;
  result?: 'passed' | 'not_met' | 'not_clear' | null;
  live_gate?: string | null;
  rationale?: string | null;
  evidence?: R1StructuredEvidence[];
  follow_ups?: number | null;
  depth_planned?: string | null;
  depth_used?: string | null;
  flags?: string[];
  weight_bps?: number | null;
  requirements?: string;
  pass_rule?: string;
  question?: string;
  levels?: Partial<Record<R1StructuredSignal, string>>;
  levels_source?: 'topic' | 'general';
}

export interface R1StructuredSection {
  section_id?: string | null;
  title?: string | null;
  /** Staff only. */
  goal?: string;
  topics?: R1StructuredTopic[];
}

export interface R1StructuredReview {
  bot?: { id?: string | null; name?: string | null; version?: number | null; version_id?: string | null; scorecard_sha?: string | null };
  role_name?: string | null;
  state?: 'pending' | 'withheld' | 'verdict' | 'cut_short' | 'not_scored';
  outcome?: string | null;
  recommendation?: R1Recommendation | null;
  verdict_word?: string | null;
  overall?: number | null;
  reasons?: Array<{ code: string; text: string; topic_id?: string }>;
  coverage?: { rated?: number; scored?: number; eligible?: number; answered?: number; pct?: number | null } | null;
  warnings?: string[];
  cut_short?: boolean;
  must_haves?: R1StructuredTopic[];
  sections?: R1StructuredSection[];
  skipped?: Array<{ topic_id: string; title: string; status: string }>;
  audit?: Array<{ turn_index: number; flags: string[] }>;
  audit_note?: string | null;
}

/**
 * One `call_maps` entry, exactly as the API's review projection sends it (`R1ReviewCallMap` and
 * `R1CallMapQuote` in app/api/src/lib/r1/call-map.ts, built by `projectR1CallMap`). The API is the
 * contract; the web reads it only through `stagedCallMapFor`, which checks every field and reads anything
 * it does not understand as "unavailable" or skips it, never as a crash.
 * - `status`: `complete` (a finalized map), `incomplete` (no final map yet: the startup map, or `map`
 *   null when only the API's marker exists) or `invalid` (the authenticated rows disagree; `map` null).
 * - `withheld`: an appeal blocks decision use. `map` then keeps only the stage events, `budget`,
 *   `unreached_stages` and `moves`, and `quotes` is empty.
 * - `map`: the parsed `R1CallMap` (schema 1): `events` (each `{seq, kind, stage_id, r_sec, s_sec,
 *   turn_index}` plus its kind's fields; `turn_index` is the transcript row, a learner row for her cues,
 *   hints, reveals and outcome line, a candidate row otherwise), and on a finalized map `budget`,
 *   `unreached_stages`, `moves`, `fact_summary`, `objection_summary`, `score_evidence`, `enrolment`,
 *   `judge` and `overflow_counts`. Clocks are seconds on the role-play clock (`r_sec`).
 * - `quotes`: candidate words resolved on the server for `fact_probed`, `answer_classified`, `red_flag`
 *   and `enrol_asked` events, keyed by the event's `seq`.
 * The second score is `assessment.r1.staged_score` (`R1StagedScore` in staged-score.ts, version
 * `m037-v1`). The join page's staged length (`format.roleplay_mode`, `format.roleplay_minutes`) is not
 * sent by the API yet: until it is, every round reads as legacy there.
 */
export interface R1ReviewCallMapEntry {
  session_id: string;
  mode: 'staged_v1';
  status: 'complete' | 'incomplete' | 'invalid';
  withheld: boolean;
  /** The worker's call map, or null when it was invalid or never posted. */
  map: unknown;
  quotes: Array<{
    /** The `seq` of the map event this quote evidences. */
    seq: number;
    turn_index: number;
    /** Verbatim, at most 240 code points cut on a word boundary, with a trailing ellipsis when clipped. */
    quote: string;
    clipped: boolean;
    /** No span was recorded: the bounded whole candidate turn, never a made-up excerpt. */
    whole_turn: boolean;
  }>;
}

/** 200 body of `POST /api/interview-rounds/:id/cancel-pending-reject`. */
export interface R1CancelPendingRejectResponse {
  ok: true;
  /** The override monitor switched auto-status off: more than 10% of the last 20 were overridden. */
  auto_status_disabled: boolean;
}

/**
 * 200 body of `GET /api/interview-rounds/:id/recording?session_id=`: the summary, and (only for a
 * ready or partial recording) short-lived URLs. A single recording has `url`; a recovered pair has
 * `video_url` (MP4, shown muted) and `audio_url`. `expires_in_sec` is relative on purpose: a staff
 * laptop's clock cannot expire a link early or late.
 */
export interface R1RecordingPlayback extends R1RecordingSummary {
  url?: string;
  content_type?: string;
  video_url?: string;
  audio_url?: string;
  video_content_type?: string;
  audio_content_type?: string;
  expires_in_sec?: number;
}

/** One row of `GET /api/candidates/:id/interview-rounds`. */
export interface R1Round {
  id: string;
  status: R1RoundStatus;
  expires_at: string;
  attempts_allowed: number;
  attempts_counted: number;
  /** Null until the scorer has produced a gated result (PR-5), and while an appeal blocks decision use. */
  recommendation: R1Recommendation | null;
  /** 0-100, null until scored, and while an appeal blocks decision use. */
  overall: number | null;
  /** True while an appeal blocks decision use: the nulls above mean withheld, not unscored. Absent otherwise. */
  scores_withheld?: boolean;
  /**
   * The R1 interview's own status (0156; `lib/r1-own-status.ts`), and what the scorer did with the round
   * (`human_review`: it would not score it). Never the candidate's screening status. Null while withheld.
   */
  status_write?: string | null;
  /** When a pending R1 reject closes (`status_write` = `pending_reject`). Null otherwise and while withheld. */
  pending_reject_until?: string | null;
  /** On the staff notice, which promises no decision use. Absent from an older API. */
  is_staff_dry_run?: boolean;
  created_at: string;
  created_by?: string;
  /** One entry per attempt. Absent from an older API, and when the list could not read them. */
  attempts?: R1ListedAttempt[];
  /** How the candidate joins (0142). Absent until the API sends it, and read as a browser round then. */
  channel?: R1RoundChannel | null;
  /** What the round's result reads as. Null: no assessment yet. Absent from an older API, while withheld, or when unread. */
  result?: R1ShownResult | null;
  /**
   * Structured Lexy bots: the interview bot a round is tied to or ran on; `version` is null until the
   * round is pinned at its first admission. Absent on every role-play round.
   */
  bot?: { id: string; name: string; version: number | null } | null;
}

export interface R1RoundsResponse {
  rounds: R1Round[];
}

/* ── The queue: `GET /api/interview-rounds` ───────────────────────────── */

/** What each view holds is the API's definition (`lib/r1/queue.ts`, and the OpenAPI entry). */
export type R1QueueView = 'to-review' | 'in-progress' | 'reviewed' | 'all';
export type R1QueueSort = 'oldest' | 'newest';

export interface R1QueueQuery {
  view?: R1QueueView;
  sort?: R1QueueSort;
  page?: number;
  pageSize?: number;
  /** Part of the candidate's name. */
  search?: string;
  /** Also list staff dry runs, which are hidden otherwise. */
  includeDryRuns?: boolean;
}

/** An attempt on a list of rounds, the queue's and the candidate's alike. */
export interface R1ListedAttempt extends R1AttemptSummary {
  /** The interview has not ended. */
  in_progress: boolean;
  session_status: string | null;
  started_at: string | null;
  ended_at: string | null;
  /** Consent was withdrawn or declined after this attempt, which stops its scoring. */
  consent_withdrawn: boolean;
}

/** One row. While `scores_withheld` is true the result fields are null: withheld, not unscored. */
export interface R1QueueRound {
  id: string;
  candidate_id: string;
  candidate_name: string | null;
  status: R1RoundStatus;
  expires_at: string | null;
  attempts_allowed: number;
  attempts_counted: number;
  recommendation: R1Recommendation | null;
  overall: number | null;
  status_write: string | null;
  pending_reject_until: string | null;
  scores_withheld: boolean;
  is_staff_dry_run: boolean;
  created_at: string;
  attempts: R1ListedAttempt[];
  /** How the candidate joins (0142). Absent until the API sends it, and read as a browser round then. */
  channel?: R1RoundChannel | null;
  /** What the round's result reads as. Null: no assessment, or withheld. Absent from an older API. */
  result?: R1ShownResult | null;
  /** 0171: who marked the round reviewed, or null. Absent from an older API, or when the marks were not read. */
  review_mark?: ReviewMark | null;
  /** Structured Lexy bots: the interview bot's name. Absent on every role-play row. */
  bot_name?: string | null;
}

export interface R1QueueResponse {
  view: R1QueueView;
  sort: R1QueueSort;
  /** The page this is: a page past the end answers the last one. */
  page: number;
  page_size: number;
  total: number;
  rounds: R1QueueRound[];
  /** False on a server that does not run R1. */
  r1_deployed: boolean;
  /**
   * 0171: each view's size. Present when the views follow review marks (To review = Not reviewed): an
   * object on a list, null on a search (no count per keystroke; the page keeps its last counts). Absent
   * from an older API, or when the marks could not be read, and the page then keeps its older words.
   */
  counts?: Record<R1QueueView, number> | null;
}

/** The only body `POST /api/candidates/:id/interview-rounds` accepts. */
export interface R1SendInput {
  /** HR attests the candidate is located in India (D14). Must be literally true. */
  india_location_attested: true;
  /**
   * Structured Lexy bots: a live interview bot chosen in the send dialog. Never sent for the mock call,
   * so a mock-call send is exactly today's body.
   */
  r1_bot_id?: string;
}

/** `GET /api/r1-bots/suggest?candidate_id=`: the send dialog's default interview. */
export interface R1BotSuggestion {
  bot: { id: string; name: string; version: number | null } | null;
  /** `job_bot`, `no_ashby_job`, `job_has_no_bot`, `bot_not_live` or `structured_off`. */
  reason: string;
}

/** 201 body. `join_url` is returned exactly once; the server keeps only a digest. */
export interface R1SendResponse {
  id: string;
  status: R1RoundStatus;
  expires_at: string;
  join_url: string;
  /**
   * Structured Lexy bots: present only when the request named `r1_bot_id`, structured interviews are on and
   * the round was tied to that bot (`name` may be null). Absent in every other case: a send that named a
   * bot and gets no `bot` back was made as the mock call (`r1SendFellBackToMockCall`).
   */
  bot?: { id: string; name: string | null } | null;
}

/** 200 body of `POST /api/interview-rounds/:id/reissue`. */
export interface R1ReissueResponse {
  id: string;
  join_url: string;
}

/** 200 body of `POST /api/interview-rounds/:id/{cancel,grant-retake}`. */
export interface R1OkResponse {
  ok: true;
}

/**
 * Why the Send R1 card is, or is not, usable. See `routes/r1-hr.ts`.
 * `not_deployed` is the API process's own `R1_ENABLED` being off; `disabled` is
 * the admin's database switch. Only the second is fixable in R1 settings.
 */
export type R1AvailabilityState =
  | 'ready'
  | 'not_deployed'
  | 'disabled'
  | 'paused'
  | 'capacity_exhausted'
  | 'role_not_configured'
  | 'config_invalid';

export interface R1AvailabilityResponse {
  state: R1AvailabilityState;
  /** Minutes a send reserves from the monthly allowance. */
  hold_minutes: number;
}

/** `r1_settings` singleton as returned by the admin routes. */
export interface R1Settings {
  enabled: boolean;
  paused: boolean;
  auto_status_enabled: boolean;
  monthly_cap_minutes: number;
  pause_line_minutes: number;
  admission_hold_minutes?: number;
  advance_threshold: number;
  hold_threshold: number;
  livekit_target: 'cloud' | 'r1';
  /**
   * The most live R1 interviews the self-hosted target admits at once (0131, 1..15, default 1).
   * Admission caps it at the browser worker pool; Cloud admits one whatever it says. Absent from
   * an older API, which is read as 1.
   */
  max_concurrent_sessions?: number;
  dashboard_minutes: number;
  dashboard_read_at: string | null;
  updated_at?: string;
  updated_by?: string | null;
}

/** The API process's own R1 switch (`R1_ENABLED`); the database switch is separate. */
export interface R1RuntimeStatus {
  enabled: boolean;
  status: 'enabled' | 'disabled' | 'invalid';
  reason?: string;
  /**
   * M044 R26, GET only: the API's integrity system switch (`R1_MEET_INTEGRITY`), `off`, `staff`, `observe`
   * or `on`. Absent from an older API. Read only through `readIntegrityMode`.
   */
  integrity_mode?: unknown;
}

/** `GET /api/admin/r1/settings` (200) and `PUT` (200, without `runtime`). */
export interface R1SettingsResponse extends R1Settings {
  runtime?: R1RuntimeStatus;
  /**
   * GET only, read-only: the browser worker machines admission counts. Null when the API could
   * not read it; absent from an older API.
   */
  browser_worker_pool_size?: number | null;
  /**
   * M044 (contracts 9.4): the integrity rule settings, keyed by rule id. Read only through
   * `readIntegrityRules`; absent from an API that does not have them yet.
   */
  integrity_rules?: unknown;
}

/** The fields `PUT /api/admin/r1/settings` accepts; send only what changed. */
export type R1SettingsPatch = Partial<
  Pick<
    R1Settings,
    | 'enabled'
    | 'paused'
    | 'auto_status_enabled'
    | 'monthly_cap_minutes'
    | 'pause_line_minutes'
    | 'advance_threshold'
    | 'hold_threshold'
    | 'max_concurrent_sessions'
    | 'dashboard_minutes'
    | 'dashboard_read_at'
  >
> & {
  /** M044 (9.4): only the changed rules, each sent whole (`integrityRulesPatch`). */
  integrity_rules?: Record<string, Record<string, unknown>>;
};

/**
 * `GET /api/admin/r1/usage`: the current UTC month.
 *
 * The capacity figures are the 0119 capacity snapshot's own (the one function
 * Send and admission also call), not a second formula:
 *  - `committed_minutes` is R1's committed minutes (the larger of the booked and
 *    the estimated minutes, plus the links held) against the R1 ALLOCATION,
 *    `monthly_cap_minutes`, in both LiveKit targets. `r1_headroom_minutes` is
 *    what is left of it.
 *  - `guard_minutes` is the shared Cloud pool (phone, legacy browser and R1),
 *    checked against `pause_line_minutes` ONLY when `pool_check_applies` (the
 *    cloud target, Mode B). On the r1 target (Mode A, self-hosted) R1 spends no
 *    Cloud minutes, so the pool figures are informational and gate nothing.
 *  - `sends_left` is the whole sends that fit now under the limits that apply.
 *
 * The fields added with the snapshot are optional here, so an older API never
 * makes the page throw.
 */
export interface R1UsageResponse {
  month_start: string;
  monthly_cap_minutes: number;
  pause_line_minutes: number;
  hold_minutes: number;
  dashboard_minutes: number;
  dashboard_read_at: string | null;
  minutes_reserved: number;
  minutes_used: number;
  starts_admitted: number;
  r1_minutes: number;
  phone_minutes: number;
  legacy_browser_minutes: number;
  estimated_minutes: number;
  /** R1 ledger minutes recorded at or after `dashboard_read_at`. Informational since 0119. */
  ledger_since_minutes: number;
  /** The shared Cloud pool as the snapshot guards it; informational on the r1 target. */
  guard_minutes: number;
  /** R1's committed minutes, against the R1 allocation (`monthly_cap_minutes`). */
  committed_minutes: number;
  /** Whole sends that still fit under the limits that apply (never negative). */
  sends_left: number;
  /** `cloud` is Mode B (the pause line gates the pool); `r1` is Mode A (self-hosted). */
  livekit_target?: 'cloud' | 'r1';
  /** True only on the cloud target; absent from an older API, which is read as true. */
  pool_check_applies?: boolean;
  /** The allocation less `committed_minutes`; negative when over it. */
  r1_headroom_minutes?: number;
  pool_committed_minutes?: number;
  /** The pause line less `pool_committed_minutes`; gates a send only on the cloud target. */
  pool_headroom_minutes?: number;
  runtime: R1RuntimeStatus;
}
