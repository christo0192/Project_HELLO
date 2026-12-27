/**
 * access-matrix-world.ts: the seeded records behind access-matrix.test.ts, and what each database function
 * answers. Three candidates with everything that hangs off them, owned by the interviewer, by someone else and
 * by nobody, plus the private records of the caller and of someone else. All of it is made up.
 */
import { createHash } from 'node:crypto';
import type { Row, RpcAnswers } from './access-matrix-db.js';
import type { Names } from './access-matrix-record.js';
import { validScorecard, validScript } from './r1-bots-fixtures.js';
import { sourceSqlAnswers } from './whatsapp-sources-fixtures.js';
import { contentSha, scorecardSha } from '../../lib/r1/structured/canonical.js';

/** Tuesday 2026-12-22, 11:30 in India: a working hour, so nothing answers "outside calling hours". */
export const NOW = '2026-12-22T06:00:00.000Z';
const ago = (hours: number): string => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();
const ahead = (hours: number): string => ago(-hours);

export const OWNERS = ['mine', 'other', 'nobody'] as const;
/** `mine` is the interviewer's, `other` another person's, `nobody` has no owner; `own` is the caller's own. */
export type Owner = (typeof OWNERS)[number] | 'own';

const KINDS = [
  'user', 'candidate', 'role', 'session', 'r1session', 'assessment', 'r1assessment', 'round', 'engagement', 'attempt',
  'appointment', 'link', 'mapping', 'resume', 'note', 'booking', 'flag', 'metric', 'version', 'appeal', 'dsar', 'hold', 'policy', 'entry',
  'operation', 'thing', 'application', 'bot', 'botversion',
  'reply', 'rating', 'document', 'picture',
] as const;
export type Kind = (typeof KINDS)[number];
const uuid = (kind: number, n: number): string => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const USERS = { admin: uuid(1, 1), interviewer: uuid(1, 2), viewer: uuid(1, 3), shared: uuid(1, 4), someone: uuid(1, 5) } as const;
export type Id = (kind: Kind, owner?: Owner) => string;
export const idOf = (kind: Kind, owner: Owner): string => uuid(KINDS.indexOf(kind) + 1, 10 + [...OWNERS, 'own'].indexOf(owner));

const PHONE: Record<string, string> = { mine: '+910000000011', other: '+910000000012', nobody: '+910000000013' };

export const NAMES: Names = new Map([
  ...Object.entries(USERS).map(([name, value]) => [value, `<user:${name}>`] as [string, string]),
  ...KINDS.flatMap((kind) => [...OWNERS, 'own' as const].map((owner) => [idOf(kind, owner), `<${kind}:${owner}>`] as [string, string])),
  ...Object.entries(PHONE).map(([owner, value]) => [value, `<phone:${owner}>`] as [string, string]),
]);

/** Columns the database fills in on insert, where the API reads them back. */
export const DEFAULTS: Record<string, Row> = { hiku_conversations: { status: 'active', last_seq: 0, digest_opt_in: false, last_message_at: NOW } };

/** What every stored file holds, but for the call manifests, which must describe the recording they sit beside. */
export const STORED = 'OggS stored bytes';
const STORED_SHA256 = createHash('sha256').update(STORED).digest('hex');
export const FILES: ReadonlyMap<string, string> = new Map(OWNERS.map((owner) => {
  const key = `phone/${idOf('attempt', owner)}`;
  return [`${key}.json`, JSON.stringify({ schema_version: 1, object_key: `${key}.ogg`, content_type: 'audio/ogg', sha256: STORED_SHA256, size_bytes: STORED.length, egress_id: null })];
}));

/** What a structured Lexy bot asks, how it rates, and what it says: the draft and its published version are the same. */
export const BOT_DRAFT = {
  script: validScript(), scorecard: validScorecard(),
  spoken: { role_name: 'Advisor', max_minutes: 30, job_description: 'Sell courses.', candidate_facts: 'The office has a canteen.' },
};
const BOT_SHAS = { content_sha: contentSha(BOT_DRAFT), scorecard_sha: scorecardSha(BOT_DRAFT.scorecard) };

