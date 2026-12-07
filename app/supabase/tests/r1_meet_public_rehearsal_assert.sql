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
--                 (typed email) -> r1_meet_public_person_state (0154: the person-wide gate, before
--                 any role is offered) -> [import: r1_meet_public_import_person_application] ->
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
--   F  0155 the Meet video row: opened by the session bind (asserted in every life above), the key
--      pinned inside the recording prefix, the ready and deleted CHECKs, a recording erase making it
--      `deleted` (still owing the Recall delete), a cascade delete leaving a Recall-purge outbox row,
--      and the privileges.
--   G  0158 the Meet tile health report: the write the API calls (first report, later reports keep
--      the maxima and the first fallback, the CHECKs, the 40-report cap, an unknown booking), the
--      cascade with the booking, and the privileges.
--   G2 0160 the governor section of the tile report: 0158's write still records (an API from
--      before 0160), the v2 write the API calls records the section with the 0158 values, a report
--      without the section keeps the stored one, a later section replaces it whole, the CHECKs, the
--      cap, an unknown booking, and the privileges.
--   G3 0161 the audio section of the tile report: 0160's write still records (an API from before
--      0161), the v3 write the API calls (the report as one JSON object) records the 0158 values, the
--      governor and the audio section, a report without a section keeps the stored one, a later
--      section replaces it whole, the CHECKs and the type checks (a refused report changes nothing),
--      the cap, an unknown booking, and the privileges.
--   E  0154 r1_meet_public_person_state against the later steps: every person-wide case answers
--      the same refusal as the step that refuses it today (or eligible where a later step decides
--      on the candidate), HR's re-linkable retake round and a lapsed own round stay bookable, its
--      input checks and its privileges.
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
-- The suite runs on the SHARED database of scripts/supabase-test.sh, after suites that COMMIT their
-- fixtures (seed.sql, the phone setups, r1_foundation_assert.sql, r1_scorer_assert.sql,
-- r1_recordings_assert.sql ...). So the setup neutralises, inside this rolled-back transaction only,
-- everything left behind that the path reads globally:
--   - every live R1 call session is retired (r1_admit_attempt counts them against the live limit,
--     which is 1 when no browser worker lease exists);
--   - every other consent release is made inactive (the create takes the newest active release
--     across locales; a newer one of another locale would refuse consent_template_unavailable);
--   - every other sales_r1 role loses the kind (the round RPCs need exactly one);
--   - the R1 switches and budget are set explicitly.
-- Slot seats and day limits are passed at their maxima (15, 200, 200), so bookings left on the same
-- slots or days by earlier suites cannot fill them. Ids, emails, job ids and throttle keys are this
-- suite's own (namespace 7f153000, rehearsal-*), so no left-behind row matches them.
do $$
declare
  res jsonb;
begin
  update screening_v2.call_sessions
     set status = 'failed', terminal_reason = 'worker_crash'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  perform _r1_rehearsal.assert('S no live R1 call session remains (for this transaction only)',
    not exists (select 1 from screening_v2.call_sessions s
                 where s.interview_round_id is not null and s.status in ('created', 'waiting', 'in_progress')));
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0,
         auto_status_enabled = true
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
  -- Only is_active may change, and only under the release flag (0148 §2); local to this transaction.
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates set is_active = false where is_active;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_r1_rehearsal.id(3, 1), 'zz-rehearsal-current', 'en-IN', 'R1 rehearsal notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);
  perform _r1_rehearsal.assert('S our en-IN notice is the only active release',
    (select count(*) = 1 and bool_and(x.id = _r1_rehearsal.id(3, 1))
       from screening_v2.interview_round_consent_templates x where x.is_active));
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
  -- 3b. The person-wide gate (0154; match-flow.ts asks it right after the pool is read, before
  --     any role is offered or any application is read).
  v_res := screening_v2.r1_meet_public_person_state(p_pool, p_now);
  v_out := v_out || jsonb_build_object('person_state', v_res);
  if v_res ->> 'status' <> 'eligible' then
    return v_out || jsonb_build_object('stopped_at', 'person_state');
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
    _r1_rehearsal.consent(), 15, 200, 200, 'r1_dex_sales', 7200, p_now);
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
  v_res := screening_v2.r1_meet_public_move_booking(p_booking, v_md, 0, v_start, v_end, 15, 200, 200, 3, 1800, 7200,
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
  -- 0155: binding the session of a booking that holds a Recall bot opens its Meet video row.
  perform _r1_rehearsal.assert(p_label || ' the Meet video row is awaiting, on this booking and bot',
    (select v.status = 'awaiting' and v.booking_id = p_booking and v.recall_bot_id = _r1_rehearsal.id(30, p_n)
            and v.round_id = p_round and v.key is null and v.recall_media_deleted_at is null
       from screening_v2.interview_round_meet_videos v where v.session_id = v_session));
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
  -- The verdict's status effect (services/r1-assessment.ts, when R1 auto-status is on): the
  -- R1 interview's own status on the round (0156; never the candidate's status), audited.
  v_res := screening_v2.r1_apply_status_effect(p_round, v_assessment, 'advance', '{}'::jsonb, v_start + interval '45 minutes');
  raise notice 'R1 REHEARSAL INFO: % status effect %', p_label, v_res::text;
  perform _r1_rehearsal.assert(p_label || ' r1_apply_status_effect (auto-status ON) answers ok with a real status write',
    v_res ->> 'status' = 'ok' and v_res ->> 'status_write' <> 'flag_off', v_res::text);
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
  perform _r1_rehearsal.assert('A1 person_state, person_check, precheck: eligible',
    out -> 'person_state' = '{"status": "eligible"}'::jsonb
    and out -> 'person' = '{"status": "eligible"}'::jsonb and out -> 'precheck' = '{"status": "eligible"}'::jsonb, out::text);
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

-- =============================================================================================
-- B. A CLEAN person on the screening mapping: B1 an already-imported candidate (book path), B2 an
--    unlinked application (import path). Both booked and run to the feedback receipt.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2026-12-14 04:00:00+00';
  b_start constant timestamptz := '2026-12-16 05:00:00+00';
  cand uuid := _r1_rehearsal.id(10, 201);
  out jsonb;
  life jsonb;
