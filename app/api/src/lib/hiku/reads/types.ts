/**
 * Ask Hiku reads: the SQL type of every hiku_read column (migrations 0201, 0223, 0229 and 0236), as the query compiler needs it.
 * Generated from the database (information_schema.columns, `data_type`). The SQL assert file checks the md5 of
 * `hikuReadTypeListing()` against the live views, so a view or column change not made here fails a test.
 */

export type HikuSqlType = 'uuid' | 'int' | 'num' | 'bool' | 'date' | 'ts' | 'text' | 'json';

/** information_schema `data_type` per column, in each view's column order; views by name. */
export const HIKU_READ_DATA_TYPES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  agents: Object.freeze({
    id: 'uuid', title: 'text', agent_name: 'text', bot_type: 'text', interview_kind: 'text',
    interest_check: 'boolean', is_active: 'boolean', owner_id: 'uuid', active_scorecard_version_id: 'uuid',
    required_skills: 'jsonb', questions: 'jsonb', jd: 'text', interviewer_instructions: 'text',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  application_progress: Object.freeze({
    application_id: 'uuid', decision_use_blocked: 'boolean', status: 'text', current_stage_id: 'text',
    current_stage_entered_at: 'timestamp with time zone', current_job_id: 'text', archive_reason_type: 'text',
    archived_at: 'timestamp with time zone', ashby_updated_at: 'timestamp with time zone',
    last_checked_at: 'timestamp with time zone', check_error_code: 'text', archive_reason: 'text',
  }),
  applications: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', job_mapping_id: 'uuid', ashby_application_id: 'text',
    ashby_candidate_id: 'text', ashby_job_id: 'text', ashby_stage_id_at_import: 'text', session_id: 'uuid',
    assessment_id: 'uuid', lifecycle: 'text', terminal_state: 'text', terminal_reason: 'text',
    intake_type: 'text', profile_outcome: 'text', submitted_at: 'timestamp with time zone',
    stage_synced_at: 'timestamp with time zone', created_at: 'timestamp with time zone',
    imported_on_ist: 'date', updated_at: 'timestamp with time zone',
  }),
  ashby_mappings: Object.freeze({
    id: 'uuid', ashby_job_id: 'text', role_id: 'uuid', label: 'text', status: 'text', status_reason: 'text',
    mapping_kind: 'text', screening_mode: 'text', delivery_mode: 'text', ai_screening_stage_id: 'text',
    ta_screening_stage_id: 'text', reference_check_stage_id: 'text', interview_id: 'text',
    feedback_form_id: 'text', invite_ttl_hours: 'integer', owner_id: 'uuid',
    activation_at: 'timestamp with time zone', archived_at: 'timestamp with time zone',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  ashby_operations: Object.freeze({
    id: 'uuid', application_id: 'uuid', operation_type: 'text', state: 'text', attempts: 'integer',
    max_attempts: 'integer', scheduled_at: 'timestamp with time zone', error_code: 'text',
    last_error_at: 'timestamp with time zone', source_session_id: 'uuid',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  ashby_stages: Object.freeze({
    stage_id: 'text', interview_plan_id: 'text', title: 'text', stage_type: 'text', order_in_plan: 'integer',
    milestone: 'text',
  }),
  assessments: Object.freeze({
    id: 'uuid', session_id: 'uuid', candidate_id: 'uuid', source: 'text', partial: 'boolean',
    scoring_status: 'text', schema_version: 'integer', revision: 'integer', supersedes_assessment_id: 'uuid',
    scorecard_version_id: 'uuid', score_scale_max: 'smallint', decision_use_blocked: 'boolean',
    recommendation: 'text', overall_score: 'numeric', weighted_score_5: 'numeric', summary: 'text',
    metric_results: 'jsonb', english: 'jsonb', tone: 'jsonb', role_fit: 'jsonb', communication: 'jsonb',
    motivation: 'jsonb', resume_conflicts: 'jsonb', evidence_grade: 'text', evidence_reason: 'text',
    evidence_answered: 'integer', evidence_planned: 'integer', created_at: 'timestamp with time zone',
    scored_on_ist: 'date', updated_at: 'timestamp with time zone',
  }),
  candidate_questions: Object.freeze({
    engagement_id: 'uuid', role_id: 'uuid', status: 'text', questions: 'jsonb',
    generated_at: 'timestamp with time zone', created_at: 'timestamp with time zone',
  }),
  candidate_review_criteria: Object.freeze({
    id: 'uuid', review_id: 'uuid', candidate_id: 'uuid', decision_use_blocked: 'boolean', criterion_key: 'text',
    label: 'text', result: 'text', finding: 'text', evidence: 'jsonb', confidence: 'text',
  }),
  candidate_reviews: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', session_id: 'uuid', assessment_id: 'uuid', assessment_revision: 'integer',
    scorecard_version_id: 'uuid', role_id: 'uuid', job_mapping_id: 'uuid', decision_use_blocked: 'boolean',
    scorer_recommendation: 'text', verdict: 'text', agreement: 'text', confidence: 'text',
    confidence_basis: 'jsonb', metrics: 'jsonb', summary: 'text', quotes_dropped: 'integer',
    injection_seen: 'boolean', blind: 'boolean', packet_version: 'integer', model: 'text', effort: 'text',
    created_at: 'timestamp with time zone', created_on_ist: 'date', stale: 'boolean',
  }),
  candidates: Object.freeze({
    id: 'uuid', role_id: 'uuid', owner_id: 'uuid', name: 'text', email: 'text', phone_e164: 'text',
    phone_valid: 'boolean', experience_years: 'numeric', skills: 'jsonb', resume_facts: 'jsonb',
    status: 'text', ats_source: 'text', ats_external_id: 'text', consent_source: 'text',
    consent_at: 'timestamp with time zone', decision_use_blocked: 'boolean',
    ashby_phone_applied_at: 'timestamp with time zone', created_at: 'timestamp with time zone',
    created_on_ist: 'date', updated_at: 'timestamp with time zone',
  }),
  funnel_daily_by_agent: Object.freeze({
    cohort_day: 'date', role_id: 'uuid', candidates_total: 'integer', entered_parse: 'integer',
    parsed_ok: 'integer', needs_review: 'integer', parse_failed: 'integer', dialed: 'integer',
    connected: 'integer', consent_passed: 'integer', consent_dropped: 'integer', answered_ge1: 'integer',
    scored: 'integer', qualified: 'integer', on_hold: 'integer', disqualified: 'integer',
    human_review: 'integer', reached_reference_check: 'integer', hr_qualified: 'integer',
    hr_disqualified: 'integer', hr_awaiting: 'integer', hr_unknown: 'integer', attempts_total: 'integer',
    connects_total: 'integer', total_call_seconds: 'bigint', median_ttfc_sec: 'numeric',
    p95_ttfc_sec: 'numeric', refreshed_at: 'timestamp with time zone',
  }),
  funnel_daily_by_job: Object.freeze({
    cohort_day: 'date', job_mapping_id: 'uuid', candidates_total: 'integer', entered_parse: 'integer',
    parsed_ok: 'integer', needs_review: 'integer', parse_failed: 'integer', dialed: 'integer',
    connected: 'integer', consent_passed: 'integer', consent_dropped: 'integer', answered_ge1: 'integer',
    scored: 'integer', qualified: 'integer', on_hold: 'integer', disqualified: 'integer',
    human_review: 'integer', reached_reference_check: 'integer', hr_qualified: 'integer',
    hr_disqualified: 'integer', hr_awaiting: 'integer', hr_unknown: 'integer', attempts_total: 'integer',
    connects_total: 'integer', total_call_seconds: 'bigint', median_ttfc_sec: 'numeric',
    p95_ttfc_sec: 'numeric', refreshed_at: 'timestamp with time zone',
  }),
  lexy_attempts: Object.freeze({
    session_id: 'uuid', round_id: 'uuid', attempt_number: 'integer', persona_id: 'text',
    persona_variant: 'text', counted: 'boolean', outcome: 'text', created_at: 'timestamp with time zone',
  }),
  lexy_bookings: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', round_id: 'uuid', session_id: 'uuid', status: 'text', reason: 'text',
    source: 'text', start_at: 'timestamp with time zone', starts_on_ist: 'date',
    end_at: 'timestamp with time zone', calendar_state: 'text', invite_sent_at: 'timestamp with time zone',
    move_count: 'smallint', staff_trial: 'boolean', video_source: 'text', ashby_application_id: 'text',
    ashby_interview_stage_id: 'text', created_at: 'timestamp with time zone',
    updated_at: 'timestamp with time zone',
  }),
  lexy_rounds: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', role_id: 'uuid', kind: 'text', channel: 'text', status: 'text',
    expires_at: 'timestamp with time zone', attempts_allowed: 'integer', attempts_counted: 'integer',
    starts_used: 'integer', decision_use_blocked: 'boolean', recommendation: 'text', overall: 'numeric',
    assessment_id: 'uuid', status_written_at: 'timestamp with time zone',
    pending_reject_until: 'timestamp with time zone', held_minutes: 'numeric', created_by: 'uuid',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  metric_library: Object.freeze({
    id: 'uuid', key: 'text', name: 'text', description: 'text', default_instruction: 'text', rubric: 'jsonb',
    archived_at: 'timestamp with time zone', version: 'integer', created_at: 'timestamp with time zone',
    updated_at: 'timestamp with time zone',
  }),
  phone_appointments: Object.freeze({
    id: 'uuid', engagement_id: 'uuid', starts_at: 'timestamp with time zone',
    ends_at: 'timestamp with time zone', starts_on_ist: 'date', status: 'text', source: 'text',
    confirmed_at: 'timestamp with time zone', cancel_reason: 'text', created_by: 'uuid',
    created_at: 'timestamp with time zone',
  }),
  phone_attempts: Object.freeze({
    id: 'uuid', engagement_id: 'uuid', attempt_seq: 'integer', ist_day_seq: 'smallint', kind: 'text',
    state: 'text', outcome_class: 'text', abandon_reason: 'text', prior_engagement_state: 'text',
    session_id: 'uuid', admitted_at: 'timestamp with time zone', answered_at: 'timestamp with time zone',
    classified_at: 'timestamp with time zone', ended_at: 'timestamp with time zone',
    recording_ready: 'boolean', recording_duration_ms: 'integer', created_at: 'timestamp with time zone',
    dialled_on_ist: 'date',
  }),
  phone_engagements: Object.freeze({
    id: 'uuid', application_id: 'uuid', candidate_id: 'uuid', role_id: 'uuid', state: 'text',
    state_reason: 'text', cycle_number: 'integer', no_answer_attempts: 'integer', no_answer_limit: 'integer',
    reconnects_used: 'integer', provider_failures: 'integer', next_eligible_at: 'timestamp with time zone',
    last_attempt_at: 'timestamp with time zone', session_id: 'uuid', terminal_at: 'timestamp with time zone',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  recruiter_notes: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', author_id: 'uuid', note: 'text', round_id: 'uuid', session_id: 'uuid',
    media_ms: 'integer', created_at: 'timestamp with time zone',
  }),
  scorecard_metrics: Object.freeze({
    id: 'uuid', scorecard_version_id: 'uuid', library_metric_id: 'uuid', metric_key: 'text', name: 'text',
    instruction: 'text', rubric: 'jsonb', weight_percent: 'numeric', display_order: 'integer',
    created_at: 'timestamp with time zone',
  }),
  scorecard_versions: Object.freeze({
    id: 'uuid', role_id: 'uuid', version: 'integer', created_by: 'uuid',
    created_at: 'timestamp with time zone',
  }),
  sessions: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', role_id: 'uuid', owner_id: 'uuid', mode: 'text', provider: 'text',
    status: 'text', terminal_reason: 'text', current_question_index: 'integer', phone_engagement_id: 'uuid',
    interview_round_id: 'uuid', started_at: 'timestamp with time zone', started_on_ist: 'date',
    ended_at: 'timestamp with time zone', duration_sec: 'integer', waiting_at: 'timestamp with time zone',
    created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone',
  }),
  ta_decisions: Object.freeze({
    application_id: 'uuid', candidate_id: 'uuid', job_mapping_id: 'uuid', role_id: 'uuid',
    decision_use_blocked: 'boolean', ta_decision: 'text', has_ai_scorecard: 'boolean', current_stage_id: 'text',
    stage_entered_on_ist: 'date', archived_on_ist: 'date', decided_on_ist: 'date',
  }),
  ta_feedback: Object.freeze({
    id: 'uuid', application_id: 'uuid', candidate_id: 'uuid', author_kind: 'text', form_kind: 'text',
    author_name: 'text', form_title: 'text', submitted_at: 'timestamp with time zone', submitted_on_ist: 'date',
    overall_value: 'text', overall_label: 'text', answers: 'jsonb', truncated: 'boolean',
  }),
  ta_feedback_reads: Object.freeze({
    application_id: 'uuid', decision_use_blocked: 'boolean', last_read_at: 'timestamp with time zone',
    feedback_complete: 'boolean', notes_complete: 'boolean', check_error_code: 'text',
  }),
  ta_notes: Object.freeze({
    id: 'uuid', candidate_id: 'uuid', ashby_candidate_id: 'text', author_kind: 'text', author_name: 'text',
    noted_at: 'timestamp with time zone', noted_on_ist: 'date', is_private: 'boolean', content_text: 'text',
    truncated: 'boolean',
  }),
  transcript_turns: Object.freeze({
    id: 'uuid', session_id: 'uuid', turn_index: 'integer', speaker: 'text', text: 'text', phase: 'text',
    is_gate: 'boolean', interrupted: 'boolean', created_at: 'timestamp with time zone',
  }),
});

const KIND: Readonly<Record<string, HikuSqlType>> = Object.freeze({
  uuid: 'uuid', integer: 'int', smallint: 'int', bigint: 'int', numeric: 'num', boolean: 'bool', date: 'date',
  'timestamp with time zone': 'ts', text: 'text', jsonb: 'json',
});

/** The compiler's type of every column. */
export const HIKU_READ_TYPES: Readonly<Record<string, Readonly<Record<string, HikuSqlType>>>> = Object.freeze(
  Object.fromEntries(Object.entries(HIKU_READ_DATA_TYPES).map(([view, cols]) => [
    view,
    Object.freeze(Object.fromEntries(Object.entries(cols).map(([col, t]) => {
      const kind = KIND[t];
      if (!kind) throw new Error(`hiku_read_type_unknown:${view}.${col}`);
      return [col, kind];
    }))),
  ])),
);

/** `view.column:data_type`, comma-joined, views by name and columns in order: what the SQL test hashes. */
export function hikuReadTypeListing(): string {
  return Object.keys(HIKU_READ_DATA_TYPES).sort().flatMap((view) => Object.entries(HIKU_READ_DATA_TYPES[view]).map(([col, t]) => `${view}.${col}:${t}`)).join(',');
}
