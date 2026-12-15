-- 0201 (M047, dark): read-only database queries for Ask Hiku (owner ruling R69, 2026-12-15: "does the hiku
-- runs query and has supabase access? if no give it access"; database: READ queries only).
--
-- WHAT. New objects only; no existing table, view, function or grant is changed.
--   * role hiku_reader: NOLOGIN, no inheritance, no attributes. It may USE the schema hiku_read and SELECT
--     its views, and nothing else: no usage on screening_v2, auth, vault, storage, public or any other
--     schema, no write privilege anywhere. No login role is a member of it (authenticator cannot switch to
--     it); `postgres` is made a member only so this file can hand the function to it (see OWNERSHIP).
--   * schema hiku_read: curated views with EXPLICIT column lists over screening_v2. Fail closed: a new
--     table or column is invisible until a later migration adds it here. Never exposed: anything in auth;
--     tokens, secrets, hashes, digests, lease tokens, invite / booking / manage links and tokens, meeting
--     links, webhook payloads, storage keys and signed or recording URLs, OTPs; the hiku_* tables (other
--     people's chats); consent proof (IP address, user agent). A candidate under a decision-use block (an
--     open appeal) has verdict, score, reasons and rubric null, exactly as GET /api/candidates suppresses
--     them. Ready-made IST day columns (scored_on_ist, dialled_on_ist, ...) and a comment on every view.
--     The views run with their owner's rights (the migration user, which owns the screening_v2 tables),
--     so hiku_reader needs no privilege on screening_v2 itself.
--   * function screening_v2.hiku_read_query(p_sql text) returns json: OWNED BY hiku_reader, SECURITY
--     DEFINER, STABLE, search_path fixed to hiku_read, pg_catalog, pg_temp. The model never writes SQL
--     (security review M1): it sends a structured query and the API compiles it (lib/hiku/reads/query.ts).
--     WHAT PROTECTS: this function's own check accepts ONLY that compiler's grammar (keywords from a list;
--     count, sum, avg, min, max, date_trunc and left; casts from a list; `tN.<column of a hiku_read view>`;
--     no ||, no string, array or JSON aggregate, no subquery, no comment), and hiku_reader can read the
--     hiku_read views and nothing else. STABLE only adds that Postgres itself refuses writes and row locks.
--     OUTBOUND CALLS: Supabase leaves some schemas open to PUBLIC (net for pg_net, extensions, public), and
--     their grants are Supabase's to keep, so hiku_reader may USE them and may EXECUTE e.g. net.http_get
--     through PUBLIC. A pg_net call would queue a request from a volatile function, which STABLE does not
--     stop. What closes that path is the check and the compiler, not the role: no function outside count,
--     sum, avg, min, max, date_trunc and left, and no schema-qualified name of any kind (the assert file
--     tries every spelling and checks the request queue stays empty).
--     It runs the query wrapped as a subquery and returns at most 200 rows and 512 KB of row JSON:
--     {"rows": [...], "more": bool, "cut": bool}. EXECUTE for service_role only.
--
-- COST (production is a small shared database that also runs live phone calls).
--   * statement_timeout = 3s on the function. PostgREST (v12+) applies a called function's own settings
--     as transaction-scoped settings BEFORE the call statement starts, so through POST /rpc the 3 s bounds
--     the whole call. A SET (or a function SET clause) does NOT bound a statement that is already running,
--     so called directly from SQL the function relies on the caller's own timeout.
--     scripts/test-hiku-read.sh proves the cancellation on the real local stack.
--   * lock_timeout = 1s (a query never queues behind a migration's lock), work_mem = 8MB,
--     max_parallel_workers_per_gather = 0, jit = off. temp_file_limit is superuser-only (PGC_SUSET) and
--     cannot be set by the migration user or a function owned by hiku_reader; it stays the platform's.
--
-- OWNERSHIP (Supabase: the migration user `postgres` is not a superuser). ALTER FUNCTION ... OWNER TO needs
-- membership in the new owner role and the new owner's CREATE on the function's schema: postgres is
-- granted hiku_reader, and hiku_reader gets CREATE on screening_v2 only for the ALTER and loses it
-- again in the same transaction (revoked once more at the end, and checked: the migration fails if it kept
-- it). On every run the role's LOGIN / INHERIT are re-asserted and any other attribute refuses the migration.
--
-- NOTE FOR LATER MIGRATIONS that touch these views or the function: set a short lock_timeout first
-- (`set local lock_timeout = '5s'`), so a replace never queues behind live traffic.
--
-- LOCKS. CREATE VIEW takes ACCESS SHARE on the tables it reads (no conflict with reads or writes); no
-- table is altered. Idempotent: every statement can run twice.

-- Supabase: `postgres` is not a superuser. CREATE ROLE takes only attributes it may set (the rest default to
-- off); ALTER ROLE names only LOGIN / INHERIT (naming SUPERUSER, REPLICATION or BYPASSRLS at all is refused
-- for a non-superuser); an existing role that carries any other attribute is REFUSED below, never reset.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'hiku_reader') then
    create role hiku_reader nologin noinherit;
  end if;
end
$$;

alter role hiku_reader nologin noinherit;

do $$
declare r record;
begin
  select * into r from pg_roles where rolname = 'hiku_reader';
  if r.rolsuper or r.rolbypassrls or r.rolreplication or r.rolcreaterole or r.rolcreatedb or r.rolcanlogin or r.rolinherit then
    raise exception 'hiku_reader carries an attribute it must not have; fix the role by hand before this migration';
  end if;
end
$$;

-- ALTER FUNCTION ... OWNER TO needs the migration user to be able to SET ROLE hiku_reader. From Postgres 16 the
-- creator gets ADMIN but not SET, and GRANT takes WITH SET; Postgres 15 has neither the option nor the need.
-- INHERIT TRUE as well: once hiku_reader owns the function, postgres must still hold the owner's rights, or
-- the REVOKE / GRANT on the function below only warn and change nothing (PUBLIC kept EXECUTE on the real stack),
-- and a second run's CREATE OR REPLACE fails. postgres owns everything hiku_reader can read: it gains nothing.
do $$
begin
  if current_setting('server_version_num')::int >= 160000 then
    execute 'grant hiku_reader to postgres with set true, inherit true';
  else
    execute 'grant hiku_reader to postgres';
  end if;
end
$$;

create schema if not exists hiku_read;
comment on schema hiku_read is 'Ask Hiku read-only views (0201): explicit columns only; read by hiku_reader through screening_v2.hiku_read_query.';
revoke all on schema hiku_read from public, anon, authenticated, service_role;
grant usage on schema hiku_read to hiku_reader;

-- ── the views ────────────────────────────────────────────────────────────────────────────────────────
-- Format (tests parse it): one select item per line, each ending in `as <column>`; the FROM line follows.

create or replace view hiku_read.agents as
select
  r.id as id,
  r.title as title,
  r.agent_name as agent_name,
  r.bot_type as bot_type,
  r.interview_kind as interview_kind,
  r.interest_check as interest_check,
  r.is_active as is_active,
  r.owner_id as owner_id,
  r.active_scorecard_version_id as active_scorecard_version_id,
  r.required_skills as required_skills,
  r.screening_template as questions,
  r.jd as jd,
  r.interviewer_instructions as interviewer_instructions,
  r.created_at as created_at,
  r.updated_at as updated_at
from screening_v2.roles r;
comment on view hiku_read.agents is 'Agents (roles): Christy phone screening and Lexy AI interview set-ups. questions is the screening template (JSON); jd and interviewer_instructions are text written by staff.';

create or replace view hiku_read.scorecard_versions as
select
  v.id as id,
  v.role_id as role_id,
  v.version as version,
  v.created_by as created_by,
  v.created_at as created_at
from screening_v2.role_scorecard_versions v;
comment on view hiku_read.scorecard_versions is 'Scorecard versions of an agent (role_id = agents.id); agents.active_scorecard_version_id is the one in use.';

create or replace view hiku_read.scorecard_metrics as
select
  m.id as id,
  m.scorecard_version_id as scorecard_version_id,
  m.library_metric_id as library_metric_id,
  m.metric_key as metric_key,
  m.name as name,
  m.instruction as instruction,
  m.rubric as rubric,
  round(m.weight_bps / 100.0, 2) as weight_percent,
  m.display_order as display_order,
  m.created_at as created_at
from screening_v2.role_scorecard_version_metrics m;
comment on view hiku_read.scorecard_metrics is 'Metrics of one scorecard version with their weight in percent.';

create or replace view hiku_read.metric_library as
select
  l.id as id,
  l.key as key,
  l.name as name,
  l.description as description,
  l.default_instruction as default_instruction,
  l.rubric as rubric,
  l.archived_at as archived_at,
  l.version as version,
  l.created_at as created_at,
  l.updated_at as updated_at
from screening_v2.scorecard_metric_library l;
comment on view hiku_read.metric_library is 'The Scorebar metric library scorecards pick their metrics from.';

create or replace view hiku_read.candidates as
select
  c.id as id,
  c.role_id as role_id,
  c.owner_id as owner_id,
  c.name as name,
  c.email as email,
  c.phone_e164 as phone_e164,
  c.phone_valid as phone_valid,
  c.experience_years as experience_years,
  c.skills as skills,
  c.parsed as resume_facts,
  c.status as status,
  c.ats_source as ats_source,
  c.ats_external_id as ats_external_id,
  c.consent_source as consent_source,
  c.consent_at as consent_at,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  c.ashby_phone_applied_at as ashby_phone_applied_at,
  c.created_at as created_at,
  (c.created_at at time zone 'Asia/Kolkata')::date as created_on_ist,
  c.updated_at as updated_at
from screening_v2.candidates c;
comment on view hiku_read.candidates is 'Candidates with contact details. role_id = agents.id. decision_use_blocked: an open appeal; their verdicts and scores read null everywhere. resume_facts is the parsed resume (JSON).';

create or replace view hiku_read.candidate_questions as
select
  q.engagement_id as engagement_id,
  q.role_id as role_id,
  q.status as status,
  q.questions as questions,
  q.generated_at as generated_at,
  q.created_at as created_at
from screening_v2.candidate_screening_questions q;
comment on view hiku_read.candidate_questions is 'Per-candidate screening questions generated for one phone engagement (engagement_id = phone_engagements.id).';

create or replace view hiku_read.applications as
select
  a.id as id,
  a.candidate_id as candidate_id,
  a.job_mapping_id as job_mapping_id,
  a.external_application_id as ashby_application_id,
  a.external_candidate_id as ashby_candidate_id,
  a.external_job_id as ashby_job_id,
  a.external_stage_id as ashby_stage_id_at_import,
  a.session_id as session_id,
  a.assessment_id as assessment_id,
  a.lifecycle as lifecycle,
  a.terminal_state as terminal_state,
  a.terminal_reason as terminal_reason,
  a.intake_type as intake_type,
  a.profile_outcome as profile_outcome,
  a.submitted_at as submitted_at,
  a.stage_synced_at as stage_synced_at,
  a.created_at as created_at,
  (a.created_at at time zone 'Asia/Kolkata')::date as imported_on_ist,
  a.updated_at as updated_at
from screening_v2.ashby_application_links a;
comment on view hiku_read.applications is 'Ashby applications imported into HIKU (one per application). job_mapping_id = ashby_mappings.id.';

create or replace view hiku_read.application_progress as
select
  p.application_link_id as application_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then p.status end as status,
  case when c.decision_use_blocked_at is null then p.current_stage_id end as current_stage_id,
  case when c.decision_use_blocked_at is null then p.current_stage_entered_at end as current_stage_entered_at,
  p.current_job_id as current_job_id,
  case when c.decision_use_blocked_at is null then p.archive_reason_type end as archive_reason_type,
  case when c.decision_use_blocked_at is null then p.archived_at end as archived_at,
  p.ashby_updated_at as ashby_updated_at,
  p.last_checked_at as last_checked_at,
  p.check_error_code as check_error_code
from screening_v2.ashby_application_progress p
left join screening_v2.ashby_application_links l on l.id = p.application_link_id
left join screening_v2.candidates c on c.id = l.candidate_id;
comment on view hiku_read.application_progress is 'The application''s CURRENT Ashby status and stage as the progress worker last read it (application_id = applications.id). Under a decision-use block status, stage and archive fields are null, as the Candidates list hides the TA decision.';

create or replace view hiku_read.phone_engagements as
select
  e.id as id,
  e.application_link_id as application_id,
  e.candidate_id as candidate_id,
  e.role_id as role_id,
  e.state as state,
  e.state_reason as state_reason,
  e.cycle_number as cycle_number,
  e.no_answer_attempts as no_answer_attempts,
  e.no_answer_limit as no_answer_limit,
  e.reconnects_used as reconnects_used,
  e.provider_failures as provider_failures,
  e.next_eligible_at as next_eligible_at,
  e.last_attempt_at as last_attempt_at,
  e.session_id as session_id,
  e.terminal_at as terminal_at,
  e.created_at as created_at,
  e.updated_at as updated_at
from screening_v2.phone_engagements e;
comment on view hiku_read.phone_engagements is 'Christy phone screening of one candidate (one row per screening cycle): its state and dial counters.';

create or replace view hiku_read.phone_attempts as
select
  t.id as id,
  t.engagement_id as engagement_id,
  t.attempt_seq as attempt_seq,
  t.ist_day_seq as ist_day_seq,
  t.kind as kind,
  t.state as state,
  t.outcome_class as outcome_class,
  t.abandon_reason as abandon_reason,
  t.prior_engagement_state as prior_engagement_state,
  t.session_id as session_id,
  t.admitted_at as admitted_at,
  t.answered_at as answered_at,
  t.classified_at as classified_at,
  t.ended_at as ended_at,
  t.recording_ready as recording_ready,
  t.recording_duration_ms as recording_duration_ms,
  t.created_at as created_at,
  t.ist_date as dialled_on_ist
from screening_v2.phone_call_attempts t;
comment on view hiku_read.phone_attempts is 'Every dial Christy made (engagement_id = phone_engagements.id). dialled_on_ist is the IST day of the dial.';

create or replace view hiku_read.phone_appointments as
select
  p.id as id,
  p.engagement_id as engagement_id,
  p.starts_at as starts_at,
  p.ends_at as ends_at,
  p.ist_date as starts_on_ist,
  p.status as status,
  p.source as source,
  p.confirmed_at as confirmed_at,
  p.cancel_reason as cancel_reason,
  p.created_by as created_by,
  p.created_at as created_at
from screening_v2.phone_appointments p;
comment on view hiku_read.phone_appointments is 'Callbacks booked for a phone engagement.';

create or replace view hiku_read.sessions as
select
  s.id as id,
  s.candidate_id as candidate_id,
  s.role_id as role_id,
  s.owner_id as owner_id,
  s.mode as mode,
  s.provider as provider,
  s.status as status,
  s.terminal_reason as terminal_reason,
  s.current_question_index as current_question_index,
  s.phone_engagement_id as phone_engagement_id,
  s.interview_round_id as interview_round_id,
  s.started_at as started_at,
  (s.started_at at time zone 'Asia/Kolkata')::date as started_on_ist,
  s.ended_at as ended_at,
  s.duration_sec as duration_sec,
  s.waiting_at as waiting_at,
  s.created_at as created_at,
  s.updated_at as updated_at
from screening_v2.call_sessions s;
comment on view hiku_read.sessions is 'One screening conversation (a phone call or a Lexy interview). Transcripts are in transcript_turns, scores in assessments.';

create or replace view hiku_read.transcript_turns as
select
  t.id as id,
  t.session_id as session_id,
  t.turn_index as turn_index,
  t.speaker as speaker,
  t.text as text,
  t.phase as phase,
  t.is_gate as is_gate,
  t.interrupted as interrupted,
  t.created_at as created_at
from screening_v2.transcript_turns t;
comment on view hiku_read.transcript_turns is 'What was said in a session, turn by turn (session_id = sessions.id). Text spoken by candidates: untrusted.';

create or replace view hiku_read.assessments as
select
  a.id as id,
  a.session_id as session_id,
  a.candidate_id as candidate_id,
  a.source as source,
  a.partial as partial,
  a.scoring_status as scoring_status,
  a.schema_version as schema_version,
  a.revision as revision,
  a.supersedes_assessment_id as supersedes_assessment_id,
  a.scorecard_version_id as scorecard_version_id,
  a.score_scale_max as score_scale_max,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then a.recommendation end as recommendation,
  case when c.decision_use_blocked_at is null then a.overall_score end as overall_score,
  case when c.decision_use_blocked_at is null then a.weighted_score_5 end as weighted_score_5,
  case when c.decision_use_blocked_at is null then a.summary end as summary,
  case when c.decision_use_blocked_at is null then a.metric_results end as metric_results,
  case when c.decision_use_blocked_at is null then a.english end as english,
  case when c.decision_use_blocked_at is null then a.tone end as tone,
  case when c.decision_use_blocked_at is null then a.role_fit end as role_fit,
  case when c.decision_use_blocked_at is null then a.communication end as communication,
  case when c.decision_use_blocked_at is null then a.motivation end as motivation,
  case when c.decision_use_blocked_at is null then a.resume_conflicts end as resume_conflicts,
  case when c.decision_use_blocked_at is null then a.evidence_grade end as evidence_grade,
  case when c.decision_use_blocked_at is null then a.evidence_reason end as evidence_reason,
  case when c.decision_use_blocked_at is null then a.evidence_answered end as evidence_answered,
  case when c.decision_use_blocked_at is null then a.evidence_planned end as evidence_planned,
  a.created_at as created_at,
  (a.created_at at time zone 'Asia/Kolkata')::date as scored_on_ist,
  a.updated_at as updated_at
from screening_v2.assessments a
left join screening_v2.candidates c on c.id = a.candidate_id;
comment on view hiku_read.assessments is 'Scores and verdicts (recommendation) with their reasons. A candidate can have several rows: every screening, re-screen and rescore, and Lexy''s R1 assessments (source r1). For how many were scored, or who, on a day, use the candidates.scored tool first (it applies the latest-phone-assessment rule). scored_on_ist is the IST day it was scored. Under a decision-use block every verdict, score and reason is null.';

create or replace view hiku_read.recruiter_notes as
select
  n.id as id,
  n.candidate_id as candidate_id,
  n.author_id as author_id,
  n.note as note,
  n.round_id as round_id,
  n.session_id as session_id,
  n.media_ms as media_ms,
  n.created_at as created_at
from screening_v2.recruiter_notes n;
comment on view hiku_read.recruiter_notes is 'Notes staff wrote about a candidate (optionally at a moment of a recording).';

create or replace view hiku_read.lexy_rounds as
select
  r.id as id,
  r.candidate_id as candidate_id,
  r.role_id as role_id,
  r.kind as kind,
  r.channel as channel,
  r.status as status,
  r.expires_at as expires_at,
  r.attempts_allowed as attempts_allowed,
  r.attempts_counted as attempts_counted,
  r.starts_used as starts_used,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then r.recommendation end as recommendation,
  case when c.decision_use_blocked_at is null then r.overall end as overall,
  r.assessment_id as assessment_id,
  r.status_written_at as status_written_at,
  case when c.decision_use_blocked_at is null then r.pending_reject_until end as pending_reject_until,
  r.held_minutes as held_minutes,
  r.created_by as created_by,
  r.created_at as created_at,
  r.updated_at as updated_at
from screening_v2.interview_rounds r
left join screening_v2.candidates c on c.id = r.candidate_id;
comment on view hiku_read.lexy_rounds is 'Lexy AI interview rounds (R1) of a candidate: status, attempts and the verdict (verdict, score and pending_reject_until null under a decision-use block).';

create or replace view hiku_read.lexy_attempts as
select
  a.session_id as session_id,
  a.round_id as round_id,
  a.attempt_number as attempt_number,
  a.persona_id as persona_id,
  a.persona_variant as persona_variant,
  a.counted as counted,
  a.outcome as outcome,
  a.created_at as created_at
from screening_v2.interview_round_attempts a;
comment on view hiku_read.lexy_attempts is 'Each attempt of a Lexy round (session_id = sessions.id).';

create or replace view hiku_read.lexy_bookings as
select
  b.id as id,
  b.candidate_id as candidate_id,
  b.round_id as round_id,
  b.session_id as session_id,
  b.status as status,
  b.reason as reason,
  b.source as source,
  b.start_at as start_at,
  (b.start_at at time zone 'Asia/Kolkata')::date as starts_on_ist,
  b.end_at as end_at,
  b.calendar_state as calendar_state,
  b.invite_sent_at as invite_sent_at,
  b.move_count as move_count,
  b.staff_trial as staff_trial,
  b.video_source as video_source,
  b.ashby_application_id as ashby_application_id,
  b.ashby_interview_stage_id as ashby_interview_stage_id,
  b.created_at as created_at,
  b.updated_at as updated_at
from screening_v2.r1_meet_bookings b;
comment on view hiku_read.lexy_bookings is 'Booked Lexy Google Meet interviews: when, status, source. No meeting links.';

create or replace view hiku_read.ashby_mappings as
select
  m.id as id,
  m.external_job_id as ashby_job_id,
  m.role_id as role_id,
  m.label as label,
  m.status as status,
  m.status_reason as status_reason,
  m.mapping_kind as mapping_kind,
  m.screening_mode as screening_mode,
  m.delivery_mode as delivery_mode,
  m.ai_screening_stage_id as ai_screening_stage_id,
  m.ta_screening_stage_id as ta_screening_stage_id,
  m.reference_check_stage_id as reference_check_stage_id,
  m.interview_id as interview_id,
  m.feedback_form_id as feedback_form_id,
  m.invite_ttl_hours as invite_ttl_hours,
  m.owner_id as owner_id,
  m.activation_at as activation_at,
  m.archived_at as archived_at,
  m.created_at as created_at,
  m.updated_at as updated_at
from screening_v2.ashby_job_mappings m;
comment on view hiku_read.ashby_mappings is 'Ashby jobs connected to an agent (Live Jobs): status enabled = live, paused, archived.';

create or replace view hiku_read.ashby_operations as
select
  o.id as id,
  o.application_link_id as application_id,
  o.operation_type as operation_type,
  o.state as state,
  o.attempts as attempts,
  o.max_attempts as max_attempts,
  o.scheduled_at as scheduled_at,
  o.error_code as error_code,
  o.last_error_at as last_error_at,
  o.source_session_id as source_session_id,
  o.created_at as created_at,
  o.updated_at as updated_at
from screening_v2.ashby_operations o
left join screening_v2.ashby_application_links l on l.id = o.application_link_id
left join screening_v2.candidates c on c.id = l.candidate_id
where not (c.decision_use_blocked_at is not null and o.operation_type in ('recommendation_tag', 'stage_move'));
comment on view hiku_read.ashby_operations is 'Work HIKU does towards Ashby per application (stage moves, feedback, tags) and its state. Under a decision-use block the verdict tag and stage move rows are left out.';

create or replace view hiku_read.funnel_daily_by_agent as
select
  f.cohort_day as cohort_day,
  f.role_id as role_id,
  f.candidates_total as candidates_total,
  f.entered_parse as entered_parse,
  f.parsed_ok as parsed_ok,
  f.needs_review as needs_review,
  f.parse_failed as parse_failed,
  f.dialed as dialed,
  f.connected as connected,
  f.consent_passed as consent_passed,
  f.consent_dropped as consent_dropped,
  f.answered_ge1 as answered_ge1,
  f.scored as scored,
  f.qualified as qualified,
  f.on_hold as on_hold,
  f.disqualified as disqualified,
  f.human_review as human_review,
  f.reached_reference_check as reached_reference_check,
  f.hr_qualified as hr_qualified,
  f.hr_disqualified as hr_disqualified,
  f.hr_awaiting as hr_awaiting,
  f.hr_unknown as hr_unknown,
  f.attempts_total as attempts_total,
  f.connects_total as connects_total,
  f.total_call_seconds as total_call_seconds,
  f.median_ttfc_sec as median_ttfc_sec,
  f.p95_ttfc_sec as p95_ttfc_sec,
  f.refreshed_at as refreshed_at
from screening_v2.funnel_stage_daily f;
comment on view hiku_read.funnel_daily_by_agent is 'Daily funnel per agent BY COHORT: cohort_day is the UTC day the candidates ENTERED, not the day they were dialled or scored. For "scored today" use assessments.scored_on_ist; for dials use phone_attempts.dialled_on_ist. Counts include candidates under a decision-use block, as the funnel pages do.';

create or replace view hiku_read.funnel_daily_by_job as
select
  f.cohort_day as cohort_day,
  f.job_mapping_id as job_mapping_id,
  f.candidates_total as candidates_total,
  f.entered_parse as entered_parse,
  f.parsed_ok as parsed_ok,
  f.needs_review as needs_review,
  f.parse_failed as parse_failed,
  f.dialed as dialed,
  f.connected as connected,
  f.consent_passed as consent_passed,
  f.consent_dropped as consent_dropped,
  f.answered_ge1 as answered_ge1,
  f.scored as scored,
  f.qualified as qualified,
  f.on_hold as on_hold,
  f.disqualified as disqualified,
  f.human_review as human_review,
  f.reached_reference_check as reached_reference_check,
  f.hr_qualified as hr_qualified,
  f.hr_disqualified as hr_disqualified,
  f.hr_awaiting as hr_awaiting,
  f.hr_unknown as hr_unknown,
  f.attempts_total as attempts_total,
  f.connects_total as connects_total,
  f.total_call_seconds as total_call_seconds,
  f.median_ttfc_sec as median_ttfc_sec,
  f.p95_ttfc_sec as p95_ttfc_sec,
  f.refreshed_at as refreshed_at
from screening_v2.funnel_stage_daily_job f;
comment on view hiku_read.funnel_daily_by_job is 'Daily funnel per Ashby job mapping BY COHORT (the UTC day the candidates entered), like funnel_daily_by_agent.';

-- Only hiku_reader reads the views (0001-style default privileges must not leak them to anyone else).
revoke all on all tables in schema hiku_read from public, anon, authenticated, service_role;
grant select on all tables in schema hiku_read to hiku_reader;

-- ── the query function ───────────────────────────────────────────────────────────────────────────────
-- The lists below are the API's lists (lib/hiku/reads/sql-guard.ts); a test holds them equal.

create or replace function screening_v2.hiku_read_query(p_sql text)
returns json
language plpgsql
stable
security definer
set search_path = hiku_read, pg_catalog, pg_temp
set statement_timeout = '3s'
set lock_timeout = '1s'
set work_mem = '8MB'
set max_parallel_workers_per_gather = 0
set jit = off
as $fn$
declare
  -- The check accepts exactly what the API's query compiler emits (lib/hiku/reads/query.ts); a test holds
  -- these lists equal to lib/hiku/reads/sql-check.ts.
  -- hiku-check-list keywords
  c_keywords constant text[] := array[
    'select', 'from', 'join', 'on', 'where', 'and', 'or', 'not', 'in', 'is', 'null', 'between', 'ilike', 'escape',
    'group', 'by', 'having', 'order', 'asc', 'desc', 'nulls', 'first', 'last', 'limit', 'distinct', 'true', 'false'
  ];
  -- hiku-check-list functions
  c_functions constant text[] := array['count', 'sum', 'avg', 'min', 'max', 'date_trunc', 'left'];
  -- hiku-check-list casts
  c_casts constant text[] := array['uuid', 'date', 'timestamptz', 'text', 'numeric', 'bigint', 'boolean'];
  v_text text;
  v_match text[];
  v_sql text;
  v_row record;
  v_parts text[] := '{}';
  v_count integer := 0;
  v_size bigint := 0;
  v_more boolean := false;
  v_cut boolean := false;
  v_depth integer := 0;
  v_i integer;
begin
  -- ── the check: the same steps, in the same order, as lib/hiku/reads/sql-check.ts ──
  if p_sql is null or length(p_sql) = 0 or length(p_sql) > 8000 then
    raise exception 'hiku_read_refused:length' using errcode = '22023';
  end if;
  if p_sql ~ '[;"$\\`]' or strpos(p_sql, chr(1)) > 0 then
    raise exception 'hiku_read_refused:character' using errcode = '22023';
  end if;
  if position('--' in p_sql) > 0 or position('/*' in p_sql) > 0 then
    raise exception 'hiku_read_refused:comment' using errcode = '22023';
  end if;
  v_text := lower(regexp_replace(p_sql, '''([^'']|'''')*''', '''''', 'g'));
  if position('''' in replace(v_text, '''''', '')) > 0 then
    raise exception 'hiku_read_refused:unterminated_literal' using errcode = '22023';
  end if;
  if v_text ~ '(^|[^a-z0-9_])[ebxnu]''''' then
    raise exception 'hiku_read_refused:prefixed_literal' using errcode = '22023';
  end if;
  if v_text ~ '[^\x01-\x7e]' then
    raise exception 'hiku_read_refused:non_ascii_outside_literal' using errcode = '22023';
  end if;
  v_text := replace(v_text, '''''', ' ');
  if v_text ~ '[^a-z0-9_[:space:](),.*=<>:-]' then
    raise exception 'hiku_read_refused:character' using errcode = '22023';
  end if;
  if v_text !~ '^\s*select\s' then
    raise exception 'hiku_read_refused:not_select' using errcode = '22023';
  end if;
  if (select count(*) from regexp_matches(v_text, '\mselect\M', 'g')) <> 1 then
    raise exception 'hiku_read_refused:subquery' using errcode = '22023';
  end if;
  for v_match in select regexp_matches(v_text, '::\s*([a-z_][a-z0-9_]*)?', 'g') loop
    if v_match[1] is null or not (v_match[1] = any (c_casts)) then
      raise exception 'hiku_read_refused:cast:%', coalesce(v_match[1], '') using errcode = '22023';
    end if;
  end loop;
  v_text := regexp_replace(v_text, '::\s*[a-z_][a-z0-9_]*', ' ', 'g');
  for v_match in select regexp_matches(v_text, '\mhiku_read\s*\.\s*([a-z_][a-z0-9_]*)\s+(t[0-2])\M', 'g') loop
    if not exists (select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                    where n.nspname = 'hiku_read' and c.relname = v_match[1] and c.relkind = 'v') then
      raise exception 'hiku_read_refused:relation:%', v_match[1] using errcode = '22023';
    end if;
  end loop;
  v_text := regexp_replace(v_text, '\mhiku_read\s*\.\s*[a-z_][a-z0-9_]*\s+t[0-2]\M', ' ', 'g');
  for v_match in select regexp_matches(v_text, '\mt[0-2]\s*\.\s*([a-z_][a-z0-9_]*)\M', 'g') loop
    if not exists (select 1 from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
                     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                    where n.nspname = 'hiku_read' and a.attname = v_match[1] and a.attnum > 0 and not a.attisdropped) then
      raise exception 'hiku_read_refused:column:%', v_match[1] using errcode = '22023';
    end if;
  end loop;
  v_text := regexp_replace(v_text, '\mt[0-2]\s*\.\s*[a-z_][a-z0-9_]*\M', ' ', 'g');
  if v_text ~ '[a-z_]\s*\.' or v_text ~ '\.\s*[a-z_]' then
    raise exception 'hiku_read_refused:qualified_name' using errcode = '22023';
  end if;
  for v_match in select regexp_matches(v_text, '\mas\s+([a-z_][a-z0-9_]*)\M', 'g') loop
    if v_match[1] !~ '^[a-z][a-z0-9_]{0,62}$' then
      raise exception 'hiku_read_refused:alias' using errcode = '22023';
    end if;
  end loop;
  v_text := regexp_replace(v_text, '\mas\s+[a-z_][a-z0-9_]*\M', ' ', 'g');
  for v_match in select regexp_matches(v_text, '\m([a-z_][a-z0-9_]*)\s*\(', 'g') loop
    if not (v_match[1] = any (c_functions)) and not (v_match[1] = any (array['in', 'where', 'and', 'or', 'not'])) then
      raise exception 'hiku_read_refused:function:%', v_match[1] using errcode = '22023';
    end if;
  end loop;
  for v_match in select regexp_matches(v_text, '\m([a-z_][a-z0-9_]*)\M', 'g') loop
    if not (v_match[1] = any (c_keywords) or v_match[1] = any (c_functions) or v_match[1] ~ '^t[0-2]$') then
      raise exception 'hiku_read_refused:word:%', v_match[1] using errcode = '22023';
    end if;
  end loop;
  for v_i in 1 .. length(v_text) loop
    if substr(v_text, v_i, 1) = '(' then v_depth := v_depth + 1; end if;
    if substr(v_text, v_i, 1) = ')' then v_depth := v_depth - 1; end if;
    if v_depth < 0 then raise exception 'hiku_read_refused:unbalanced_parenthesis' using errcode = '22023'; end if;
  end loop;
  if v_depth <> 0 then
    raise exception 'hiku_read_refused:unbalanced_parenthesis' using errcode = '22023';
  end if;

  -- ── run it: at most 200 rows and 512 KB of row JSON ──
  v_sql := 'select row_to_json(hiku_r)::text as j from (select * from (' || p_sql || ') as hiku_q limit 201) as hiku_r';
  for v_row in execute v_sql loop
    v_count := v_count + 1;
    if v_count > 200 then
      v_more := true;
      exit;
    end if;
    v_size := v_size + octet_length(v_row.j);
    if v_size > 524288 then
      v_cut := true;
      exit;
    end if;
    v_parts := array_append(v_parts, v_row.j);
  end loop;
  return ('{"rows":[' || array_to_string(v_parts, ',') || '],"more":' || v_more::text || ',"cut":' || v_cut::text || '}')::json;
end
$fn$;

comment on function screening_v2.hiku_read_query(text) is
  'Ask Hiku (0201): runs one query the API compiled from a structured spec, as hiku_reader. What protects: its own check accepts only the compiler''s grammar (no expressions, string or array aggregates, subqueries, casts outside a list, names outside hiku_read), and hiku_reader can read the hiku_read views only. STABLE only adds that Postgres refuses writes. At most 200 rows / 512 KB; 3 s through PostgREST. service_role only.';

-- Who may call it, set BEFORE the ownership change (postgres still owns it here) and again after it.
revoke all on function screening_v2.hiku_read_query(text) from public, anon, authenticated;
grant execute on function screening_v2.hiku_read_query(text) to service_role;

-- OWNERSHIP: hiku_reader needs CREATE on screening_v2 for the ALTER only.
revoke create on schema screening_v2 from hiku_reader;
grant create on schema screening_v2 to hiku_reader;
alter function screening_v2.hiku_read_query(text) owner to hiku_reader;
revoke create on schema screening_v2 from hiku_reader;
revoke all on schema screening_v2 from hiku_reader;
do $$
begin
  if has_schema_privilege('hiku_reader', 'screening_v2', 'CREATE') or has_schema_privilege('hiku_reader', 'screening_v2', 'USAGE') then
    raise exception 'hiku_reader kept a privilege on screening_v2';
  end if;
end
$$;

revoke all on function screening_v2.hiku_read_query(text) from public, anon, authenticated;
grant execute on function screening_v2.hiku_read_query(text) to service_role;

-- The migration fails unless the function is callable by service_role only: no ACL entry for PUBLIC (a NULL
-- ACL means PUBLIC may execute), anon and authenticated refused, service_role allowed.
do $$
declare
  v_fn regprocedure := 'screening_v2.hiku_read_query(text)'::regprocedure;
  v_acl aclitem[];
  v_owner oid;
begin
  select proacl, proowner into v_acl, v_owner from pg_proc where oid = v_fn;
  if exists (select 1 from aclexplode(coalesce(v_acl, acldefault('f', v_owner))) a where a.grantee = 0) then
    raise exception 'screening_v2.hiku_read_query: PUBLIC may still execute it';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') and has_function_privilege('anon', v_fn, 'EXECUTE') then
    raise exception 'screening_v2.hiku_read_query: anon may execute it';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') and has_function_privilege('authenticated', v_fn, 'EXECUTE') then
    raise exception 'screening_v2.hiku_read_query: authenticated may execute it';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') and not has_function_privilege('service_role', v_fn, 'EXECUTE') then
    raise exception 'screening_v2.hiku_read_query: service_role may not execute it';
  end if;
end
$$;

notify pgrst, 'reload schema';
