-- 0174 (M044 A4): the integrity watcher job registry and the Meet video row's content, run for real.
--
-- Executed by scripts/test-r1-meet.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   J1 catalog posture: RLS on with no policy; anon / authenticated / PUBLIC have nothing;
--      service_role exactly SELECT, INSERT, UPDATE; the trigger functions are security definer with
--      a pinned search_path and no EXECUTE for anyone.
--   J2 interview_round_meet_videos: `composing` accepted (and only the seven statuses), content and
--      classified_by closed, the 0155 ready rule unchanged, the erase trigger takes a composing row.
--   J3 r1_integrity_jobs: registered running only; one running job per (attempt, kind); try numbers
--      unique; the narrow update rule (status forward once, finish and error once, polls only rise,
--      machine and results once, the booking link only to null); kind-specific fields.
--   J4 the erase: an erased or erase-requested attempt refuses a job; the tombstone deletes the
--      session's jobs (and only that session's).
--   J5 cascades: the attempt going removes its jobs; the booking going nulls the link.
--   J6 reconciliation writes the post-call lane makes on 0173's flags: the link once, the status
--      forward (none -> pending -> confirmed | not_confirmed | not_covered), a post_call flag.
--   J6b contracts 1.5: R24 health counters, R20 the job's audio offset and source (set once), R21
--      (in J6) a post-call flag without a participant.
--   J7 behavioural privilege proof as anon, authenticated and service_role.
--
-- Fixture ids live in 7e000000-0000-4000-8000-<kind:4><n:8>; candidate names are "jobs assert <n>";
-- no real data.

begin;

create schema _r1_job_tests;
create table _r1_job_tests.passed (label text primary key);

create function _r1_job_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'R1 JOBS FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _r1_job_tests.passed (label) values (p_label) on conflict do nothing;
  raise notice 'R1 JOBS PASS: %', p_label;
end;
$$;

-- A statement that MUST raise p_sqlstate (and, when given, a message containing p_message).
create function _r1_job_tests.raises(p_label text, p_sql text, p_sqlstate text, p_message text default null)
returns void language plpgsql as $$
declare
  v_state text;
  v_message text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    perform _r1_job_tests.assert(p_label || ' (rejected with ' || p_sqlstate || ')',
      v_state = p_sqlstate and (p_message is null or strpos(v_message, p_message) > 0),
      'got ' || v_state || ': ' || v_message);
    return;
  end;
  raise exception 'R1 JOBS FAIL: % (statement was accepted)', p_label;
end;
$$;

-- A statement run AS p_role that MUST raise p_sqlstate (the role switch and any write are undone).
create function _r1_job_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
  v_before text := current_user;
  v_switched boolean := false;
  v_accepted boolean := false;
begin
  begin
    perform set_config('role', p_role, true);
    v_switched := current_user = p_role;
    execute p_sql;
    v_accepted := true;
    raise exception 'r1 integrity raises_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
  end;
  if not v_switched then
    raise exception 'R1 JOBS FAIL: % (could not switch to role %: %)', p_label, p_role, v_state;
  end if;
  if v_accepted then
    raise exception 'R1 JOBS FAIL: % as % (statement was accepted)', p_label, p_role;
  end if;
  perform _r1_job_tests.assert(p_label || ' as ' || p_role || ' (rejected with ' || p_sqlstate || ')',
    v_state = p_sqlstate and current_user = v_before,
    'got ' || coalesce(v_state, 'null') || ' as ' || current_user);
end;
$$;

-- A statement run AS p_role that MUST succeed (the role switch and any write are undone).
create function _r1_job_tests.works_as(p_role text, p_label text, p_sql text)
returns void language plpgsql as $$
declare
  v_state text;
  v_before text := current_user;
  v_done boolean := false;
