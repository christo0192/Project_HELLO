// Domain types matching the backend API contract.

/** One thing a question asks for, as the phone bot listens for it (read-only). */
export interface QuestionPart {
  label: string;
  kind: 'yes_no' | 'figure' | 'named' | 'open';
  when?: { part: number; answer: 'yes' | 'no' };
}

/** A question's parts as `GET /api/roles/:id/question-parts` reports them. */
export interface RoleQuestionPartsEntry {
  id: string;
  status: 'ready' | 'single' | 'failed' | 'none';
  parts?: QuestionPart[];
}

export interface ScreeningQuestion {
  id: string;
  question: string;
  weight: number;
  follow_up_hint?: string;
  /**
   * Rendered as `[MUST ASK] ` in the phone worker's prompt and prioritised
   * when a call runs against its ten-minute budget.
   *
   * The API schema has accepted this for as long as the worker has read it;
   * the web types simply never carried it, so the form silently dropped the
   * flag on every save.
   */
  mandatory?: boolean;
  /**
   * Which compartment of the screening call this question belongs to.
   *
   * Optional: every role authored before compartments existed has none, and an
   * uncategorised question is ungrouped rather than invalid.
   */
  category?: ScreeningCategory;
}

/** The compartments a screening call moves through, in call order. */
export type ScreeningCategory =
  | 'introduction'
  | 'profile_relevance'
  | 'shift_fit'
  | 'stability'
  | 'compensation';

/** What each compartment is called on screen, and what it is for. */
export const SCREENING_CATEGORY_LABELS: Record<ScreeningCategory, string> = {
  introduction: 'Introduction',
  profile_relevance: 'Profile relevance',
  shift_fit: 'Shift fit',
  stability: 'Stability',
  compensation: 'Compensation and notice',
};

/**
 * The compartments whose questions are REWORDED FOR EACH CANDIDATE from their
 * résumé before a phone call.
 *
 * MIRRORS `VARIABLE_CATEGORIES` in `app/api/src/lib/candidate-questions.ts`,
 * which is what `variableSlots` and the per-candidate generator actually use.
 * The web build cannot import it, so `screening-categories-drift.test.ts` reads
 * that file and fails if the two lists differ.
 *
 * Why the form needs it: moving a question into or out of one of these
 * compartments changes whether a candidate hears the recruiter's own words or
 * a version written from their résumé, so the bucket is not only a label.
 */
export const VARIABLE_SCREENING_CATEGORIES: readonly ScreeningCategory[] = [
  'profile_relevance',
  'stability',
];

/** True when questions in this compartment are reworded per candidate. */
export function isPersonalisedCategory(category: ScreeningCategory | undefined): boolean {
  return category != null && VARIABLE_SCREENING_CATEGORIES.includes(category);
}

/**
 * The short tag shown above each question row, in the slot that used to carry
 * the raw id.
 *
 * `q1`, `q2`, `q3` told a recruiter nothing — the ids are ours, minted by the
 * generator, and they say only where a question sits. What someone reviewing a
 * screen wants to know at a glance is which topic it came from, which is
 * exactly what the compartment already records.
 *
 * SHORTER THAN `SCREENING_CATEGORY_LABELS`, on purpose: this renders in an
 * 11px monospace tag, where "Compensation and notice" would wrap and
 * "profile_relevance" reads like a database column. The full label still heads
 * the compartment above; this is the per-row reminder.
 */
export const SCREENING_CATEGORY_TAGS: Record<ScreeningCategory, string> = {
  introduction: 'intro',
  profile_relevance: 'relevance',
  shift_fit: 'shift',
  stability: 'stability',
  compensation: 'pay',
};

/**
 * The tag for one question row: its topic when it has one, and otherwise the
 * id, which is all an older role has.
 *
 * Total over an unknown category for the same reason `sectionHeading` is: the
 * value arrives off the wire and the response is cast, not parsed, so a
 * compartment this build has not shipped must fall back rather than render
 * `undefined`.
 */
export function questionTag(
  category: ScreeningCategory | undefined,
  id: string,
  index: number,
): string {
  return (category && SCREENING_CATEGORY_TAGS[category]) || id || `q${index + 1}`;
}

/**
 * What a run of UNCATEGORISED questions is called, when it follows a
 * compartment.
 *
 * Pressing "Add question" on a compartmented role appends a row with no
 * category, and a role authored before compartments existed is nothing but
 * such rows. The first case needs a break — leaving the new question under
 * "Compensation and notice" would claim it belongs to a compartment it has
 * nothing to do with — and the second needs no heading at all, which is why
 * this is applied on the BOUNDARY rather than to every uncategorised row.
 */
export const UNCATEGORISED_SECTION_LABEL = 'Additional questions';

/**
 * The heading to show above a question, or null for "this row continues the
 * run above it".
 *
 * Total over every input, including a `category` this build does not know.
 * That case is real: the value arrives off the wire, and the response is CAST
 * rather than parsed, so TypeScript cannot see a compartment the API has added
 * and the form has not. Before this function the heading was gated on "the
 * category changed" and the text was looked up separately, so an unknown
 * compartment rendered an EMPTY `<h4>` — invisible on screen, an
 * `empty-heading` violation to a screen reader, and a lie about where the
 * boundary is.
 *
 * WHAT ACTUALLY PREVENTS THAT is returning null here and gating the heading on
 * the RETURN VALUE at the call site. The `?? null` below is type honesty
 * rather than a second guard — `SCREENING_CATEGORY_LABELS` is typed
 * `Record<ScreeningCategory, string>`, so without it this function would
 * promise `string | null` and hand back `undefined`. Removing it changes no
 * rendered output, and saying otherwise would be the kind of comment this
 * repository has been bitten by.
 */
export function sectionHeading(
  category: ScreeningCategory | undefined,
  priorCategory: ScreeningCategory | undefined,
): string | null {
  // Same run — including the all-uncategorised case, where both are undefined
  // on every row and the form stays ungrouped exactly as it was before
  // compartments existed.
  if (category === priorCategory) return null;
  if (category == null) return UNCATEGORISED_SECTION_LABEL;
  return SCREENING_CATEGORY_LABELS[category] ?? null;
}

/**
 * One Ashby job the Candidates page filters by (`GET /api/candidates/ashby-jobs`):
 * a non-archived job mapping, live or paused, of any kind.
 */
export interface CandidateAshbyJob {
  /** `ashby_job_mappings.id`: what a candidate row's `ashby_job_id` carries. */
  id: string;
  /** The job's saved name, trimmed; null when the mapping has none. */
  name: string | null;
  status: 'enabled' | 'paused' | 'drift';
  /** The HIKU role the job screens for; null for an AI Interview mapping. */
  role_id: string | null;
  /**
   * Rubric filter (0183): the metrics the job's agent rates, the active scorecard's first in display
   * order, then retired ones. Empty for a role-less job. ABSENT on an older API or a failed read.
   */
  rubric_metrics?: RubricMetric[];
}

/** One rubric metric a job's agent rates (`GET /api/candidates/ashby-jobs`, 0183). */
export interface RubricMetric {
  key: string;
  name: string;
  /** Percent of the scorecard. */
  weight_pct: number;
  /** Only an older version of the agent's scorecard has it. */
  retired: boolean;
  /**
   * Fingerprint of the metric's definition (instruction and rubric text; never weight, name or order):
   * the active version's, or for a retired metric the newest version's that has it.
   */
  def: string;
}

/**
 * A candidate's latest phone scorecard as the rubric filter reads it (0183): per metric key, the level
 * (1..4, null without evidence) and the fingerprint of the definition it was scored under.
 */
export interface CandidateRubric {
  role_id: string;
  ratings: Record<string, [1 | 2 | 3 | 4 | null, string]>;
}

export interface Role {
  id: string;
  title: string;
  /**
   * Operator-facing internal label for the screening agent (0100).
   *
   * NEVER spoken and never used for routing — `title` is the job the candidate
   * applied for and remains the only name the phone worker reads aloud.
   * Absent on payloads that predate the column.
   */
  agent_name?: string | null;
  jd: string;
  required_skills: string[];
  screening_template: ScreeningQuestion[];
  interviewer_instructions?: string;
  /**
   * 0168: the phone opening interest check for this agent. Absent on payloads
   * that predate the column (treated as off).
   */
  interest_check?: boolean;
  /**
   * 0169: the phone bot type, chosen first in the agent editor. null / absent =
   * not chosen (today's call). `interest_check` mirrors (bot_type === 'cold').
   */
  bot_type?: BotType | null;
  is_active: boolean;
  created_at: string;
  /**
   * M008, list route only (`GET /api/roles`): true iff a non-archived Ashby
   * job mapping names this role, in any status (live, paused or drift). The
   * Dashboard and Candidates role filters list only roles where it is true.
   * Absent on single-role reads and on an API older than the field, in which
   * case the filters list every role (see `lib/mapped-roles.ts`).
   */
  has_ashby_mapping?: boolean;
  /**
   * Distinct statuses of the role's non-archived Ashby mappings (Live Jobs:
   * enabled = Live, paused = Paused, drift = Out of sync). Drives the
   * Candidates Active / Paused filter. Absent on an API older than the
   * field, in which case that control is hidden.
   */
  ashby_mapping_statuses?: Array<'enabled' | 'paused' | 'drift'>;
  /**
   * 0115: non-null marks a role that is run by a dedicated interview lane
   * (today only `sales_r1`, the WebRTC sales role-play). Such a role is
   * never offered to an Ashby mapping (a DB trigger and the mapping route
   * both refuse it), so pickers must filter on it. Absent on an API older
   * than the column, which reads as "not an interview-kind role".
   */
  interview_kind?: string | null;
}

/** Where an Ask Hiku job currently is. */
export type RoleDraftProgress =
  | { phase: 'drafting'; attempt: number; maxAttempts: number }
  | { phase: 'checking'; attempt: number; maxAttempts: number }
  | { phase: 'repairing'; attempt: number; maxAttempts: number; rejected: number }
  | { phase: 'rereading'; attempt: number; maxAttempts: number };

/**
 * An Ask Hiku job.
 *
 * A JOB, not a request: drafting runs v4-pro up to three times at 133-206s a
 * call, so the work outlives the HTTP call that starts it and a refresh picks
 * it back up.
 */
export interface RoleDraftJob {
  id: string;
  job_role: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  phase: RoleDraftProgress | null;
  draft: RoleDraft | null;
  attempts: number;
  repaired: string[];
  error_reason: string | null;
  error_message: string | null;
  max_attempts: number;
  /**
   * When the job began.
   *
   * Read on resume so the elapsed counter reports the wait the operator has
   * actually had. Without it an adopted five-minute-old draft read "3s
   * elapsed" — worse than showing nothing, because it says the wait has
   * barely begun at the moment it is nearly over.
   */
  created_at: string | null;
}

export interface RoleDraft {
  jd: string;
  required_skills: string[];
  screening_template: ScreeningQuestion[];
}

export interface RoleDraftOutcome {
  draft: RoleDraft;
  attempts: number;
  /** Questions the model had to re-phrase to get past the phone gate. */
  repaired: string[];
}

/**
 * What removing a role actually did.
 *
 * Three outcomes, not one: a role nothing references is deleted, a role with
 * candidates or sessions is ARCHIVED so those records still say which job
 * they belonged to, and a role mapped to an Ashby job is refused outright.
 */
export interface RoleDeleteResult {
  outcome: 'deleted' | 'archived';
  reason?: string;
  candidates?: number;
  sessions?: number;
}

/** 0169: the three phone bot types. */
export type BotType = 'cold' | 'warm' | 'reactivation';