begin
  -- B1: the candidate the Ashby screening import made (role of the mapping, link with the person id).
  insert into screening_v2.candidates (id, role_id, name, email)
  values (cand, _r1_rehearsal.id(2, 2), 'Rehearsal Person 201', _r1_rehearsal.email(201));
  insert into screening_v2.ashby_application_links (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', _r1_rehearsal.id(22, 201)::text, _r1_rehearsal.id(26, 201)::text, cand, _r1_rehearsal.id(13, 1));
  out := _r1_rehearsal.submit(201, cand, _r1_rehearsal.id(22, 201)::text, _r1_rehearsal.id(26, 201)::text,
                              array[_r1_rehearsal.id(26, 201)::text], 'rehearsal-screening-job', b_start, t0);
  perform _r1_rehearsal.assert('B1 the typed email finds its screening row (bookable)',
    jsonb_array_length(out -> 'local_rows' -> 'rows') = 1
    and (out -> 'local_rows' -> 'rows' -> 0 ->> 'mapping_enabled')::boolean, out::text);
  perform _r1_rehearsal.assert('B1 an imported screening candidate is booked (book path)',
    out ->> 'stopped_at' = 'booked' and out -> 'create' ->> 'result' = 'created'
    and out -> 'person_state' = '{"status": "eligible"}'::jsonb, out::text);
  life := _r1_rehearsal.life('B1', 201, (out ->> 'booking_id')::uuid, (out ->> 'round_id')::uuid, cand, b_start, t0);

  -- B2: an Active application on the screening job that we never imported.
  out := _r1_rehearsal.submit(202, null, _r1_rehearsal.id(22, 202)::text, _r1_rehearsal.id(26, 202)::text,
                              array[_r1_rehearsal.id(26, 202)::text], 'rehearsal-screening-job', b_start + interval '2 hours', t0);
  perform _r1_rehearsal.assert('B2 the import puts the link on the screening mapping, the shell on the mapping''s role',
    out -> 'import' ->> 'status' = 'imported'
    and (select l.job_mapping_id = _r1_rehearsal.id(13, 1) and l.intake_type = 'r1_public_booking'
           from screening_v2.ashby_application_links l where l.external_application_id = _r1_rehearsal.id(22, 202)::text)
    and (select c.role_id is not distinct from _r1_rehearsal.id(2, 2) from screening_v2.candidates c
          where c.id = (out ->> 'candidate_id')::uuid), out::text);
  perform _r1_rehearsal.assert('B2 an unlinked screening application is imported and booked', out ->> 'stopped_at' = 'booked', out::text);
  life := _r1_rehearsal.life('B2', 202, (out ->> 'booking_id')::uuid, (out ->> 'round_id')::uuid,
                             (out ->> 'candidate_id')::uuid, b_start + interval '2 hours', t0);
end;
$$;

-- =============================================================================================
-- C. The owner's production case (2026-12-02 13:50 IST): the person's OTHER candidate (an earlier
--    screening import of the same Ashby person) holds a sales_r1 round `completed` with 2 counted
--    attempts (2026-10-29). The page listed the roles, he picked one, and got 404. Which function
--    refuses, at which step, with which code.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2026-12-14 04:00:00+00';
  c_start constant timestamptz := '2026-12-17 05:00:00+00';
  person constant text := _r1_rehearsal.id(26, 301)::text;
  old_cand constant uuid := _r1_rehearsal.id(10, 301);
  ai_cand constant uuid := _r1_rehearsal.id(10, 303);
  out jsonb;
  before jsonb;
begin
  insert into screening_v2.candidates (id, role_id, name, email)
  values (old_cand, _r1_rehearsal.id(2, 2), 'Rehearsal Person 301', _r1_rehearsal.email(301));
  insert into screening_v2.ashby_application_links (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', _r1_rehearsal.id(22, 301)::text, person, old_cand, _r1_rehearsal.id(13, 1));
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, attempts_counted)
  values (_r1_rehearsal.id(11, 301), old_cand, _r1_rehearsal.id(2, 1), _r1_rehearsal.digest('round-301'),
          '2026-10-31 00:00:00+00', _r1_rehearsal.id(1, 1), 'completed', 2);
  perform _r1_rehearsal.assert('C fixture: a completed sales_r1 round with 2 counted attempts on the old candidate',
    (select r.status = 'completed' and r.attempts_counted = 2 from screening_v2.interview_rounds r
      where r.id = _r1_rehearsal.id(11, 301)));
  before := _r1_rehearsal.screening_work() || jsonb_build_object(
    'candidates', (select count(*) from screening_v2.candidates),
    'links', (select count(*) from screening_v2.ashby_application_links),
    'bookings', (select count(*) from screening_v2.r1_meet_bookings));

  -- C1 the import path (production: the role he picked is an Active application on the AI
  -- Interview job that we never imported): the import itself refuses, candidate_ineligible.
  out := _r1_rehearsal.submit(301, null, _r1_rehearsal.id(22, 302)::text, person, array[person],
                              'rehearsal-ai-interview-job', c_start, t0);
  perform _r1_rehearsal.assert('C1 the typed email finds the old candidate''s row: no hold, no block (nothing refuses before the match)',
    jsonb_array_length(out -> 'local_rows' -> 'rows') = 1
    and not (out -> 'local_rows' -> 'rows' -> 0 ->> 'dsar_hold')::boolean
    and not (out -> 'local_rows' -> 'rows' -> 0 ->> 'decision_blocked')::boolean, out::text);
  perform _r1_rehearsal.assert('C1 import path: the person-wide gate refuses r1_completed before any role is offered (0154)',
    out ->> 'stopped_at' = 'person_state' and out -> 'person_state' = '{"status": "refused", "code": "r1_completed"}'::jsonb, out::text);
  perform _r1_rehearsal.assert('C1 ... and r1_meet_public_import_person_application would refuse it too, now as r1_completed (0154; was candidate_ineligible)',
    screening_v2.r1_meet_public_import_person_application(_r1_rehearsal.id(22, 302)::text, person, array[person],
      'rehearsal-ai-interview-job', null, 'Rehearsal Person 301', _r1_rehearsal.email(301), null, t0)
    = '{"status": "refused", "code": "r1_completed"}'::jsonb);
  perform _r1_rehearsal.assert('C1 ... and wrote nothing (no candidate, link or booking: matches production)',
    _r1_rehearsal.screening_work() || jsonb_build_object(
      'candidates', (select count(*) from screening_v2.candidates),
      'links', (select count(*) from screening_v2.ashby_application_links),
      'bookings', (select count(*) from screening_v2.r1_meet_bookings)) = before, before::text);

  -- C2 the book path on ANOTHER candidate of the person (an application already linked to the AI
  -- job): the person check refuses r1_completed before the precheck runs.
  insert into screening_v2.candidates (id, role_id, name, email)
  values (ai_cand, null, 'Rehearsal Person 301', _r1_rehearsal.email(301));
  insert into screening_v2.ashby_application_links (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id, intake_type)
  values ('ashby', _r1_rehearsal.id(22, 303)::text, person, ai_cand,
          (select m.id from screening_v2.ashby_job_mappings m where m.external_job_id = 'rehearsal-ai-interview-job' and m.archived_at is null),
          'r1_public_booking');
  out := _r1_rehearsal.submit(303, ai_cand, _r1_rehearsal.id(22, 303)::text, person, array[person],
                              'rehearsal-ai-interview-job', c_start, t0);
  perform _r1_rehearsal.assert('C2 book path, another candidate of the person: the person-wide gate refuses r1_completed',
    out ->> 'stopped_at' = 'person_state' and out -> 'person_state' = '{"status": "refused", "code": "r1_completed"}'::jsonb, out::text);
  perform _r1_rehearsal.assert('C2 ... and r1_meet_public_person_check would refuse it too: r1_completed',
    screening_v2.r1_meet_public_person_check(ai_cand, _r1_rehearsal.id(22, 303)::text, array[person], t0)
    = '{"status": "refused", "code": "r1_completed"}'::jsonb);
  perform _r1_rehearsal.assert('C2 ... and r1_meet_public_precheck alone would answer eligible for that candidate (the refusal is person-wide only)',
    screening_v2.r1_meet_public_precheck(ai_cand, _r1_rehearsal.id(22, 303)::text, t0) = '{"status": "eligible"}'::jsonb);

  -- C3 the book path on the SAME candidate that holds the round (its own screening application):
  -- the person check leaves the candidate's own rounds to the precheck, which refuses r1_completed.
  out := _r1_rehearsal.submit(3011, old_cand, _r1_rehearsal.id(22, 301)::text, person, array[person],
                              'rehearsal-screening-job', c_start, t0);
  perform _r1_rehearsal.assert('C3 book path, the candidate''s own round: the person-wide gate refuses r1_completed',
    out ->> 'stopped_at' = 'person_state' and out -> 'person_state' = '{"status": "refused", "code": "r1_completed"}'::jsonb, out::text);
  perform _r1_rehearsal.assert('C3 ... and today''s steps: person_check eligible (own rounds are the precheck''s), precheck r1_completed',
    screening_v2.r1_meet_public_person_check(old_cand, _r1_rehearsal.id(22, 301)::text, array[person], t0) = '{"status": "eligible"}'::jsonb
    and screening_v2.r1_meet_public_precheck(old_cand, _r1_rehearsal.id(22, 301)::text, t0)
        = '{"status": "refused", "code": "r1_completed"}'::jsonb);
end;
$$;

-- =============================================================================================
-- D. A CLEAN person with 60 Ashby ids in the pool (0153): imported and booked, then run to the
--    feedback receipt.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2026-12-14 04:00:00+00';
  d_start constant timestamptz := '2026-12-18 05:00:00+00';
  person constant text := _r1_rehearsal.id(26, 401)::text;
  pool text[];
  out jsonb;
  life jsonb;
begin
  pool := person || array(select _r1_rehearsal.id(26, 4000 + g)::text from generate_series(1, 59) g);
  perform _r1_rehearsal.assert('D fixture: 60 Ashby ids', cardinality(pool) = 60);
  out := _r1_rehearsal.submit(401, null, _r1_rehearsal.id(22, 401)::text, person, pool, 'rehearsal-ai-interview-job', d_start, t0);
  perform _r1_rehearsal.assert('D a clean person with 60 Ashby records is imported and booked',
    out -> 'person_state' = '{"status": "eligible"}'::jsonb
    and out -> 'import' ->> 'status' = 'imported' and out -> 'person' = '{"status": "eligible"}'::jsonb
    and out ->> 'stopped_at' = 'booked', out::text);
  life := _r1_rehearsal.life('D', 401, (out ->> 'booking_id')::uuid, (out ->> 'round_id')::uuid,
                             (out ->> 'candidate_id')::uuid, d_start, t0);
end;
$$;

-- =============================================================================================
-- E. 0154 r1_meet_public_person_state against the steps that refuse today. For each person-wide
--    case: the gate's answer, and the answer of the step that decides it today. The gate refuses
--    only where that step refuses with the same code; where the answer depends on WHICH candidate
--    books (a re-linkable round), the gate answers eligible and the later step decides.
-- =============================================================================================
create function _r1_rehearsal.person(p_n integer, p_person integer, p_job text default 'screening')
returns uuid language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name, email)
  values (_r1_rehearsal.id(10, p_n), _r1_rehearsal.id(2, 2), 'Rehearsal Person ' || p_n, _r1_rehearsal.email(p_n));
  insert into screening_v2.ashby_application_links (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', _r1_rehearsal.id(22, p_n)::text, _r1_rehearsal.id(26, p_person)::text, _r1_rehearsal.id(10, p_n),
          _r1_rehearsal.id(13, 1));
  return _r1_rehearsal.id(10, p_n);