export function buildTables(caller: string): Record<string, Row[]> {
  const t: Record<string, Row[]> = {};
  const add = (table: string, row: Row) => { (t[table] ??= []).push(row); };
  for (const owner of OWNERS) {
    const id = (kind: Kind) => idOf(kind, owner);
    const ownerId = owner === 'mine' ? USERS.interviewer : owner === 'other' ? USERS.someone : null;
    add('roles', {
      id: id('role'), title: `Role ${owner}`, jd: 'Sell courses.', required_skills: ['sales'], is_active: true, created_at: ago(900),
      updated_at: ago(800), owner_id: ownerId, interviewer_instructions: '', active_scorecard_version_id: null, agent_name: `Agent ${owner}`,
      interview_kind: null, interest_check: false, bot_type: null,
      screening_template: [{ id: 'q1', question: 'Why do you want this job?', weight: 1, mandatory: true }],
    });
    add('candidates', {
      id: id('candidate'), role_id: id('role'), resume_id: id('resume'), name: `Candidate ${owner}`, email: `${owner}@candidate.example`,
      phone_raw: PHONE[owner], phone_e164: PHONE[owner], phone_valid: true, skills: ['sales'], experience_years: 3, parsed: { summary: 'Sales' },
      status: 'screened', consent_source: 'job_application', consent_at: ago(700), ats_external_id: null, ats_source: null,
      created_at: ago(700), updated_at: ago(20), owner_id: ownerId, decision_use_blocked_at: null, ashby_phone_applied_at: null,
    });
    add('call_sessions', {
      id: id('session'), candidate_id: id('candidate'), role_id: id('role'), mode: 'live', provider: 'livekit-phone', status: 'completed',
      current_question_index: 1, started_at: ago(48), ended_at: ago(47), duration_sec: 600, created_at: ago(48), updated_at: ago(47), owner_id: ownerId,
      recording_object_key: `phone/${id('session')}.ogg`, recording_quarantined: false, recording_integrity_verified_at: ago(46), recording_content_type: 'audio/ogg',
      recording_size_bytes: 1000, recording_captured_duration_sec: 600, observability: {}, phone_engagement_id: id('engagement'), interview_round_id: null, provenance: null,
      external_call_id: `phone-${owner}`,
    });
    add('call_sessions', {
      id: id('r1session'), candidate_id: id('candidate'), role_id: id('role'), mode: 'live', provider: 'livekit-r1', status: 'completed',
      current_question_index: 0, started_at: ago(24), ended_at: ago(23), duration_sec: 1200, created_at: ago(24), updated_at: ago(23), owner_id: ownerId,
      recording_object_key: null, recording_quarantined: false, observability: {}, phone_engagement_id: null, interview_round_id: id('round'), provenance: null,
    });
    add('assessments', {
      id: id('assessment'), session_id: id('session'), candidate_id: id('candidate'), source: 'phone', overall_score: 72, recommendation: 'advance',
      summary: 'Good call.', created_at: ago(46), updated_at: ago(46), schema_version: 1, revision: 1, scoring_status: 'complete', partial: false,
      score_scale_max: 5, provenance: null, metric_results: null, weighted_score_5: null, scorecard_version_id: null, raw: { overall_score: 72, recommendation: 'advance', summary: 'Good call.' },
      supersedes_assessment_id: null, rescore_request_id: null, evidence_grade: null,
    });
    add('assessments', {
      id: id('r1assessment'), session_id: id('r1session'), candidate_id: id('candidate'), source: 'r1', overall_score: 64, recommendation: 'hold',
      summary: 'Good interview.', created_at: ago(22), updated_at: ago(22), schema_version: 1, revision: 1, scoring_status: 'complete', partial: false,
      score_scale_max: 5, provenance: null, metric_results: null, weighted_score_5: null, scorecard_version_id: null, raw: null,
      supersedes_assessment_id: null, rescore_request_id: null, evidence_grade: null,
    });
    for (const [n, speaker] of ['agent', 'candidate'].entries()) {
      for (const session of ['session', 'r1session'] as const) {
        add('transcript_turns', {
          id: `${session}-${owner}-${n}`, session_id: id(session), turn_index: n, speaker, text: `Line ${n} of ${owner}`, started_at: ago(47), ended_at: ago(47),
          start_ms: n * 1000, end_ms: n * 1000 + 900, created_at: ago(47), phone_call_attempt_id: session === 'session' ? id('attempt') : null, provenance: null,
        });
      }
    }
    add('interview_rounds', {
      id: id('round'), candidate_id: id('candidate'), role_id: id('role'), kind: 'sales_r1', status: 'completed', expires_at: ahead(48),
      attempts_allowed: 1, attempts_counted: 1, starts_used: 1, recommendation: 'hold', overall: 64, assessment_id: id('r1assessment'),
      status_write: null, status_written_at: null, pending_reject_until: null, pending_reject_cancelled_at: null, consent_locale: 'en-IN', channel: 'browser',
      created_by: ownerId ?? USERS.admin, version: 1, created_at: ago(30), updated_at: ago(22), charged_attempt_number: 1, held_minutes: 0,
      candidate_status_at_send: 'screened', status_write_audit: null, status_write_assessment_id: null,
    });
    add('interview_round_attempts', {
      session_id: id('r1session'), round_id: id('round'), attempt_number: 1, persona_id: 'p1_career_switcher', persona_version: 1, persona_variant: 'a',
      content_sha: null, counted: true, outcome: 'complete', created_at: ago(24),
    });
    add('interview_round_recordings', {
      session_id: id('r1session'), round_id: id('round'), bucket: 'r1-recordings', prefix: `r1/${id('round')}/${id('r1session')}/`, requested_mode: 'av',
      status: 'ready', layout: 'combined', has_video: true, video_key: `r1/${id('round')}/${id('r1session')}/final.mp4`, video_bytes: 1000, video_content_type: 'video/mp4', video_etag: null, audio_etag: null,
      audio_key: null, audio_bytes: null, started_at_ms: 0, duration_ms: 1_200_000, width: 1280, height: 720, created_at: ago(24), updated_at: ago(23),
      finalized_at: ago(23), delete_after: ahead(2000), deleted_at: null, delete_requested_at: null,
    });
    add('recruiter_notes', {
      id: id('note'), candidate_id: id('candidate'), author_id: ownerId ?? USERS.admin, note: 'Strong closer.', created_at: ago(10), round_id: null,
      session_id: null, media_ms: null,
    });
    add('phone_review_marks', { session_id: id('session'), candidate_id: id('candidate'), reviewed_by: ownerId ?? USERS.admin, reviewed_at: ago(9) });
    add('r1_review_marks', { round_id: id('round'), attempt_session_id: id('r1session'), reviewed_by: ownerId ?? USERS.admin, reviewed_at: ago(9) });
    add('ashby_job_mappings', {
      id: id('mapping'), provider: 'ashby', external_job_id: `job-${owner}`, role_id: id('role'), ai_screening_stage_id: 'stage-ai', ta_screening_stage_id: 'stage-ta',
      feedback_form_id: 'form', interview_id: 'interview', attribution_user_id: 'person', owner_id: ownerId ?? USERS.admin, delivery_mode: 'both', invite_ttl_hours: 72,
      config_version: 1, status: 'enabled', status_reason: null, label: `Job ${owner}`, created_at: ago(900), updated_at: ago(800), screening_mode: 'phone_primary',
      reference_check_stage_id: 'stage-ref', activation_at: ago(900), activation_epoch: 1, archived_at: null, mapping_kind: 'screening', cold_role_id: null, warm_role_id: null,
    });
    // A structured Lexy bot always has an owner (`owner_id` is not null), so nobody's job has no bot.
    if (ownerId !== null) {
      add('r1_bots', {
        id: id('bot'), name: `Bot ${owner}`, bot_type: 'structured', status: 'live', owner_id: ownerId, ...BOT_DRAFT.spoken, draft_script: BOT_DRAFT.script, draft_scorecard: BOT_DRAFT.scorecard,
        draft_revision: 3, draft_valid: true, latest_version_id: id('botversion'), created_by: ownerId, updated_by: ownerId, created_at: ago(90), updated_at: ago(80), archived_at: null, archived_by: null,
      });
      add('r1_bot_versions', { id: id('botversion'), bot_id: id('bot'), version: 1, schema_version: 1, ...structuredClone(BOT_DRAFT), ...BOT_SHAS, created_by: ownerId, created_at: ago(85) });
      add('r1_bot_job_attachments', {
        id: `attachment-${owner}`, bot_id: id('bot'), provider: 'ashby', external_job_id: `job-${owner}`, job_label: `Job ${owner}`, attached_by: USERS.admin, attached_at: ago(82), detached_at: null, detached_by: null,
      });
    }
    add('ashby_application_links', {
      id: id('link'), provider: 'ashby', external_application_id: id('application'), external_candidate_id: `person-${owner}`, external_job_id: `job-${owner}`,
      external_stage_id: 'stage-ai', job_mapping_id: id('mapping'), candidate_id: id('candidate'), session_id: id('session'), invite_id: null,
      assessment_id: id('assessment'), lifecycle: 'completed', terminal_state: null, terminal_reason: null, created_at: ago(700), updated_at: ago(20),
      submitted_at: ago(701), stage_synced_at: ago(20), intake_type: 'resume_parsing', call_lane: null, routing_block: null,
    });
    add('ashby_operations', {
      id: id('operation'), application_link_id: id('link'), provider: 'ashby', operation_type: 'scorecard_write', operation_key: `scorecard-${owner}`, state: 'failed',
      attempts: 3, max_attempts: 3, scheduled_at: ago(20), error_code: 'provider_error', error_detail: null, created_at: ago(20), updated_at: ago(19), source_session_id: id('session'),
    });
    add('ashby_resume_ingestions', {
      id: `ingestion-${owner}`, application_link_id: id('link'), provider: 'ashby', state: 'ready', failed_reason: null, attempts: 1, created_at: ago(700), updated_at: ago(699),
    });
    add('phone_engagements', {
      id: id('engagement'), application_link_id: id('link'), candidate_id: id('candidate'), role_id: id('role'), state: 'scheduled', state_reason: null, epoch: 1, version: 2,
      no_answer_attempts: 1, reconnects_used: 0, provider_failures: 0, next_eligible_at: ahead(5), last_attempt_at: ago(48), session_id: id('session'), consent_record_id: null,
      terminal_at: null, created_at: ago(60), updated_at: ago(20), cycle_number: 1, no_answer_limit: 3, call_now_at: null,
    });
    add('phone_call_attempts', {
      id: id('attempt'), engagement_id: id('engagement'), attempt_seq: 1, epoch: 1, kind: 'initial', state: 'ended', outcome_class: 'completed', prior_engagement_state: 'eligible', ist_date: '2026-12-20',
      session_id: id('session'), admitted_at: ago(48), answered_at: ago(48), classified_at: ago(48), ended_at: ago(47), created_at: ago(48), ist_day_seq: 1,
      recording_manifest_key: `phone/${id('attempt')}.json`, recording_sha256: STORED_SHA256, egress_id: null, recording_object_key: `phone/${id('attempt')}.ogg`, recording_role: 'primary', recording_ready: true, recording_quarantined: false, recording_content_type: 'audio/ogg',
      recording_size_bytes: STORED.length, recording_session_id: id('session'), recording_deleted_at: null, recording_duration_ms: 600_000, livekit_target: 'cloud',
    });
    add('phone_appointments', {
      id: id('appointment'), engagement_id: id('engagement'), starts_at: ahead(5), ends_at: ahead(5.5), ist_date: '2026-12-22', status: 'scheduled', source: 'hr_manual',
      confirmed_at: null, created_by: ownerId ?? USERS.admin, cancel_reason: null, version: 1, created_at: ago(20), updated_at: ago(20), confirmed_from_attempt_id: null,
    });
    add('r1_meet_bookings', {
      id: id('booking'), ashby_application_id: id('application'), candidate_id: id('candidate'), round_id: id('round'), status: 'completed', reason: 'attempt_settled', version: 1,
      meet_url: 'https://meet.google.com/aaa-bbbb-ccc', start_at: ago(24), end_at: ago(23), recall_bot_id: null, session_id: id('r1session'), created_at: ago(30),
      updated_at: ago(23), source: 'public_page', staff_trial: false, move_count: 0, key_attempt: 0, ticket_arms: 0, objective_profile: 'sales_r1', video_source: 'candidate',
    });
    add('r1_integrity_flags', {
      id: id('flag'), flag8: 'aaaa1111', session_id: id('r1session'), round_id: id('round'), booking_id: id('booking'), origin: 'live', detection_id: id('thing'), epoch: 1,
      rule_id: 'face_absent', rule_version: '1', engine: 'pb', participant_role: 'candidate', participant_id: 1, mode: 'on', started_at: ago(23.5), ended_at: ago(23.4),
      measured: {}, thresholds: {}, vlm_verdict: null, post_call_status: 'none', evidence_mask: 1, evidence_frames: 1, lexy: null, created_at: ago(23.5),
    });
    add('appeal_requests', {
      id: id('appeal'), candidate_id: id('candidate'), session_id: id('session'), assessment_id: id('assessment'), category: 'scoring', description: 'Please look again.',
      status: 'open', created_at: ago(15), updated_at: ago(15),
    });
    add('data_subject_requests', {
      id: id('dsar'), candidate_id: id('candidate'), request_type: 'export', request_status: 'pending', requested_by: ownerId ?? USERS.admin, requested_at: ago(14),
      reviewed_by: null, reviewed_at: null, fulfilled_at: null, rejection_reason: null, legal_hold_blocked: false, notes: null, metadata: {}, created_at: ago(14), updated_at: ago(14),
    });
    add('legal_holds', {
      id: id('hold'), entity_type: 'resume', entity_id: id('resume'), hold_reason: 'Case', hold_source: 'other', placed_by: USERS.admin, placed_at: ago(13), released_at: null,
      released_by: null, release_reason: null, expires_at: null, metadata: {}, created_at: ago(13), updated_at: ago(13),
    });
    add('consent_records', {
      id: `consent-${owner}`, candidate_id: id('candidate'), source: 'job_application', proof: {}, created_at: ago(700), version: '1.0', updated_at: ago(700),
      consents: ['ai_interview', 'recording', 'purpose', 'data_processing', 'retention', 'rights'], status: 'granted', expires_at: null,
    });
    add('resumes', {
      id: id('resume'), candidate_id: id('candidate'), storage_path: `${id('candidate')}/resume.pdf`, file_name: 'resume.pdf', mime: 'application/pdf', size_bytes: 1000,
      raw_text: 'Sales', created_at: ago(700), scan_status: 'clean',
    });
    add('notification_intents', {
      id: `intent-${owner}`, idempotency_key: `intent-${owner}`, kind: 'assessment_ready', candidate_id: id('candidate'), consent_verified: true,
      payload: { candidate_id: id('candidate'), session_id: id('session') }, created_at: ago(8),
    });
  }
  const own = (kind: Kind) => idOf(kind, 'own');
  // Records private to one person: the caller's own, and another person's.
  for (const [id, owner] of [[own, caller], [(kind: Kind) => idOf(kind, 'other'), USERS.someone]] as const) {
    add('role_drafts', {
      id: id('thing'), owner_id: owner, job_role: 'Advisor', status: 'running', phase: {}, draft: null, attempts: 1, repaired: null, error_reason: null, error_message: null,
      cancelled_at: null, created_at: ago(1), updated_at: ago(1),
    });
    add('hiku_conversations', {
      id: id('thing'), owner_id: owner, title: 'My chat', kind: 'question', status: 'active', role_id: null, mapping_id: null, test_candidate_id: null, digest_opt_in: false,
      digest_last_posted_on: null, last_seq: 1, created_at: ago(5), last_message_at: ago(4), archived_at: null,
    });
    add('hiku_messages', { id: `message-${owner}`, conversation_id: id('thing'), seq: 1, author: 'user', kind: 'text', body: 'Hello', card: null, turn_id: null, client_message_id: null, created_at: ago(4) });
    add('hiku_turns', {
      id: id('entry'), conversation_id: id('thing'), user_id: owner, trigger: 'message', state: 'done', steps: 1, error_code: null, model_requested: 'model', effort_requested: 'high',
      machine_id: 'matrix', lease_until: ago(3), cancel_requested_at: null, created_at: ago(4), started_at: ago(4), finished_at: ago(4), cost_estimate_usd: 0,
    });
    add('hiku_memories', { id: id('thing'), owner_id: owner, kind: 'note', subject: null, text: 'Likes short answers', source_conversation_id: null, created_at: ago(5), updated_at: ago(5) });
    add('hiku_user_agents', {
      id: id('thing'), owner_id: owner, name: 'Helper', icon: 'spark', colour: 'blue', description: null, instructions: 'Be brief.', inputs: [], answer_style: 'short', areas: [],
      starter: null, last_used_at: null, archived_at: null, version: 1, created_at: ago(5), updated_at: ago(5),
    });
    add('hiku_pending_actions', {
      id: id('thing'), conversation_id: id('thing'), tool_call_id: id('entry'), user_id: owner, tool: 'a.retired_tool', args: {}, args_hash: 'a', preview: {}, preview_hash: 'a',
      state: 'confirmed', decided_by: 'button', expires_at: ahead(1), decided_at: ago(0.1), result: null, created_at: ago(0.2),
    });
    add('hiku_reports', { id: id('thing'), conversation_id: id('thing'), owner_id: owner, kind: 'funnel', params: {}, data: { kind: 'funnel', range: { from: '2026-12-01', to: '2026-12-22' }, scope: { job_id: null, role_id: null }, blocks: [] }, sources: [], generated_at: ago(3) });
  }
  add('phone_routing_test_passes', {
    id: own('thing'), mapping_id: idOf('mapping', 'mine'), lane: 'cold', external_candidate_id: own('candidate'), armed_by: USERS.admin, armed_at: ago(0.1), expires_at: ahead(1), ended_at: null,
  });
  add('phone_control', { control_key: 'default', halted_at: null, halt_reason: null, halt_actor_id: null, updated_at: ago(100) });
  add('ashby_stage_catalog', { stage_id: 'stage-ai', title: 'AI screening', stage_type: 'Active', milestone: null, milestone_source: null, created_at: ago(900), updated_at: ago(900) });
  add('hiku_runtime_state', { singleton: true, halted: false, halted_reason: null, login_state: 'ok', brain_last_ok_at: ago(0.1), allowance_utilization: 0.1, updated_at: ago(0.1) });
  add('roles', {
    id: idOf('role', 'own'), title: 'Sales interview', jd: 'Sell', required_skills: [], is_active: true, created_at: ago(1000), updated_at: ago(1000), owner_id: USERS.admin,
    interview_kind: 'sales_r1', interviewer_instructions: '', active_scorecard_version_id: null, agent_name: null, interest_check: false, bot_type: null, screening_template: [],
  });
  add('r1_settings', {
    singleton: true, enabled: true, paused: false, auto_status_enabled: true, monthly_cap_minutes: 3250, pause_line_minutes: 3000, admission_hold_minutes: 65,
    advance_threshold: 70, hold_threshold: 50, livekit_target: 'r1', dashboard_minutes: 0, dashboard_read_at: null, updated_at: ago(100), updated_by: USERS.admin,
    allocation_set_at: ago(500), recording_mode: 'av', max_concurrent_sessions: 5, integrity_rules: {},
  });
  const metric = {
    key: 'closing', name: 'Closing', description: null, default_instruction: 'Does the person close?', rubric: { 1: 'no', 2: 'weak', 3: 'good', 4: 'strong' }, archived_at: null,
    created_by: USERS.admin, version: 1, created_at: ago(1000), updated_at: ago(1000),
  };
  add('scorecard_metric_library', { id: own('metric'), ...metric });
  add('recruiter_memberships', { user_id: USERS.someone, role: 'interviewer', active: true, created_at: ago(1000), updated_at: ago(1000) });
  add('email_allowlist', { id: own('entry'), email: 'someone@dexity.com', email_normalized: 'someone@dexity.com', role: 'interviewer', active: true, linked_user_id: USERS.someone, linked_at: ago(900), created_at: ago(1000), updated_at: ago(900) });
  add('quota_policies', { id: own('policy'), scope: 'global', scope_id: null, mode: 'live', max_sessions: 10, enabled: true, period_days: 1, created_at: ago(1000), updated_at: ago(1000) });
  add('consent_templates', { id: own('thing'), version: '1.0', locale: 'en-IN', title: 'Consent', body_md: 'Text', required_consents: ['ai_interview', 'recording'], is_active: true, created_at: ago(1000), updated_at: ago(1000) });
  add('audit_events', { id: own('entry'), action: 'resource.read', actor_id: USERS.someone, status: 200, created_at: ago(2), metadata: {} });
  return t;
}
/** Owner-scoped database functions: an owner that is not the record's own answers "not found", as the SQL does. */
const scoped = (kind: Kind, target: string, owner: string, answer: (args: Row, record: Owner) => unknown, refusal: unknown) => (args: Row): unknown => {
  const record = ([...OWNERS, 'own'] as Owner[]).find((o) => idOf(kind, o) === args[target]);
  if (!record || (args[owner] !== null && args[owner] !== undefined && !(record === 'mine' && args[owner] === USERS.interviewer))) return refusal;
  return answer(args, record);
};
const scopedList = (owner: string, answer: (record: Owner) => unknown) => (args: Row): unknown[] =>
  (args[owner] ? (args[owner] === USERS.interviewer ? ['mine' as const] : []) : [...OWNERS]).map(answer);

