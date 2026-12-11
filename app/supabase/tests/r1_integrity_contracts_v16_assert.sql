-- 0176 (M044 A7, contracts version 1.6): rulings R27, R28 and R30 on the database, run for real.
--
-- Executed by scripts/test-r1-meet.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   V1 catalog posture: the two health columns (nullable integers), r1_integrity_rule_counts and
--      r1_integrity_bind are service_role only, security definer with a pinned search_path.
--   V2 R27: a raised epoch ends the older sockets' open live flags (superseded, at the bind's time or
--      the flag's own start when that is later), and nothing else: not an ended flag, not the new
--      epoch's, not an API-made or post-call flag, not another booking's; a re-bind ends nothing; the
--      answer stays exactly {status, epoch}; a second raise is idempotent; a measured document at the
--      4 KB bound is ended without the word; rule, start, evidence and Lexy's fields are unchanged.
--   V3 R28: r1_integrity_rule_counts counts the live flags of earlier epochs per rule only.
--   V4 R30: the health counters' bounds.
--   V5 behavioural privilege proof as anon, authenticated and service_role.
--
-- Fixture ids live in 7f000000-0000-4000-8000-<kind:4><n:8>; candidate names are "integrity v16
-- assert <n>"; no real data.

begin;

create schema _r1_v16_tests;

create function _r1_v16_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'R1 V16 FAIL: % (%)', p_label, p_detail;
  end if;
  raise notice 'R1 V16 PASS: %', p_label;
end;
$$;

-- A statement that MUST raise p_sqlstate (and, when given, a message containing p_message).
create function _r1_v16_tests.raises(p_label text, p_sql text, p_sqlstate text, p_message text default null)
returns void language plpgsql as $$
declare
  v_state text;
  v_message text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    perform _r1_v16_tests.assert(p_label || ' (rejected with ' || p_sqlstate || ')',
      v_state = p_sqlstate and (p_message is null or strpos(v_message, p_message) > 0),
      'got ' || v_state || ': ' || v_message);
    return;
  end;
  raise exception 'R1 V16 FAIL: % (statement was accepted)', p_label;
end;
$$;

-- A statement run AS p_role that MUST raise p_sqlstate (the role switch and any write are undone).
create function _r1_v16_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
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
    raise exception 'r1 v16 raises_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
  end;
  if not v_switched then
    raise exception 'R1 V16 FAIL: % (could not switch to role %: %)', p_label, p_role, v_state;
  end if;
  if v_accepted then
    raise exception 'R1 V16 FAIL: % as % (statement was accepted)', p_label, p_role;
  end if;
  perform _r1_v16_tests.assert(p_label || ' as ' || p_role || ' (rejected with ' || p_sqlstate || ')',
    v_state = p_sqlstate and current_user = v_before, 'got ' || coalesce(v_state, 'null') || ' as ' || current_user);
end;
$$;

-- A statement run AS p_role that MUST succeed (the role switch and any write are undone).
create function _r1_v16_tests.works_as(p_role text, p_label text, p_sql text)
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
    raise exception 'r1 v16 works_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = message_text;
  end;
  perform _r1_v16_tests.assert(p_label || ' as ' || p_role, v_done and current_user = v_before, coalesce(v_state, 'null'));
end;
$$;

create function _r1_v16_tests.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- Ids: 1 auth user, 2 role, 10 candidates, 11 rounds, 12 sessions, 20 bookings, 30 bots.
do $$
begin
  insert into auth.users (id, email) values (_r1_v16_tests.id(1, 1), 'r1-integrity-v16-assert-1@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title) values (_r1_v16_tests.id(2, 1), 'R1 integrity v16 assertion role');
end;
$$;

-- One attempt: candidate, round, session and the attempt row. Returns the session.
create function _r1_v16_tests.attempt(p_n integer) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name)
  values (_r1_v16_tests.id(10, p_n), _r1_v16_tests.id(2, 1), 'integrity v16 assert ' || p_n::text);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status)
  values (_r1_v16_tests.id(11, p_n), _r1_v16_tests.id(10, p_n), _r1_v16_tests.id(2, 1),
          encode(sha256(convert_to('r1-v16-link-' || p_n::text, 'UTF8')), 'hex'),
          '2099-01-01 00:00:00+00', _r1_v16_tests.id(1, 1), 'in_progress');
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id, owner_id)
  values (_r1_v16_tests.id(12, p_n), _r1_v16_tests.id(10, p_n), _r1_v16_tests.id(2, 1), 'browser', 'livekit',
          'screening-' || _r1_v16_tests.id(12, p_n)::text, 'created', _r1_v16_tests.id(11, p_n), _r1_v16_tests.id(1, 1));
  insert into screening_v2.interview_round_attempts (session_id, round_id, attempt_number, persona_id, nonce_digest)
  values (_r1_v16_tests.id(12, p_n), _r1_v16_tests.id(11, p_n), 1, 'p1_career_switcher',
          encode(sha256(convert_to('r1-v16-nonce-' || p_n::text, 'UTF8')), 'hex'));
  return _r1_v16_tests.id(12, p_n);