end;
$$;

-- A sales_r1 round of candidate n (id(11, n)).
create function _r1_rehearsal.round(p_n integer, p_status text, p_channel text, p_expires timestamptz,
                                    p_starts integer default 0, p_counted integer default 0)
returns uuid language plpgsql as $$
begin
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, channel, starts_used, attempts_counted)
  values (_r1_rehearsal.id(11, p_n), _r1_rehearsal.id(10, p_n), _r1_rehearsal.id(2, 1),
          _r1_rehearsal.digest('round-' || p_n), p_expires, _r1_rehearsal.id(1, 1), p_status, p_channel, p_starts, p_counted);
  return _r1_rehearsal.id(11, p_n);
end;
$$;

create function _r1_rehearsal.state(p_person integer, p_now timestamptz) returns jsonb
language sql as $$
  select screening_v2.r1_meet_public_person_state(array[_r1_rehearsal.id(26, p_person)::text], p_now)
$$;

do $$
declare
  t0 constant timestamptz := '2026-12-14 04:00:00+00';
  e_start constant timestamptz := '2026-12-19 05:00:00+00';
  refused_booked constant jsonb := '{"status": "refused", "code": "already_booked"}'::jsonb;
  eligible constant jsonb := '{"status": "eligible"}'::jsonb;
  c uuid;
  out jsonb;
  res jsonb;