begin
  begin
    perform set_config('role', p_role, true);
    if current_user <> p_role then
      raise exception 'could not switch';
    end if;
    execute p_sql;
    v_done := true;
    raise exception 'r1 integrity works_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = message_text;
  end;
  perform _r1_job_tests.assert(p_label || ' as ' || p_role, v_done and current_user = v_before,
    coalesce(v_state, 'null'));
end;
$$;

create function _r1_job_tests.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7e000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- Ids: 1 auth user, 2 role, 10 candidates, 11 rounds, 12 sessions, 20 bookings, 30 bots,
-- 40 detections, 50 flags.
do $$
begin
  insert into auth.users (id, email) values (_r1_job_tests.id(1, 1), 'r1-jobs-assert-1@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title) values (_r1_job_tests.id(2, 1), 'R1 jobs assertion role');
end;
$$;

-- One attempt: candidate, round, session (in progress) and the attempt row. Returns the session.
create function _r1_job_tests.attempt(p_n integer) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name)
  values (_r1_job_tests.id(10, p_n), _r1_job_tests.id(2, 1), 'jobs assert ' || p_n::text);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status)
  values (_r1_job_tests.id(11, p_n), _r1_job_tests.id(10, p_n), _r1_job_tests.id(2, 1),
          encode(sha256(convert_to('r1-job-link-' || p_n::text, 'UTF8')), 'hex'),
          '2099-01-01 00:00:00+00', _r1_job_tests.id(1, 1), 'in_progress');
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id, owner_id)
  values (_r1_job_tests.id(12, p_n), _r1_job_tests.id(10, p_n), _r1_job_tests.id(2, 1), 'browser', 'livekit',
          'screening-' || _r1_job_tests.id(12, p_n)::text, 'created', _r1_job_tests.id(11, p_n), _r1_job_tests.id(1, 1));
  insert into screening_v2.interview_round_attempts (session_id, round_id, attempt_number, persona_id, nonce_digest)
  values (_r1_job_tests.id(12, p_n), _r1_job_tests.id(11, p_n), 1, 'p1_career_switcher',
          encode(sha256(convert_to('r1-job-nonce-' || p_n::text, 'UTF8')), 'hex'));
  return _r1_job_tests.id(12, p_n);
end;
$$;

-- A booking row (an unmatched Ashby booking: the integrity tables only need it to exist).
create function _r1_job_tests.booking(p_n integer) returns uuid
language plpgsql as $$
declare
  v_id uuid := _r1_job_tests.id(20, p_n);
begin
  insert into screening_v2.r1_meet_bookings
  select * from jsonb_populate_record(null::screening_v2.r1_meet_bookings, jsonb_build_object(
    'id', v_id,
    'ashby_interview_event_id', _r1_job_tests.id(21, p_n),
    'ashby_schedule_id', _r1_job_tests.id(22, p_n)::text,
    'ashby_application_id', _r1_job_tests.id(23, p_n)::text,
    'ashby_interview_stage_id', _r1_job_tests.id(24, p_n)::text,
    'ashby_interview_id', _r1_job_tests.id(25, p_n)::text,
    'ashby_scheduled_by_user_id', _r1_job_tests.id(26, 1)::text,
    'ashby_updated_at', '2026-11-30T09:00:00+00:00',
    'candidate_id', null, 'round_id', null,
    'objective_profile', 'r1_dex_sales',
    'status', 'unmatched_application', 'reason', 'application_unknown',
    'version', 0, 'key_attempt', 0,
    'meet_url', 'https://meet.google.com/abc-defg-hij',
    'start_at', '2026-12-14T10:30:00+00:00', 'end_at', '2026-12-14T11:15:00+00:00',
    'recall_bot_id', null, 'ticket_digest', null, 'ticket_not_before', null, 'ticket_expires_at', null,
    'ticket_claimed_at', null, 'ticket_arms', 0, 'session_id', null,
    'source', 'ashby', 'move_count', 0, 'staff_trial', false,
    'created_at', '2026-12-01T04:00:00+00:00', 'updated_at', '2026-12-01T04:00:00+00:00'));
  return v_id;
