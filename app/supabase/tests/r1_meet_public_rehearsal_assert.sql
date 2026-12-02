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

-- The r1-meet jobs of one booking: kind/op and dedup key, ordered by dedup key (the jobs of one
-- transaction share created_at, so creation order is not observable).
create function _r1_rehearsal.jobs(p_booking uuid) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', j.payload ->> 'kind', 'op', j.payload ->> 'op',
                                               'dedup_key', j.dedup_key) order by j.dedup_key), '[]'::jsonb)
    from screening_v2.job_queue j
   where j.name = 'r1-meet' and j.payload ->> 'booking_id' = p_booking::text
$$;

-- A list of jobs in the order jobs() answers them.
create function _r1_rehearsal.sorted(p_jobs jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_agg(e.val order by e.val ->> 'dedup_key'), '[]'::jsonb) from jsonb_array_elements(p_jobs) e(val)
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

-- The form submit for person n, exactly in book.ts order, stopping at the first answer that is not
-- a success (as the API does). p_candidate NULL takes the import path (match-flow.ts decided
-- `import`: an Active application on a live mapped job with no link); otherwise the book path.
-- Answers every step's answer, the step it stopped at ('booked' when it went through) and the ids.
create function _r1_rehearsal.submit(
  p_n integer, p_candidate uuid, p_application text, p_person text, p_pool text[], p_job text,
  p_start timestamptz, p_now timestamptz
) returns jsonb language plpgsql as $$
declare
  v_out jsonb := jsonb_build_object('n', p_n);
  v_res jsonb;
  v_candidate uuid := p_candidate;
begin
  -- 1. The per-IP, per-email and global lookup buckets (r1MeetLookupThrottleKeys: digests).
  v_res := screening_v2.r1_meet_public_throttle_hit(
    array[_r1_rehearsal.digest('ip-' || p_n), _r1_rehearsal.digest('email-' || p_n), _r1_rehearsal.digest('global-lookup-' || p_n)],
    array[20, 5, 300], 3600, p_now);
  v_out := v_out || jsonb_build_object('throttle', v_res);
  if v_res ->> 'status' <> 'ok' or jsonb_array_length(v_res -> 'over') > 0 then
    return v_out || jsonb_build_object('stopped_at', 'throttle');
  end if;
  -- 2. The slot grid (loadR1PublicSlotSnapshot).
  v_res := screening_v2.r1_meet_public_capacity(p_start - interval '1 day', p_start + interval '1 day', p_now);
  v_out := v_out || jsonb_build_object('capacity_admits', v_res -> 'admits');
  if v_res ->> 'status' <> 'ok' or (v_res ->> 'admits')::boolean is not true then
    return v_out || jsonb_build_object('stopped_at', 'capacity');
  end if;
  -- 3. The rows of the typed email (findR1PublicLocalRows: email only, p_limit 101).
  v_res := screening_v2.r1_meet_public_local_rows(_r1_rehearsal.email(p_n), null, 101);
  v_out := v_out || jsonb_build_object('local_rows', v_res);
  if v_res ->> 'status' <> 'ok' then
    return v_out || jsonb_build_object('stopped_at', 'local_rows');
  end if;
  -- 4. The import (import.ts -> import-store.ts), only on the import path.
  if v_candidate is null then
    v_res := screening_v2.r1_meet_public_import_person_application(
      p_application, p_person, p_pool, p_job, null, 'Rehearsal Person ' || p_n, _r1_rehearsal.email(p_n), null, p_now);
    v_out := v_out || jsonb_build_object('import', v_res);
    if v_res ->> 'status' not in ('imported', 'exists') then
      return v_out || jsonb_build_object('stopped_at', 'import');
    end if;
    v_candidate := (v_res ->> 'candidate_id')::uuid;
  end if;
  v_out := v_out || jsonb_build_object('candidate_id', v_candidate);
  -- 5. The whole person (person-store.ts).
  v_res := screening_v2.r1_meet_public_person_check(v_candidate, p_application, p_pool, p_now);
  v_out := v_out || jsonb_build_object('person', v_res);
  if v_res ->> 'status' <> 'eligible' then
    return v_out || jsonb_build_object('stopped_at', 'person');
  end if;
  -- 6. The booking precheck (store.precheck).
  v_res := screening_v2.r1_meet_public_precheck(v_candidate, p_application, p_now);
  v_out := v_out || jsonb_build_object('precheck', v_res);
  if v_res ->> 'status' <> 'eligible' then
    return v_out || jsonb_build_object('stopped_at', 'precheck');
  end if;
  -- 7. The global book bucket (40 an hour).
  v_res := screening_v2.r1_meet_public_throttle_hit(array[_r1_rehearsal.digest('global-book-' || p_n)], array[40], 3600, p_now);
  if v_res ->> 'status' <> 'ok' or jsonb_array_length(v_res -> 'over') > 0 then
    return v_out || jsonb_build_object('book_throttle', v_res, 'stopped_at', 'book_throttle');
  end if;
  -- 8. The create (store.create), with the arguments book.ts sends.
  v_res := screening_v2.r1_meet_create_round_from_public(
    _r1_rehearsal.id(40, p_n), _r1_rehearsal.id(41, p_n), v_candidate, p_application,
    'https://meet.google.com/abc-defg-hij', p_start, p_start + interval '45 minutes', _r1_rehearsal.id(1, 1),
    _r1_rehearsal.consent(), 2, 20, 20, 'r1_dex_sales', 7200, p_now);
  v_out := v_out || jsonb_build_object('create', v_res);
  if v_res ->> 'status' <> 'booked' then
    return v_out || jsonb_build_object('stopped_at', 'create');
  end if;
  return v_out || jsonb_build_object('stopped_at', 'booked', 'booking_id', v_res -> 'booking_id',
                                     'round_id', v_res -> 'round_id');