begin
  -- E1 HR's grant-retake round: a live Meet round with one counted attempt and one left. The
  -- person HAS done R1 (a counted attempt), but the create re-links that round: the gate must not
  -- refuse it, and the booking goes through as a re-link.
  c := _r1_rehearsal.person(501, 501);
  perform _r1_rehearsal.round(501, 'invited', 'meet', t0 + interval '10 days', 1, 1);
  perform _r1_rehearsal.assert('E1 the gate answers eligible for HR''s re-linkable retake round', _r1_rehearsal.state(501, t0) = eligible,
    _r1_rehearsal.state(501, t0)::text);
  out := _r1_rehearsal.submit(501, c, _r1_rehearsal.id(22, 501)::text, _r1_rehearsal.id(26, 501)::text,
                              array[_r1_rehearsal.id(26, 501)::text], 'rehearsal-screening-job', e_start, t0);
  perform _r1_rehearsal.assert('E1 ... and the retake is booked as a re-link (precheck eligible, create relinked)',
    out ->> 'stopped_at' = 'booked' and out -> 'create' ->> 'result' = 'relinked', out::text);
  -- E2 A live booking on another candidate of the same person (E1's booking): already_booked, as
  -- the person check answers for that other candidate.
  c := _r1_rehearsal.person(5012, 501);
  perform _r1_rehearsal.assert('E2 a live booking on another candidate: the gate answers already_booked',
    _r1_rehearsal.state(501, t0) = refused_booked, _r1_rehearsal.state(501, t0)::text);
  perform _r1_rehearsal.assert('E2 ... as the person check does for the other candidate',
    screening_v2.r1_meet_public_person_check(c, _r1_rehearsal.id(22, 5012)::text, array[_r1_rehearsal.id(26, 501)::text], t0)
    = refused_booked);
  perform _r1_rehearsal.assert('E2 ... and as the precheck does for the booked candidate itself',
    screening_v2.r1_meet_public_precheck(_r1_rehearsal.id(10, 501), _r1_rehearsal.id(22, 501)::text, t0) = refused_booked);

  -- E3 A lapsed own Meet round (invited, expired, never started, nothing counted): not live, not
  -- R1 done. Eligible, and the create expires it and books a new round.
  c := _r1_rehearsal.person(503, 503);
  perform _r1_rehearsal.round(503, 'invited', 'meet', t0 - interval '1 hour');
  perform _r1_rehearsal.assert('E3 a lapsed own Meet round: the gate answers eligible', _r1_rehearsal.state(503, t0) = eligible);
  out := _r1_rehearsal.submit(503, c, _r1_rehearsal.id(22, 503)::text, _r1_rehearsal.id(26, 503)::text,
                              array[_r1_rehearsal.id(26, 503)::text], 'rehearsal-screening-job', e_start + interval '1 hour', t0);
  perform _r1_rehearsal.assert('E3 ... and the person is booked on a new round (the lapsed one expired)',
    out ->> 'stopped_at' = 'booked' and out -> 'create' ->> 'result' = 'created'
    and (select r.status = 'expired' from screening_v2.interview_rounds r where r.id = _r1_rehearsal.id(11, 503)), out::text);

  -- E4 A live round the create would NOT re-link (a browser round): already_booked, as the precheck.
  c := _r1_rehearsal.person(504, 504);
  perform _r1_rehearsal.round(504, 'invited', 'browser', t0 + interval '3 days');
  perform _r1_rehearsal.assert('E4 an own live browser round: the gate answers already_booked',
    _r1_rehearsal.state(504, t0) = refused_booked);
  perform _r1_rehearsal.assert('E4 ... as the precheck does', screening_v2.r1_meet_public_precheck(c, _r1_rehearsal.id(22, 504)::text, t0)
    = refused_booked);

  -- E5 A re-linkable live Meet round on candidate X, booked under ANOTHER candidate Y of the same
  -- person: the gate answers eligible (under X it would be re-linked), and the person check
  -- refuses Y with already_booked. The only direction the two differ: the gate is the lenient one.
  perform _r1_rehearsal.person(505, 505);
  perform _r1_rehearsal.round(505, 'invited', 'meet', t0 + interval '3 days');
  c := _r1_rehearsal.person(5052, 505);
  perform _r1_rehearsal.assert('E5 a re-linkable round on X: the gate answers eligible', _r1_rehearsal.state(505, t0) = eligible);
  perform _r1_rehearsal.assert('E5 ... booking under Y is still refused later: person_check already_booked',
    screening_v2.r1_meet_public_person_check(c, _r1_rehearsal.id(22, 5052)::text, array[_r1_rehearsal.id(26, 505)::text], t0)
    = refused_booked);
  perform _r1_rehearsal.assert('E5 ... and booking under X is a re-link: precheck eligible',
    screening_v2.r1_meet_public_precheck(_r1_rehearsal.id(10, 505), _r1_rehearsal.id(22, 505)::text, t0) = eligible);

  -- E6 A DSAR hold and a decision block on another candidate of the person.
  perform _r1_rehearsal.person(506, 506);
  insert into screening_v2.data_subject_requests (id, candidate_id, request_type, request_status, requested_by)
  values (_r1_rehearsal.id(14, 506), _r1_rehearsal.id(10, 506), 'restrict', 'pending', _r1_rehearsal.id(1, 1));
  c := _r1_rehearsal.person(5062, 506);
  perform _r1_rehearsal.assert('E6 a DSAR hold on the person: the gate and the person check answer dsar_hold',
    _r1_rehearsal.state(506, t0) = '{"status": "refused", "code": "dsar_hold"}'::jsonb
    and screening_v2.r1_meet_public_person_check(c, _r1_rehearsal.id(22, 5062)::text, array[_r1_rehearsal.id(26, 506)::text], t0)
        = '{"status": "refused", "code": "dsar_hold"}'::jsonb);
  perform _r1_rehearsal.person(507, 507);
  update screening_v2.candidates set decision_use_blocked_at = t0 where id = _r1_rehearsal.id(10, 507);
  c := _r1_rehearsal.person(5072, 507);
  perform _r1_rehearsal.assert('E6 a decision block on the person: the gate and the person check answer candidate_ineligible',
    _r1_rehearsal.state(507, t0) = '{"status": "refused", "code": "candidate_ineligible"}'::jsonb
    and screening_v2.r1_meet_public_person_check(c, _r1_rehearsal.id(22, 5072)::text, array[_r1_rehearsal.id(26, 507)::text], t0)
        = '{"status": "refused", "code": "candidate_ineligible"}'::jsonb);

  -- E7 A done R1 and a lapsed own Meet round (nothing to re-link): r1_completed, as the precheck.
  c := _r1_rehearsal.person(508, 508);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, channel, attempts_counted)
  values (_r1_rehearsal.id(11, 5081), c, _r1_rehearsal.id(2, 1), _r1_rehearsal.digest('round-5081'),
          '2026-10-31 00:00:00+00', _r1_rehearsal.id(1, 1), 'completed', 'browser', 2);
  perform _r1_rehearsal.round(508, 'invited', 'meet', t0 - interval '1 hour');
  perform _r1_rehearsal.assert('E7 a done R1 and a lapsed own round: the gate and the precheck answer r1_completed',
    _r1_rehearsal.state(508, t0) = '{"status": "refused", "code": "r1_completed"}'::jsonb
    and screening_v2.r1_meet_public_precheck(c, _r1_rehearsal.id(22, 508)::text, t0)
        = '{"status": "refused", "code": "r1_completed"}'::jsonb, _r1_rehearsal.state(508, t0)::text);

  -- E8 A person nobody holds locally (a new Ashby person): eligible, nothing read beyond the links.
  perform _r1_rehearsal.assert('E8 an Ashby person with no local candidate: eligible', _r1_rehearsal.state(599, t0) = eligible);

  -- E9 Input checks: 1..200 UUID-shaped ids and a finite now, closed fields, nothing echoed.
  res := screening_v2.r1_meet_public_person_state(null, t0);
  perform _r1_rehearsal.assert('E9 no pool: invalid_request ashby_candidate_ids',
    res = '{"status": "invalid_request", "field": "ashby_candidate_ids"}'::jsonb, res::text);
  res := screening_v2.r1_meet_public_person_state(array[]::text[], t0);
  perform _r1_rehearsal.assert('E9 an empty pool: invalid_request', res ->> 'field' = 'ashby_candidate_ids', res::text);
  res := screening_v2.r1_meet_public_person_state(array['not-a-uuid'], t0);
  perform _r1_rehearsal.assert('E9 a malformed id: invalid_request', res ->> 'field' = 'ashby_candidate_ids', res::text);
  res := screening_v2.r1_meet_public_person_state(array(select _r1_rehearsal.id(26, 9000 + g)::text from generate_series(1, 201) g), t0);
  perform _r1_rehearsal.assert('E9 201 ids: invalid_request', res ->> 'field' = 'ashby_candidate_ids', res::text);
  res := screening_v2.r1_meet_public_person_state(array(select _r1_rehearsal.id(26, 9000 + g)::text from generate_series(1, 200) g), t0);
  perform _r1_rehearsal.assert('E9 200 ids: answered', res = eligible, res::text);
  res := screening_v2.r1_meet_public_person_state(array[_r1_rehearsal.id(26, 599)::text], null);
  perform _r1_rehearsal.assert('E9 no now: invalid_request now', res = '{"status": "invalid_request", "field": "now"}'::jsonb, res::text);
  res := screening_v2.r1_meet_public_person_state(array[_r1_rehearsal.id(26, 599)::text], 'infinity');
  perform _r1_rehearsal.assert('E9 an infinite now: invalid_request now', res ->> 'field' = 'now', res::text);

  -- E10 Posture: the gate is a stable security-definer RPC for service_role only; the two helpers
  -- are stable, security invoker and executable by no API role.
  perform _r1_rehearsal.assert('E10 the gate: stable, security definer, pinned search_path, service_role only',
    (select p.provolatile = 's' and p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
            and has_function_privilege('service_role', p.oid, 'execute')
            and not has_function_privilege('anon', p.oid, 'execute')
            and not has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p where p.oid = 'screening_v2.r1_meet_public_person_state(text[], timestamptz)'::regprocedure));
  perform _r1_rehearsal.assert('E10 the helpers: stable, security invoker, no EXECUTE for any API role',
    (select bool_and(p.provolatile = 's' and not p.prosecdef
                     and not has_function_privilege('service_role', p.oid, 'execute')
                     and not has_function_privilege('anon', p.oid, 'execute')
                     and not has_function_privilege('authenticated', p.oid, 'execute'))
       from pg_proc p where p.oid in ('screening_v2.r1_meet_public_round_reusable(uuid, timestamptz)'::regprocedure,
                                      'screening_v2.r1_meet_public_done_r1(uuid)'::regprocedure)));
end;
$$;

-- =============================================================================================
-- F. 0155 interview_round_meet_videos (Meet interview video).
-- =============================================================================================
do $$
declare
  b constant uuid := _r1_rehearsal.id(40, 101);
  v screening_v2.interview_round_meet_videos%rowtype;
  prefix text;