const calibration = (record: Owner) => ({
  candidate_id: idOf('candidate', record), link_id: idOf('link', record), candidate_name: `Candidate ${record}`, job_mapping_id: idOf('mapping', record), job_name: `Job ${record}`,
  bot: 'advance', ta: 'accepted', agreement: 'agree', ta_cards: 0, ta_notes: 0,
});
const thread = (record: Owner) => ({
  thread_id: idOf('thing', record), candidate_id: idOf('candidate', record), name: `Candidate ${record}`, job_title: 'Advisor', bot: 'christy', lane: 'warm', state: 'open',
  needs_team: false, last_activity_at: ago(1), last_from: 'candidate',
});
const impactSummary = {
  meta: { generatedAt: NOW, timezone: 'Asia/Kolkata', progressEnabled: true, lastPassAt: null, coverage: { checked: 0, total: 0 }, staleRows: 0, labelsConfigured: true, unlabelledStages: 0, minTimingN: 5 },
  filters: { from: '2026-12-01', to: '2026-12-22', job: null, jobs: [] },
  pipeline: ['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired'].map((step) => ({
    step, label: step, reached: 0, ofPrevious: null, ofCameIn: null, stillHere: 0, droppedHere: 0, sub: { label: 'talked', reached: 0 },
  })),
  verdictOutcomes: { columns: [], rows: [] }, leaves: [], timings: [], cohorts: [], byJob: [],
};
const knowledgeSettings = { enabled: true, pay_allowed: false, website: null, ta_access: false, version: 1, updated_at: ago(100), updated_by_name: null };
const knowledgeItem = {
  id: idOf('thing', 'own'), bot: 'both', job_mapping_id: null, job_title: null, heading: 'other', kind: 'note', question: null, body: 'The office has a canteen.', status: 'draft',
  version: 1, live: null, has_changes: false, needs_admin: true, source_question_id: null, created_at: ago(5), updated_at: ago(5), updated_by_name: null,
};
const knowledgeQuestion = { bot: 'christy', job_mapping_id: null, job_title: null, created_at: ago(5) };
const okVersion = { status: 'ok', version: 2 };
/** Functions whose handler only needs to hear that it worked. */
const SAYS_OK = [
  'archive_ashby_job_mapping', 'cancel_ashby_application', 'end_phone_routing_test', 'recover_ashby_ingestion_parse', 'recover_ashby_legacy_bad_output',
  'recover_ashby_model_degraded', 'reissue_ashby_manual_invite', 'release_candidate_phone_suppression', 'retry_ashby_operation', 'set_ashby_mapping_status',
  'whatsapp_conversation_done', 'whatsapp_lexy_invite_again', 'whatsapp_open_question_resolve', 'review_appeal', 'update_membership', 'toggle_maintenance',
  'override_admin_session', 'update_allowlist_entry', 'refresh_funnel_rollup', 'phone_due_gate', 'phone_routing_overview', 'r1_transition_round',
  'r1_cancel_pending_reject', 'r1_integrity_set_rules', 'arm_phone_test_gate', 'cancel_phone_appointment', 'request_phone_rescreen',
  'schedule_candidate_phone_appointment', 'set_phone_halt', 'verify_candidate_phone', 'arm_phone_routing_test', 'set_phone_routing_switch',
  'set_ashby_mapping_lanes', 'upsert_ashby_job_mapping', 'create_ashby_interview_mapping', 'phone_suppression_state', 'livekit_cloud_phone_usage',
] as const;