end;
$$;

-- Everything SQL does after a booking of person n, in the order the r1-meet runner, the manage page,
-- Recall's events, the bridge, the voice worker and the scorer drive it, each answer asserted. The
-- booking moves one day later first; the bot, the call and the feedback happen on the moved slot.
-- p_label prefixes every assertion. Answers the session and assessment ids and the booking's jobs.
create function _r1_rehearsal.life(p_label text, p_n integer, p_booking uuid, p_round uuid, p_candidate uuid,
                                   p_start timestamptz, p_now timestamptz)
returns jsonb language plpgsql as $$
declare
  v_res jsonb;
  v_start constant timestamptz := p_start + interval '1 day';
  v_end constant timestamptz := p_start + interval '1 day 45 minutes';
  v_md constant text := _r1_rehearsal.digest('manage-' || p_n);
  v_ticket constant text := _r1_rehearsal.digest('ticket-' || p_n);
  v_session uuid;
  v_assessment constant uuid := _r1_rehearsal.id(50, p_n);
  v_work_before constant jsonb := _r1_rehearsal.screening_work();
begin
  perform _r1_rehearsal.assert(p_label || ' create queued exactly ensure_bot, the calendar invite and the Ashby tag add',
    _r1_rehearsal.jobs(p_booking) = _r1_rehearsal.sorted(jsonb_build_array(
      jsonb_build_object('kind', 'ensure_bot', 'op', null, 'dedup_key', 'r1-meet:ensure-bot:' || p_booking),
      jsonb_build_object('kind', 'calendar_sync', 'op', 'invite', 'dedup_key', 'r1-meet:calendar:' || p_booking || ':invite'),
      jsonb_build_object('kind', 'ashby_booked_tag', 'op', 'add', 'dedup_key', 'r1-meet:ashby-tag:' || p_booking || ':add'))),
    _r1_rehearsal.jobs(p_booking)::text);
  -- The manage link (book.ts mints it after the create), the manage page, the invite.
  v_res := screening_v2.r1_meet_public_set_manage_digest(p_booking, v_md, p_now + interval '1 minute');
  perform _r1_rehearsal.assert(p_label || ' set_manage_digest ok', v_res = '{"status": "ok"}'::jsonb, v_res::text);
  v_res := screening_v2.r1_meet_public_manage_read(v_md, 1800, 3, p_now + interval '2 minutes');
  perform _r1_rehearsal.assert(p_label || ' manage_read: pending, can move and cancel',
    v_res ->> 'status' = 'ok' and v_res ->> 'booking_status' = 'pending' and (v_res ->> 'can_move')::boolean
    and (v_res ->> 'can_cancel')::boolean and (v_res ->> 'consent_current')::boolean, v_res::text);
  v_res := screening_v2.r1_meet_public_set_calendar_state(p_booking, '{created}', 'invited', p_now + interval '3 minutes');
  perform _r1_rehearsal.assert(p_label || ' the invite is sent (calendar invited)', v_res ->> 'calendar_state' = 'invited', v_res::text);
  -- The move from the manage link (one day later).
  v_res := screening_v2.r1_meet_public_move_booking(p_booking, v_md, 0, v_start, v_end, 2, 20, 20, 3, 1800, 7200,
                                                    p_now + interval '4 minutes');
  perform _r1_rehearsal.assert(p_label || ' move: moved, version 1',
    v_res ->> 'status' = 'moved' and (v_res ->> 'version')::integer = 1, v_res::text);
  -- The bot (ensure_bot -> r1_meet_set_bot attach), the bridge ticket, Recall's join events.
  v_res := screening_v2.r1_meet_set_bot(p_booking, 'attach', 1, 0, _r1_rehearsal.id(30, p_n), p_now + interval '5 minutes');
  perform _r1_rehearsal.assert(p_label || ' set_bot attach: bot_scheduled',
    v_res ->> 'status' = 'ok' and v_res ->> 'booking_status' = 'bot_scheduled', v_res::text);
  v_res := screening_v2.r1_meet_arm_ticket(p_booking, v_ticket, v_start - interval '15 minutes', v_end + interval '30 minutes',
                                           p_now + interval '6 minutes');
  perform _r1_rehearsal.assert(p_label || ' arm_ticket ok', v_res ->> 'status' = 'ok', v_res::text);
  v_res := screening_v2.r1_meet_transition_booking(p_booking, 'bot_scheduled', 'bot_joining', 'eligible', v_start - interval '2 minutes');
  perform _r1_rehearsal.assert(p_label || ' Recall joining: bot_joining', v_res ->> 'status' = 'ok', v_res::text);
  v_res := screening_v2.r1_meet_transition_booking(p_booking, 'bot_joining', 'human_present', 'eligible', v_start);
  perform _r1_rehearsal.assert(p_label || ' the candidate is in the Meet: human_present', v_res ->> 'status' = 'ok', v_res::text);
  v_res := screening_v2.r1_meet_claim_ticket(v_ticket, v_start + interval '1 minute');
  perform _r1_rehearsal.assert(p_label || ' the bridge claims its ticket: in_call',
    v_res ->> 'status' = 'ok'
    and (select x.status = 'in_call' from screening_v2.r1_meet_bookings x where x.id = p_booking), v_res::text);
  -- The voice worker is admitted on the round and binds its session to the booking.
  v_res := screening_v2.r1_admit_attempt(p_round, _r1_rehearsal.digest('nonce-' || p_n), v_start + interval '2 minutes');
  perform _r1_rehearsal.assert(p_label || ' r1_admit_attempt admits the Meet round (consent from the form)',
    v_res ->> 'status' = 'ok', v_res::text);
  v_session := (v_res ->> 'session_id')::uuid;
  v_res := screening_v2.r1_meet_bind_session(p_booking, v_session, v_start + interval '2 minutes');
  perform _r1_rehearsal.assert(p_label || ' bind_session ok', v_res ->> 'status' = 'ok', v_res::text);
  -- The call runs and ends (the worker's own status writes), then the attempt is settled.
  update screening_v2.call_sessions set status = 'waiting' where id = v_session and status = 'created';
  update screening_v2.call_sessions set status = 'in_progress' where id = v_session and status = 'waiting';
  update screening_v2.call_sessions set status = 'completed', terminal_reason = 'conversation_complete'
   where id = v_session and status = 'in_progress';
  perform _r1_rehearsal.assert(p_label || ' the session completed',
    (select x.status = 'completed' from screening_v2.call_sessions x where x.id = v_session));
  v_res := screening_v2.r1_settle_attempt(v_session, 'complete', v_start + interval '40 minutes');
  perform _r1_rehearsal.assert(p_label || ' r1_settle_attempt complete: counted',
    v_res ->> 'status' = 'ok' and (v_res ->> 'counted')::boolean, v_res::text);
  -- The scorer's assessment, attached to the round.
  insert into screening_v2.assessments
    (id, session_id, candidate_id, schema_version, revision, metric_results, scoring_status,
     weighted_score_5, overall_score, recommendation, raw, provenance)
  values (v_assessment, v_session, p_candidate, 2, 1, '[]'::jsonb, 'complete', 3.0, 67, 'advance', '{}'::jsonb,
          '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"r1-scoring-2026-10.1","timestamp":"2026-12-01T10:00:00Z"}'::jsonb);
  v_res := screening_v2.r1_attach_assessment(p_round, v_session, v_assessment, 'advance', 80, true, '{}'::jsonb,
                                             v_start + interval '45 minutes');
  perform _r1_rehearsal.assert(p_label || ' r1_attach_assessment ok: the round is completed with the verdict',
    v_res ->> 'status' = 'ok'
    and (select x.status = 'completed' and x.assessment_id = v_assessment from screening_v2.interview_rounds x where x.id = p_round),
    v_res::text);
  -- The runner closes the booking and records the scorecard feedback receipt before it posts.
  v_res := screening_v2.r1_meet_transition_booking(p_booking, 'in_call', 'completed', 'attempt_settled', v_start + interval '46 minutes');
  perform _r1_rehearsal.assert(p_label || ' the booking completes', v_res ->> 'status' = 'ok', v_res::text);
  v_res := screening_v2.r1_meet_record_receipt('ashby', 'ashby-schedule:feedback:' || p_booking || ':' || v_assessment,
    'scorecard_feedback', p_booking, true,
    jsonb_build_object('kind', 'scorecard_feedback', 'booking_id', p_booking, 'assessment_id', v_assessment),
    null, v_start + interval '50 minutes');
  -- receipts.ts always sends p_enqueue true: the receipt and its r1-meet job in one transaction.
  perform _r1_rehearsal.assert(p_label || ' the feedback receipt is recorded and its job enqueued',
    v_res ->> 'status' = 'inserted' and (v_res ->> 'enqueued')::boolean, v_res::text);
  -- None of it started screening work.
  perform _r1_rehearsal.assert(p_label || ' nothing written to ashby_operations, phone_engagements, ashby_resume_ingestions or a screening job',
    _r1_rehearsal.screening_work() = v_work_before, _r1_rehearsal.screening_work()::text || ' vs ' || v_work_before::text);
  return jsonb_build_object('session_id', v_session, 'assessment_id', v_assessment,
                            'jobs', _r1_rehearsal.jobs(p_booking));
end;
$$;

-- =============================================================================================
-- A. A CLEAN person on the AI Interview mapping: imported as a shell with NO role, booked, and run
--    to the feedback receipt; a second person booked and cancelled on the manage link.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2026-12-14 04:00:00+00';
  a_start constant timestamptz := '2026-12-15 05:00:00+00';
  app constant text := _r1_rehearsal.id(22, 101)::text;
  person constant text := _r1_rehearsal.id(26, 101)::text;
  ai_mapping uuid;
  out jsonb;
  life jsonb;
  cand uuid;
  link_id uuid;
  res jsonb;
begin
  select m.id into ai_mapping from screening_v2.ashby_job_mappings m
   where m.external_job_id = 'rehearsal-ai-interview-job' and m.archived_at is null;

  out := _r1_rehearsal.submit(101, null, app, person, array[person], 'rehearsal-ai-interview-job', a_start, t0);
  perform _r1_rehearsal.assert('A1 the typed email is unknown locally before the import',
    out -> 'local_rows' = '{"status": "ok", "rows": []}'::jsonb, out::text);
  perform _r1_rehearsal.assert('A1 the import answers imported', out -> 'import' ->> 'status' = 'imported', out::text);
  cand := (out ->> 'candidate_id')::uuid;
  select l.id into link_id from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = app;
  perform _r1_rehearsal.assert('A1 the shell has NO role, and its link is on the AI Interview mapping with intake r1_public_booking',
    (select c.role_id is null from screening_v2.candidates c where c.id = cand)
    and (select l.job_mapping_id = ai_mapping and l.intake_type = 'r1_public_booking' and l.candidate_id = cand
                and lower(l.external_candidate_id) = lower(person)
           from screening_v2.ashby_application_links l where l.id = link_id), out::text);
  perform _r1_rehearsal.assert('A1 person_check, precheck: eligible',
    out -> 'person' = '{"status": "eligible"}'::jsonb and out -> 'precheck' = '{"status": "eligible"}'::jsonb, out::text);
  perform _r1_rehearsal.assert('A1 the create answers booked/created on a round of the sales_r1 role',
    out ->> 'stopped_at' = 'booked' and out -> 'create' ->> 'result' = 'created'
    and (select r.role_id = _r1_rehearsal.id(2, 1) and r.channel = 'meet' and r.status = 'invited'
           from screening_v2.interview_rounds r where r.id = (out ->> 'round_id')::uuid), out::text);
  res := screening_v2.r1_meet_public_local_rows(_r1_rehearsal.email(101), null, 101);
  perform _r1_rehearsal.assert('A1 after the import the typed email finds one bookable row',
    jsonb_array_length(res -> 'rows') = 1 and (res -> 'rows' -> 0 ->> 'mapping_enabled')::boolean
    and not (res -> 'rows' -> 0 ->> 'link_terminal')::boolean, res::text);

  life := _r1_rehearsal.life('A1', 101, (out ->> 'booking_id')::uuid, (out ->> 'round_id')::uuid, cand, a_start, t0);
  perform _r1_rehearsal.assert('A1 the whole life of the booking queued exactly: ensure_bot, invite, tag add, the move''s calendar update and the scorecard feedback',
    (select count(*) = 1 from jsonb_array_elements(life -> 'jobs') e(val)
      where e.val ->> 'kind' = 'scorecard_feedback' and e.val ->> 'dedup_key' like 'r1-meet:receipt:%')
    and (select jsonb_agg(e.val order by e.val ->> 'dedup_key') from jsonb_array_elements(life -> 'jobs') e(val)
          where e.val ->> 'kind' <> 'scorecard_feedback') = _r1_rehearsal.sorted(jsonb_build_array(
      jsonb_build_object('kind', 'ensure_bot', 'op', null, 'dedup_key', 'r1-meet:ensure-bot:' || (out ->> 'booking_id')),
      jsonb_build_object('kind', 'calendar_sync', 'op', 'invite', 'dedup_key', 'r1-meet:calendar:' || (out ->> 'booking_id') || ':invite'),
      jsonb_build_object('kind', 'ashby_booked_tag', 'op', 'add', 'dedup_key', 'r1-meet:ashby-tag:' || (out ->> 'booking_id') || ':add'),
      jsonb_build_object('kind', 'calendar_sync', 'op', 'move', 'dedup_key', 'r1-meet:calendar:' || (out ->> 'booking_id') || ':move:1'))),
    (life -> 'jobs')::text);
  perform _r1_rehearsal.assert('A1 the round is completed with one counted attempt and the verdict',
    (select r.status = 'completed' and r.attempts_counted = 1 and r.recommendation = 'advance'
       from screening_v2.interview_rounds r where r.id = (out ->> 'round_id')::uuid));

  -- The 0152 guards still refuse screening work for this link (positive control: the counts above
  -- are unchanged because nothing tried, not because a guard is missing).
  perform _r1_rehearsal.raises('A1 guard: a phone engagement for the AI Interview link',
    format('insert into screening_v2.phone_engagements (application_link_id) values (%L)', link_id), 'P0001');
  perform _r1_rehearsal.raises('A1 guard: a resume ingestion for the AI Interview link',
    format('insert into screening_v2.ashby_resume_ingestions (application_link_id) values (%L)', link_id), 'P0001');
  perform _r1_rehearsal.raises('A1 guard: an Ashby operation for the AI Interview link',
    format('insert into screening_v2.ashby_operations (application_link_id) values (%L)', link_id), 'P0001');
  res := screening_v2.enqueue_ashby_operation(link_id, 'scorecard_write', 'rehearsal-op-101', null, null, _r1_rehearsal.id(1, 1));
  perform _r1_rehearsal.assert('A1 guard: enqueue_ashby_operation for the AI Interview link is refused (blocked_terminal), nothing written',
    res ->> 'status' <> 'inserted'
    and not exists (select 1 from screening_v2.ashby_operations o where o.application_link_id = link_id), res::text);

  -- A second person on the AI Interview job books and cancels from the manage link.
  out := _r1_rehearsal.submit(102, null, _r1_rehearsal.id(22, 102)::text, _r1_rehearsal.id(26, 102)::text,
                              array[_r1_rehearsal.id(26, 102)::text], 'rehearsal-ai-interview-job',
                              a_start + interval '2 hours', t0);
  perform _r1_rehearsal.assert('A2 a second AI Interview person is booked', out ->> 'stopped_at' = 'booked', out::text);
  res := screening_v2.r1_meet_public_set_manage_digest((out ->> 'booking_id')::uuid, _r1_rehearsal.digest('manage-102'),
                                                       t0 + interval '1 minute');
  res := screening_v2.r1_meet_public_cancel_booking(_r1_rehearsal.digest('manage-102'), false, 1800, t0 + interval '2 minutes');
  perform _r1_rehearsal.assert('A2 the manage link cancels: booking and round cancelled',
    res ->> 'status' = 'cancelled'
    and (select b.status = 'cancelled' and b.reason = 'candidate_cancelled' from screening_v2.r1_meet_bookings b
          where b.id = (out ->> 'booking_id')::uuid)
    and (select r.status = 'cancelled' from screening_v2.interview_rounds r where r.id = (out ->> 'round_id')::uuid), res::text);
  perform _r1_rehearsal.assert('A2 the cancel queued the calendar cancel and the Ashby tag removal',
    _r1_rehearsal.jobs((out ->> 'booking_id')::uuid) @> jsonb_build_array(
      jsonb_build_object('kind', 'calendar_sync', 'op', 'cancel', 'dedup_key', 'r1-meet:calendar:' || (out ->> 'booking_id') || ':cancel'),
      jsonb_build_object('kind', 'ashby_booked_tag', 'op', 'remove', 'dedup_key', 'r1-meet:ashby-tag:' || (out ->> 'booking_id') || ':remove')),
    _r1_rehearsal.jobs((out ->> 'booking_id')::uuid)::text);
  -- A cancel is not a completed R1: the same person can book again.
  out := _r1_rehearsal.submit(1021, (out ->> 'candidate_id')::uuid, _r1_rehearsal.id(22, 102)::text, _r1_rehearsal.id(26, 102)::text,
                              array[_r1_rehearsal.id(26, 102)::text], 'rehearsal-ai-interview-job',
                              a_start + interval '3 hours', t0 + interval '3 minutes');
  perform _r1_rehearsal.assert('A2 after the cancel the same person books again (book path)', out ->> 'stopped_at' = 'booked', out::text);
end;
$$;