end;
$$;

-- The attempt's recording row (the shape the API inserts at prepare).
create function _r1_job_tests.recording(p_session uuid) returns void
language plpgsql as $$
declare
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
begin
  insert into screening_v2.interview_round_recordings
    (session_id, round_id, bucket, prefix, requested_mode, status, delete_after)
  values (p_session, v_round, 'ik-r1-recordings', 'r1/' || v_round::text || '/' || p_session::text || '/',
          'audio', 'ready', now() + interval '90 days');
end;
$$;

-- A flag row with sensible defaults; p_cols override any column.
create function _r1_job_tests.flag(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
language plpgsql as $$
declare
  v_id uuid;
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
  v_row jsonb := jsonb_build_object(
    'session_id', p_session, 'round_id', v_round, 'booking_id', null,
    'origin', 'live', 'detection_id', gen_random_uuid(), 'epoch', null,
    'rule_id', 'face_absent', 'rule_version', 'r1-integrity-v1', 'engine', 'pb',
    'participant_role', 'candidate', 'participant_id', 101, 'mode', 'on',
    'started_at', '2026-12-14T10:40:00+00:00', 'ended_at', null,
    'measured', '{"absent_ratio": 0.95}'::jsonb, 'thresholds', '{"absent_s": 5}'::jsonb) || p_cols;
begin
  insert into screening_v2.r1_integrity_flags
    (session_id, round_id, booking_id, origin, detection_id, epoch, rule_id, rule_version, engine,
     participant_role, participant_id, mode, started_at, ended_at, measured, thresholds)
  values ((v_row ->> 'session_id')::uuid, (v_row ->> 'round_id')::uuid, (v_row ->> 'booking_id')::uuid,
          v_row ->> 'origin', (v_row ->> 'detection_id')::uuid, (v_row ->> 'epoch')::integer,
          v_row ->> 'rule_id', v_row ->> 'rule_version', v_row ->> 'engine', v_row ->> 'participant_role',
          (v_row ->> 'participant_id')::integer, v_row ->> 'mode', (v_row ->> 'started_at')::timestamptz,
          (v_row ->> 'ended_at')::timestamptz, v_row -> 'measured', v_row -> 'thresholds')
  returning id into v_id;
  return v_id;
end;
$$;

-- The fixture helper runs as service_role in I11 (its own privileges decide; the helper adds none).
grant usage on schema _r1_job_tests to service_role;
grant execute on function _r1_job_tests.flag(uuid, jsonb) to service_role;

grant execute on function _r1_job_tests.attempt(integer) to service_role;

-- A Meet video row of one attempt (the shape 0155's bind trigger opens).
create function _r1_job_tests.video(p_session uuid, p_status text default 'awaiting') returns void
language plpgsql as $$
declare
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
begin
  insert into screening_v2.interview_round_meet_videos (session_id, round_id, recall_bot_id, status)
  values (p_session, v_round, gen_random_uuid(), p_status);
end;
$$;

-- A running job; p_cols override any column.
create function _r1_job_tests.job(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
language plpgsql as $$
declare
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
  v_row jsonb := jsonb_build_object('id', gen_random_uuid(), 'kind', 'post_call', 'booking_id', null,
    'attempt', 1, 'status', 'running', 'machine_id', null, 'with_video', true,
    'started_at', '2026-12-01T11:20:00+00:00') || p_cols;
begin
  insert into screening_v2.r1_integrity_jobs
    (id, kind, booking_id, session_id, round_id, attempt, status, machine_id, with_video, started_at)
  values ((v_row ->> 'id')::uuid, v_row ->> 'kind', (v_row ->> 'booking_id')::uuid, p_session, v_round,
          (v_row ->> 'attempt')::smallint, v_row ->> 'status', v_row ->> 'machine_id',
          (v_row ->> 'with_video')::boolean, (v_row ->> 'started_at')::timestamptz);
  return (v_row ->> 'id')::uuid;
end;
$$;
grant execute on function _r1_job_tests.job(uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------------------------
-- J1. Catalog posture
-- ---------------------------------------------------------------------------------------------
do $$
declare
  f text;
begin
  perform _r1_job_tests.assert('J1 RLS is on',
    (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'screening_v2' and c.relname = 'r1_integrity_jobs'));
  perform _r1_job_tests.assert('J1 no policy',
    not exists (select 1 from pg_policies where schemaname = 'screening_v2' and tablename = 'r1_integrity_jobs'));
  perform _r1_job_tests.assert('J1 anon has nothing',
    not exists (select 1 from information_schema.role_table_grants
                 where table_schema = 'screening_v2' and table_name = 'r1_integrity_jobs' and grantee = 'anon'));
  perform _r1_job_tests.assert('J1 authenticated has nothing',
    not exists (select 1 from information_schema.role_table_grants
                 where table_schema = 'screening_v2' and table_name = 'r1_integrity_jobs' and grantee = 'authenticated'));
  perform _r1_job_tests.assert('J1 PUBLIC has nothing',
    not exists (select 1 from information_schema.role_table_grants
                 where table_schema = 'screening_v2' and table_name = 'r1_integrity_jobs' and grantee = 'PUBLIC'));
  perform _r1_job_tests.assert('J1 service_role has exactly SELECT, INSERT, UPDATE',
    (select array_agg(privilege_type::text order by privilege_type::text) from information_schema.role_table_grants
      where table_schema = 'screening_v2' and table_name = 'r1_integrity_jobs' and grantee = 'service_role')
    = array['INSERT', 'SELECT', 'UPDATE']);
  foreach f in array array['r1_integrity_job_guard_insert', 'r1_integrity_job_update_rule', 'erase_r1_integrity_jobs'] loop
    perform _r1_job_tests.assert('J1 ' || f || ' is security definer with a pinned search_path',
      (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'screening_v2' and p.proname = f));
    perform _r1_job_tests.assert('J1 ' || f || ' is executable by no API role',
      not has_function_privilege('anon', format('screening_v2.%I()', f), 'execute')
      and not has_function_privilege('authenticated', format('screening_v2.%I()', f), 'execute')
      and not has_function_privilege('service_role', format('screening_v2.%I()', f), 'execute'));
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J2. The Meet video row
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(1);
  s2 uuid := _r1_job_tests.attempt(2);
  st text;
begin
  perform _r1_job_tests.video(s);
  update screening_v2.interview_round_meet_videos set status = 'fetching' where session_id = s;
  update screening_v2.interview_round_meet_videos set status = 'composing', upload_id = 'u-1' where session_id = s;
  perform _r1_job_tests.assert('J2 composing is a status',
    (select status from screening_v2.interview_round_meet_videos where session_id = s) = 'composing');
  perform _r1_job_tests.assert('J2 exactly one status CHECK, and it is the named one',
    (select count(*) from pg_constraint c where c.conrelid = 'screening_v2.interview_round_meet_videos'::regclass
       and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%''fetching''%') = 1
    and exists (select 1 from pg_constraint c where c.conrelid = 'screening_v2.interview_round_meet_videos'::regclass
                  and c.conname = 'chk_r1_meet_video_status'));
  perform _r1_job_tests.raises('J2 an unknown status is refused',
    format('update screening_v2.interview_round_meet_videos set status = %L where session_id = %L', 'composed', s), '23514');
  foreach st in array array['awaiting', 'fetching', 'none', 'failed'] loop
    update screening_v2.interview_round_meet_videos set status = st where session_id = s;
  end loop;
  perform _r1_job_tests.assert('J2 the six older statuses still hold', true);
  perform _r1_job_tests.raises('J2 an unknown content is refused',
    format('update screening_v2.interview_round_meet_videos set content = %L where session_id = %L', 'mixed', s), '23514');
  perform _r1_job_tests.raises('J2 an unknown basis is refused',
    format('update screening_v2.interview_round_meet_videos set classified_by = %L where session_id = %L', 'guess', s), '23514');
  -- M044 A6: the mixed-file fallback. An awaiting row may carry its decided content (mixed_multi) and
  -- the basis `unclassified` before the copy runs; exactly one classified_by CHECK exists.
  update screening_v2.interview_round_meet_videos set status = 'awaiting', content = 'mixed_multi', classified_by = 'unclassified'
   where session_id = s;
  perform _r1_job_tests.assert('J2 an awaiting row may carry the fallback content and the basis unclassified',
    (select content = 'mixed_multi' and classified_by = 'unclassified' from screening_v2.interview_round_meet_videos where session_id = s));
  perform _r1_job_tests.assert('J2 exactly one classified_by CHECK',
    (select count(*) from pg_constraint c where c.conrelid = 'screening_v2.interview_round_meet_videos'::regclass
       and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%classified_by%') = 1);
  update screening_v2.interview_round_meet_videos set status = 'fetching', content = null, classified_by = null where session_id = s;
  perform _r1_job_tests.raises('J2 ready still needs its verified facts (0155)',
    format('update screening_v2.interview_round_meet_videos set status = %L, content = %L where session_id = %L', 'ready', 'composite_source', s), '23514');
  update screening_v2.interview_round_meet_videos
     set status = 'ready', bucket = 'ik-r1-recordings',
         key = 'r1/' || round_id::text || '/' || session_id::text || '/meet-video.mp4',
         bytes = 1000, sha256 = repeat('a', 64), content_type = 'video/mp4', upload_id = null,
         content = 'composite_360', classified_by = 'recall_parts', width = 1280, height = 720
   where session_id = s;
  perform _r1_job_tests.assert('J2 a ready composite carries its content and basis',
    (select content = 'composite_360' and classified_by = 'recall_parts' from screening_v2.interview_round_meet_videos where session_id = s));

  -- The 0155 erase trigger takes a composing row too.
  perform _r1_job_tests.recording(s2);
  perform _r1_job_tests.video(s2);
  update screening_v2.interview_round_meet_videos set status = 'composing', upload_id = 'u-2' where session_id = s2;
  update screening_v2.interview_round_recordings set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now() where session_id = s2;
  perform _r1_job_tests.assert('J2 the erase turns a composing row deleted and drops its upload id',
    (select status = 'deleted' and upload_id is null from screening_v2.interview_round_meet_videos where session_id = s2));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J3. Jobs
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(3);
  b uuid := _r1_job_tests.booking(3);
  j uuid;
  c uuid;
begin
  perform _r1_job_tests.recording(s);
  j := _r1_job_tests.job(s, jsonb_build_object('booking_id', b, 'machine_id', '3d8d9e1c5e7089'));
  perform _r1_job_tests.assert('J3 a running job is registered', exists (select 1 from screening_v2.r1_integrity_jobs where id = j));
  perform _r1_job_tests.raises('J3 a job is never registered done',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"status":"done","kind":"compose","with_video":false}'), 'P0001', 'r1_integrity_job_invalid');
  perform _r1_job_tests.raises('J3 a second running post-call job of the attempt is refused',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"attempt":2}'), '23505');
  perform _r1_job_tests.raises('J3 a machine id is a plain Fly id',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"kind":"compose","with_video":false,"machine_id":"https://x"}'), '23514');
  perform _r1_job_tests.raises('J3 a try number is 1 to 3',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"kind":"compose","with_video":false,"attempt":4}'), '23514');
  perform _r1_job_tests.raises('J3 a compose job never claims a video input',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"kind":"compose","with_video":true}'), '23514');
  c := _r1_job_tests.job(s, '{"kind":"compose","with_video":false}'::jsonb);
  perform _r1_job_tests.assert('J3 a compose job runs beside the post-call job', c is not null);

  -- Polls rise; they never fall.
  update screening_v2.r1_integrity_jobs set polls = 3, updated_at = now() where id = j;
  perform _r1_job_tests.raises('J3 polls never fall',
    format('update screening_v2.r1_integrity_jobs set polls = 2 where id = %L', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 the machine is set once',
    format('update screening_v2.r1_integrity_jobs set machine_id = %L where id = %L', 'abc', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 the kind never changes',
    format('update screening_v2.r1_integrity_jobs set kind = %L where id = %L', 'compose', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 the attempt never changes',
    format('update screening_v2.r1_integrity_jobs set session_id = %L where id = %L', _r1_job_tests.attempt(4), j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 done needs its finish time',
    format('update screening_v2.r1_integrity_jobs set status = %L where id = %L', 'done', j), '23514');
  perform _r1_job_tests.raises('J3 failed needs its closed error word',
    format('update screening_v2.r1_integrity_jobs set status = %L, finished_at = now() where id = %L', 'failed', j), '23514');
  perform _r1_job_tests.raises('J3 an error is a closed word',
    format('update screening_v2.r1_integrity_jobs set status = %L, finished_at = now(), error = %L where id = %L', 'failed', 'Bad Thing', j), '23514');
  perform _r1_job_tests.raises('J3 a post-call job never carries a compose content',
    format('update screening_v2.r1_integrity_jobs set content = %L where id = %L', 'composite_source', j), '23514');
  update screening_v2.r1_integrity_jobs
     set status = 'done', finished_at = now(), coverage_video_s = 1440, coverage_audio_s = 1438,
         eyes_small_frames = 12, offset_file_ms = -180, offset_file_confidence = 'good', polls = 4, updated_at = now()
   where id = j;
  perform _r1_job_tests.assert('J3 a done post-call job keeps its coverage and measured offset',
    (select status = 'done' and offset_file_ms = -180 and offset_file_confidence = 'good' and coverage_video_s = 1440
       from screening_v2.r1_integrity_jobs where id = j));
  perform _r1_job_tests.raises('J3 done never goes back to running',
    format('update screening_v2.r1_integrity_jobs set status = %L, finished_at = null where id = %L', 'running', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 done never becomes failed',
    format('update screening_v2.r1_integrity_jobs set status = %L, error = %L where id = %L', 'failed', 'late', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 a result is set once',
    format('update screening_v2.r1_integrity_jobs set offset_file_ms = 0 where id = %L', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 the finish is set once',
    format('update screening_v2.r1_integrity_jobs set finished_at = now() + interval %L where id = %L', '1 minute', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J3 the booking link only goes to null',
    format('update screening_v2.r1_integrity_jobs set booking_id = %L where id = %L', _r1_job_tests.booking(4), j), 'P0001', 'r1_integrity_job_immutable');

  -- A new try after the first one ended.
  perform _r1_job_tests.job(s, '{"attempt":2}'::jsonb);
  perform _r1_job_tests.raises('J3 a try number is used once per attempt and kind',
    format('update screening_v2.r1_integrity_jobs set status = %L, finished_at = now(), error = %L where session_id = %L and kind = %L and attempt = 2',
           'failed', 'watcher_failed', s, 'post_call') || format('; select _r1_job_tests.job(%L, %L::jsonb)', s, '{"attempt":2}'), '23505');

  update screening_v2.r1_integrity_jobs set status = 'failed', finished_at = now(), error = 'watcher_unreachable' where id = c;
  perform _r1_job_tests.assert('J3 a failed compose job keeps its closed word',
    (select error = 'watcher_unreachable' from screening_v2.r1_integrity_jobs where id = c));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J4. The erase
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(5);
  other uuid := _r1_job_tests.attempt(6);
  asked uuid := _r1_job_tests.attempt(7);
begin
  perform _r1_job_tests.recording(s);
  perform _r1_job_tests.recording(other);
  perform _r1_job_tests.recording(asked);
  perform _r1_job_tests.job(s);
  perform _r1_job_tests.job(s, '{"kind":"compose","with_video":false}'::jsonb);
  perform _r1_job_tests.job(other);
  update screening_v2.interview_round_recordings set delete_requested_at = now() where session_id = asked;
  perform _r1_job_tests.raises('J4 an erase-requested attempt refuses a job',
    format('select _r1_job_tests.job(%L)', asked), 'P0001', 'r1_integrity_erased');
  update screening_v2.interview_round_recordings set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now() where session_id = s;
  perform _r1_job_tests.assert('J4 the tombstone deletes the session''s jobs',
    not exists (select 1 from screening_v2.r1_integrity_jobs where session_id = s));
  perform _r1_job_tests.assert('J4 and nothing of another session',
    exists (select 1 from screening_v2.r1_integrity_jobs where session_id = other));
  perform _r1_job_tests.raises('J4 an erased attempt refuses a job',
    format('select _r1_job_tests.job(%L)', s), 'P0001', 'r1_integrity_erased');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J5. Cascades
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(8);
  b uuid := _r1_job_tests.booking(8);
  j uuid;
begin
  j := _r1_job_tests.job(s, jsonb_build_object('booking_id', b));
  delete from screening_v2.r1_meet_bookings where id = b;
  perform _r1_job_tests.assert('J5 the booking going nulls the link',
    (select booking_id is null from screening_v2.r1_integrity_jobs where id = j));
  delete from screening_v2.call_sessions where id = s;
  perform _r1_job_tests.assert('J5 the attempt going removes its jobs',
    not exists (select 1 from screening_v2.r1_integrity_jobs where id = j));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J6. Reconciliation writes on 0173's flags
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(9);
  live uuid;
  other uuid;
  det uuid := gen_random_uuid();
begin
  live := _r1_job_tests.flag(s);
  other := _r1_job_tests.flag(s, '{"started_at":"2026-12-14T10:50:00+00:00"}'::jsonb);
  update screening_v2.r1_integrity_flags set post_call_status = 'pending' where session_id = s and post_call_status = 'none';
  update screening_v2.r1_integrity_flags set post_call_detection_id = det, post_call_status = 'confirmed'
   where id = live and post_call_detection_id is null;
  perform _r1_job_tests.assert('J6 a live flag takes the post-call link and is confirmed',
    (select post_call_detection_id = det and post_call_status = 'confirmed' from screening_v2.r1_integrity_flags where id = live));
  perform _r1_job_tests.raises('J6 the link is set once',
    format('update screening_v2.r1_integrity_flags set post_call_detection_id = gen_random_uuid() where id = %L', live), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_job_tests.raises('J6 a detection links one flag only',
    format('update screening_v2.r1_integrity_flags set post_call_detection_id = %L where id = %L', det, other), '23505');
  update screening_v2.r1_integrity_flags set post_call_status = 'not_confirmed' where id = other;
  perform _r1_job_tests.raises('J6 the status never goes back',
    format('update screening_v2.r1_integrity_flags set post_call_status = %L where id = %L', 'pending', other), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_job_tests.flag(s, jsonb_build_object('origin', 'post_call', 'epoch', null, 'started_at', '2026-12-14T11:00:00+00:00'));
  perform _r1_job_tests.assert('J6 a post-call-only episode is its own flag',
    exists (select 1 from screening_v2.r1_integrity_flags where session_id = s and origin = 'post_call'));
  -- Contracts 1.5 R21: a post-call flag may have no participant; a live one still must.
  perform _r1_job_tests.flag(s, jsonb_build_object('origin', 'post_call', 'epoch', null, 'participant_id', null,
    'rule_id', 'voice_mismatch', 'started_at', '2026-12-14T11:05:00+00:00'));
  perform _r1_job_tests.assert('J6 R21 a post-call flag without a participant is stored',
    exists (select 1 from screening_v2.r1_integrity_flags where session_id = s and origin = 'post_call' and participant_id is null));
  perform _r1_job_tests.raises('J6 R21 a live flag without a participant is still refused',
    format('select _r1_job_tests.flag(%L, %L::jsonb)', s, '{"participant_id":null}'), '23514');
  perform _r1_job_tests.raises('J6 R2 candidate_unclear keeps its own rule',
    format('select _r1_job_tests.flag(%L, %L::jsonb)', s, '{"origin":"post_call","rule_id":"candidate_unclear","participant_id":7,"participant_role":"provisional"}'), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J6b. Contracts 1.5 R24 (health counters) and R20 (the job's audio offset and source)
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(11);
  b uuid := _r1_job_tests.booking(11);
  j uuid;
begin
  perform screening_v2.r1_integrity_bind(b, gen_random_uuid(), true, null, now());
  insert into screening_v2.r1_integrity_health (booking_id, epoch, session_id, status, vlm_calls, vlm_fallbacks, vlm_tokens_in)
  values (b, 1, s, 'bound', 12, 1, 3600000);
  perform _r1_job_tests.assert('J6b R24 the vision-AI counters are kept',
    (select vlm_calls = 12 and vlm_fallbacks = 1 and vlm_tokens_in = 3600000 from screening_v2.r1_integrity_health where booking_id = b));
  perform _r1_job_tests.raises('J6b R24 a negative counter is refused',
    format('update screening_v2.r1_integrity_health set vlm_calls = -1 where booking_id = %L', b), '23514');
  j := _r1_job_tests.job(s);
  update screening_v2.r1_integrity_jobs
     set status = 'done', finished_at = now(), offset_audio_ms = 35, offset_audio_confidence = 'low', source = 'candidate_inputs'
   where id = j;
  perform _r1_job_tests.assert('J6b R20 the audio offset and the source are kept',
    (select offset_audio_ms = 35 and offset_audio_confidence = 'low' and source = 'candidate_inputs' from screening_v2.r1_integrity_jobs where id = j));
  perform _r1_job_tests.raises('J6b R20 set once',
    format('update screening_v2.r1_integrity_jobs set source = %L where id = %L', 'file', j), 'P0001', 'r1_integrity_job_immutable');
  perform _r1_job_tests.raises('J6b R20 a compose job carries no post-call result',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"kind":"compose","with_video":false}') || format('; update screening_v2.r1_integrity_jobs set source = %L where session_id = %L and kind = %L', 'file', s, 'compose'), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- J7. Behavioural privileges
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_job_tests.attempt(10);
  j uuid;
begin
  j := _r1_job_tests.job(s);
  perform _r1_job_tests.raises_as('anon', 'J7 the registry is closed', 'select * from screening_v2.r1_integrity_jobs', '42501');
  perform _r1_job_tests.raises_as('authenticated', 'J7 the registry is closed', 'select * from screening_v2.r1_integrity_jobs', '42501');
  perform _r1_job_tests.raises_as('service_role', 'J7 the API never deletes a job', 'delete from screening_v2.r1_integrity_jobs', '42501');
  perform _r1_job_tests.works_as('service_role', 'J7 the API reads the registry', 'select * from screening_v2.r1_integrity_jobs');
  perform _r1_job_tests.works_as('service_role', 'J7 the API registers a job',
    format('select _r1_job_tests.job(%L, %L::jsonb)', s, '{"kind":"compose","with_video":false}'));
  perform _r1_job_tests.works_as('service_role', 'J7 the API counts a poll',
    format('update screening_v2.r1_integrity_jobs set polls = polls + 1 where id = %L', j));
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _r1_job_tests.passed;
  raise notice 'R1 JOBS: % assertions passed', n;
end;
$$;

rollback;
