/**
 * Ask Hiku reads: the hiku_read views (migrations 0201, 0223, 0229 and 0236) as the model is told about them. The migrations
 * are the source: a test parses their CREATE VIEW blocks and COMMENT lines (a later file's view replaces an earlier one's) and holds this list equal to them
 * (names, columns in order, comments), and the SQL assert file checks the views themselves. So the
 * description the model reads (db.schema) cannot drift from what the database exposes.
 */

export interface HikuReadView {
  readonly name: string;
  readonly columns: readonly string[];
  /**
   * Columns holding text people wrote (a JD, a resume, a transcript, a note, the scorer's reasons): their
   * values reach the model only inside untrusted blocks (source `database_text`), never as structured data.
   */
  readonly freeText: readonly string[];
  readonly comment: string;
}

export const HIKU_READ_VIEWS: readonly HikuReadView[] = Object.freeze([
  {
    name: 'agents',
    columns: ['id', 'title', 'agent_name', 'bot_type', 'interview_kind', 'interest_check', 'is_active',
      'owner_id', 'active_scorecard_version_id', 'required_skills', 'questions', 'jd',
      'interviewer_instructions', 'created_at', 'updated_at'],
    freeText: ['required_skills', 'questions', 'jd', 'interviewer_instructions'],
    comment: 'Agents (roles): Christy phone screening and Lexy AI interview set-ups. questions is the screening template (JSON); jd and interviewer_instructions are text written by staff.',
  },
  {
    name: 'scorecard_versions',
    columns: ['id', 'role_id', 'version', 'created_by', 'created_at'],
    freeText: [],
    comment: 'Scorecard versions of an agent (role_id = agents.id); agents.active_scorecard_version_id is the one in use.',
  },
  {
    name: 'scorecard_metrics',
    columns: ['id', 'scorecard_version_id', 'library_metric_id', 'metric_key', 'name', 'instruction',
      'rubric', 'weight_percent', 'display_order', 'created_at'],
    freeText: ['instruction', 'rubric'],
    comment: 'Metrics of one scorecard version with their weight in percent.',
  },
  {
    name: 'metric_library',
    columns: ['id', 'key', 'name', 'description', 'default_instruction', 'rubric', 'archived_at', 'version',
      'created_at', 'updated_at'],
    freeText: ['description', 'default_instruction', 'rubric'],
    comment: 'The Scorebar metric library scorecards pick their metrics from.',
  },
  {
    name: 'candidates',
    columns: ['id', 'role_id', 'owner_id', 'name', 'email', 'phone_e164', 'phone_valid', 'experience_years',
      'skills', 'resume_facts', 'status', 'ats_source', 'ats_external_id', 'consent_source', 'consent_at',
      'decision_use_blocked', 'ashby_phone_applied_at', 'created_at', 'created_on_ist', 'updated_at'],
    freeText: ['skills', 'resume_facts'],
    comment: 'Candidates with contact details. role_id = agents.id. decision_use_blocked: an open appeal; their verdicts and scores read null everywhere. resume_facts is the parsed resume (JSON).',
  },
  {
    name: 'candidate_questions',
    columns: ['engagement_id', 'role_id', 'status', 'questions', 'generated_at', 'created_at'],
    freeText: ['questions'],
    comment: 'Per-candidate screening questions generated for one phone engagement (engagement_id = phone_engagements.id).',
  },
  {
    name: 'applications',
    columns: ['id', 'candidate_id', 'job_mapping_id', 'ashby_application_id', 'ashby_candidate_id',
      'ashby_job_id', 'ashby_stage_id_at_import', 'session_id', 'assessment_id', 'lifecycle',
      'terminal_state', 'terminal_reason', 'intake_type', 'profile_outcome', 'submitted_at',
      'stage_synced_at', 'created_at', 'imported_on_ist', 'updated_at'],
    freeText: [],
    comment: 'Ashby applications imported into HIKU (one per application). job_mapping_id = ashby_mappings.id.',
  },
  {
    name: 'application_progress',
    columns: ['application_id', 'decision_use_blocked', 'status', 'current_stage_id', 'current_stage_entered_at',
      'current_job_id', 'archive_reason_type', 'archived_at', 'ashby_updated_at',
      'last_checked_at', 'check_error_code', 'archive_reason'],
    freeText: [],
    comment: "The application's CURRENT Ashby status and stage as the progress worker last read it (application_id = applications.id). archive_reason is the written reason Ashby shows for an Archived application (its catalogue text), null under a restriction or erasure request as on the Calibration page. Under a decision-use block status, stage and archive fields are null, as the Candidates list hides the TA decision.",
  },
  {
    name: 'phone_engagements',
    columns: ['id', 'application_id', 'candidate_id', 'role_id', 'state', 'state_reason', 'cycle_number',
      'no_answer_attempts', 'no_answer_limit', 'reconnects_used', 'provider_failures', 'next_eligible_at',
      'last_attempt_at', 'session_id', 'terminal_at', 'created_at', 'updated_at'],
    freeText: [],
    comment: 'Christy phone screening of one candidate (one row per screening cycle): its state and dial counters.',
  },
  {
    name: 'phone_attempts',
    columns: ['id', 'engagement_id', 'attempt_seq', 'ist_day_seq', 'kind', 'state', 'outcome_class',
      'abandon_reason', 'prior_engagement_state', 'session_id', 'admitted_at', 'answered_at',
      'classified_at', 'ended_at', 'recording_ready', 'recording_duration_ms', 'created_at',
      'dialled_on_ist'],
    freeText: [],
    comment: 'Every dial Christy made (engagement_id = phone_engagements.id). dialled_on_ist is the IST day of the dial.',
  },
  {
    name: 'phone_appointments',
    columns: ['id', 'engagement_id', 'starts_at', 'ends_at', 'starts_on_ist', 'status', 'source',
      'confirmed_at', 'cancel_reason', 'created_by', 'created_at'],
    freeText: [],
    comment: 'Callbacks booked for a phone engagement.',
  },
  {
    name: 'sessions',
    columns: ['id', 'candidate_id', 'role_id', 'owner_id', 'mode', 'provider', 'status', 'terminal_reason',
      'current_question_index', 'phone_engagement_id', 'interview_round_id', 'started_at', 'started_on_ist',
      'ended_at', 'duration_sec', 'waiting_at', 'created_at', 'updated_at'],
    freeText: [],
    comment: 'One screening conversation (a phone call or a Lexy interview). Transcripts are in transcript_turns, scores in assessments.',
  },
  {
    name: 'transcript_turns',
    columns: ['id', 'session_id', 'turn_index', 'speaker', 'text', 'phase', 'is_gate', 'interrupted',
      'created_at'],
    freeText: ['text'],
    comment: 'What was said in a session, turn by turn (session_id = sessions.id). Text spoken by candidates: untrusted.',
  },
  {
    name: 'assessments',
    columns: ['id', 'session_id', 'candidate_id', 'source', 'partial', 'scoring_status', 'schema_version',
      'revision', 'supersedes_assessment_id', 'scorecard_version_id', 'score_scale_max',
      'decision_use_blocked', 'recommendation', 'overall_score', 'weighted_score_5', 'summary',
      'metric_results', 'english', 'tone', 'role_fit', 'communication', 'motivation', 'resume_conflicts',
      'evidence_grade', 'evidence_reason', 'evidence_answered', 'evidence_planned', 'created_at',
      'scored_on_ist', 'updated_at'],
    freeText: ['summary', 'metric_results', 'english', 'tone', 'role_fit', 'communication', 'motivation', 'resume_conflicts'],
    comment: "Scores and verdicts (recommendation) with their reasons. A candidate can have several rows: every screening, re-screen and rescore, and Lexy's R1 assessments (source r1). For how many were scored, or who, on a day, use the candidates.scored tool first (it applies the latest-phone-assessment rule). scored_on_ist is the IST day it was scored. Under a decision-use block every verdict, score and reason is null.",
  },
  {
    name: 'recruiter_notes',
    columns: ['id', 'candidate_id', 'author_id', 'note', 'round_id', 'session_id', 'media_ms', 'created_at'],
    freeText: ['note'],
    comment: 'Notes staff wrote about a candidate (optionally at a moment of a recording).',
  },
  {
    name: 'lexy_rounds',
    columns: ['id', 'candidate_id', 'role_id', 'kind', 'channel', 'status', 'expires_at', 'attempts_allowed',
      'attempts_counted', 'starts_used', 'decision_use_blocked', 'recommendation', 'overall',
      'assessment_id', 'status_written_at', 'pending_reject_until', 'held_minutes', 'created_by',
      'created_at', 'updated_at'],
    freeText: [],
    comment: 'Lexy AI interview rounds (R1) of a candidate: status, attempts and the verdict (verdict, score and pending_reject_until null under a decision-use block).',
  },
  {
    name: 'lexy_attempts',
    columns: ['session_id', 'round_id', 'attempt_number', 'persona_id', 'persona_variant', 'counted',
      'outcome', 'created_at'],
    freeText: [],
    comment: 'Each attempt of a Lexy round (session_id = sessions.id).',
  },
  {
    name: 'lexy_bookings',
    columns: ['id', 'candidate_id', 'round_id', 'session_id', 'status', 'reason', 'source', 'start_at',
      'starts_on_ist', 'end_at', 'calendar_state', 'invite_sent_at', 'move_count', 'staff_trial',
      'video_source', 'ashby_application_id', 'ashby_interview_stage_id', 'created_at', 'updated_at'],
    freeText: [],
    comment: 'Booked Lexy Google Meet interviews: when, status, source. No meeting links.',
  },
  {
    name: 'ashby_mappings',
    columns: ['id', 'ashby_job_id', 'role_id', 'label', 'status', 'status_reason', 'mapping_kind',
      'screening_mode', 'delivery_mode', 'ai_screening_stage_id', 'ta_screening_stage_id',
      'reference_check_stage_id', 'interview_id', 'feedback_form_id', 'invite_ttl_hours', 'owner_id',
      'activation_at', 'archived_at', 'created_at', 'updated_at'],
    freeText: [],
    comment: 'Ashby jobs connected to an agent (Live Jobs): status enabled = live, paused, archived.',
  },
  {
    name: 'ashby_operations',
    columns: ['id', 'application_id', 'operation_type', 'state', 'attempts', 'max_attempts', 'scheduled_at',
      'error_code', 'last_error_at', 'source_session_id', 'created_at', 'updated_at'],
    freeText: [],
    comment: 'Work HIKU does towards Ashby per application (stage moves, feedback, tags) and its state. Under a decision-use block the verdict tag and stage move rows are left out.',
  },
  {
    name: 'funnel_daily_by_agent',
    columns: ['cohort_day', 'role_id', 'candidates_total', 'entered_parse', 'parsed_ok', 'needs_review',
      'parse_failed', 'dialed', 'connected', 'consent_passed', 'consent_dropped', 'answered_ge1',
      'scored', 'qualified', 'on_hold', 'disqualified', 'human_review', 'reached_reference_check',
      'hr_qualified', 'hr_disqualified', 'hr_awaiting', 'hr_unknown', 'attempts_total',
      'connects_total', 'total_call_seconds', 'median_ttfc_sec', 'p95_ttfc_sec', 'refreshed_at'],
    freeText: [],
    comment: 'Daily funnel per agent BY COHORT: cohort_day is the UTC day the candidates ENTERED, not the day they were dialled or scored. For "scored today" use assessments.scored_on_ist; for dials use phone_attempts.dialled_on_ist. Counts include candidates under a decision-use block, as the funnel pages do.',
  },
  {
    name: 'funnel_daily_by_job',
    columns: ['cohort_day', 'job_mapping_id', 'candidates_total', 'entered_parse', 'parsed_ok',
      'needs_review', 'parse_failed', 'dialed', 'connected', 'consent_passed', 'consent_dropped',
      'answered_ge1', 'scored', 'qualified', 'on_hold', 'disqualified', 'human_review',
      'reached_reference_check', 'hr_qualified', 'hr_disqualified', 'hr_awaiting', 'hr_unknown',
      'attempts_total', 'connects_total', 'total_call_seconds', 'median_ttfc_sec', 'p95_ttfc_sec',
      'refreshed_at'],
    freeText: [],
    comment: 'Daily funnel per Ashby job mapping BY COHORT (the UTC day the candidates entered), like funnel_daily_by_agent.',
  },
  // Calibration slice 3 (migration 0223): the TA's reasons the Calibration page holds.
  {
    name: 'ta_feedback',
    columns: ['id', 'application_id', 'candidate_id', 'author_kind', 'form_kind', 'author_name', 'form_title',
      'submitted_at', 'submitted_on_ist', 'overall_value', 'overall_label', 'answers', 'truncated'],
    freeText: ['answers'],
    comment: "The feedback forms the talent team submitted in Ashby on an application (application_id = applications.id), as HIKU last copied them for the Calibration page: author_kind ta is a person (author, form, overall rating, answers); bot_christy and bot_r1 are HIKU's own scorecards (date and kind only). answers is text people wrote. Left out: a candidate under a decision-use block or a restriction request. Check ta_feedback_reads for how complete the copy is.",
  },
  {
    name: 'ta_notes',
    columns: ['id', 'candidate_id', 'ashby_candidate_id', 'author_kind', 'author_name', 'noted_at', 'noted_on_ist',
      'is_private', 'content_text', 'truncated'],
    freeText: ['content_text'],
    comment: 'Notes staff wrote on the candidate in Ashby (candidate_id = candidates.id; ashby_candidate_id = applications.ashby_candidate_id), as HIKU last copied them for the Calibration page: author_kind ta (a person) or system. content_text is text people wrote; a private note shows only that it exists (is_private, no text). Only notes of the Ashby person a live application of this candidate points at. Left out: a candidate under a decision-use block or a restriction request.',
  },
  {
    name: 'ta_feedback_reads',
    columns: ['application_id', 'decision_use_blocked', 'last_read_at', 'feedback_complete', 'notes_complete',
      'check_error_code'],
    freeText: [],
    comment: "How complete and fresh HIKU's copy of the TA feedback and notes is, per application (application_id = applications.id): when it was last read from Ashby, whether that read had every feedback form (feedback_complete) and every note (notes_complete), and its last error code. Only applications whose Christy scorecard reached Ashby are copied. Under a decision-use block every field but the flag is null (the copy is withheld).",
  },
  // M047 own reviews (migration 0229): Hiku's stored review of a candidate's screening call.
  {
    name: 'candidate_reviews',
    columns: ['id', 'candidate_id', 'session_id', 'assessment_id', 'assessment_revision', 'scorecard_version_id',
      'role_id', 'job_mapping_id', 'decision_use_blocked', 'scorer_recommendation', 'verdict', 'agreement',
      'confidence', 'confidence_basis', 'metrics', 'summary', 'quotes_dropped', 'injection_seen', 'blind',
      'packet_version', 'model', 'effort', 'created_at', 'created_on_ist', 'stale'],
    freeText: ['confidence_basis', 'metrics', 'summary'],
    comment: "Ask Hiku's OWN review of a candidate's screening call (candidate_id = candidates.id, assessment_id = assessments.id): its verdict (select, borderline, reject or cannot_judge), the scorer's recommendation it was set against (advance, hold or reject), agreement (agrees, more_positive, more_negative, uncertain or not_comparable; only more_positive and more_negative are an override), confidence (high, medium or low) with the inputs it came from, the metrics with their levels and quoted evidence, and a summary. Only the current review of the candidate (one per candidate; an older one is replaced). It changes no scorecard, verdict, status or Ashby field. stale is true when a newer non-R1 assessment exists or the review is over 90 days old; check with the reviewer before reusing it. summary, metrics and confidence_basis are text from the review, built from the candidate's own words. Under a decision-use block the verdict, agreement, confidence, metrics, summary, quotes_dropped and injection_seen are null. Left out: a candidate under a restriction or erasure request.",
  },
  {
    name: 'candidate_review_criteria',
    columns: ['id', 'review_id', 'candidate_id', 'decision_use_blocked', 'criterion_key', 'label', 'result',
      'finding', 'evidence', 'confidence'],
    freeText: ['label', 'finding', 'evidence'],
    comment: "How Ask Hiku's review answered each criterion of the request (review_id = candidate_reviews.id): criterion_key (notice_ready_to_join, compensation_negotiable, night_shift_ok, domain_relevance or custom:<hex>), the user's own label, the result (meets, does_not_meet, answered, unclear or not_asked; answered is a question whose answer is in finding; not_asked is never a no), the finding and the quoted evidence, and the confidence. label, finding and evidence are text built from the user's words and the candidate's own words. Only criteria of a current review. Under a decision-use block the result, finding, evidence and confidence are null. Left out: a candidate under a restriction or erasure request.",
  },
  // Ready-made reports (migration 0236): the TA decision per application with its IST day, and the stage catalogue.
  {
    name: 'ashby_stages',
    columns: ['stage_id', 'interview_plan_id', 'title', 'stage_type', 'order_in_plan', 'milestone'],
    freeText: [],
    comment: 'The Ashby stage catalogue: one row per stage (stage_id = application_progress.current_stage_id), with its interview plan, title (text staff wrote in Ashby), Ashby stage type, zero-indexed order_in_plan and the milestone the impact page counts it under (christy, r1 to r5, reference, offer, hired, archived, other). Stages of different jobs can share a title.',
  },
  {
    name: 'ta_decisions',
    columns: ['application_id', 'candidate_id', 'job_mapping_id', 'role_id', 'decision_use_blocked', 'ta_decision',
      'has_ai_scorecard', 'current_stage_id', 'stage_entered_on_ist', 'archived_on_ist', 'decided_on_ist'],
    freeText: [],
    comment: "What the talent team did in Ashby with each TRACKED application, by the product's own 0198 rule (application_id = applications.id): ta_decision rejected (archived at any stage), accepted (hired, or active past the job's Hello Christy stage) or pending. has_ai_scorecard is true for the one application the candidate's latest phone AI recommendation belongs to. decided_on_ist is the IST day of the CURRENT decision: the archive day when rejected, the day the current stage was entered when accepted (a person who moved again later shows their latest move); null when pending. Left out: untracked applications (no covered Ashby link, a restriction or erasure request, the erasure list, a public booking import). Under a decision-use block the row stays with decision_use_blocked true and every decision field null.",
  },
]);

export const HIKU_READ_VIEW_NAMES: readonly string[] = Object.freeze(HIKU_READ_VIEWS.map((v) => v.name));

/** Every free-text column name of any view (a result column with one of these names is free text). */
export const HIKU_READ_FREE_TEXT_COLUMNS: ReadonlySet<string> = new Set(HIKU_READ_VIEWS.flatMap((v) => v.freeText));