end;
$$;

-- A booking row (an unmatched Ashby booking: the integrity tables only need it to exist).
create function _r1_v16_tests.booking(p_n integer) returns uuid
language plpgsql as $$
declare
  v_id uuid := _r1_v16_tests.id(20, p_n);
begin
  insert into screening_v2.r1_meet_bookings
  select * from jsonb_populate_record(null::screening_v2.r1_meet_bookings, jsonb_build_object(
    'id', v_id,
    'ashby_interview_event_id', _r1_v16_tests.id(21, p_n),
    'ashby_schedule_id', _r1_v16_tests.id(22, p_n)::text,
    'ashby_application_id', _r1_v16_tests.id(23, p_n)::text,
    'ashby_interview_stage_id', _r1_v16_tests.id(24, p_n)::text,
    'ashby_interview_id', _r1_v16_tests.id(25, p_n)::text,
    'ashby_scheduled_by_user_id', _r1_v16_tests.id(26, 1)::text,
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

-- A flag row with sensible defaults; p_cols override any column.
create function _r1_v16_tests.flag(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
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

-- ---------------------------------------------------------------------------------------------
-- V1. Catalog posture
-- ---------------------------------------------------------------------------------------------
do $$
declare
  f text;
begin
  perform _r1_v16_tests.assert('V1 health gains loop_lag_max_ms and task_failures: nullable integers',
    (select count(*) = 2 and bool_and(c.data_type = 'integer' and c.is_nullable = 'YES')
       from information_schema.columns c
      where c.table_schema = 'screening_v2' and c.table_name = 'r1_integrity_health'
        and c.column_name in ('loop_lag_max_ms', 'task_failures')));
  foreach f in array array['r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz)',
                           'r1_integrity_rule_counts(uuid, integer)'] loop
    perform _r1_v16_tests.assert('V1 ' || f || ': service_role only, definer, pinned path',
      (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure)
      and has_function_privilege('service_role', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('anon', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('authenticated', 'screening_v2.' || f, 'execute'));
  end loop;
  perform _r1_v16_tests.assert('V1 the flag update rule is still in place',
    exists (select 1 from pg_trigger g where not g.tgisinternal and g.tgenabled = 'O'
             and g.tgname = 'trg_r1_integrity_flags_update_rule'));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- V2. R27: a raised epoch ends the older sockets' open live flags
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_v16_tests.attempt(2);
  b uuid := _r1_v16_tests.booking(2);
  other_b uuid := _r1_v16_tests.booking(3);
  bot uuid := _r1_v16_tests.id(30, 2);
  t1 timestamptz := '2026-12-14T10:45:00Z';
  t2 timestamptz := '2026-12-14T10:47:00Z';
  res jsonb;
  open1 uuid;      -- live, epoch 1, open: ended by the raise
  ended1 uuid;     -- live, epoch 1, already ended: untouched
  late1 uuid;      -- live, epoch 1, open, started after the bind's time (a watcher clock ahead)
  big1 uuid;       -- live, epoch 1, open, measured at the 4 KB bound
  api_made uuid;   -- live, epoch null (the API's participant_joined): untouched
  post uuid;       -- post_call, epoch null: untouched
  foreign1 uuid;   -- live, epoch 1 of another booking: untouched
  open2 uuid;      -- live, epoch 2, open: ended only by the next raise
  big_measured jsonb := jsonb_build_object('k', repeat('x', 4070));
  before_open1 screening_v2.r1_integrity_flags%rowtype;
  after_open1 screening_v2.r1_integrity_flags%rowtype;
begin
  res := screening_v2.r1_integrity_bind(b, bot, true, null, '2026-12-14T10:30:00Z');
  perform screening_v2.r1_integrity_bind(other_b, bot, true, null, '2026-12-14T10:30:00Z');
  open1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'started_at', '2026-12-14T10:41:00+00:00',
    'measured', '{"absent_ratio": 0.95, "frame_coverage": 0.8}'::jsonb));
  ended1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'rule_id', 'faces_multiple',
    'started_at', '2026-12-14T10:41:00+00:00', 'ended_at', '2026-12-14T10:42:00+00:00',
    'measured', '{"faces_max": 2, "ended_by": "single_face"}'::jsonb));
  late1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'rule_id', 'still_face_in_view',
    'started_at', '2026-12-14T10:46:00+00:00'));
  big1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'rule_id', 'other_participant_speech',
    'participant_role', 'other', 'participant_id', 7, 'measured', big_measured));
  api_made := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', null, 'rule_id', 'participant_joined',
    'engine', 'events', 'participant_role', 'other', 'participant_id', 8, 'measured', '{}'::jsonb));
  post := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'origin', 'post_call', 'epoch', null));
  foreign1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', other_b, 'epoch', 1));
  -- Evidence and Lexy's fields on the flag that will be ended: none may change.
  update screening_v2.r1_integrity_flags set evidence_mask = 5, ask_claimed_at = '2026-12-14T10:41:05Z',
         lexy = 'asked', lexy_at = '2026-12-14T10:41:05Z'
   where id = open1;
  select * into before_open1 from screening_v2.r1_integrity_flags where id = open1;

  -- A re-bind of the current epoch ends nothing.
  res := screening_v2.r1_integrity_bind(b, bot, null, 1, t1);
  perform _r1_v16_tests.assert('V2 a re-bind answers exactly {status, epoch}', res = '{"status":"ok","epoch":1}'::jsonb, res::text);
  perform _r1_v16_tests.assert('V2 a re-bind of the current epoch ends nothing',
    (select count(*) = 0 from screening_v2.r1_integrity_flags f where f.id in (open1, late1, big1) and f.ended_at is not null));

  -- The raise.
  res := screening_v2.r1_integrity_bind(b, bot, true, null, t1);
  perform _r1_v16_tests.assert('V2 the raise answers exactly {status, epoch} (the 0173 document)',
    res = '{"status":"ok","epoch":2}'::jsonb, res::text);
  select * into after_open1 from screening_v2.r1_integrity_flags where id = open1;
  perform _r1_v16_tests.assert('V2 an open live flag of the older epoch ends at the bind''s time, superseded',
    after_open1.ended_at = t1 and after_open1.measured = '{"absent_ratio": 0.95, "frame_coverage": 0.8, "ended_by": "superseded"}'::jsonb,
    coalesce(after_open1.ended_at::text, 'null') || ' ' || after_open1.measured::text);
  perform _r1_v16_tests.assert('V2 its rule, start, evidence, thresholds, epoch and Lexy''s fields are unchanged',
    after_open1.rule_id = before_open1.rule_id and after_open1.started_at = before_open1.started_at
    and after_open1.evidence_mask = 5 and after_open1.evidence_frames = 2
    and after_open1.thresholds = before_open1.thresholds and after_open1.epoch = 1
    and after_open1.ask_claimed_at = before_open1.ask_claimed_at and after_open1.lexy = 'asked'
    and after_open1.lexy_at = before_open1.lexy_at and after_open1.lexy_cleared_at is null
    and after_open1.detection_id = before_open1.detection_id and after_open1.origin = 'live');
  perform _r1_v16_tests.assert('V2 an already ended flag keeps its end and its own ended_by',
    (select f.ended_at = '2026-12-14T10:42:00Z'::timestamptz and f.measured ->> 'ended_by' = 'single_face'
       from screening_v2.r1_integrity_flags f where f.id = ended1));
  perform _r1_v16_tests.assert('V2 a flag that started after the bind''s time ends at its own start (the order CHECK holds)',
    (select f.ended_at = f.started_at and f.measured ->> 'ended_by' = 'superseded'
       from screening_v2.r1_integrity_flags f where f.id = late1));
  perform _r1_v16_tests.assert('V2 a measured document at the 4 KB bound is ended without the word',
    (select f.ended_at = t1 and f.measured = big_measured from screening_v2.r1_integrity_flags f where f.id = big1));
  perform _r1_v16_tests.assert('V2 an API-made flag (no epoch) and a post-call flag are never touched',
    (select count(*) = 2 from screening_v2.r1_integrity_flags f
      where f.id in (api_made, post) and f.ended_at is null and not (f.measured ? 'ended_by')));
  perform _r1_v16_tests.assert('V2 another booking''s open flag is never touched',
    (select f.ended_at is null from screening_v2.r1_integrity_flags f where f.id = foreign1));

  -- The new socket's own flag stays open until the next raise; the older ones are not ended twice.
  open2 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 2, 'rule_id', 'faces_multiple'));
  res := screening_v2.r1_integrity_bind(b, bot, null, 2, t2);
  perform _r1_v16_tests.assert('V2 the new epoch''s flag stays open on its own re-bind',
    (select f.ended_at is null from screening_v2.r1_integrity_flags f where f.id = open2));
  res := screening_v2.r1_integrity_bind(b, bot, true, null, t2);
  perform _r1_v16_tests.assert('V2 the next raise answers epoch 3', res = '{"status":"ok","epoch":3}'::jsonb, res::text);
  perform _r1_v16_tests.assert('V2 the next raise ends epoch 2''s open flag',
    (select f.ended_at = t2 and f.measured ->> 'ended_by' = 'superseded' from screening_v2.r1_integrity_flags f where f.id = open2));
  perform _r1_v16_tests.assert('V2 idempotent: a flag already ended by an earlier raise keeps that end',
    (select f.ended_at = t1 and f.measured = after_open1.measured from screening_v2.r1_integrity_flags f where f.id = open1));
  perform _r1_v16_tests.assert('V2 still never an API-made or post-call flag',
    (select count(*) = 2 from screening_v2.r1_integrity_flags f where f.id in (api_made, post) and f.ended_at is null));
  perform _r1_v16_tests.raises('V2 the old socket''s own write stays fenced',
    format('select _r1_v16_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('booking_id', b, 'epoch', 2)), 'P0001', 'r1_integrity_stale_epoch');
  -- A raise for a replaced bot ends the older sockets' flags too.
  open2 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 3, 'rule_id', 'faces_multiple'));
  res := screening_v2.r1_integrity_bind(b, _r1_v16_tests.id(30, 3), true, null, t2);
  perform _r1_v16_tests.assert('V2 a raise for a replaced bot ends the older sockets'' open flags',
    res = '{"status":"ok","epoch":4}'::jsonb
    and (select f.ended_at = t2 from screening_v2.r1_integrity_flags f where f.id = open2), res::text);
  -- Invalid and stale binds change nothing.
  open2 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 4, 'rule_id', 'faces_multiple'));
  res := screening_v2.r1_integrity_bind(b, bot, true, 4, t2);
  perform _r1_v16_tests.assert('V2 an invalid bind ends nothing', res ->> 'status' = 'invalid_request'
    and (select f.ended_at is null from screening_v2.r1_integrity_flags f where f.id = open2), res::text);
  res := screening_v2.r1_integrity_bind(b, bot, null, 3, t2);
  perform _r1_v16_tests.assert('V2 a stale re-bind ends nothing', res ->> 'status' = 'stale_epoch'
    and (select f.ended_at is null from screening_v2.r1_integrity_flags f where f.id = open2), res::text);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- V3. R28: r1_integrity_rule_counts
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_v16_tests.attempt(4);
  b uuid := _r1_v16_tests.booking(4);
  bot uuid := _r1_v16_tests.id(30, 4);
  res jsonb;