/**
 * 0169: one place for the bot type names and who each one is for. `forWhom` is
 * the one line the agent editor shows under each type.
 */
export const BOT_TYPES: ReadonlyArray<{ value: BotType; label: string; forWhom: string }> = [
  {
    value: 'cold',
    label: 'Cold calling',
    forWhom:
      "For sourced candidates who may not know Interview Kickstart. Christy says why she is calling and asks if they're interested; she never says they applied.",
  },
  {
    value: 'warm',
    label: 'Warm calling',
    forWhom:
      "For candidates who applied to Interview Kickstart. Christy thanks them for their interest, says she is calling to take their application forward, and asks if they'd still like to explore it.",
  },
  {
    value: 'reactivation',
    label: 'Reactivation',
    forWhom:
      "For candidates we were in touch with before, for a role that has opened again. Christy says the role has opened up again and asks if they'd like to be considered.",
  },
];

/** 0169: the label of a bot type, or the "not chosen" words. */
export function botTypeLabel(value: BotType | null | undefined): string {
  return BOT_TYPES.find((t) => t.value === value)?.label ?? 'Bot type not chosen';
}

export interface RoleInput {
  title: string;
  agent_name?: string | null;
  /** 0168: sent only when it changed, so an API without the column never sees it. */
  interest_check?: boolean;
  /** 0169: sent only when it changed (the server derives interest_check from it). */
  bot_type?: BotType | null;
  jd: string;
  required_skills: string[];
  screening_template: ScreeningQuestion[];
  interviewer_instructions: string;
}

export type CandidateStatus = string;

/**
 * The ONE sanitized resume-review signal a candidate row may carry
 * (`GET /api/candidates`). Mirrors the API's `ResumeReview` union exactly.
 *
 * `null` for every non-Ashby candidate, and for an Ashby candidate whose
 * ingestion row cannot be read. Nothing else about the integration crosses
 * this boundary — no link id, no external id, no file handle, no failure
 * reason, no attempt counter.
 */
export type ResumeReview = 'ready' | 'processing' | 'needs_review' | 'cancelled';

/**
 * M017: how an Ashby application entered screening. `resume_parsing` is the
 * resume path (and every dashboard upload); `phone_parsing` is an application
 * with no resume, whose name and number came from Ashby itself.
 */
export type IntakeType = 'resume_parsing' | 'phone_parsing';

/**
 * M017: the closed `profile_outcome` vocabulary of the Ashby profile check
 * (0130 CHECK) — what the last check did with the application's Ashby number.
 * Operational only: it names no person and carries no number.
 */
export type AshbyProfileOutcome =
  | 'applied'
  | 'number_invalid'
  | 'number_placeholder'
  | 'number_shared'
  | 'name_missing'
  | 'resume_found'
  | 'resume_shape_unknown'
  | 'stage_moved'
  | 'application_inactive'
  | 'mapping_inactive'
  | 'subject_request_hold'
  | 'engagement_active'
  | 'not_applicable'
  | 'ashby_unavailable'
  | 'identity_unconfirmed'
  | 'application_terminal'
  | 'candidate_missing';

export interface CandidateResumeFacts {
  current_role?: string | null;
  recent_role?: {
    title?: string | null;
    employer?: string | null;
    period?: string | null;
    highlights?: string[];
  } | null;
  prior_roles?: Array<{
    title?: string | null;
    employer?: string | null;
    period?: string | null;
    highlights?: string[];
  }>;
  career_highlights?: string[];
  education?: string[];
  certifications?: string[];
  summary?: string | null;
}

/** TA decision on the Ashby application (0198): see `Candidate.ta_decision`. */
export type TaDecision = 'accepted' | 'rejected' | 'pending';

/** Lead lane (0218): see `Candidate.lead_lane`. */
export type LeadLane = 'warm' | 'cold';

/** Review priority for a TA-pending candidate (0244, M058): see `Candidate.ta_priority`. */
export type TaPriority = 'high' | 'medium' | 'low';

export interface Candidate {
  id: string;
  /**
   * Nullable, and truthfully so: `screening_v2.candidates.name` has no NOT
   * NULL constraint (0001) and a PII-minimal shell created at Ashby import
   * carries `null` here until its resume parses. Render it through
   * `candidateDisplayName` rather than inventing an identity.
   */
  name: string | null;
  email: string | null;
  phone_e164: string | null;
  phone_valid: boolean;
  skills: string[];
  experience_years: number | null;
  status: CandidateStatus;
  role_id: string | null;
  created_at: string;
  /** Latest assessment recommendation, null when unassessed or decision-use blocked. */
  latest_recommendation?: Recommendation | null;
  /** Latest assessment overall score (0–100), null when unassessed or blocked. */
  latest_score?: number | null;
  /**
   * Sanitized resume-review state from the list endpoint. Absent on payloads
   * that predate the field; null when the candidate has no Ashby ingestion.
   */
  resume_review?: ResumeReview | null;
  /**
   * M017 intake type (list and detail). The newest Ashby link's value, else
   * `resume_parsing` for a dashboard upload, else null. ABSENT on an API older
   * than the field: both mean legacy rendering, with no intake badge.
   */
  intake_type?: IntakeType | null;
  /**
   * M017: when an Ashby number was applied to this candidate (a once-only
   * marker; it carries no number). Detail only; absent on older APIs.
   */
  ashby_phone_applied_at?: string | null;
  /**
   * Status of the (non-archived) Ashby job mapping the candidate's own
   * application link points at: enabled = Live, paused = Paused, drift = Out
   * of sync. null = no Ashby link / archived / unreadable. ABSENT on an API
   * older than the field, in which case the Candidates Active / Paused scope
   * falls back to the role-level rule.
   */
  ashby_job_status?: 'enabled' | 'paused' | 'drift' | null;
  /**
   * The id of that same Ashby job mapping (`ashby_job_mappings.id`, matching
   * `CandidateAshbyJob.id`), null exactly when `ashby_job_status` is null.
   * ABSENT on an API older than the field, or when the server could not work
   * it out; the Candidates page then keeps its role dropdown.
   */
  ashby_job_id?: string | null;
  /**
   * Reviewed / Not reviewed (0171, list only): whether a person marked the candidate's latest phone
   * screening reviewed, and who and when. null: nothing to review yet, or an appeal blocks decision use.
   * ABSENT on an API that predates it, or when the marks could not be read: the review filter is then
   * not shown at all.
   */
  review_state?: ReviewState | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  /**
   * Rubric filter (0183, list only): the per-metric ratings (1..4, null = not enough evidence) of the
   * SAME phone scorecard the row's recommendation comes from, and the role (agent) whose rubric scored
   * them. null: no four-level role scorecard (an older or legacy screening, or none yet), or a
   * decision-use block. ABSENT on an API that predates it, or when the ratings could not be read: the
   * rubric filter is then not shown at all.
   */
  rubric?: CandidateRubric | null;
  /**
   * TA decision (0198, list only): what the TA team did with the Ashby application the shown
   * recommendation comes from. accepted: moved past Hello Christy, or hired; rejected: archived (at
   * any stage); pending: anything else. null: no recommendation shown, or no tracked Ashby application
   * ("not tracked in Ashby"). ABSENT when the server has it switched off, on an API that predates it,
   * or when the decisions could not be read: the TA filter is then not shown, and a `ta` in the address
   * is kept but not applied.
   */
  ta_decision?: TaDecision | null;
  /**
   * The candidate's group on the Candidates page (owner, 2026-12-16; list only): one of
   * in_process | select | borderline | reject | no_response | disconnected | advanced | hired
   * (candidate-group.ts), and for `disconnected` its sub-status (`group_sub`, else null).
   * ABSENT on an API that predates it: the page then works the group out from the row.
   */
  group?: string | null;
  group_sub?: string | null;
  /**
   * When Christy scored the assessment behind `latest_recommendation` (list only), or null.
   * ABSENT on an API that predates it: the Scorecard date filter is then not applied.
   */
  scorecard_at?: string | null;
  /**
   * The lead lane (0218, list and detail): warm (Hello Christy) or cold (New Lead), from the Ashby link the
   * row takes its job from; null for none. ABSENT when the API could not read it: the lane is then hidden.
   */
  lead_lane?: LeadLane | null;
  /**
   * The review priority (0244, M058; list only): high | medium | low, ranked from the scorecard against how
   * TAs decided on past candidates of the same job. Null unless the TA decision is pending and the job is on
   * the priority allowlist. It only orders manual review; nothing reads it to decide. On every row or on
   * none: ABSENT when the server has it switched off or could not read it (the Review priority filter is
   * then not offered, and a `priority` in the address is kept but not applied).
   */
  ta_priority?: TaPriority | null;
  /**
   * Phone-screen progress (list and detail endpoints). Optional: payloads
   * that predate the fields, and the Ashby scoped review, omit them.
   *
   * `dial_count`: dials that reached the phone, across every cycle. `null`
   * (or absent) means UNKNOWN — the read failed or was capped — and `0`
   * means never dialled. Render through `candidateDisplayStatus`.
   */
  dial_count?: number | null;
  /** The latest cycle's engagement state; null = never engaged or unknown. */
  phone_state?: PhoneEngagementState | null;
  /** Allowlisted reason code (ENGAGEMENT_REASON_LABELS keys) or null. */
  phone_state_reason?: string | null;
  /** When the most recent counted dial was admitted. */
  last_dialed_at?: string | null;
  /** Bounded parsed resume evidence returned on candidate detail. */
  parsed?: CandidateResumeFacts | null;
}

/** Aggregate pipeline assessment metrics (GET /api/candidates/summary). */
export interface CandidatesSummary {
  /** Candidates with a non-suppressed latest assessment score. */
  assessed_count: number;
  /** Mean latest score across the assessed cohort; null when none. */
  average_score: number | null;
  /** Deterministic per-recommendation counts (decision-use blocked excluded). */
  recommendation_distribution: {
    advance: number;
    hold: number;
    reject: number;
  };
}

export interface Resume {
  id: string;
  candidate_id: string;
  created_at: string;
}

export interface PhoneInfo {
  raw: string;
  e164: string;
  valid: boolean;
}

export interface UploadResumeResult {
  candidate: Candidate;
  resume: Resume;
  phone: PhoneInfo;
}

