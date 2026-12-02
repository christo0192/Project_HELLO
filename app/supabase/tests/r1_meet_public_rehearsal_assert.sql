-- M035 rehearsal: the WHOLE public R1 booking path, run for real, in the order the API calls it.
--
-- Executed by scripts/test-r1-meet-public-rehearsal.sh inside scripts/supabase-test.sh's local
-- Supabase stack, after the 0144 import suite, against the complete schema (every migration
-- applied; never stubs). Everything runs in ONE transaction that is rolled back at the end. Any
-- failed assertion raises and stops psql (ON_ERROR_STOP=1).
--
-- Why: every public-booking fix so far was proven against fakes, and each production test found
-- the next gate. This suite drives the real functions only, with the arguments the API sends
-- (app/api/src/lib/r1/meet/public/book.ts, match-flow.ts, import.ts, import-store.ts,
-- person-store.ts, store.ts, and the r1-meet runner's stores), in this order:
--   form submit : r1_meet_public_throttle_hit -> r1_meet_public_capacity -> r1_meet_public_local_rows
--                 (typed email) -> [import: r1_meet_public_import_person_application] ->
--                 r1_meet_public_person_check -> r1_meet_public_precheck -> r1_meet_public_throttle_hit
--                 (global book) -> r1_meet_create_round_from_public
--   after it    : r1_meet_public_set_manage_digest -> r1_meet_public_manage_read ->
--                 r1_meet_public_set_calendar_state (invited) -> r1_meet_public_move_booking ->
--                 r1_meet_set_bot (attach) -> r1_meet_arm_ticket -> r1_meet_transition_booking
--                 (bot_joining, human_present) -> r1_meet_claim_ticket (in_call) -> r1_admit_attempt
--                 -> r1_meet_bind_session -> the session ends -> r1_settle_attempt (complete) ->
--                 the assessment -> r1_attach_assessment -> r1_meet_transition_booking (completed)
--                 -> r1_meet_record_receipt (the Ashby scorecard feedback receipt)
--   manage link : r1_meet_public_cancel_booking (a second booking).
--
-- Sections:
--   S  setup: the R1 switches, one auth user (owner, round creator), EXACTLY one sales_r1 role, a
--      screening role and an ENABLED screening mapping, an AI Interview mapping made by
--      create_ashby_interview_mapping (0152: no role, no stages, enabled at once), and our consent
--      notice as the newest active en-IN release.
--   A  a CLEAN person on the AI Interview mapping: imported (a shell with NO role), booked, and the
--      whole life of the booking to the feedback receipt; a second booking cancelled on the manage
--      link. Nothing is written to ashby_operations, phone_engagements or ashby_resume_ingestions,
--      and the 0152 guards still refuse such a row for that link (positive control).
--   B  a CLEAN person on the screening mapping: B1 an already-imported candidate (book path), B2 an
--      unlinked application (import path); both booked and run to the feedback receipt.
--   C  the owner's production case (2026-12-02): another candidate of the same Ashby person holds a
--      completed sales_r1 round with 2 counted attempts. Which function refuses, at which step, with
--      which code: the import path and the book path.
--   D  a CLEAN person with 60 Ashby ids in the pool: imported and booked.
--
-- The clock is pinned (every p_now written; nothing asserts on now()). Fixture ids live in
-- 7f153000-0000-4000-8000-<kind:4><n:8>: 1 auth users, 2 roles, 3 consent templates, 10 candidates,
-- 11 rounds, 13 job mappings, 22 Ashby applications, 26 Ashby people, 30 Recall bots, 40 booking
-- ids, 41 request ids, 50 assessments. Emails are @example.invalid. No real data.

begin;

create schema _r1_rehearsal;
create table _r1_rehearsal.passed (label text primary key);

create function _r1_rehearsal.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'R1 REHEARSAL FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _r1_rehearsal.passed (label) values (p_label) on conflict do nothing;
  raise notice 'R1 REHEARSAL PASS: %', p_label;
end;
$$;

-- Runs a statement that MUST raise the given SQLSTATE; any other outcome fails the assertion.
create function _r1_rehearsal.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _r1_rehearsal.assert(p_label || ' (rejected with ' || p_sqlstate || ')',
      v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'R1 REHEARSAL FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _r1_rehearsal.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f153000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- A runtime SHA-256 hex digest of a tag (never a literal digest in this file).
create function _r1_rehearsal.digest(p_tag text) returns text
language sql immutable as $$
  select encode(sha256(convert_to('r1-rehearsal:' || p_tag, 'UTF8')), 'hex')
$$;

create function _r1_rehearsal.email(p_n integer) returns text
language sql immutable as $$ select 'rehearsal-' || p_n::text || '@example.invalid' $$;

-- The rows the 0152 guards protect, and everything else the screening flow would start.
create function _r1_rehearsal.screening_work() returns jsonb
language sql as $$
  select jsonb_build_object(
    'ashby_operations', (select count(*) from screening_v2.ashby_operations),
    'phone_engagements', (select count(*) from screening_v2.phone_engagements),
    'ashby_resume_ingestions', (select count(*) from screening_v2.ashby_resume_ingestions),
    'screening_jobs', (select count(*) from screening_v2.job_queue j where j.name <> 'r1-meet'
                         and j.name not like 'r1.%'))
$$;

-- The r1-meet jobs of one booking, in creation order: kind/op and dedup key.
create function _r1_rehearsal.jobs(p_booking uuid) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', j.payload ->> 'kind', 'op', j.payload ->> 'op',
                                               'dedup_key', j.dedup_key) order by j.created_at, j.id), '[]'::jsonb)
    from screening_v2.job_queue j
   where j.name = 'r1-meet' and j.payload ->> 'booking_id' = p_booking::text