begin
  select * into v from screening_v2.interview_round_meet_videos x where x.booking_id = b;
  perform _r1_rehearsal.assert('F A1''s completed Meet booking has its video row', v.session_id is not null);
  prefix := 'r1/' || v.round_id::text || '/' || v.session_id::text || '/';
  -- The key is pinned inside the attempt's recording prefix, and nowhere else.
  perform _r1_rehearsal.raises('F the key must be <recording prefix>meet-video.mp4',
    format('update screening_v2.interview_round_meet_videos set key = %L where session_id = %L', prefix || 'other.mp4', v.session_id), '23514');
  perform _r1_rehearsal.raises('F ready needs the stored object''s facts',
    format('update screening_v2.interview_round_meet_videos set status = %L where session_id = %L', 'ready', v.session_id), '23514');
  perform _r1_rehearsal.raises('F deleted needs deleted_at',
    format('update screening_v2.interview_round_meet_videos set status = %L where session_id = %L', 'deleted', v.session_id), '23514');
  update screening_v2.interview_round_meet_videos
     set status = 'ready', bucket = 'ik-r1-recordings', key = prefix || 'meet-video.mp4', bytes = 1048576,
         sha256 = repeat('a', 64), etag = 'etag-1', content_type = 'video/mp4', fetched_at = now(), updated_at = now()
   where session_id = v.session_id;
  perform _r1_rehearsal.assert('F a stored video is ready', (select x.status = 'ready' from screening_v2.interview_round_meet_videos x where x.session_id = v.session_id));
  -- The attempt's recording row, erased (erase.ts purges the prefix, then writes the tombstone).
  insert into screening_v2.interview_round_recordings (session_id, round_id, bucket, prefix, requested_mode, status, delete_after)
  values (v.session_id, v.round_id, 'ik-r1-recordings', prefix, 'audio', 'ready', now() + interval '90 days');
  update screening_v2.interview_round_recordings
     set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now()
   where session_id = v.session_id;
  perform _r1_rehearsal.assert('F a recording erase makes the video deleted, its key gone, still owing the Recall delete',
    (select x.status = 'deleted' and x.key is null and x.bucket is null and x.deleted_at is not null and x.recall_media_deleted_at is null
       from screening_v2.interview_round_meet_videos x where x.session_id = v.session_id));
  -- A cascade (a candidate delete, a DSAR) leaves the Recall-side delete in the outbox.
  delete from screening_v2.interview_round_attempts a where a.session_id = v.session_id;
  perform _r1_rehearsal.assert('F a cascade delete removes the row and queues its Recall delete',
    not exists (select 1 from screening_v2.interview_round_meet_videos x where x.session_id = v.session_id)
    and exists (select 1 from screening_v2.r1_meet_video_recall_purge o
                 where o.recall_bot_id = v.recall_bot_id and o.reason = 'row_deleted' and o.done_at is null));
  -- A row whose Recall media is already gone leaves nothing to purge.
  select * into v from screening_v2.interview_round_meet_videos x where x.booking_id = _r1_rehearsal.id(40, 201);
  update screening_v2.interview_round_meet_videos set recall_media_deleted_at = now(), status = 'none', updated_at = now()
   where session_id = v.session_id;
  delete from screening_v2.interview_round_attempts a where a.session_id = v.session_id;
  perform _r1_rehearsal.assert('F a row with its Recall media already deleted queues nothing',
    not exists (select 1 from screening_v2.r1_meet_video_recall_purge o where o.recall_bot_id = v.recall_bot_id));
  -- Privileges and posture.
  perform _r1_rehearsal.assert('F both tables: RLS on, closed to anon and authenticated, service_role may read and write',
    (select bool_and(c.relrowsecurity
                     and not has_table_privilege('anon', c.oid, 'select') and not has_table_privilege('authenticated', c.oid, 'select')
                     and has_table_privilege('service_role', c.oid, 'select') and has_table_privilege('service_role', c.oid, 'update')
                     and not has_table_privilege('service_role', c.oid, 'truncate'))
       from pg_class c
      where c.oid in ('screening_v2.interview_round_meet_videos'::regclass, 'screening_v2.r1_meet_video_recall_purge'::regclass)));
  perform _r1_rehearsal.assert('F the three trigger functions: security definer, pinned, executable by no API role',
    (select count(*) = 3 and bool_and(p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
                     and not has_function_privilege('service_role', p.oid, 'execute')
                     and not has_function_privilege('anon', p.oid, 'execute'))
       from pg_proc p
      where p.pronamespace = 'screening_v2'::regnamespace
        and p.proname in ('open_r1_meet_video_row', 'erase_r1_meet_video_row', 'purge_on_r1_meet_video_delete')));
end;
$$;

-- F1 (live-call safety): the bind trigger can never fail r1_meet_bind_session. B2's booking is put
-- back in the call with its video row gone; the insert is forced to fail (a CHECK, then a lock
-- error); the bind still answers ok and the booking moves on; the sweep's SQL then opens the row.
do $$
declare
  b constant uuid := _r1_rehearsal.id(40, 202);
  s uuid;
  lt_before text;
  res jsonb;
  opened integer;
  reset_booking constant text := 'update screening_v2.r1_meet_bookings set status = ''in_call'', reason = ''eligible'', session_id = null, updated_at = now() where id = %L';