export interface Session {
  id: string;
  candidate_id: string;
  role_id: string | null;
  status: string;
  done?: boolean;
  /** Set on an R1 (WebRTC sales role-play) round's session; null/absent for a phone screening. */
  interview_round_id?: string | null;
  /**
   * 0171 (GET /api/candidates/:id only): who marked this screening reviewed and when, or null. ABSENT on
   * an older API or when the marks could not be read: the page then shows no review control.
   */
  review_mark?: ReviewMark | null;
  /** 0269: an open phone interview with nobody on the line; the next call goes on with it. Absent otherwise. */
  between_calls?: boolean;
  mode?: string;                 // "browser" (web voice) | "live" (telephony) | "simulation"
  /** @deprecated MIG-03/04/05 — use getRecordingDownloadUrl() for on-demand signed URL. */
  recording_url?: string | null;
  duration_sec?: number | null;
  /** Session creation instant (ISO). Persisted column; null only for unrecoverable legacy rows. */
  created_at: string | null;
  /** Call start instant (ISO). NOT NULL in storage; may be absent on older payloads. */
  started_at?: string | null;
  /** Call end instant (ISO), null while in progress. */
  ended_at?: string | null;
  /**
   * Words the CANDIDATE said in this session, from the transcript.
   *
   * Not talk time — no per-speaker duration is stored anywhere — but a real
   * engagement signal, and one `duration_sec` cannot give: a call whose bot
   * turns were all barged-in and truncated has a long wall clock and very few
   * candidate words. Absent on payloads that predate this field.
   *
   * NULL when no transcript was read for the session — which is not the same
   * claim as 0. Zero says the candidate said nothing; null says we do not
   * know, and the badge is then absent rather than accusing them of silence.
   */
  candidate_words?: number | null;
  /**
   * M013 S02 (0125). Answered phone legs left out of `duration_sec` because
   * their end was never observed (lease reclaim). null when not computed.
   */
  duration_unobserved_legs?: number | null;
  /**
   * M013 S02, `GET /api/candidates/:id` only: the session's legs rolled up.
   * Phone sessions show these, never `duration_sec`, as their length.
   * `recorded_*` null = unknown (no phone legs, or unreadable).
   */
  recorded_total_sec?: number | null;
  recorded_legs?: number | null;
  /**
   * Legs that HAVE uploaded audio of unknown length (a key bound but never
   * uploaded does not count): `recorded_total_sec` leaves them out, so it is a
   * lower bound when this is > 0.
   */
  recorded_unknown_legs?: number | null;
  /** true when every answered leg's end is known; false when any is not. */
  connected_complete?: boolean | null;
  /** Only when `connected_complete` is true. */
  connected_total_sec?: number | null;
  /**
   * WHY `connected_complete` is false, from the same roll-up: answered calls
   * whose end nobody observed, whose end only our reconciler detected
   * (approximate), and that have not ended yet (in progress). null = unknown.
   */
  connected_unobserved_legs?: number | null;
  connected_detected_legs?: number | null;
  connected_open_legs?: number | null;
  /**
   * 0026 session-level recording anchor (epoch ms), on `GET /api/screening/:id`
   * (`select *`). null for a worker in-band phone session.
   */
  recording_egress_started_at_ms?: number | null;
  /**
   * The session's recording, as `GET /api/screening/:id` sends the bare row (`select *`). Read only to
   * know whether a session whose call rows are gone still has a file to play (Review). Absent on the
   * candidate read.
   */
  recording_object_key?: string | null;
  recording_egress_status?: string | null;
  recording_deleted_at?: string | null;
  recording_revoked_at?: string | null;
  recording_quarantined?: boolean | null;
}

export type Speaker = "bot" | "candidate";

export interface TranscriptLine {
  speaker: Speaker;
  text: string;
  /** Seconds from the authoritative recording start. null when timing data is unavailable (legacy, simulation). */
  start_offset_sec?: number | null;
  /**
   * M013 S02. The turn's own epoch-ms start (worker clock), so a phone turn
   * can be placed on its LEG's recording. null for legacy rows; absent on
   * older payloads.
   */
  started_at_ms?: number | null;
  /**
   * 0136, R1 only. The turn's own epoch-ms end on the same clock. Absent on
   * phone and older R1 turns and whenever the end was not known, so a reader
   * must always handle a turn without it. Not exact on a cut AI line: it is the
   * latest the audio can have stopped, and can run late by the silence in that
   * line, so a timeline must not draw it as the moment the voice stopped.
   */
  ended_at_ms?: number;
  /** 0136, R1 only. The voice that spoke this AI turn. Absent otherwise. */
  ai_voice?: "interviewer" | "learner";
  /** 0136, R1 only. Milliseconds of audio played for this AI turn. Absent otherwise. */
  ai_played_ms?: number;
  /**
   * 0105. TRUE for the pre-consent gate — the disclosure, the identity turn,
   * the consent reply — which is now persisted as it happens so a call that
   * died at the gate still has a transcript. The API returns it on every turn
   * (`GET /api/screening/:id`); the list tags these so a consented transcript
   * does not open with the consent exchange dressed as the interview.
   */
  is_gate?: boolean;
}

export interface EnglishScore {
  band: string;
  grammar: number;
  vocabulary: number;
  fluency: number;
  coherence: number;
  notes: string;
}

export interface SpeechPatternSignal {
  level: "none" | "low" | "moderate" | "high";
  examples: string[];
  impact_score: number;
  notes: string;
}

export interface ToneScore {
  clarity: number;
  confidence: number;
  professionalism: number;
  sentiment: string;
  notes: string;
}

export interface RoleFitScore {
  score: number;
  matched_skills: string[];
  gaps: string[];
  red_flags: string[];
  notes: string;
}

export type Recommendation = "advance" | "hold" | "reject";

export interface ResumeConflict {
  topic: string;
  resume_says: string;
  candidate_said: string;
  resolved: boolean;
  note: string;
}

export interface SimpleScore {
  score: number;
  notes: string;
}

export interface CommunicationScore extends SimpleScore {
  clarity?: number;
  structure?: number;
  listening?: number;
  rapport?: number;
  english_proficiency?: EnglishScore;
  filler_usage?: Omit<SpeechPatternSignal, "level"> & {
    level: "low" | "moderate" | "high";
  };
  native_language_usage?: SpeechPatternSignal;
}

export interface Assessment {
  id?: string;
  /** The `assessments` rows ride `select('*')`: the session it scored and when. */
  session_id?: string | null;
  created_at?: string | null;
  english?: EnglishScore;
  tone: ToneScore;
  communication?: CommunicationScore;
  motivation?: SimpleScore;
  role_fit: RoleFitScore;
  resume_conflicts?: ResumeConflict[];
  overall_score: number;
  recommendation: Recommendation;
  summary: string;
  raw?: Partial<Assessment> | null;
  /**
   * Assessment schema version (scorecard rework Phase 1+). Absent or `1` is a
   * legacy dimension assessment — THIS shape, with `tone`/`role_fit`/… — and is
   * rendered by the existing legacy view unchanged. `2` is a role-scorecard v2
   * row whose v1 dimension fields are NOT populated on the wire; never read them
   * on a v2 row. Branch with `isAssessmentV2` / `readScorecardAssessmentV2`
   * below, which read the rich v2 payload out of `raw` (see contracts.ts).
   *
   * These extra columns ride along on the same `assessments` rows the API
   * projects with `select('*')`, so they are optional on the shared type
   * rather than a separate carrier — no existing v1 consumer is disturbed.
   */
  schema_version?: 1 | 2;
  scorecard_version_id?: string | null;
  revision?: number;
  scoring_status?: ScorecardAssessmentStatus;
  weighted_score_5?: number | null;
  /** Rubric scale the row was scored on (4 since the four-level rubric; 5 before). Absent on older API payloads. */
  score_scale_max?: ScoreScaleMax | null;
  metric_results?: ScorecardMetricModelResult[];
  /**
   * C3 (0114): interview-coverage grade of this revision. `insufficient` means
   * too little of the planned screening happened to decide on (a thin call):
   * the card is shown, it never rejects or advances the candidate, and its
   * Ashby card, when written since request 2A, opens with a thin line. Absent/null on browser
   * rows and pre-0114 payloads (= decision).
   */
  evidence_grade?: AssessmentEvidenceGrade | null;
  evidence_reason?: AssessmentEvidenceReason | (string & {}) | null;
  /** Measured answered questions; null when unmeasured. */
  evidence_answered?: number | null;
  /** The plan's question count; null when there was no plan. */
  evidence_planned?: number | null;
  /** 0072: the phone call ended before the plan completed. */
  partial?: boolean | null;
}

/** C3 (0114): mirrors app/api/src/lib/scorecards/evidence.ts EVIDENCE_GRADES. */
export type AssessmentEvidenceGrade = 'decision' | 'insufficient';
/** C3 (0114): mirrors app/api/src/lib/scorecards/evidence.ts EVIDENCE_REASONS. */
export type AssessmentEvidenceReason =
  | 'complete_call'
  | 'partial_sufficient'
  | 'no_candidate_speech'
  | 'infra_interrupted'
  | 'partial_thin'
  | 'no_plan'
  | 'evidence_read_failed';

// ── Scorecards (Phase 3 web UI) ──────────────────────────────────────────
//
// Mirrors app/api/src/lib/scorecards/contracts.ts. Two wire conventions coexist
// and are mirrored FAITHFULLY here rather than idealised:
//   - the metric LIBRARY endpoints (GET/POST/PATCH/archive /metrics) return raw
//     snake_case DB rows (and GET returns a BARE array, not `{ metrics }`);
//   - the ROLE scorecard endpoints return camelCase domain objects.

export const SCORECARD_WEIGHT_TOTAL_BPS = 10000 as const;
export const SCORECARD_MAX_METRICS = 20 as const;
export const SCORECARD_MAX_NAME_LENGTH = 100 as const;
export const SCORECARD_MAX_INSTRUCTION_LENGTH = 1000 as const;
export const SCORECARD_MAX_RUBRIC_DESCRIPTION_LENGTH = 500 as const;

/**
 * Rubric scale — FOUR levels since 2026-09-10 (owner decision; mirrors
 * contracts.ts SCORE_MIN/SCORE_MAX/SCORE_LABELS). Ashby `Score` fields are
 * four-point, so the dashboard rubric uses the same four levels. Assessments
 * scored before the change are NOT rescored: they carry `scoreScaleMax = 5`
 * and are displayed on their own scale with {@link LEGACY_SCORE_LABELS_5}.
 */
export const SCORE_MIN = 1 as const;
export const SCORE_MAX = 4 as const;

/** Every scale a persisted assessment may carry (`assessments.score_scale_max`). */
export type ScoreScaleMax = 4 | 5;

/** 1..4 rubric level labels — Poor → Excellent (contracts.ts SCORE_LABELS). */
export const SCORE_LABELS = {
  1: 'Poor',
  2: 'Average',
  3: 'Good',
  4: 'Excellent',
} as const;

/** Labels of the retired five-level scale, for DISPLAY of pre-migration assessments only. */
export const LEGACY_SCORE_LABELS_5 = {
  1: 'Poor',
  2: 'Below average',
  3: 'Average',
  4: 'Good',
  5: 'Excellent',
} as const;

/** A rubric level on the CURRENT (four-level) scale — what the library/role editors author. */
export type ScoreValue = 1 | 2 | 3 | 4;
export type ScorecardRubric = Record<ScoreValue, string>;
/**
 * A metric score as PERSISTED on an assessment row — on that row's own scale,
 * so `5` is valid for a historical `scoreScaleMax = 5` row. Deliberately wider
 * than {@link ScoreValue}: the read path must render old rows truthfully, never
 * narrow or re-bucket them.
 */
export type PersistedScoreValue = 1 | 2 | 3 | 4 | 5;

export function isScoreScaleMax(value: unknown): value is ScoreScaleMax {
  return value === 4 || value === 5;
}

/** The label for a persisted metric score on the scale it was scored on. */
export function scoreLabel(score: number, scaleMax: ScoreScaleMax): string {
  const labels: Record<number, string> = scaleMax === 5 ? LEGACY_SCORE_LABELS_5 : SCORE_LABELS;
  return labels[score] ?? String(score);
}
export type MetricEvidenceStatus = 'scored' | 'insufficient_evidence';
export type ScorecardAssessmentStatus = 'complete' | 'incomplete_evidence';
export type ScorecardRecommendation = 'advance' | 'hold' | 'reject' | 'human_review';

/** Global metric library template — the wire is the snake_case DB row. */
export interface ScorecardMetricTemplate {
  id: string;
  key: string;
  name: string;
  description: string | null;
  default_instruction: string;
  rubric: ScorecardRubric;
  archived_at: string | null;
  version: number;
  created_at?: string;
  updated_at?: string;
  created_by?: string | null;
}

export interface ScorecardMetricCreateInput {
  /** Optional — the API derives a stable key from `name` when omitted. */
  key?: string;
  name: string;
  description?: string | null;
  default_instruction: string;
  rubric: ScorecardRubric;
}