begin
  perform _r1_v16_tests.assert('V3 a booking with no flags counts {}',
    screening_v2.r1_integrity_rule_counts(b, 5) = '{}'::jsonb);
  perform _r1_v16_tests.assert('V3 null input counts {}',
    screening_v2.r1_integrity_rule_counts(null, null) = '{}'::jsonb and screening_v2.r1_integrity_rule_counts(b, null) = '{}'::jsonb);
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1));
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'ended_at', '2026-12-14T10:41:00+00:00'));
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1, 'rule_id', 'faces_multiple'));
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 2));
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 3, 'rule_id', 'voice_mismatch'));
  -- Never counted: an API-made flag, a post-call flag, another booking's flag.
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', null, 'rule_id', 'participant_joined',
    'engine', 'events', 'participant_role', 'other', 'participant_id', 8));
  perform _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'origin', 'post_call', 'epoch', null));
  res := screening_v2.r1_integrity_rule_counts(b, 3);
  perform _r1_v16_tests.assert('V3 counts the live flags of every earlier epoch per rule, ended or not',
    res = '{"face_absent": 3, "faces_multiple": 1}'::jsonb, res::text);
  res := screening_v2.r1_integrity_rule_counts(b, 2);
  perform _r1_v16_tests.assert('V3 only epochs below the one asked', res = '{"face_absent": 2, "faces_multiple": 1}'::jsonb, res::text);
  res := screening_v2.r1_integrity_rule_counts(b, 1);
  perform _r1_v16_tests.assert('V3 the first epoch has nothing earlier', res = '{}'::jsonb, res::text);
  res := screening_v2.r1_integrity_rule_counts(b, 4);
  perform _r1_v16_tests.assert('V3 the current epoch counts once it is earlier',
    res = '{"face_absent": 3, "faces_multiple": 1, "voice_mismatch": 1}'::jsonb, res::text);
  perform _r1_v16_tests.assert('V3 another booking counts {}',
    screening_v2.r1_integrity_rule_counts(_r1_v16_tests.booking(5), 4) = '{}'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- V4. R30: the health counters
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_v16_tests.booking(6);
  bot uuid := _r1_v16_tests.id(30, 6);
begin
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  insert into screening_v2.r1_integrity_health (booking_id, epoch, status, connects) values (b, 1, 'bound', 1);
  perform _r1_v16_tests.assert('V4 a row without them reads null (never sent)',
    (select h.loop_lag_max_ms is null and h.task_failures is null from screening_v2.r1_integrity_health h where h.booking_id = b));
  update screening_v2.r1_integrity_health set loop_lag_max_ms = 2000000000, task_failures = 0 where booking_id = b;
  perform _r1_v16_tests.assert('V4 the bounds admit 0 and 2e9',
    (select h.loop_lag_max_ms = 2000000000 and h.task_failures = 0 from screening_v2.r1_integrity_health h where h.booking_id = b));
  perform _r1_v16_tests.raises('V4 loop_lag_max_ms is non-negative',
    format('update screening_v2.r1_integrity_health set loop_lag_max_ms = -1 where booking_id = %L', b), '23514');
  perform _r1_v16_tests.raises('V4 task_failures is non-negative',
    format('update screening_v2.r1_integrity_health set task_failures = -1 where booking_id = %L', b), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- V5. Behavioural privileges
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_v16_tests.id(20, 4);
begin
  perform _r1_v16_tests.raises_as('anon', 'V5 the counts are closed', format('select screening_v2.r1_integrity_rule_counts(%L, 3)', b), '42501');
  perform _r1_v16_tests.raises_as('authenticated', 'V5 the counts are closed', format('select screening_v2.r1_integrity_rule_counts(%L, 3)', b), '42501');
  perform _r1_v16_tests.raises_as('anon', 'V5 bind is closed', format('select screening_v2.r1_integrity_bind(%L, gen_random_uuid(), true, null, now())', b), '42501');
  perform _r1_v16_tests.works_as('service_role', 'V5 the API reads the counts', format('select screening_v2.r1_integrity_rule_counts(%L, 3)', b));
  perform _r1_v16_tests.works_as('service_role', 'V5 the API binds',
    format('select screening_v2.r1_integrity_bind(%L, %L, true, null, now())', b, _r1_v16_tests.id(30, 4)));
end;
$$;

-- V5 (continued): the raise, called AS service_role (which may not update ended_at or measured itself),
-- really ends the older epoch's open live flag with the word, as the function's definer. The role is
-- switched for the bind alone and the result is read back as the owner.
do $$
declare
  s uuid := _r1_v16_tests.attempt(7);
  b uuid := _r1_v16_tests.booking(7);
  bot uuid := _r1_v16_tests.id(30, 7);
  t timestamptz := '2026-12-14T10:50:00Z';
  open1 uuid;
  res jsonb;
  v_before text := current_user;
  v_as text;
begin
  perform screening_v2.r1_integrity_bind(b, bot, true, null, '2026-12-14T10:30:00Z');
  open1 := _r1_v16_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1));
  perform set_config('role', 'service_role', true);
  v_as := current_user;
  res := screening_v2.r1_integrity_bind(b, bot, true, null, t);
  perform set_config('role', v_before, true);
  perform _r1_v16_tests.assert('V5 the raise ran as service_role', v_as = 'service_role' and current_user = v_before, v_as);
  perform _r1_v16_tests.assert('V5 the raise as service_role answers epoch 2', res = '{"status":"ok","epoch":2}'::jsonb, res::text);
  perform _r1_v16_tests.assert('V5 the raise as service_role ends the older open live flag, superseded, at the bind time',
    (select f.ended_at = t and f.measured ->> 'ended_by' = 'superseded'
       from screening_v2.r1_integrity_flags f where f.id = open1));
end;
$$;

do $$ begin raise notice 'R1 V16: all assertions passed'; end $$;

rollback;