begin
  select x.session_id into s from screening_v2.interview_round_meet_videos x where x.booking_id = b;
  perform _r1_rehearsal.assert('F1 B2 has its video row to start from', s is not null);
  delete from screening_v2.interview_round_meet_videos x where x.session_id = s;
  execute format(reset_booking, b);
  set local lock_timeout = '7s';
  lt_before := current_setting('lock_timeout');
  -- (1) a constraint the insert cannot meet.
  alter table screening_v2.interview_round_meet_videos add constraint zz_f1_force_fail check (false) not valid;
  res := screening_v2.r1_meet_bind_session(b, s, now());
  perform _r1_rehearsal.assert('F1 a failing video insert (CHECK): the bind still answers ok', res ->> 'status' = 'ok', res::text);
  perform _r1_rehearsal.assert('F1 the session is bound and no video row exists',
    (select x.session_id = s from screening_v2.r1_meet_bookings x where x.id = b)
    and not exists (select 1 from screening_v2.interview_round_meet_videos x where x.session_id = s));
  perform _r1_rehearsal.assert('F1 the trigger''s lock_timeout does not leak out of a failed insert', current_setting('lock_timeout') = lt_before,
    current_setting('lock_timeout'));
  alter table screening_v2.interview_round_meet_videos drop constraint zz_f1_force_fail;
  -- (2) a lock error (55P03, what a lock wait past the trigger's 2 s bound raises).
  execute format(reset_booking, b);
  create function pg_temp.zz_f1_lock() returns trigger language plpgsql as
    'begin raise exception using errcode = ''55P03'', message = ''simulated lock wait''; end';
  create trigger zz_f1_lock before insert on screening_v2.interview_round_meet_videos
    for each row execute function pg_temp.zz_f1_lock();
  res := screening_v2.r1_meet_bind_session(b, s, now());
  perform _r1_rehearsal.assert('F1 a lock error on the video insert: the bind still answers ok', res ->> 'status' = 'ok', res::text);
  -- The booking moves on: the call ends and the booking completes.
  res := screening_v2.r1_meet_transition_booking(b, 'in_call', 'completed', 'attempt_settled', now());
  perform _r1_rehearsal.assert('F1 the booking still moves on to completed', res ->> 'status' = 'ok', res::text);
  drop trigger zz_f1_lock on screening_v2.interview_round_meet_videos;
  perform _r1_rehearsal.assert('F1 still no video row before the sweep',
    not exists (select 1 from screening_v2.interview_round_meet_videos x where x.session_id = s));
  -- The sweep's SQL, as the API's role: opens the missing row, once.
  set local role service_role;
  opened := screening_v2.open_missing_r1_meet_video_rows(50, now());
  reset role;
  perform _r1_rehearsal.assert('F1 the sweep opens the missing row, awaiting, on this booking and bot',
    opened >= 1 and (select v.status = 'awaiting' and v.booking_id = b and v.recall_bot_id = _r1_rehearsal.id(30, 202)
                      from screening_v2.interview_round_meet_videos v where v.session_id = s), opened::text);
  set local role service_role;
  opened := screening_v2.open_missing_r1_meet_video_rows(50, now());
  reset role;
  perform _r1_rehearsal.assert('F1 the sweep is idempotent: a second call opens nothing', opened = 0, opened::text);
  -- Bounded in time: a booking last changed more than 72 h ago is never opened.
  delete from screening_v2.interview_round_meet_videos x where x.session_id = s;
  update screening_v2.r1_meet_bookings set updated_at = now() - interval '73 hours' where id = b;
  perform _r1_rehearsal.assert('F1 a booking older than 72 h is not opened',
    screening_v2.open_missing_r1_meet_video_rows(50, now()) = 0
    and not exists (select 1 from screening_v2.interview_round_meet_videos x where x.session_id = s));
  -- (3) the working path still opens the row from the bind, and restores lock_timeout.
  execute format(reset_booking, b);
  res := screening_v2.r1_meet_bind_session(b, s, now());
  perform _r1_rehearsal.assert('F1 the normal bind opens the row and restores lock_timeout',
    res ->> 'status' = 'ok' and current_setting('lock_timeout') = lt_before
    and exists (select 1 from screening_v2.interview_round_meet_videos x where x.session_id = s and x.status = 'awaiting'),
    res::text || ' lock_timeout=' || current_setting('lock_timeout'));
  perform _r1_rehearsal.assert('F1 the repair function: invoker rights, pinned, executable by service_role only',
    (select not p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
            and has_function_privilege('service_role', p.oid, 'execute')
            and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p where p.oid = 'screening_v2.open_missing_r1_meet_video_rows(integer, timestamptz)'::regprocedure));
  -- The erase trigger is NOT wrapped: an erase that cannot mark the video fails (and is retried).
  alter table screening_v2.interview_round_meet_videos add constraint zz_f1_no_erase check (status <> 'deleted') not valid;
  insert into screening_v2.interview_round_recordings (session_id, round_id, bucket, prefix, requested_mode, status, delete_after)
  select s, x.round_id, 'ik-r1-recordings', 'r1/' || x.round_id || '/' || s || '/', 'audio', 'ready', now() + interval '90 days'
    from screening_v2.interview_round_meet_videos x where x.session_id = s;
  perform _r1_rehearsal.raises('F1 an erase whose video row cannot be marked fails the tombstone write',
    format('update screening_v2.interview_round_recordings set status = %L, deleted_at = now(), delete_reason = %L, updated_at = now() where session_id = %L',
           'deleted', 'consent_withdrawn', s), '23514');
  alter table screening_v2.interview_round_meet_videos drop constraint zz_f1_no_erase;
end;
$$;

-- =============================================================================================
-- G. 0158 r1_meet_tile_reports (the Meet bridge page's tile health report), through the one write
--    the API calls (record_r1_meet_tile_report, as service_role, with the arguments the route sends).
-- =============================================================================================
do $$
declare
  b constant uuid := _r1_rehearsal.id(40, 101);
  nobody constant uuid := _r1_rehearsal.id(40, 999);
  ok boolean;
  r screening_v2.r1_meet_tile_reports%rowtype;
begin
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report(b, '2031-01-01T10:00:00Z', 'glow', null, 0, 8, 77, 16, 7, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 15);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G the first report is recorded on the booking, as sent',
    ok and r.reports = 1 and r.tile = 'glow' and r.fallback is null and r.quality_last = 0 and r.quality_max = 0
    and r.frame_ms_last = 8 and r.frame_ms_max = 8 and r.levels = 'meter' and r.stage_last = 'live'
    and r.first_at = '2031-01-01T10:00:00Z' and r.last_at = r.first_at and r.cores = 4, row_to_json(r)::text);
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report(b, '2031-01-01T10:02:00Z', 'glow', 'frame_stall', 3, 30, 160, 16, 20, 2,
    'reported', 'meter', 1280, 720, 100, 4, 'live', 135);
  ok := ok and screening_v2.record_r1_meet_tile_report(b, '2031-01-01T10:03:00Z', 'classic', 'render_error', null, 12, 90,
    null, null, null, null, null, 1280, 720, 100, 4, 'ended', 200);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G later reports: last values replaced, maxima kept, the FIRST fallback kept',
    ok and r.reports = 3 and r.tile = 'classic' and r.fallback = 'frame_stall' and r.quality_last is null
    and r.quality_max = 3 and r.frame_ms_last = 12 and r.frame_ms_max = 30 and r.interval_ms_max = 160
    and r.levels is null and r.stage_last = 'ended' and r.uptime_s_last = 200
    and r.first_at = '2031-01-01T10:00:00Z' and r.last_at = '2031-01-01T10:03:00Z', row_to_json(r)::text);
  perform _r1_rehearsal.raises('G an unknown word is refused by its CHECK',
    format('select screening_v2.record_r1_meet_tile_report(%L, now(), %L, null, 0, 1, 1, 1, 1, 1, null, null, 1, 1, 100, 4, %L, 1)',
           b, 'fancy', 'live'), '23514');
  perform _r1_rehearsal.raises('G an out-of-range number is refused by its CHECK',
    format('select screening_v2.record_r1_meet_tile_report(%L, now(), %L, null, 5, 1, 1, 1, 1, 1, null, null, 1, 1, 100, 4, %L, 1)',
           b, 'glow', 'live'), '23514');
  -- The cap: a booking at 40 reports is left as it is.
  update screening_v2.r1_meet_tile_reports set reports = 40 where booking_id = b;
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report(b, '2031-01-01T10:09:00Z', 'glow', null, 4, 99, 99, 16, 9, 9,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 600);
  reset role;
  perform _r1_rehearsal.assert('G past 40 reports nothing changes and the write answers false',
    ok is false and (select x.reports = 40 and x.quality_max = 3 and x.last_at = '2031-01-01T10:03:00Z'
                       from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report(nobody, now(), 'glow', null, 0, 1, 1, 1, 1, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 1);
  reset role;
  perform _r1_rehearsal.assert('G an unknown booking records nothing and answers false',
    ok is false and not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = nobody));
  perform _r1_rehearsal.assert('G the row cascades with its booking (every booking erase covers it)',
    (select c.confdeltype = 'c' and c.confrelid = 'screening_v2.r1_meet_bookings'::regclass
       from pg_constraint c
      where c.conrelid = 'screening_v2.r1_meet_tile_reports'::regclass and c.contype = 'f'));
  perform _r1_rehearsal.assert('G the table: RLS on with no policy, closed to anon and authenticated, service_role may read and write',
    (select c.relrowsecurity
            and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
            and not has_table_privilege('anon', c.oid, 'select') and not has_table_privilege('authenticated', c.oid, 'select')
            and has_table_privilege('service_role', c.oid, 'select') and has_table_privilege('service_role', c.oid, 'update')
            and not has_table_privilege('service_role', c.oid, 'truncate')
       from pg_class c where c.oid = 'screening_v2.r1_meet_tile_reports'::regclass));
  perform _r1_rehearsal.assert('G the write: invoker rights, pinned, executable by service_role only',
    (select not p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
            and has_function_privilege('service_role', p.oid, 'execute')
            and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p
      where p.oid = 'screening_v2.record_r1_meet_tile_report(uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text, integer, integer, integer, integer, text, integer)'::regprocedure));
end;
$$;

-- =============================================================================================
-- G2. 0160 the governor section of the Meet tile health report, through the write the API calls
--     from 0160 on (record_r1_meet_tile_report_v2, as service_role, with the arguments the route
--     sends), and 0158's write still working for an API from before 0160. On B2's booking.
-- =============================================================================================
do $$
declare
  b constant uuid := _r1_rehearsal.id(40, 202);
  other constant uuid := _r1_rehearsal.id(40, 201);
  nobody constant uuid := _r1_rehearsal.id(40, 999);
  ok boolean;
  r screening_v2.r1_meet_tile_reports%rowtype;
  v2 constant text := 'select screening_v2.record_r1_meet_tile_report_v2(%L, now(), %L, null, 2, 1, 1, 1, 1, 1, null, null, '
                      '1, 1, 100, 4, %L, 1, %s)';
begin
  perform _r1_rehearsal.assert('G2 B2''s booking has no tile report yet',
    not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  -- An API from before 0160 calls 0158's write: it records, with no section.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report(b, '2031-01-02T10:00:00Z', 'glow', null, 0, 8, 77, 16, 7, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 15);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G2 0158''s write still records (an API from before 0160), with no governor section',
    ok and r.reports = 1 and r.quality_last = 0 and r.gov_drops is null and r.gov_climbs is null
    and r.gov_l0_s is null and r.gov_l0_ms is null, row_to_json(r)::text);
  -- The API from 0160 on: a new page's report, with the section.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(b, '2031-01-02T10:01:00Z', 'glow', null, 2, 11, 80, 16, 9, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 75,
    3, 1, 'cost', 2, 64, 23, 64, 40, 300, 0, 0, 27, 26, 11, null);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G2 the v2 write records the section with the 0158 values',
    ok and r.reports = 2 and r.quality_last = 2 and r.quality_max = 2 and r.frame_ms_max = 11
    and r.gov_drops = 3 and r.gov_climbs = 1 and r.gov_last_drop = 'cost' and r.gov_ceiling = 2
    and r.gov_first_drop_s = 64 and r.gov_first_drop_live_s = 23 and r.gov_l0_s = 64 and r.gov_l1_s = 40
    and r.gov_l2_s = 300 and r.gov_l3_s = 0 and r.gov_l4_s = 0 and r.gov_l0_ms = 27 and r.gov_l1_ms = 26
    and r.gov_l2_ms = 11 and r.gov_l3_ms is null, row_to_json(r)::text);
  -- An old cached page's report through v2 (no section): the stored section stays.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(b, '2031-01-02T10:02:00Z', 'glow', null, 1, 9, 70, 16, 8, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'ended', 135,
    null, null, null, null, null, null, null, null, null, null, null, null, null, null, null);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G2 a report without the section keeps the stored section',
    ok and r.reports = 3 and r.stage_last = 'ended' and r.quality_last = 1 and r.quality_max = 2
    and r.gov_drops = 3 and r.gov_last_drop = 'cost' and r.gov_ceiling = 2 and r.gov_l2_s = 300, row_to_json(r)::text);
  -- A later page load's section replaces the stored one whole (no drop: no reason, no time, no ceiling).
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(b, '2031-01-02T10:03:00Z', 'glow', null, 0, 8, 67, 16, 7, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 30,
    0, 0, null, null, null, null, 30, 0, 0, 0, 0, 13, null, null, null);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G2 a later section replaces the stored one whole',
    ok and r.reports = 4 and r.gov_drops = 0 and r.gov_climbs = 0 and r.gov_last_drop is null and r.gov_ceiling is null
    and r.gov_first_drop_s is null and r.gov_first_drop_live_s is null and r.gov_l0_s = 30 and r.gov_l2_s = 0
    and r.gov_l0_ms = 13 and r.gov_l1_ms is null and r.gov_l2_ms is null, row_to_json(r)::text);
  -- The CHECKs: every value closed or bounded, and the section whole and consistent.
  perform _r1_rehearsal.raises('G2 an unknown drop reason is refused by its CHECK',
    format(v2, b, 'glow', 'live', '1, 0, ''heat'', null, 5, 1, 5, 0, 0, 0, 0, 30, null, null, null'), '23514');
  perform _r1_rehearsal.raises('G2 a ceiling above 4 is refused by its CHECK',
    format(v2, b, 'glow', 'live', '1, 0, ''cost'', 5, 5, 1, 5, 0, 0, 0, 0, 30, null, null, null'), '23514');
  perform _r1_rehearsal.raises('G2 a drop with no reason is refused by the section CHECK',
    format(v2, b, 'glow', 'live', '1, 0, null, null, 5, 1, 5, 0, 0, 0, 0, 30, null, null, null'), '23514');
  perform _r1_rehearsal.raises('G2 no drop with a first-drop time is refused by the section CHECK',
    format(v2, b, 'glow', 'live', '0, 0, null, null, 5, null, 5, 0, 0, 0, 0, 30, null, null, null'), '23514');
  perform _r1_rehearsal.raises('G2 a half section is refused by the section CHECK',
    format(v2, b, 'glow', 'live', '0, 0, null, null, null, null, null, 0, 0, 0, 0, null, null, null, null'), '23514');
  -- (A first report, on B1's booking: no stored section to fall back on.)
  perform _r1_rehearsal.raises('G2 a section without its drop count is refused by the section CHECK',
    format(v2, other, 'glow', 'live', 'null, 0, null, null, null, null, 5, 0, 0, 0, 0, null, null, null, null'), '23514');
  perform _r1_rehearsal.assert('G2 a refused first report leaves no row',
    not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = other));
  perform _r1_rehearsal.raises('G2 a cost above 10 s is refused by its CHECK',
    format(v2, b, 'glow', 'live', '0, 0, null, null, null, null, 5, 0, 0, 0, 0, 10001, null, null, null'), '23514');
  -- The cap: a booking at 40 reports is left as it is, section included.
  update screening_v2.r1_meet_tile_reports set reports = 40 where booking_id = b;
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(b, '2031-01-02T10:09:00Z', 'glow', null, 4, 99, 99, 16, 9, 9,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 600,
    5, 0, 'interval', 4, 70, 30, 70, 2, 2, 2, 500, 30, 28, 27, 26);
  reset role;
  perform _r1_rehearsal.assert('G2 past 40 reports nothing changes, section included, and the write answers false',
    ok is false and (select x.reports = 40 and x.quality_max = 2 and x.gov_drops = 0 and x.gov_ceiling is null
                       and x.last_at = '2031-01-02T10:03:00Z'
                       from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(nobody, now(), 'glow', null, 0, 1, 1, 1, 1, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 1,
    0, 0, null, null, null, null, 1, 0, 0, 0, 0, 1, null, null, null);
  reset role;
  perform _r1_rehearsal.assert('G2 an unknown booking records nothing and answers false',
    ok is false and not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = nobody));
  perform _r1_rehearsal.assert('G2 the v2 write: invoker rights, pinned, executable by service_role only; 0158''s write still is',
    (select not p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
            and has_function_privilege('service_role', p.oid, 'execute')
            and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p
      where p.oid = 'screening_v2.record_r1_meet_tile_report_v2(uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text, integer, integer, integer, integer, text, integer, integer, integer, text, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer)'::regprocedure)
    and has_function_privilege('service_role',
      'screening_v2.record_r1_meet_tile_report(uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text, integer, integer, integer, integer, text, integer)'::regprocedure,
      'execute'));
end;
$$;

-- =============================================================================================
-- G3. 0161 the audio section of the Meet tile health report, through the write the API calls from
--     0161 on (record_r1_meet_tile_report_v3, as service_role, with the report as the JSON object
--     the route parsed), and 0160's write still working for an API from before 0161. On B1's
--     booking (G2 left it with no tile report).
-- =============================================================================================
do $$
declare
  b constant uuid := _r1_rehearsal.id(40, 201);
  nobody constant uuid := _r1_rehearsal.id(40, 999);
  ok boolean;
  r screening_v2.r1_meet_tile_reports%rowtype;
  -- The 0158 keys, as the page sends them.
  base constant jsonb := jsonb_build_object(
    'tile', 'glow', 'fallback', null, 'quality', 0, 'frame_ms', 8, 'interval_ms', 77, 'raf_ms', 16,
    'fx_ms', 7, 'orb_ms', 1, 'levels', 'meter', 'meeting_levels', 'meter', 'viewport_w', 1280,
    'viewport_h', 720, 'dpr_x100', 100, 'cores', 4, 'stage', 'live', 'uptime_s', 15, 'seq', 1);
  gov constant jsonb := '{"drops": 3, "climbs": 1, "last_drop": "cost", "ceiling": 2, "first_drop_s": 64,
    "first_drop_live_s": 23, "l0_s": 64, "l1_s": 40, "l2_s": 300, "l3_s": 0, "l4_s": 0, "l0_ms": 27,
    "l1_ms": 26, "l2_ms": 11, "l3_ms": null}'::jsonb;
  audio constant jsonb := '{"samples": 38, "packets_received": 3700, "packets_lost": 37, "loss_x100": 99,
    "jitter_ms": 4, "jitter_ms_max": 19, "conceal_x100": 87, "conceal_events": 9, "worst_x100": 412,
    "worst_at_live_s": 2, "jb_ms": 61, "playout_synth_x100": null, "playout_synth_events": null,
    "long_tasks": 3, "long_task_ms": 240}'::jsonb;
  v3 constant text := 'select screening_v2.record_r1_meet_tile_report_v3(%L, now(), %L::jsonb)';
  reports_before integer;