export interface ScorecardMetricUpdateInput {
  name?: string;
  description?: string | null;
  default_instruction?: string;
  rubric?: ScorecardRubric;
}

/** Ask Hiku on the Add-a-metric form: what the admin has typed so far. */
export interface ScorecardMetricDraftInput {
  name: string;
  description: string | null;
}

/**
 * Ask Hiku's draft (POST /api/scorecards/metrics/draft). Already checked
 * server-side against the create bounds; nothing is saved until the admin
 * presses Create.
 */
export interface ScorecardMetricDraft {
  default_instruction: string;
  rubric: ScorecardRubric;
}

/** Immutable per-role metric snapshot (camelCase, as the role API returns it). */
export interface RoleScorecardMetric {
  id: string;
  libraryMetricId: string;
  key: string;
  name: string;
  instruction: string;
  rubric: ScorecardRubric;
  weightBps: number;
  displayOrder: number;
}

export interface RoleScorecardVersion {
  id: string;
  roleId: string;
  version: number;
  configurationHash: string;
  metrics: RoleScorecardMetric[];
}

export interface RoleScorecardResponse {
  scorecard: RoleScorecardVersion | null;
}

/** One desired metric in a PUT body. name/key/rubric are snapshotted server-side. */
export interface PutRoleScorecardMetricInput {
  libraryMetricId: string;
  instruction?: string;
  weightBps: number;
  displayOrder?: number;
}

export interface PutRoleScorecardInput {
  metrics: PutRoleScorecardMetricInput[];
}

export interface RedistributeWeightsInput {
  metrics: RoleScorecardMetric[];
  editedMetricId: string;
  newWeightBps: number;
}

export interface RedistributeWeightsResponse {
  metrics: RoleScorecardMetric[];
}

/** Model output per metric — the top-level `metric_results` column shape. */
export interface ScorecardMetricModelResult {
  configMetricId: string;
  /** On the row's own scale (`scoreScaleMax`) — see {@link PersistedScoreValue}. */
  score: PersistedScoreValue | null;
  evidenceStatus: MetricEvidenceStatus;
  rationale: string;
  evidenceRefs: string[];
}

/** A model result joined to its immutable metric snapshot (from `raw`). */
export interface ScorecardMetricResult extends ScorecardMetricModelResult {
  metric: RoleScorecardMetric;
}

/** The full v2 assessment object carried in the row's `raw` field. */
export interface ScorecardAssessmentV2 {
  schemaVersion: 2;
  scorecardVersionId: string;
  revision: number;
  status: ScorecardAssessmentStatus;
  metricResults: ScorecardMetricResult[];
  /**
   * The rubric scale this assessment was scored on. `4` since the four-level
   * rubric; a `raw` object persisted before that LACKS the field and readers
   * treat it as `5` (see `readScorecardAssessmentV2`). `weightedScore5` keeps
   * its historical name; its range is 1..scoreScaleMax.
   */
  scoreScaleMax: ScoreScaleMax;
  weightedScore5: number | null;
  overallScore: number | null;
  recommendation: ScorecardRecommendation;
}

/** `raw` as it may actually sit on a persisted row: pre-migration objects have no `scoreScaleMax`. */
export type ScorecardAssessmentV2Raw = Omit<ScorecardAssessmentV2, 'scoreScaleMax'> & {
  scoreScaleMax?: ScoreScaleMax;
};

/** Flattened, display-ready per-metric result (what the candidate v2 view needs). */
export interface ScorecardMetricDisplay {
  id: string;
  name: string;
  /** On the assessment's own scale (`ScorecardAssessmentDisplay.scoreScaleMax`). */
  score: PersistedScoreValue | null;
  evidenceStatus: MetricEvidenceStatus;
  rationale: string;
  evidenceRefs: string[];
  /** From the metric snapshot when available; null on a `raw`-less fallback. */
  weightBps: number | null;
}

/** Normalised v2 read model the candidate scorecard renders. */
export interface ScorecardAssessmentDisplay {
  status: ScorecardAssessmentStatus;
  /** Scale every metric score and `weightedScore5` on this card are read against (4 or 5). */
  scoreScaleMax: ScoreScaleMax;
  weightedScore5: number | null;
  overallScore: number | null;
  recommendation: ScorecardRecommendation;
  metrics: ScorecardMetricDisplay[];
}

/**
 * True when an assessment row is a role-scorecard v2 row (schema_version == 2).
 * Uses `Number(...)` so a stringy `'2'` on the wire still routes to the v2
 * display — matching export.ts and the Ashby adapter, which both coerce with
 * `Number(schema_version) === 2`.
 */
export function isAssessmentV2(a: Assessment | null | undefined): boolean {
  return !!a && Number((a as { schema_version?: number | string }).schema_version) === 2;
}

/**
 * Normalise a v2 assessment row into a flat display model, or `null` when the
 * row is not v2. Prefers the rich `raw` object (it carries each metric's name
 * and weight); falls back to the top-level columns (metric names then read as
 * their opaque ids) so a `raw`-less row still renders truthfully rather than
 * throwing. Never invents v1 fields.
 */
export function readScorecardAssessmentV2(
  a: Assessment | null | undefined,
): ScorecardAssessmentDisplay | null {
  if (!isAssessmentV2(a)) return null;
  const row = a as unknown as {
    scoring_status?: ScorecardAssessmentStatus;
    weighted_score_5?: number | null;
    score_scale_max?: number | null;
    overall_score?: number | null;
    recommendation?: ScorecardRecommendation | null;
    metric_results?: ScorecardMetricModelResult[];
    raw?: ScorecardAssessmentV2Raw | null;
  };
  const raw =
    row.raw && Array.isArray(row.raw.metricResults) ? row.raw : null;

  // Scale resolution: the raw object (new rows) → the DB column (new reads of
  // older rows) → 5. A row with neither predates the four-level rubric and was
  // scored 1–5; it is displayed on that scale, never re-bucketed.
  const scaleCandidate = raw?.scoreScaleMax ?? row.score_scale_max ?? 5;
  const scoreScaleMax: ScoreScaleMax = isScoreScaleMax(scaleCandidate) ? scaleCandidate : 5;

  const metrics: ScorecardMetricDisplay[] = raw
    ? raw.metricResults.map((r) => ({
        id: r.configMetricId ?? r.metric?.id ?? '',
        name: r.metric?.name ?? r.configMetricId ?? 'Metric',
        score: r.score,
        evidenceStatus: r.evidenceStatus,
        rationale: r.rationale ?? '',
        evidenceRefs: Array.isArray(r.evidenceRefs) ? r.evidenceRefs : [],
        weightBps: typeof r.metric?.weightBps === 'number' ? r.metric.weightBps : null,
      }))
    : (row.metric_results ?? []).map((r) => ({
        id: r.configMetricId,
        name: r.configMetricId,
        score: r.score,
        evidenceStatus: r.evidenceStatus,
        rationale: r.rationale ?? '',
        evidenceRefs: Array.isArray(r.evidenceRefs) ? r.evidenceRefs : [],
        weightBps: null,
      }));

  return {
    status: raw?.status ?? row.scoring_status ?? 'incomplete_evidence',
    scoreScaleMax,
    weightedScore5: raw?.weightedScore5 ?? row.weighted_score_5 ?? null,
    overallScore: raw?.overallScore ?? row.overall_score ?? null,
    recommendation:
      (raw?.recommendation ?? row.recommendation ?? 'human_review') as ScorecardRecommendation,
    metrics,
  };
}

export interface CandidateDetail {
  candidate: Candidate & { decision_use_blocked_at?: string | null };
  sessions: Session[];
  assessments: Assessment[];
}

export type PhoneAttemptRecordingState = 'ready' | 'processing' | 'unavailable';
export type PhoneAttemptRecordingReason =
  | 'access_unavailable'
  | 'no_recording'
  | 'recording_failed'
  | 'quarantined'
  | 'deleted'
  | 'revoked';
export type PhoneAttemptTranscriptKind = 'gate_only' | 'session';
/**
 * M013 S02. Where a leg's end came from: `observed` = the SIP leave the
 * worker saw; `ledger` = the ledger end (or, for a leg the lease reclaim
 * ended only after its completed session ended, that session's end);
 * `detected` = only our reconciler sweep recorded it, i.e. when it NOTICED
 * the call was over (an upper bound, up to about a minute late);
 * `unobserved` = only the lease reclaim ended it, so the real end is unknown.
 */
export type PhoneLegEndSource = 'observed' | 'ledger' | 'detected' | 'unobserved';
export type PhoneAttemptConsentStage =
  | 'before_consent'
  | 'after_consent'
  /** This leg's own opt-out after consent. The recording is kept. */
  | 'consent_withdrawn'
  /** A "call me later" on this leg after consent: not a withdrawal. */
  | 'deferred_after_consent';

export interface CandidatePhoneAttempt {
  id: string;
  attempt_seq: number;
  admitted_at: string;
  answered_at: string | null;
  ended_at: string | null;
  state: string;
  /**
   * Why an `abandoned` attempt was abandoned (0083). 'infra_deferred' = never
   * placed (no carrier contacted); null on an abandoned attempt = its lease
   * was reclaimed mid-call, i.e. the call was placed and then interrupted.
   */
  abandon_reason: 'infra_deferred' | null;
  outcome_class: string | null;
  /** Same as `connected_sec`: null for a leg whose end was never observed. */
  duration_sec: number | null;
  /*
   * M013 S02 per-leg truth. All optional: absent on older payloads.
   */
  /** When the leg was answered; null if never answered. */
  connected_from?: string | null;
  /**
   * The leg end per `connected_to_source`. For `unobserved` it is when the
   * timeout DETECTED the drop; for `detected`, when our check noticed it.
   */
  connected_to?: string | null;
  connected_to_source?: PhoneLegEndSource | null;
  /** null when detected, unobserved, live or never answered. */
  connected_sec?: number | null;
  /** This leg's recording length; null when unknown. */
  recorded_sec?: number | null;
  /** `recorded_sec` is a size-based estimate: show it as approximate. */
  recorded_sec_estimated?: boolean;
  /** Epoch ms of t = 0 in this leg's file; null for legacy legs. */
  recording_started_at_ms?: number | null;
  /** The recording may end a few seconds before the call did. */
  tail_may_be_missing?: boolean;
  /** The session this leg belongs to (reconnect legs share it). */
  session_ref?: string | null;
  recording: { state: PhoneAttemptRecordingState; reason?: PhoneAttemptRecordingReason };
  /**
   * Whether this leg's audio was captured before the candidate consented
   * (kept under the 2026-09-26 retention decision, 0105), and what the
   * candidate did about consent on it. null = cannot be told; absent on
   * older payloads.
   */
  consent_stage?: PhoneAttemptConsentStage | null;
  transcript: {
    href: string;
    scope: 'session';
    kind: PhoneAttemptTranscriptKind;
    shared_session: boolean;
  } | null;
}

export interface CandidatePhoneAttemptsResponse {
  attempts: CandidatePhoneAttempt[];
  next_cursor: string | null;
}

export interface StartScreeningResult {
  session_id: string;
  message: string;
  done: boolean;
}

export interface StartLiveKitResult {
  session_id: string;
  room_name: string;
  url: string;
}

export interface CandidateInviteResult {
  token: string;
  expires_at: string;
}

export interface CandidateInviteExchangeResult {
  grant_token: string;
  url: string;
  room_name: string;
  session_id: string;
  expires_at: string;
  livekit_token: string;
}