$$;

-- The form's consent proof exactly as book.ts sends it.
create function _r1_rehearsal.consent() returns jsonb
language sql immutable as $$
  select jsonb_build_object('template_version', 'zz-rehearsal-current',
    'consents', '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb,
    'in_india', true, 'ip_prefix', '192.0.2.0/24', 'user_agent', 'rehearsal-browser')
$$;

-- S. Setup.
do $$
declare
  res jsonb;
begin
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  insert into auth.users (id, email) values (_r1_rehearsal.id(1, 1), 'rehearsal-owner@example.invalid')
  on conflict (id) do nothing;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind)
  values (_r1_rehearsal.id(2, 1), 'R1 rehearsal sales role', 'sales_r1');
  insert into screening_v2.roles (id, title) values (_r1_rehearsal.id(2, 2), 'R1 rehearsal screening role');
  -- The screening job: an ordinary enabled mapping with its role and both stages.
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id)
  values (_r1_rehearsal.id(13, 1), 'rehearsal-screening-job', _r1_rehearsal.id(2, 2), _r1_rehearsal.id(1, 1),
          'enabled', 'rehearsal-ai-stage', 'rehearsal-ta-stage');
  -- The AI Interview job, made the way Mission Control makes it (0152 §5).
  res := screening_v2.create_ashby_interview_mapping('rehearsal-ai-interview-job', 'Rehearsal AI Interview job',
                                                     _r1_rehearsal.id(1, 1), _r1_rehearsal.id(1, 1));
  perform _r1_rehearsal.assert('S create_ashby_interview_mapping makes an enabled AI Interview mapping',
    res ->> 'status' in ('ok', 'created')
    and exists (select 1 from screening_v2.ashby_job_mappings m
                 where m.external_job_id = 'rehearsal-ai-interview-job' and m.mapping_kind = 'r1_interview'
                   and m.status = 'enabled' and m.archived_at is null and m.role_id is null), res::text);
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_r1_rehearsal.id(3, 1), 'zz-rehearsal-current', 'en-IN', 'R1 rehearsal notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);
  perform _r1_rehearsal.assert('S exactly one sales_r1 role, ours',
    (select count(*) = 1 and bool_and(x.id = _r1_rehearsal.id(2, 1)) from screening_v2.roles x
      where x.interview_kind = 'sales_r1'));
end;
$$;