begin
  perform _r1_rehearsal.assert('G3 B1''s booking has no tile report yet',
    not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  -- An API from before 0161 calls 0160's write: it records, with no audio section.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v2(b, '2031-01-03T10:00:00Z', 'glow', null, 0, 8, 77, 16, 7, 1,
    'meter', 'meter', 1280, 720, 100, 4, 'live', 15,
    null, null, null, null, null, null, null, null, null, null, null, null, null, null, null);
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G3 0160''s write still records (an API from before 0161), with no audio section',
    ok and r.reports = 1 and r.quality_last = 0 and r.gov_drops is null and r.audio_samples is null
    and r.audio_loss_x100 is null and r.audio_long_tasks is null, row_to_json(r)::text);
  -- The API from 0161 on: a new page's report as one JSON object, with both sections.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v3(b, '2031-01-03T10:01:00Z',
    base || jsonb_build_object('quality', 2, 'frame_ms', 11, 'uptime_s', 75, 'seq', 2, 'governor', gov, 'audio', audio));
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G3 the v3 write records the 0158 values, the governor and the audio section',
    ok and r.reports = 2 and r.last_at = '2031-01-03T10:01:00Z' and r.tile = 'glow' and r.fallback is null
    and r.quality_last = 2 and r.quality_max = 2 and r.frame_ms_max = 11 and r.levels = 'meter'
    and r.viewport_w = 1280 and r.dpr_x100 = 100 and r.stage_last = 'live' and r.uptime_s_last = 75
    and r.gov_drops = 3 and r.gov_last_drop = 'cost' and r.gov_ceiling = 2 and r.gov_l2_s = 300 and r.gov_l3_ms is null
    and r.audio_samples = 38 and r.audio_packets_received = 3700 and r.audio_packets_lost = 37
    and r.audio_loss_x100 = 99 and r.audio_jitter_ms = 4 and r.audio_jitter_ms_max = 19
    and r.audio_conceal_x100 = 87 and r.audio_conceal_events = 9 and r.audio_worst_x100 = 412
    and r.audio_worst_at_live_s = 2 and r.audio_jb_ms = 61 and r.audio_playout_synth_x100 is null
    and r.audio_playout_synth_events is null and r.audio_long_tasks = 3 and r.audio_long_task_ms = 240,
    row_to_json(r)::text);
  -- A report without the sections (an old cached page, or one refused 400 and re-sent): both stay.
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v3(b, '2031-01-03T10:02:00Z',
    base || jsonb_build_object('quality', 1, 'stage', 'ended', 'uptime_s', 135, 'seq', 3));
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G3 a report without the sections keeps the stored ones',
    ok and r.reports = 3 and r.stage_last = 'ended' and r.quality_last = 1 and r.quality_max = 2
    and r.gov_drops = 3 and r.audio_samples = 38 and r.audio_worst_x100 = 412 and r.audio_long_task_ms = 240,
    row_to_json(r)::text);
  -- A later page load's audio section replaces the stored one whole (no window yet, no long tasks).
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v3(b, '2031-01-03T10:03:00Z',
    base || jsonb_build_object('seq', 1, 'audio', audio || '{"samples": 0, "packets_received": 0, "packets_lost": 0,
      "loss_x100": 0, "conceal_x100": 0, "worst_x100": null, "worst_at_live_s": null, "jb_ms": null,
      "playout_synth_x100": 120, "playout_synth_events": 4, "long_tasks": null, "long_task_ms": null}'::jsonb));
  reset role;
  select * into r from screening_v2.r1_meet_tile_reports x where x.booking_id = b;
  perform _r1_rehearsal.assert('G3 a later audio section replaces the stored one whole',
    ok and r.reports = 4 and r.audio_samples = 0 and r.audio_packets_received = 0 and r.audio_worst_x100 is null
    and r.audio_worst_at_live_s is null and r.audio_jb_ms is null and r.audio_playout_synth_x100 = 120
    and r.audio_playout_synth_events = 4 and r.audio_long_tasks is null and r.audio_long_task_ms is null
    and r.audio_conceal_events = 9 and r.gov_drops = 3, row_to_json(r)::text);
  reports_before := r.reports;
  -- The CHECKs: every value bounded, and the section whole and consistent.
  perform _r1_rehearsal.raises('G3 a loss above 100 % is refused by its CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"loss_x100": 10001}'::jsonb)), '23514');
  perform _r1_rehearsal.raises('G3 a negative packet count is refused by its CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"packets_lost": -1}'::jsonb)), '23514');
  perform _r1_rehearsal.raises('G3 long tasks over a day are refused by their CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"long_task_ms": 86400001}'::jsonb)), '23514');
  perform _r1_rehearsal.raises('G3 a worst window with no time is refused by the section CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"worst_at_live_s": null}'::jsonb)), '23514');
  perform _r1_rehearsal.raises('G3 long tasks with no total are refused by the section CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"long_task_ms": null}'::jsonb)), '23514');
  perform _r1_rehearsal.raises('G3 a half section (no sample count) is refused by the section CHECK',
    format(v3, b, base || jsonb_build_object('audio', audio - 'samples')), '23514');
  -- The types: the report and each section must be JSON objects, each number an integer.
  perform _r1_rehearsal.raises('G3 a report that is not a JSON object is refused',
    format(v3, b, '[1, 2]'::jsonb), '22023');
  perform _r1_rehearsal.raises('G3 an audio section that is not a JSON object is refused',
    format(v3, b, base || '{"audio": "fine"}'::jsonb), '22023');
  perform _r1_rehearsal.raises('G3 a word where a number belongs is refused',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"jb_ms": "sixty"}'::jsonb)), '22P02');
  perform _r1_rehearsal.raises('G3 a fraction where an integer belongs is refused',
    format(v3, b, base || jsonb_build_object('audio', audio || '{"jitter_ms": 4.5}'::jsonb)), '22P02');
  perform _r1_rehearsal.assert('G3 a refused report changes nothing (not even the report count)',
    (select x.reports = reports_before and x.audio_samples = 0 and x.audio_playout_synth_x100 = 120
       from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  -- The cap: a booking at 40 reports is left as it is, audio section included.
  update screening_v2.r1_meet_tile_reports set reports = 40 where booking_id = b;
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v3(b, '2031-01-03T10:09:00Z',
    base || jsonb_build_object('quality', 4, 'audio', audio));
  reset role;
  perform _r1_rehearsal.assert('G3 past 40 reports nothing changes, audio section included, and the write answers false',
    ok is false and (select x.reports = 40 and x.quality_max = 2 and x.audio_samples = 0 and x.audio_long_tasks is null
                       and x.last_at = '2031-01-03T10:03:00Z'
                       from screening_v2.r1_meet_tile_reports x where x.booking_id = b));
  set local role service_role;
  ok := screening_v2.record_r1_meet_tile_report_v3(nobody, now(), base || jsonb_build_object('audio', audio));
  reset role;
  perform _r1_rehearsal.assert('G3 an unknown booking records nothing and answers false',
    ok is false and not exists (select 1 from screening_v2.r1_meet_tile_reports x where x.booking_id = nobody));
  perform _r1_rehearsal.assert('G3 the v3 write: invoker rights, pinned, executable by service_role only; 0160''s and 0158''s writes still are',
    (select not p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
            and has_function_privilege('service_role', p.oid, 'execute')
            and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
       from pg_proc p
      where p.oid = 'screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb)'::regprocedure)
    and has_function_privilege('service_role',
      'screening_v2.record_r1_meet_tile_report_v2(uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text, integer, integer, integer, integer, text, integer, integer, integer, text, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer, integer)'::regprocedure,
      'execute')
    and has_function_privilege('service_role',
      'screening_v2.record_r1_meet_tile_report(uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text, integer, integer, integer, integer, text, integer)'::regprocedure,
      'execute'));
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _r1_rehearsal.passed;
  raise notice 'R1 REHEARSAL: % assertions passed', n;
end;
$$;

rollback;