/**
 * On-demand orchestration (design §2.3b B-i): when the browser worker pool is
 * scaled to zero and no ready worker could be confirmed for this session, the
 * exchange returns 202 `{status:'preparing'}` instead of a join token. The
 * candidate is shown "Preparing your interview…" and retries; the one-time
 * invite is NOT consumed, so a retry is meaningful. When orchestration is off
 * (default) this shape never occurs and the exchange always returns the full
 * `CandidateInviteExchangeResult`.
 */
export interface CandidateInvitePreparingResult {
  status: 'preparing';
}

export type CandidateInviteExchangeResponse =
  | CandidateInviteExchangeResult
  | CandidateInvitePreparingResult;

/** Narrow the exchange response to the preparing (no-token) branch. */
export function isPreparingExchange(
  r: CandidateInviteExchangeResponse,
): r is CandidateInvitePreparingResult {
  return (r as CandidateInvitePreparingResult).status === 'preparing';
}

export interface TurnResult {
  message: string;
  done: boolean;
  assessment: Assessment | null;
}

export interface SessionDetail {
  session: Session;
  transcript: TranscriptLine[];
  assessment: Assessment | null;
}

export interface RecordingDownloadResponse {
  /** Short-lived signed URL for the recording. Must not be cached/stored. */
  url: string;
  content_type?: string;
}

export interface HealthResult {
  ok: boolean;
}

// ── Phase 9: status / me / admin / notes / consent / appeals ────────

export interface PublicStatus {
  status: 'ok' | 'maintenance' | 'degraded';
  maintenance: {
    enabled: boolean;
    reason: string | null;
    updated_at: string | null;
  } | null;
  updated_at: string;
}

export type MembershipRole = 'admin' | 'interviewer' | 'viewer';

export interface MeResponse {
  userId: string;
  email: string | null;
  role: MembershipRole;
  active: boolean;
  /**
   * PR-L: `false` once the API has retired the legacy browser screening lane
   * (LEGACY_BROWSER_SCREENING_ENABLED=false). Absent from an older API, and from
   * the minimal fallback profile, which both mean "still enabled": only an
   * explicit `false` hides the legacy card.
   */
  legacyBrowserScreeningEnabled?: boolean;
  /**
   * M039: who the session is. `shared_viewer` is an organisation Google account
   * with no app role (the API answers it `role: 'viewer'`, read-only, two page
   * shapes only); `staff` has an app role. Missing (an older API) means staff.
   */
  principal?: 'staff' | 'shared_viewer';
  /**
   * M045: present (true) only while the API serves the Candidates list, its counts, the Dashboard
   * numbers and the booking pick from its read model (and that model is ready). Absent: the legacy
   * list. Never sent for a shared viewer.
   */
  serverCandidateList?: true;
  /**
   * M047: true only while the API serves the Ask Hiku chat to this person (HIKU_ENABLED, pilot list,
   * interviewer or admin). Absent (an older API, or the switch off) means false: no nav item, no route.
   */
  hiku?: boolean;
  /**
   * 0206: true only while the API serves the Calibration page and the candidate page's TA feedback
   * section (CALIBRATION_PAGE=on) to this person, a staff interviewer or admin. Absent means neither.
   */
  calibration?: boolean;
  /**
   * Structured Lexy bots: true only while the API serves the interview bot builder (R1_STRUCTURED_BUILDER=on)
   * to this person, an interviewer or admin. Absent means the Agents page and Ashby Live Jobs stay exactly as
   * before: no Christy/Lexy control, no `/roles/lexy` route, no interview column.
   */
  lexy_bots?: boolean;
  /**
   * True only while the server runs R1 interviews: the sidebar shows the item without asking. Absent (R1 off,
   * or an older API) means the sidebar asks the R1 list, because rounds may exist from before.
   */
  r1?: boolean;
}

// ── Phase 9: candidate pre-join consent (invite-opaque) ─────────────

export interface CandidateConsentStatusInput {
  invite_token: string;
}

export interface CandidateConsentStatus {
  has_consent: boolean;
  template_version: string | null;
  locale: string | null;
  required_consents: string[];
  role_title?: string;
}

export interface CandidateConsentItem {
  type: string;
  label: string;
  description?: string;
}

export interface CandidateConsentTemplate {
  version: string;
  locale: string;
  title: string;
  body_md: string;
  required_consents: string[];
  summary?: string;
  consent_items?: CandidateConsentItem[];
}

export interface CandidatePreflightResult {
  url: string;
  livekit_token: string;
  expires_at: string;
  policy_version: 'voice-v1';
}

export interface CandidateConsentSubmitInput {
  invite_token: string;
  template_version: string;
  locale: string;
  consents: string[];
  status: 'granted' | 'declined';
}

export interface CandidateConsentSubmitResponse {
  id: string;
  status: 'granted' | 'declined';
  consents: string[];
  template_version: string;
  locale: string;
  created_at: string;
}

// ── 0171: review marks ─────────────────────────────────────────────

/** A person marked this reviewed, for the whole team. `reviewed_by` is a staff user id: say You or a short id. */
export interface ReviewMark {
  reviewed_at: string;
  reviewed_by: string;
}

/** The Candidates list's word for a candidate's latest phone screening. */
export type ReviewState = 'reviewed' | 'not_reviewed';

// ── Phase 9: recruiter notes + status transitions ───────────────────

export interface Note {
  id: string;
  candidate_id: string;
  author_id: string;
  note: string;
  created_at: string;
  /** 0137: the round, attempt and time a note is tied to. The scoped Ashby read does not send them. */
  round_id?: string | null;
  session_id?: string | null;
  media_ms?: number | null;
}

/**
 * Where a new note belongs. An R1 note: the round, an attempt, a time. A phone screening note (0171): the
 * session and a time, with no round. A time needs a session.
 */
export interface NoteAnchor {
  round_id?: string;
  session_id?: string;
  media_ms?: number;
}

export interface NoteListResponse {
  notes: Note[];
}

export interface StatusTransitionResponse {
  ok: boolean;
  from: string;
  to: string;
}

// ── Phase 9: notification intents ───────────────────────────────────

export interface NotificationIntent {
  id: string;
  kind: 'quota_warning' | 'assessment_ready' | 'appeal_resolved';
  candidate_id: string | null;
  consent_verified: boolean;
  created_at: string;
  /** M045: in server mode, the candidate's name (null when it has none); absent from the legacy answer. */
  candidate_name?: string | null;
}

export interface NotificationIntentListResponse {
  intents: NotificationIntent[];
}

// ── Phase 9: appeals ────────────────────────────────────────────────