export const RPC: RpcAnswers = {
  ...Object.fromEntries(SAYS_OK.map((name) => [name, { status: 'ok' }])),
  ...Object.fromEntries(['whatsapp_answers_write', 'set_whatsapp_switch', 'set_whatsapp_lexy_switch', 'whatsapp_lexy_test_number', 'set_whatsapp_staff_reply_switch']
    .map((name) => [name, { ...okVersion, id: idOf('entry', 'own'), count: 1 }])),
  candidate_list_mark_dirty: 1,
  candidate_list_readiness: { other_version: false, missing: false },
  candidate_list_page: { rows: [], total: 0 },
  candidate_list_facets: {},
  candidate_list_pick: { rows: [] },
  candidate_list_review_next: { next: null },
  candidate_dashboard_summary: {},
  candidate_ta_decisions: [],
  assessment_rubrics: [],
  role_rubric_metrics: {},
  phone_due_stuck_sessions: [],
  impact_candidates: { status: 'ok', rows: [], total: 0, hidden: 0, page: 1, pageSize: 50 },
  set_ashby_impact_exclusion: { status: 'ok', archived: false, in_impact: false, excluded_from: null },
  ashby_impact_mapping_settings: { mappings: [], truncated: false },
  whatsapp_lexy_eligible: (args: Row) => ({ status: 'ok', next_cursor: null, items: scopedList('p_owner_id', (o) => ({ application_link_id: idOf('link', o), candidate_id: idOf('candidate', o), can_invite: true }))(args) }),
  whatsapp_lexy_request: (args: Row) => ({ status: 'ok', items: (args.p_items as Array<{ application_link_id: string }>).map((i) => ({ ref: i.application_link_id, result: 'queued' })) }),
  hiku_session_put: 'ok',
  hiku_read_query: [{ answer: 1 }],
  ...Object.fromEntries(['create', 'edit_members', 'move', 'post', 'share', 'update', 'notifications_seen'].map((name) => [`candidate_bucket_${name}`, { ok: true }])),
  candidate_ashby_positions: (args: Row) => (args.p_candidate_ids as string[]).map((id) => ({ candidate_id: id, application_link_id: null, ashby_position: null })),
  candidate_ta_priority_bands: (args: Row) => (args.p_candidate_ids as string[]).flatMap((id) => OWNERS.filter((o) => idOf('candidate', o) === id).map((o) => ({ candidate_id: id, assessment_id: idOf('assessment', o), band: 'high' }))),
  candidate_lead_lanes: (args: Row) => (args.p_candidate_ids as string[]).map((id) => ({ candidate_id: id, lead_lane: null })),
  candidate_bucket_list: { ok: true, buckets: [{ id: idOf('thing', 'own'), name: 'Mine', colour: 'blue', count: 1 }] },
  candidate_bucket_notifications: { ok: true, unseen: 0, items: [] },
  candidate_bucket_open: { ok: true, bucket: { id: idOf('thing', 'own'), name: 'Mine' }, members: [] },
  candidate_bucket_thread: { ok: true, messages: [] },
  candidate_bucket_for_candidate: scoped('candidate', 'p_candidate', 'p_scope_owner', () => ({ ok: true, buckets: [] }), { ok: false, code: 'not_found' }),
  candidate_bucket_archive: { ok: true },
  candidate_bucket_unshare: { ok: true },
  calibration_rows: (args: Row) => { const rows = scopedList('p_owner_id', calibration)(args); return { total: rows.length, stale_rows: 0, rows }; },
  calibration_facets: (args: Row) => ({ total: scopedList('p_owner_id', calibration)(args).length, stale_rows: 0, by: [] }),
  calibration_detail: scoped('link', 'p_link_id', 'p_owner_id', (_a, record) => calibration(record), null),
  calibration_candidate: scoped('candidate', 'p_candidate_id', 'p_owner_id', (_a, record) => ({ stale_rows: 0, items: [calibration(record)] }), { stale_rows: 0, items: [] }),
  create_appeal_grant: { status: 'ok' },
  upsert_quota_policy: { status: 'ok', id: idOf('policy', 'own') },
  add_allowlist_entry: { status: 'ok', id: idOf('entry', 'own') },
  handover_allowlist_records: { status: 'ok', moved: { roles: 1, candidates: 1, call_sessions: 1, ashby_job_mappings: 1, role_drafts: 1, interview_rounds: 1 } },
  r1_send_round: { status: 'ok', id: idOf('round', 'own'), round_status: 'invited', expires_at: ahead(48) },
  r1_stamp_dashboard_reading: { status: 'ok', settings: {} },
  r1_capacity_snapshot: { admits: true, r1_headroom: 1000, pool_headroom: 1000, pool_check_applies: false, r1_committed: 0, pool_committed: 0, pool_guard: 0, livekit_target: 'r1' },
  impact_summary: { status: 'ok', summary: impactSummary },
  clear_phone_halt: { status: 'ok', was_halted: true },
  hiku_enqueue_turn: 'queued',
  whatsapp_lexy_note_job_plans: { status: 'ok' },
  ashby_progress_overview: {},
  ashby_ta_feedback_health: {},
  ashby_prerequisite_backlog: {},
  start_ashby_progress_backfill: { status: 'started', started_at: NOW, links: 0 },
  create_ashby_snapshot_preview: { status: 'ok', run_id: idOf('thing', 'own'), expires_at: ahead(1), expected_count: 0 },
  confirm_ashby_snapshot_import: { status: 'ok', run_id: idOf('thing', 'own'), queued_count: 1 },
  refresh_ashby_stage_catalog: { status: 'ok', inserted: 0, updated: 1, defaulted: 0, redefaulted: 0, left_plan: 0 },
  ashby_thin_scorecard_backfill_rows: [],
  ashby_cross_job_hold_release_rows: [],
  hiku_change_log_erase_candidate: 0,
  hiku_sessions_erase_all: 0,
  hiku_pictures_erase_all: 0,
  mark_ashby_application_links_erased: { status: 'ok', listed: 1 },
  finalize_recording_upload: { status: 'ok' },
  // The one route that looks the caller up again by itself (an upload may also come with a link token).
  resolve_allowlist_access: (args: Row) => {
    const role = (['admin', 'viewer', 'interviewer'] as const).find((r) => USERS[r] === args.p_user_id);
    return role ? { status: 'ok', role, active: true } : { status: 'no_match' };
  },
  ashby_new_application_tag_backfill_rows: [],
  set_ashby_stage_milestone: { status: 'ok', milestone_from: null, stage: { stage_id: 'stage-ai', title: 'AI screening', stage_type: 'Active' } },
  suppress_candidate_phone: { status: 'ok', already_suppressed: false, dials_stopped: 0 },
  hiku_append_message: { message_id: idOf('thing', 'own'), seq: 2, inserted: true },
  schedule_phone_appointment: { status: 'ok', appointment_id: idOf('thing', 'own'), version: 1, engagement_state: 'scheduled', superseded_appointment_id: idOf('entry', 'own') },
  request_candidate_phone_call: { status: 'eligible' },
  phone_backlog: { status: 'ok', admission: { control_present: true, halted: true, halt_reason: 'operator_pause' }, window_open: true, ist_date: '2026-12-22' },
  check_and_reserve_quota: { status: 'ok', reservation_id: idOf('thing', 'own'), remaining_sessions: 5, remaining_cost_units: 5 },
  commit_quota_reservation: { status: 'committed' },
  release_quota_reservation: { status: 'released' },
  release_phone_identity_hold: { status: 'ok' },
  whatsapp_staff_reply: scoped('thing', 'p_thread_id', 'p_owner_id', () => ({ status: 'ok', result: 'queued' }), { status: 'not_found' }),
  hiku_budget_usage: [{ user_steps: 0, user_cost_usd: 0, global_steps: 0, global_cost_usd: 0, day_start: NOW, day_end: NOW }],
  hiku_decide_pending_action: (args: Row) => (args.p_action_id !== idOf('thing', 'own') ? 'not_found' : args.p_decision === 'confirm' ? 'confirmed' : 'declined'),
  whatsapp_overview_v2: { status: 'ok', version: 1, switches: {}, sender: {}, today: {} },
  whatsapp_tap_overview: { status: 'ok', version: 1, tap_on: false, today: {} },
  whatsapp_book_switch_state: { status: 'ok', book_on: false, version: 1 },
  whatsapp_natural_switch_state: { status: 'ok', natural_on: false, version: 1, times_on: false },
  whatsapp_said_no: false,
  whatsapp_answers_list: { status: 'ok', items: [] },
  whatsapp_conversation_list: (args: Row) => ({ status: 'ok', items: scopedList('p_owner_id', thread)(args), next_cursor: null }),
  whatsapp_conversation_view: scoped('thing', 'p_thread_id', 'p_owner_id', (_a, record) => ({ status: 'ok', thread: { ...thread(record), id: idOf('thing', record) }, messages: [], invite: null }), { status: 'not_found' }),
  whatsapp_open_question_list: (args: Row) => ({ status: 'ok', items: scopedList('p_owner_id', (o) => ({ id: idOf('entry', o), thread_id: idOf('thing', o), candidate_id: idOf('candidate', o), text: 'When?' }))(args) }),
  whatsapp_candidate_view_v2: { status: 'ok' },
  whatsapp_candidate_view: { status: 'ok' },
  whatsapp_natural_hold: null,
  whatsapp_knowledge_settings_read: { status: 'ok', settings: knowledgeSettings },
  whatsapp_knowledge_settings_write: { status: 'ok', settings: { ...knowledgeSettings, ta_access: true, version: 2 } },
  whatsapp_knowledge_overview: { status: 'ok', settings: knowledgeSettings, counts: { draft: 1, live: 0, live_with_changes: 0, archived: 0 }, jobs: [], pools: [], open_questions: 1 },
  whatsapp_knowledge_list: { status: 'ok', items: [knowledgeItem], total: 1 },
  ...Object.fromEntries(['save', 'make_live', 'archive', 'restore'].map((name) => [`whatsapp_knowledge_${name}`, { status: 'ok', item: { ...knowledgeItem, version: 2 } }])),
  whatsapp_knowledge_history: { status: 'ok', items: [], next_cursor: null },
  whatsapp_knowledge_questions: {
    status: 'ok', since: ago(720), total: 1,
    groups: [{ topic: 'other', heading: 'other', count: 1, candidates: 1, christy: 1, lexy: 0, last_at: ago(5), questions: [{ id: idOf('thing', 'own'), ...knowledgeQuestion }] }],
  },
  whatsapp_knowledge_question_words: { status: 'ok', id: idOf('thing', 'own'), topic: 'other', heading: 'other', text: 'Is there a canteen?', ...knowledgeQuestion },
  whatsapp_knowledge_try_items: { status: 'ok', job: null, enabled: true, pay_allowed: false, website: null, items: [{ id: idOf('thing', 'own'), heading: 'other', question: null, text: 'The office has a canteen.', is_pay: false }] },
  // Sources: the answers of 0259. A reading never starts here (the attempt is always an old one), so no address is fetched.
  ...sourceSqlAnswers,
  // M067: Try it's read of the sources, for an admin only.
  whatsapp_source_try: { status: 'ok', switches: { sources: true, knowledge: true }, pages: [{ id: idOf('thing', 'own'), title: 'Who we are', text: 'We started in 2014.', one_job: false, source_id: idOf('thing', 'own'), source_label: 'About us' }] },
  whatsapp_source_read_start: { status: 'stale_attempt' },
  whatsapp_staff_reply_settings: { status: 'ok', on: true, version: 1 },
  // Structured Lexy bots. None of these is told whose bot it is: who may call them is the route's check alone.
  r1_bot_publish: { status: 'ok', version: 2, version_id: idOf('botversion', 'own'), created: true, bot_status: 'live' },
  r1_bot_set_status: { status: 'ok', changed: true },
  r1_bot_archive: { status: 'ok', already_archived: false },
  r1_bot_attach_job: { status: 'ok', tied: 1, attachment_id: idOf('entry', 'own'), replaced_bot_id: null },
  r1_bot_detach_job: { status: 'ok', kept: 1, untied: 0 },
  r1_bot_booked_count: { status: 'ok', booked: 1, job_tied: 1, send_tied: 0 },
  whatsapp_staff_reply_check: scoped('thing', 'p_thread_id', 'p_owner_id', () => ({ status: 'ok', can_reply: true, on: true, bot: 'christy' }), { status: 'not_found' }),
  whatsapp_staff_handback: scoped('thing', 'p_thread_id', 'p_owner_id', () => ({ status: 'ok', changed: true }), { status: 'not_found' }),
};
