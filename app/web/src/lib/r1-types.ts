/**
 * Wire types for the R1 (WebRTC sales role-play) HR surfaces.
 *
 * Kept out of `types.ts` so the R1 lane stays one self-contained unit: the
 * routes they describe live in `app/api/src/routes/r1.ts` (PR-2) and
 * `r1-hr.ts` (PR-7). Every field the API may add later is optional here, so
 * an older or newer API never makes the page throw.
 */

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

/** `transcript_turns.phase` (0116). Null on a turn from before phases, or one the worker did not tag. */
export type R1TurnPhase =
  | 'opening'
  | 'icebreaker'
  | 'transition'
  | 'roleplay'
  | 'aside'
  | 'roleplay_exit'
  | 'wrapup'
  | 'closing';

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

export interface R1ReviewAssessment {
  id: string;
  /** The attempt this was scored from: evidence turns belong to that attempt. */
  session_id: string;
  recommendation: R1Recommendation | null;
  /** `human_review` is stored as NULL in the column, so it is only here. */
  raw_recommendation: string | null;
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
}

/**
 * One `call_maps` entry, as the API is expected to send it (S06). Every field is checked before use.
 *
 * TO RECONCILE WITH S06. The web was built before the API projection, against the S02 event contract
 * (`app/api/src/lib/r1/call-map.ts`) and design section 7. These names are the web's assumptions, not
 * yet served by any API; S06 must send them as written or change `lib/r1-staged-review.ts` with them:
 * - Entry: `session_id`, `mode: 'staged_v1'`, `map` (the final map, or null), `quotes`, optional
 *   `withheld: true`. The design names only `{session_id, mode, map, quotes}`.
 * - Quote: `{seq, turn_index, text, session_id?}`, keyed by the map event's `seq`, the candidate's
 *   role-play turn, at most 240 characters (the web drops one over 300, and both of two for one `seq`).
 * - Map: `complete: true` for a finished map (S02's parser accepts only `false`), `truncated`,
 *   `overflow_counts` (any count above zero reads "aggregated"), and `enrolment.{outcome,
 *   condition_ids, ask_turn_index}`.
 * - `fact_summary[]`: `fact_id`, `discovery_source` (the worker tracker's `unprompted | after_reveal |
 *   after_hint | volunteered | not_reached`), `max_hint_strength` (1-3), `first_probe_turn_index`. The
 *   tracker's own `first_probe_turn` is an engine turn: the map must carry the transcript index.
 * - Events: the S02 kinds and fields; `stage_entered`/`stage_exited` `turn_index` places a stage on
 *   the recording, and `pricing_branch_selected.evidence_turn_indices` the facts its path rests on.
 * - `assessment.r1.staged_score`: design section 7's exact shape, components always present with
 *   max 25/40/20/15, `calibrated: false`, `affects_decision: false` (anything else reads as absent).
 * - Join status (`lib/r1/r1-api.ts`): `format.roleplay_mode: 'staged_v1'` and `format.roleplay_minutes`.
 */
export interface R1ReviewCallMapEntry {
  session_id: string;
  mode: 'staged_v1';
  /** The worker's final call map, or null when it was missing or invalid. */
  map: unknown;
  /** Server-resolved candidate quotes for map events, keyed by the event's `seq`. */
  quotes: Array<{ seq: number; turn_index: number; text: string }>;
  /** An appeal blocks decision use: only stage timings are sent. */
  withheld?: boolean;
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
  /** What the scorer did with the round (`human_review`: it would not score it). Null while withheld. */
  status_write?: string | null;
  /** On the staff notice, which promises no decision use. Absent from an older API. */
  is_staff_dry_run?: boolean;
  created_at: string;
  created_by?: string;
  /** One entry per attempt. Absent from an older API, and when the list could not read them. */
  attempts?: R1ListedAttempt[];
  /** How the candidate joins (0142). Absent until the API sends it, and read as a browser round then. */
  channel?: R1RoundChannel | null;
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
}

/** The only body `POST /api/candidates/:id/interview-rounds` accepts. */
export interface R1SendInput {
  /** HR attests the candidate is located in India (D14). Must be literally true. */
  india_location_attested: true;
}

/** 201 body. `join_url` is returned exactly once; the server keeps only a digest. */
export interface R1SendResponse {
  id: string;
  status: R1RoundStatus;
  expires_at: string;
  join_url: string;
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
}

/** `GET /api/admin/r1/settings` (200) and `PUT` (200, without `runtime`). */
export interface R1SettingsResponse extends R1Settings {
  runtime?: R1RuntimeStatus;
  /**
   * GET only, read-only: the browser worker machines admission counts. Null when the API could
   * not read it; absent from an older API.
   */
  browser_worker_pool_size?: number | null;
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
>;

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