export interface AppealRow {
  id: string;
  candidate_id: string;
  session_id: string;
  assessment_id: string | null;
  category: string;
  description: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface AppealListResponse {
  appeals: AppealRow[];
}

export interface AppealGrantResult {
  appeal_grant_token: string;
  expires_at: string;
}

export interface AppealCreateInput {
  appeal_grant_token: string;
  category: 'scoring' | 'recording' | 'accessibility' | 'other';
  description: string;
}

export interface AppealCreateResponse {
  ok: boolean;
  appeal_id: string;
}

export interface AppealReviewInput {
  to_status: 'under_review' | 'granted' | 'denied';
  notes?: string;
}

// ── Phase 9: admin ──────────────────────────────────────────────────

export interface AdminMember {
  user_id: string;
  role: MembershipRole;
  active: boolean;
}

export interface AdminMemberUpdateInput {
  role?: MembershipRole;
  active?: boolean;
}

export interface AdminMaintenanceInput {
  enabled: boolean;
  reason: string;
}

export interface AdminSessionOverrideInput {
  target_status: string;
  reason: string;
}

export interface AdminAuditRow {
  id: string;
  action: string;
  actor_type: string;
  actor_id: string;
  target_type: string;
  target_id: string;
  result: string;
  created_at: string;
}

export interface AdminAuditListResponse {
  audit: AdminAuditRow[];
}

// ── Funnel observability (0090 / PR2) ────────────────────────────────
export interface FunnelSummaryTotals {
  entered_parse: number;
  parsed_ok: number;
  needs_review: number;
  parse_failed: number;
  dialed: number;
  connected: number;
  consent_passed: number;
  consent_dropped: number;
  answered_ge1: number;
  scored: number;
  qualified: number;
  on_hold: number;
  disqualified: number;
  human_review: number;
  reached_reference_check: number;
  attempts_total: number;
  connects_total: number;
  total_call_seconds: number;
  /** HR disposition of bot-screened candidates (0098). */
  hr_qualified: number;
  hr_disqualified: number;
  /**
   * Bot-screened but still sitting in the AI screening stage — an HR BACKLOG,
   * never a rejection. Kept separate so the rejection rate is not a function
   * of how recently the bot ran.
   */
  hr_awaiting: number;
  /** Bot-screened but their Ashby stage cannot be observed (unconfigured
   *  mapping, unsynced stage, or no Ashby link). Never an HR rejection. */
  hr_unknown: number;
  /** Candidates in the window. Every other cohort field is a FILTERED count. */
  candidates_total: number;
}

export interface FunnelConversions {
  parse_to_dial: number | null;
  dial_to_connect: number | null;
  connect_to_consent: number | null;
  consent_to_answered: number | null;
  answered_to_scored: number | null;
  scored_to_qualified: number | null;
  qualified_to_reference_check: number | null;
  /**
   * Share of the candidates HR DECIDED on that HR advanced. Not "agreement":
   * it never compares HR's decision to the bot's recommendation.
   */
  hr_advance_rate: number | null;
}

/**
 * One day of the funnel series.
 *
 * `/api/funnel/summary` REMOVES fields from these rows: the latency percentiles
 * always, and the per-individual call counters on a day that resolves to a
 * single candidate. Typing them as required let a future chart read
 * `r.total_call_seconds`, compile clean, and plot `undefined`.
 */
export interface FunnelDailyRow extends Partial<FunnelSummaryTotals> {
  cohort_day: string;
  role_id: string | null;
  median_ttfc_sec: number | null;
  p95_ttfc_sec: number | null;
}

/** Facts the dashboard must be TOLD, never infer. See lib/funnel/summary.ts. */
export interface FunnelMeta {
  hr_tracking_configured: boolean;
  schema_current: boolean;
  /** Meaningful only when `rollup_freshness_known` is true. */
  rollup_refreshed_at: string | null;
  /** False when the freshness probe failed — "unknown", not "never ran". */
  rollup_freshness_known: boolean;
  refresh_window_days: number;
}

/**
 * The filter a funnel summary was computed under (0162), stated by the server.
 * A summary asked for a job and not saying it applied that job is never shown
 * under the job's name. Absent on an API older than the job filter.
 */
export interface FunnelSummaryFilters {
  role_id: string | null;
  job_id: string | null;
}

export interface FunnelSummaryResponse {
  range: { from: string; to: string };
  totals: FunnelSummaryTotals;
  conversions: FunnelConversions;
  series: FunnelDailyRow[];
  refreshed_at: string | null;
  meta?: FunnelMeta;
  filters?: FunnelSummaryFilters;
  /**
   * M045 S6: present only when asked for with `breakdown=role` (an API from
   * before it refuses the parameter with a 400): the window's totals per role,
   * `role_id` null being the no-role bucket. A role with no row is absent.
   */
  by_role?: FunnelRoleTotals[];
}

/** One role's totals over the window (`GET /api/funnel/summary?breakdown=role`). */
export interface FunnelRoleTotals {
  role_id: string | null;
  totals: FunnelSummaryTotals;
}

export interface FunnelFailureGroup {
  stage: string;
  code: string;
  count: number;
}

export interface FunnelFailureRow {
  stage: string;
  code: string;
  entity_id: string;
  occurred_at: string;
}

export interface FunnelFailuresResponse {
  groups: FunnelFailureGroup[];
  recent: FunnelFailureRow[];
  /** True when the window held more failures than the fetch cap, so the group counts undercount. */
  truncated: boolean;
  range: { from: string; to: string };
}

export interface FunnelCandidateRow {
  candidate_id: string;
  role_id: string | null;
  role_title: string | null;
  resume_role_class: string | null;
  intake_at: string;
  furthest_stage: string;
  drop_reason: string | null;
  missing_phone: boolean;
  dialed: boolean;
  connected: boolean;
  consent_passed: boolean;
  answered_questions: number;
  attempts_total: number;
  connects_total: number;
  recommendation: string | null;
  scoring_status: string | null;
  reached_reference_check: boolean;
}

export interface FunnelCandidatesResponse {
  candidates: FunnelCandidateRow[];
  limit: number;
  offset: number;
}

export interface FunnelRefreshResponse {
  ok: boolean;
  result: unknown;
}

export interface AdminSessionRow {
  id: string;
  candidate_id: string;
  role_id: string | null;
  status: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** 0269: an open phone interview with nobody on the line. Absent otherwise. */
  between_calls?: boolean;
}

export interface AdminSessionListResponse {
  sessions: AdminSessionRow[];
  /** More sessions exist past this page, so its length is no total. Absent on older APIs. */
  truncated?: boolean;
}

export interface QuotaPolicy {
  id: string;
  scope: 'global' | 'candidate';
  scope_id: string | null;
  mode: 'simulation' | 'live';
  max_sessions: number | null;
  max_cost_units: number | null;
  cost_units_per_session: number | null;
  warning_percentage: number | null;
  period_days: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface QuotaPolicyListResponse {
  policies: QuotaPolicy[];
}

export interface QuotaPolicyInput {
  scope: 'global' | 'candidate';
  scope_id?: string | null;
  mode?: 'simulation' | 'live';
  max_sessions?: number | null;
  max_cost_units?: number | null;
  cost_units_per_session?: number | null;
  warning_percentage?: number | null;
  period_days?: number;
  enabled?: boolean;
}

export interface QuotaPolicyMutationResponse {
  ok: boolean;
  id: string;
  created?: boolean;
}

// ── Consent types (GOV-03/GOV-08/GOV-09/GOV-10) ─────────────────────

export type ConsentType =
  | 'ai_interview'
  | 'recording'
  | 'purpose'
  | 'data_processing'
  | 'retention'
  | 'rights'
  | 'job_application';

export type ConsentStatus = 'granted' | 'declined' | 'withdrawn';

export interface ConsentSubmitInput {
  candidate_id: string;
  version?: string;
  consents: ConsentType[];
  status?: ConsentStatus;
  proof?: {
    ip_address?: string;
    user_agent?: string;
    captured_at?: string;
    notice_version?: string;
    note?: string;
  };
  expires_at?: string;
}

export interface ConsentSubmitResponse {
  id: string;
  candidate_id: string;
  status: ConsentStatus;
  consents: ConsentType[];
  version: string;
  created_at: string;
}

export interface ConsentStatusResponse {
  candidate_id: string;
  has_consent: boolean;
  has_ai_consent: boolean;
  has_recording_consent: boolean;
  latest_consent: {
    id: string;
    status: ConsentStatus;
    consents: ConsentType[];
    version: string;
    created_at: string;
  } | null;
}

export interface ConsentCheckResponse {
  ok: boolean;
  missing: ConsentType[];
}

export interface ConsentTemplateResponse {
  id: string;
  version: string;
  locale: string;
  title: string;
  body_md: string;
  required_consents: ConsentType[];
  is_active: boolean;
}

export interface ConsentWithdrawInput {
  candidate_id: string;
  consent_types?: ConsentType[];
  reason?: string;
}

export interface ConsentWithdrawResponse {
  id: string;
  status: ConsentStatus;
  updated_at: string;
}

// ── HIKU access allowlist (0016): normalized-email access gate ────────
// Lane 2 backend contract (GET/POST /api/admin/allowlist,
// PATCH /api/admin/allowlist/:id). Emails are the admin management
// surface only — they never appear in audit metadata or non-admin
// responses; normalization/validation is authoritative server-side.

export interface AdminAllowlistEntry {
  id: string;
  email: string;
  role: MembershipRole;
  active: boolean;
  linked_user_id: string | null;
  linked_at: string | null;
}

export interface AdminAllowlistListResponse {
  entries: AdminAllowlistEntry[];
}

export interface AdminAllowlistAddInput {
  email: string;
  role?: MembershipRole;
}

export interface AdminAllowlistAddResponse {
  ok: boolean;
  id: string | null;
}

export interface AdminAllowlistUpdateInput {
  role?: MembershipRole;
  active?: boolean;
}

export interface AdminAllowlistUpdateResponse {
  ok: boolean;
}

/** POST /api/admin/allowlist/:id/handover (0133) — :id is the OLD login's entry. */
export interface AdminAllowlistHandoverInput {
  to_entry_id: string;
}

/** Rows whose owner moved to the new login, per table. A repeat reports zeros. */
export interface AdminAllowlistHandoverResponse {
  ok: boolean;
  moved: {
    roles: number;
    candidates: number;
    call_sessions: number;
    ashby_job_mappings: number;
    role_drafts: number;
    interview_rounds: number;
  };
}

// ── Ashby Mission Control (sanitized; no PII/tokens) ─────────────────
export interface AshbyMcMapping {
  id: string;
  externalJobId: string;
  status: 'paused' | 'enabled' | 'drift';
  statusReason: string | null;
  deliveryMode: string;
  hasAiStage: boolean;
  hasTaStage: boolean;
  label: string | null;
  /**
   * The dashboard role this mapping screens for (a role uuid), or null when
   * it has none. A LOOKUP KEY: the page shows the role's title, never this.
   * Optional only so an older API that omits it reads as "unknown".
   */
  roleId?: string | null;
  /**
   * 0152: `screening` (AI Screening, today's flow) or `r1_interview` (AI Interview: no agent, no
   * stages, it only lets candidates of the job book the R1 interview). Optional: an older API
   * omits it, and a missing kind reads as screening.
   */
  kind?: 'screening' | 'r1_interview';
  updatedAt: string;
}

export interface AshbyBacklogPreview {
  runId: string;
  mappingId: string;
  externalJobId: string;
  stageId: string;
  expectedCount: number;
  cap: number;
  expiresAt: string;
  configVersion: number;
  activationEpoch: number;
}

export interface AshbyBacklogPreviewResponse {
  ok: boolean;
  preview?: AshbyBacklogPreview;
  error?: string;
}

export interface AshbyBacklogConfirmResponse {
  ok: boolean;
  status?: string;
  run_id?: string;
  queued_count?: number;
  error?: string;
}

/**
 * What creating a mapping needs. Mirrors `POST .../mission-control/mappings`.
 *
 * The TTL is deliberately absent: a DB CHECK fixes it at 24h and the route
 * refuses an explicit disagreement rather than silently overriding it, so
 * there is nothing for a form to offer.
 *
 * The stage ids and `label` are optional, and the dashboard sends NONE of the
 * stage ids: the route defaults both on create to the fixed screening stage,
 * so there is no stage for an admin to choose — or to get wrong. `label` is
 * the job's title, for display when the live job list is unavailable.
 */
export interface AshbyMappingInput {
  external_job_id: string;
  role_id: string;
  delivery_mode?: 'email' | 'manual' | 'both';
  ai_screening_stage_id?: string | null;
  ta_screening_stage_id?: string | null;
  label?: string | null;
}

export interface AshbyMappingCreated {
  ok: boolean;
  id?: string;
  status?: string;
  error?: string;
}

/**
 * One job from the live Ashby job list (`GET .../mission-control/jobs`).
 *
 * The id is an OPAQUE key for the API and never for a person: the dashboard
 * shows a job by `title` only. `null` fields are ones Ashby did not supply.
 */
export interface AshbyJob {
  id: string;
  title: string | null;
  status: 'Draft' | 'Open' | 'Closed' | 'Archived' | null;
  /** ISO timestamp. Used only to tell two same-titled jobs apart. */
  openedAt: string | null;
}

/**
 * Every status, confidential jobs already removed, sorted by title.
 * `truncated` means Ashby held more jobs than the route will page through.
 * `withheld` counts the distinct jobs left out because they are confidential
 * (or not marked non-confidential) — a number only, never which ones.
 */
export interface AshbyJobsResponse {
  ok: boolean;
  jobs?: AshbyJob[];
  truncated?: boolean;
  withheld?: number;
  error?: string;
}

export interface AshbyMcWorkflowOperation {
  id: string;
  type: string;
  state: string;
  errorCode: string | null;
}

export interface AshbyMcWorkflow {
  applicationLinkId: string;
  externalApplicationId: string;
  externalJobId: string | null;
  lifecycle: string;
  terminalState: string | null;
  ingestionState: string | null;
  operations: AshbyMcWorkflowOperation[];
  /**
   * Screening-session status, or null when no session exists yet (`sessionId`
   * is null too) or when it could not be read (`sessionId` is set). A `completed`
   * session on a non-terminal workflow whose lifecycle is not
   * `writeback_pending` is a screening whose completion park did not land.
   */
  sessionStatus: string | null;
  sessionId?: string | null;
  /**
   * C3 (0114): the newest assessment is a thin call (interview evidence
   * insufficient) and the link has NO scorecard in Ashby. Since request 2A a
   * thin call with a verdict gets a card marked as thin, so this is a thin call
   * with no verdict, or one whose write was refused. The Christy tag still
   * follows the raw verdict's lean (M028).
   * null when the server could not read it; absent on older APIs.
   */
  heldForEvidence?: boolean | null;
  /** M017: the link's intake type; absent on older APIs. */
  intakeType?: IntakeType | null;
  /** M017: the last Ashby profile check's outcome; null before any check. */
  profileOutcome?: AshbyProfileOutcome | null;
  updatedAt: string;
}

/**
 * Candidate-scoped, read-only Ashby workflow projection.
 *
 * Same state vocabulary as the Mission Control workflow list — this is not a
 * second state model — but a deliberately narrower payload. It carries NO
 * external Ashby identifiers, no internal row ids (link/operation/ingestion/
 * session), no operation keys, markers or leases, no tokens, no provider
 * payloads, and no candidate PII. `errorCode` is the sanitized stable code the
 * database CHECK constrains to `^[a-z0-9_.:-]{1,64}$`.
 */
export type AshbyCandidateWorkflowOperationType = 'invite_delivery' | 'scorecard_write';

export interface AshbyCandidateWorkflowOperation {
  type: AshbyCandidateWorkflowOperationType;
  state: string;
  errorCode: string | null;
  /** When this leg last changed; absent on older APIs. */
  updatedAt?: string | null;
  /**
   * A delivered `scorecard_write`: when the session it came from was created, which is how a page tells
   * whether the write belongs to the session on screen. Absent reads as "not known to be this one".
   */
  sessionCreatedAt?: string | null;
}

export interface AshbyCandidateWorkflow {
  lifecycle: string;
  terminalState: string | null;
  ingestionState: string | null;
  operations: AshbyCandidateWorkflowOperation[];
  sessionStatus: string | null;
  /** M017: the link's intake type; absent on older APIs. */
  intakeType?: IntakeType | null;
  /** M017: the last Ashby profile check's outcome; null before any check. */
  profileOutcome?: AshbyProfileOutcome | null;
  /** Null when the workflow row carries no usable timestamp. */
  updatedAt: string | null;
  /**
   * Where this candidate opens in Ashby. NO API SUPPLIES THIS YET: the workflow projection may not
   * carry an external Ashby identifier (docs/runbooks/ashby-candidate-pipeline-card.md), and a link
   * would be one. The Review screen offers "Open in Ashby to decide" only when it is present.
   */
  ashbyProfileUrl?: string | null;
}

/**
 * M047: Hiku's own review of a candidate's phone screening call (GET /api/candidates/:id/hiku-review).
 * `none` (no review, or a restriction or erasure request) and `withheld` (an open appeal) carry no other field.
 * The verdict, agreement and scorer_recommendation are present only when `verdict_shown` is true. The words
 * (summary, findings, quotes) come from the candidate's call: show them as text only.
 */
export type HikuReviewVerdict = 'select' | 'borderline' | 'reject' | 'cannot_judge';
export type HikuReviewAgreement = 'agrees' | 'more_positive' | 'more_negative' | 'uncertain' | 'not_comparable';
export interface HikuReviewEvidence {
  turn: number;
  quote: string;
}
export interface HikuReviewMetric {
  key: string | null;
  name: string;
  level: number | null;
  scorer_level: number | null;
  finding: string;
  evidence: HikuReviewEvidence[];
}
export interface HikuReviewCriterion {
  key: string | null;
  label: string;
  result: string | null;
  finding: string;
  evidence: HikuReviewEvidence[];
  confidence: string | null;
}
export type HikuReviewResponse =
  | { state: 'none' }
  | { state: 'withheld' }
  | {
      state: 'review';
      stale: boolean;
      reviewed_at: string;
      confidence: 'high' | 'medium' | 'low';
      confidence_basis: Record<string, number | boolean | string | null>;
      verdict_shown: boolean;
      verdict?: HikuReviewVerdict;
      agreement?: HikuReviewAgreement;
      scorer_recommendation?: 'advance' | 'hold' | 'reject' | null;
      summary: string;
      metrics: HikuReviewMetric[];
      criteria: HikuReviewCriterion[];
      quotes_dropped: number;
      model: string | null;
    };

/** `workflow: null` = the candidate is not Ashby-linked. Never an error. */
export interface AshbyCandidateWorkflowResponse {
  ok: boolean;
  workflow: AshbyCandidateWorkflow | null;
}

/**
 * M045 S1w: the part of `GET /api/integrations/ashby/mission-control/health` the Ashby sync
 * line reads. Counts, codes and instants only. The `reconcileBlocked*`, `reconcileStalled*`
 * and `reconcileSyncDegraded` fields come with M045 S1 (#554); an older API omits them, and
 * the line then falls back to `reconcileLastSuccessAt`, `reconcileNoProgressRuns` and the
 * degrade reasons.
 */
export interface AshbyMcHealthResponse {
  ok: boolean;
  /** `idle` when no Ashby runtime is enabled: nothing to sync. */
  status?: 'healthy' | 'degraded' | 'idle';
  /** Sanitized degrade reasons, e.g. `reconciliation_not_advancing`, `reconciliation_blocked`. */
  reasons?: string[];
  /** True when the backlog could not be read: `backlog` is then null. */
  backlogError?: boolean;
  backlog?: AshbyMcHealthBacklog | null;
  thresholds?: { reconcileNoProgressRuns?: number };
}

export interface AshbyMcHealthBacklog {
  reconcileNoProgressRuns?: number;
  reconcileLastSuccessAt?: string | null;
  reconcileBlockedCode?: string | null;
  reconcileBlockedSince?: string | null;
  reconcileNextRetryAt?: string | null;
  reconcileStalledSince?: string | null;
  /** `blocked`, `halted` or `not_advancing`, or null. */
  reconcileStalledReason?: string | null;
  reconcileSyncDegraded?: boolean;
}

export interface AshbyMcMappingsResponse {
  ok: boolean;
  mappings: AshbyMcMapping[];
  /** Older live mappings exist past this page, which has no offset. Absent on older APIs. */
  truncated?: boolean;
  /** Only on a cut list: the job of every live mapping, including those past the page. */
  mappedJobIds?: string[];
}

export interface AshbyMcWorkflowsResponse {
  ok: boolean;
  workflows: AshbyMcWorkflow[];
  /** Older workflows exist past this page, which has no offset. Absent on older APIs. */
  truncated?: boolean;
}

/**
 * One-time manual invite hand-off. `joinUrl` carries the candidate token in the
 * URL FRAGMENT and is returned exactly once — it is never persisted by the API
 * and must never be written to storage, a query string, or telemetry here.
 */
export interface AshbyManualInviteResponse {
  ok: boolean;
  invite_id?: string;
  join_url?: string;
  expires_at?: string;
  ttl_hours?: number;
  revoked_invites?: number;
  error?: string;
}

/**
 * Read-only Ashby feedback-form SCHEMA discovery (admin). Structure only —
 * opaque ids, bounded labels, input types, and scale options. It never carries
 * a submitted answer, score, comment, or any candidate field, and nothing here
 * is persisted or bound to write-back by viewing it.
 */
export interface AshbyFormOption {
  value: string | null;
  label: string | null;
}

export interface AshbyFormField {
  id: string;
  title: string | null;
  path: string | null;
  type: string | null;
  /** `null` = the payload did not say. Never inferred. */
  required: boolean | null;
  options: AshbyFormOption[];
  optionsTruncated: boolean;
}

export interface AshbyFormSection {
  id: string | null;
  title: string | null;
  fields: AshbyFormField[];
}

export interface AshbyFeedbackForm {
  formDefinitionId: string;
  title: string | null;
  interviewId: string | null;
  interviewTitle: string | null;
  stageId: string | null;
  stageTitle: string | null;
  sections: AshbyFormSection[];
  fieldCount: number;
  /**
   * FALSE = the interview plan named this form but carried no field schema.
   * An empty `sections` is then "not readable here", NOT "the form is empty".
   */
  schemaAvailable: boolean;
}

export interface AshbyFeedbackFormResponse {
  ok: boolean;
  forms?: AshbyFeedbackForm[];
  empty?: boolean;
  /** True when a bound clipped the result — the view is partial. */
  truncated?: boolean;
  error?: string;
}

/**
 * Read-only preview of what a v2 scorecard write WOULD bind for one mapping's
 * role (issue #275): metrics bind to form Score fields BY NAME at write time.
 * Structure only — field paths, titles, types, scales. Never a submitted
 * value or a candidate datum, and viewing it binds nothing.
 */
export type AshbyScorecardMetricBindStatus =
  | 'bound'
  | 'no_field'
  | 'ambiguous_title'
  /** Two metrics carry this name, so neither may claim the field. */
  | 'ambiguous_metric'
  | 'not_score_type'
  | 'no_path';

export interface AshbyScorecardFixedFieldCheck {
  name: 'overall' | 'summary' | 'redFlags' | 'detailedReport';
  path: string;
  expectedType: string | null;
  status: 'present' | 'missing' | 'type_mismatch';
  actualType: string | null;
}

export interface AshbyScorecardMetricBindRow {
  key: string;
  name: string;
  status: AshbyScorecardMetricBindStatus;
  fieldPath: string | null;
  scale: { min: number; max: number } | null;
}

export interface AshbyScorecardBindingPreview {
  formDefinitionId: string;
  formTitle: string | null;
  schemaAvailable: boolean;
  archived: boolean;
  formMatchesBinding: boolean;
  fixedFields: AshbyScorecardFixedFieldCheck[];
  metrics: AshbyScorecardMetricBindRow[];
  unusedScoreFields: Array<{ fieldId: string; title: string | null }>;
  /** True only when every fixed field and EVERY metric would bind. */
  ready: boolean;
}

export interface AshbyScorecardBindingPreviewResponse {
  ok: boolean;
  /**
   * `v2_autobind` = the role has an active dashboard scorecard and metrics
   * bind by name; `v1_legacy` = no active scorecard, the fixed v1 binding is
   * used; `no_role` = the mapping carries no role.
   */
  scoringPath?: 'v2_autobind' | 'v1_legacy' | 'no_role';
  preview?: AshbyScorecardBindingPreview;
  /**
   * Whether THIS MAPPING's feedback form is the verified Hello Christy form.
   * The scorecard writer refuses every write for a mapping whose form is
   * anything else, so `false` means no scorecard reaches Ashby whatever the
   * preview below says. Absent from an older API: unknown, not false.
   */
  mappingFormBound?: boolean;
  error?: string;
}

export interface AshbyMcActionResponse {
  ok: boolean;
  status?: string;
  error?: string;
  cancelled_operations?: number;
  cancelled_ingestion?: number;
}

/**
 * `POST .../mission-control/mappings/:id/archive` — "Delete" in the UI. The
 * row is ARCHIVED, not dropped: it leaves the mapping list, its history stays.
 * `already_archived` is true on a repeat, which is still a success. Every
 * refusal (`not_found`, `mapping_enabled`, …) arrives as a thrown `ApiError`
 * whose message is the route's code, never as a resolved `ok: false`.
 */
export interface AshbyMcArchiveResponse {
  ok: boolean;
  already_archived?: boolean;
}

// ── P7: internal phone screening calendar (sanitized operator projection) ──
//
// These mirror the P6 `Phone*` schemas in app/api/openapi/openapi.yaml, which
// are `additionalProperties: false` and contract-tested against the live
// handlers. Two rules govern what may appear here, and both are enforced on
// the server by OMISSION rather than redaction — the read never selects the
// columns at all:
//
//   1. No provider or contact identifier is ever in this projection. No phone
//      number in any form, no suppression digest, no SIP call id, no room
//      name, no participant identity, no egress id, no lease token or owner,
//      no provider event id, no provider metadata, no transcript.
//   2. Every instant on the wire is a UTC ISO-8601 string ending in `Z`. The
//      IST wall-clock fields that sit beside them (`ist_date`, `ist_start`,
//      `ist_end`) are derived by a 0042 trigger, so no client re-derives the
//      zone and no two clients can disagree about it.
//
// Adding a field to any interface below without the API returning it is a
// silent lie to the operator, so these are kept in step with the OpenAPI
// document rather than with what a component happens to want.

/** Closed vocabulary of appointment statuses (0042). */
export type PhoneAppointmentStatus =
  | 'scheduled'
  | 'confirmed'
  | 'cancelled'
  | 'superseded'
  | 'fulfilled'
  | 'missed';

/**
 * How an appointment came to exist. This UI only ever creates `hr_manual`. M063: `candidate_whatsapp`,
 * a time the candidate booked with Christy on WhatsApp.
 */
export type PhoneAppointmentSource = 'candidate_voice' | 'hr_manual' | 'system_deferral' | 'candidate_whatsapp';

/** Closed vocabulary of engagement states (0042). Six of these are terminal. */
export type PhoneEngagementState =
  | 'pending_prereqs'
  | 'eligible'
  | 'scheduled'
  | 'dialing'
  | 'in_call'
  | 'reconnecting'
  | 'awaiting_retry'
  | 'completed'
  | 'abandoned_no_answer'
  | 'opted_out'
  | 'wrong_number'
  | 'failed'
  | 'cancelled';

/**
 * The cancel reasons an OPERATOR may give. Deliberately narrower than the
 * 0042 vocabulary: `superseded` is written only by the scheduling RPC and
 * `system_deferral_expired` only by the expiry sweep, so offering either here
 * would let an operator write an audit trail that misdescribes what happened.
 */
export type PhoneOperatorCancelReason =
  | 'candidate_request'
  | 'hr_cancelled'
  | 'emergency_stop'
  | 'engagement_cancelled';

/** The approved IST calling window, mirrored from the 0042 control row. */
export interface PhoneWindow {
  time_zone: string;
  /** Inclusive open, IST wall clock. */
  open_ist: string;
  /** Exclusive close, IST wall clock for the restored normal schedule. */
  close_ist: string;
  /** Inclusive final IST date for the temporary all-day calling window. */
  temporary_247_until_ist: string;
}

/**
 * The candidate fields an operator calendar may show. Never an email address,
 * never a phone number in any form, never resume content.
 */
export interface PhoneCandidateRef {
  id: string;
  /** Display name. Null when the candidate row carries none — never invented. */
  name: string | null;
  status: string;
  /** ATS external reference, or null for a candidate that never came from an ATS. */
  reference: string | null;
}

/** One calendar row: an appointment plus the engagement and candidate it belongs to. */
export interface PhoneCalendarAppointment {
  id: string;
  engagement_id: string;
  starts_at: string;
  ends_at: string;
  ist_date: string;
  ist_start: string | null;
  ist_end: string | null;
  status: PhoneAppointmentStatus;
  source: PhoneAppointmentSource;
  /**
   * ALWAYS null today — nothing in migration 0042 writes it. Surfaced rather
   * than dropped so the published residual stays visible.
   */
  confirmed_at: string | null;
  cancel_reason: string | null;
  /** Optimistic-concurrency token. Required on reschedule and cancel. */
  version: number;
  created_at: string;
  updated_at: string;
  /** Null only on a torn read between the batched queries, never as a guess. */
  engagement_state: PhoneEngagementState | null;
  /**
   * The role (screening agent pipeline) this call belongs to — the
   * engagement's role, stamped when its cycle opened, not the candidate's
   * current one. A bare id: names come from `api.listRoles()`. Null on a torn
   * read, or when the engagement carries no role.
   */
  role_id: string | null;
  candidate: PhoneCandidateRef | null;
}

/** The half-open UTC range that was queried, echoed back verbatim. */
export interface PhoneCalendarRange {
  from: string;
  to: string;
}

export interface PhoneCalendarResponse {
  ok: boolean;
  /** False while the feature flag is off; the list is then empty and no DB work ran. */
  enabled: boolean;
  range: PhoneCalendarRange;
  window: PhoneWindow;
  count: number;
  /** True when the range held more than the 200-row cap. Rows are never dropped silently. */
  truncated: boolean;
  appointments: PhoneCalendarAppointment[];
}

/** Why a slot cannot be booked. A closed vocabulary, never free text. */
export type PhoneSlotRefusal = 'slot_in_past' | 'at_projected_capacity';

export interface PhoneSlot {
  starts_at: string;
  /** May fall after the IST close: the window bounds only the START. */
  ends_at: string;
  ist_start: string;
  ist_end: string;
  /** Live scheduled or confirmed appointments overlapping this slot. */
  booked: number;
  remaining: number;
  /**
   * True iff `refusals` is empty. ADVISORY, not a reservation — and when the
   * response's `occupancy_truncated` is true this is OPTIMISTIC, because
   * `booked` is then only a lower bound.
   */
  bookable: boolean;
  refusals: PhoneSlotRefusal[];
}

export interface PhoneSlotsResponse {
  ok: boolean;
  enabled: boolean;
  date: string;
  window: PhoneWindow;
  /** The grid step. NOT a schema guarantee — reported so it is not mistaken for one. */
  slot_seconds: number;
  /**
   * The fleet cap mirrored from `phone_max_concurrent`. Null means UNKNOWN —
   * it is null while the feature is disabled — and must never be rendered or
   * treated as zero.
   */
  max_concurrent: number | null;
  booked_total: number;
  /**
   * True when the IST day held more live appointments than the projection
   * counted. `booked` is then a LOWER bound and `remaining` an UPPER one.
   */
  occupancy_truncated: boolean;
  slots: PhoneSlot[];
}

// ── P7: phone appointment writes (interviewer and up) ─────────────────────────

/** `source` is deliberately absent: this route books `hr_manual` by definition. */
export interface PhoneAppointmentCreateInput {
  engagement_id: string;
  starts_at: string;
  ends_at: string;
}

/** `version` is REQUIRED — a version-free supersede is the lost update it exists to prevent. */
export interface PhoneAppointmentPatchInput {
  starts_at: string;
  ends_at: string;
  version: number;
}

export interface PhoneAppointmentCancelInput {
  reason: PhoneOperatorCancelReason;
  version: number;
}

export interface PhoneCandidateAppointmentCreateInput {
  starts_at: string;
  ends_at: string;
}

export interface PhoneCandidateAppointmentPatchInput {
  starts_at: string;
  ends_at: string;
  version: number;
}

export interface PhoneAppointmentWriteResponse {
  ok: boolean;
  appointment_id: string | null;
  version: number | null;
  engagement_state: string | null;
  /**
   * A SUCCESS with a warning: the slot is real and HR can see it, but the
   * engagement's prerequisites are unmet, so nothing will dial it. Collapsing
   * this into plain success would let an operator believe a call is going to
   * happen at that time.
   */
  prereqs_pending: boolean;
  /** Returned verbatim from the RPC — which row was ACTUALLY superseded. */
  superseded_appointment_id: string | null;
}

export interface PhoneCancelResponse {
  ok: boolean;
  appointment_id: string;
  version: number | null;
  /** Idempotent success, not a conflict: a retry after a dropped response. */
  already_cancelled: boolean;
}

export type PhoneRescreenReason =
  | 'candidate_requested'
  | 'incomplete_screening'
  | 'technical_issue'
  | 'role_changed'
  | 'quality_review';

export interface PhoneScreeningCycleAppointment {
  appointment_id: string | null;
  starts_at: string | null;
  ends_at: string | null;
  status: string | null;
  source: string | null;
  version: number | null;
}

export interface PhoneScreeningCycle {
  cycle_number: number | null;
  state: PhoneEngagementState | 'unknown';
  state_reason: string | null;
  version: number | null;
  no_answer_attempts: number | null;
  no_answer_limit: number | null;
  reconnects_used: number | null;
  provider_failures: number | null;
  next_eligible_at: string | null;
  last_attempt_at: string | null;
  terminal_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  has_session: boolean;
  has_assessment: boolean;
  /** They said on WhatsApp that they are not interested after this call was planned or booked: it does not go out. */
  whatsapp_said_no?: true;
  /** The WhatsApp question that holds this planned call; absent when nothing does. */
  whatsapp_hold?: 'no' | 'stop';
  appointment: PhoneScreeningCycleAppointment | null;
}

export interface PhoneScreeningsResponse {
  ok: boolean;
  enabled: boolean;
  cycles: PhoneScreeningCycle[];
  current_cycle: number | null;
}

export interface PhoneRescreenResponse {
  ok: boolean;
  status: 'ok' | 'already_requested';
  cycle_number: number | null;
}

export interface PhoneRescreenInput {
  request_id: string;
  reason: PhoneRescreenReason;
}

export interface PhoneVerificationInput {
  phone_e164: string;
}

export interface PhoneVerificationResponse {
  ok: boolean;
  /** True when a first call was waiting for a number: its application is now read again in Ashby. */
  rechecking?: boolean;
}

// ── The phone admission kill switch (the operator halt) ─────────────────
//
// `GET /api/phone/health`, `POST /api/phone/halt` and
// `POST /api/phone/halt/clear` (routes/phone.ts), typed from the OpenAPI
// schemas `PhoneHealthResponse`, `PhoneAdmissionState`, `PhoneHaltBody`,
// `PhoneHaltResponse` and `PhoneHaltClearResponse`.

/**
 * `set_phone_halt`'s reason allowlist (0042, and `PhoneHaltBody.reason`).
 * `operator_pause` is the everyday pause an admin raises and lifts from
 * Mission Control; the other four are incident stops cleared by runbook.
 */
export type PhoneHaltReason =
  | 'operator_pause'
  | 'provider_incident'
  | 'cost_control'
  | 'legal_hold'
  | 'emergency_stop';

/**
 * The kill switch as the health surface reports it. A MISSING control
 * singleton reads `control_present: false` and `halted: true` — the API fails
 * closed and so must every reader. `halt_reason` is a plain string on the
 * wire (the schema publishes no enum for it), so it is typed as one and
 * narrowed where it is read rather than trusted to be a `PhoneHaltReason`.
 */
export interface PhoneAdmissionState {
  control_present: boolean;
  halted: boolean;
  halt_reason: string | null;
}

/**
 * M045 S1w: `GET /api/phone/halt-state` (M045 S5a), the halt switch without the backlog
 * count and without an audit row. An API without the route answers 404, and the shell
 * reads `/api/phone/health` instead. Read as the health route's `enabled` and `admission`
 * blocks; `lib/phone-halt-read.ts` also accepts the switch's three fields at the top level.
 * An answer in neither shape is treated as the route missing (see that file).
 */
export interface PhoneHaltStateResponse {
  enabled?: boolean;
  admission?: PhoneAdmissionState | null;
  control_present?: boolean;
  halted?: boolean;
  halt_reason?: string | null;
  controlPresent?: boolean;
  haltReason?: string | null;
}

/**
 * The part of `GET /api/phone/health` this UI reads. The response carries
 * more blocks (config, window, concurrency, backlog counts, runtime); they
 * are left out rather than typed loosely. `admission` is null whenever the
 * surface could not describe the switch: phone screening disabled, or the
 * backlog unreadable.
 */
export interface PhoneHealthResponse {
  ok: boolean;
  enabled: boolean;
  status: 'ok' | 'degraded' | 'disabled';
  reasons: string[];
  admission: PhoneAdmissionState | null;
  /**
   * The PROCESS-LOCAL runtime block. Only the part this UI reads is typed;
   * optional because older servers and a process with no runtime omit it.
   */
  runtime?: {
    /** 0114 (C10d). Absent on a process that has run no due pass. */
    due_starvation?: PhoneDueStarvation;
  };
}

/**
 * 0114 (C10d). A due-loop starvation episode: an `ok` pass that examined rows
 * and dialled none for a machinery reason (e.g. `no_session`). `alarmed`
 * means it has lasted `PHONE_DUE_STARVATION_ALERT_SEC` and the health reasons
 * carry `phone_due_starved`. Codes are the closed due-pass vocabulary.
 */
export interface PhoneDueStarvation {
  starving: boolean;
  since: string | null;
  alarmed: boolean;
  codes: string[];
}

/**
 * 0114 (C10c). The resume malware scanner's WARNING-ONLY codes. They never
 * change `ready` or the degradation verdict; they warn hours before the 24 h
 * signature ceiling turns resume ingestion off.
 */
export type ScannerWarningReason =
  | 'scanner_updater_failing'
  | 'scanner_signatures_aging'
  | 'scanner_upstream_late'
  | 'scanner_upstream_unverified';

/** 0114 (C10c). The signature updater block on the Ashby health `scanner`. */
export interface ScannerUpdaterState {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastExitCode: number | null;
  lastReason: string | null;
}

/**
 * Body of both halt routes. On `/halt/clear` the reason must NAME the halt
 * currently in force, or the API answers 409 `halt_reason_mismatch`.
 */
export interface PhoneHaltInput {
  reason: PhoneHaltReason;
}

export interface PhoneHaltResponse {
  ok: boolean;
  halted: boolean;
  /**
   * A halt was already in force. Since 0110 the reason in force is the MOST
   * restrictive one requested (emergency_stop > legal_hold > provider_incident
   * > cost_control > operator_pause); the original halt instant is kept.
   */
  already_halted: boolean;
  /** The reason IN FORCE after the call (null only if the database did not report one). */
  reason: string | null;
  /** The reason this request asked for — differs from `reason` when a stronger halt was already in force. */
  requested_reason?: string;
}

export interface PhoneHaltClearResponse {
  ok: boolean;
  halted: boolean;
  was_halted: boolean;
  previous_reason: string | null;
}
