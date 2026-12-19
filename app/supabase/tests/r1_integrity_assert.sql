-- 0173 (M044 S02): the R1 Meet integrity data model, run for real.
--
-- Executed by scripts/test-r1-meet.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   I1 catalog posture: RLS on with no policy on the six tables; anon / authenticated / PUBLIC have
--      nothing; service_role has exactly SELECT (+ INSERT / UPDATE where the API writes), never
--      DELETE or TRUNCATE; the trigger functions are security definer with a pinned search_path and
--      no EXECUTE for anyone; the three RPCs are service_role only; r1_settings.integrity_rules.
--   I2 r1_integrity_bind: the epoch rises per new socket, a re-bind keeps it, old epochs and another
--      bot are stale, exactly one of new_socket / epoch.
--   I3 flags: CHECKs (rules, R2 participant, sizes, order), detection_id idempotency, flag8 and
--      evidence_frames generated, the epoch fence on insert, the narrow update rule.
--   I4 interventions: either side first, each side set once, the all-or-none report, R4.
--   I5 reviews and the candidate map: append-only (no update), DELETE refused to service_role.
--   I6 health: one row per (booking, epoch), an older epoch kept, a future one refused.
--   I7 r1_integrity_claim_ask: the cap, the cooldown, the same-person group, serialised claims.
--   I8 r1_integrity_set_rules: the partial merge, a bad document replaced, refusals.
--   I9 the erase: the recording tombstone deletes every integrity row of the session (and only of
--      that session); an erased or erase-requested attempt refuses every insert.
--   I10 cascades: the attempt (and its session) going removes the rows; a booking going nulls the
--      flags' and health rows' booking link and removes its bindings and candidate map.
--   I11 behavioural privilege proof as anon, authenticated and service_role.
--   I12 0219 r1_integrity_utterances: catalog posture, the CHECKs (closed kind, speaker and kind
--       paired, text and source for her lines only, the turn range, 400 characters), the idempotency
--       key (and the API's ON CONFLICT DO NOTHING), append-only, the flag of the same session only,
--       the erase guard, the erase (no row of the session left in ANY
--       r1_integrity_* table that has a session_id), the cascades and the privileges.
--   I13 0221 r1_integrity_scene_notes: catalog posture, the CHECKs, the (session, note id) key,
--       append-only, the erase guard, the erase (no row of the session left in ANY r1_integrity_* table
--       with a session_id, found through information_schema), the utterance kind swap and the
--       note_id / subject pairings, the cascades and the privileges.
--   I14 0224 identity speaks: the kind CHECK swapped to the 14-kind superset (identity_first,
--       identity_repeat and identity_ack stored as her lines; an unknown kind, a candidate identity row
--       and an identity row with a note id or subject refused) and r1_integrity_health.identity_stats
--       (null or an object of at most 4096 bytes as text: exactly 4096 accepted, 4097 refused, an array,
--       a string, a number and a JSON null refused), on insert and on update.
--
-- Fixture ids live in 7d000000-0000-4000-8000-<kind:4><n:8>; candidate names are "integrity assert
-- <n>"; no real data.

begin;

create schema _r1_int_tests;
create table _r1_int_tests.passed (label text primary key);

create function _r1_int_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'R1 INTEGRITY FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _r1_int_tests.passed (label) values (p_label) on conflict do nothing;
  raise notice 'R1 INTEGRITY PASS: %', p_label;
end;
$$;

-- A statement that MUST raise p_sqlstate (and, when given, a message containing p_message).
create function _r1_int_tests.raises(p_label text, p_sql text, p_sqlstate text, p_message text default null)
returns void language plpgsql as $$
declare
  v_state text;
  v_message text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    perform _r1_int_tests.assert(p_label || ' (rejected with ' || p_sqlstate || ')',
      v_state = p_sqlstate and (p_message is null or strpos(v_message, p_message) > 0),
      'got ' || v_state || ': ' || v_message);
    return;
  end;
  raise exception 'R1 INTEGRITY FAIL: % (statement was accepted)', p_label;
end;
$$;

-- A statement run AS p_role that MUST raise p_sqlstate (the role switch and any write are undone).
create function _r1_int_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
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
    raise exception 'R1 INTEGRITY FAIL: % (could not switch to role %: %)', p_label, p_role, v_state;
  end if;
  if v_accepted then
    raise exception 'R1 INTEGRITY FAIL: % as % (statement was accepted)', p_label, p_role;
  end if;
  perform _r1_int_tests.assert(p_label || ' as ' || p_role || ' (rejected with ' || p_sqlstate || ')',
    v_state = p_sqlstate and current_user = v_before,
    'got ' || coalesce(v_state, 'null') || ' as ' || current_user);
end;
$$;

-- A statement run AS p_role that MUST succeed (the role switch and any write are undone).
create function _r1_int_tests.works_as(p_role text, p_label text, p_sql text)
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
  perform _r1_int_tests.assert(p_label || ' as ' || p_role, v_done and current_user = v_before,
    coalesce(v_state, 'null'));
end;
$$;

create function _r1_int_tests.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7d000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- Ids: 1 auth user, 2 role, 10 candidates, 11 rounds, 12 sessions, 20 bookings, 30 bots,
-- 40 detections, 50 flags.
do $$
begin
  insert into auth.users (id, email) values (_r1_int_tests.id(1, 1), 'r1-integrity-assert-1@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title) values (_r1_int_tests.id(2, 1), 'R1 integrity assertion role');
end;
$$;

-- One attempt: candidate, round, session (in progress) and the attempt row. Returns the session.
create function _r1_int_tests.attempt(p_n integer) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name)
  values (_r1_int_tests.id(10, p_n), _r1_int_tests.id(2, 1), 'integrity assert ' || p_n::text);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status)
  values (_r1_int_tests.id(11, p_n), _r1_int_tests.id(10, p_n), _r1_int_tests.id(2, 1),
          encode(sha256(convert_to('r1-int-link-' || p_n::text, 'UTF8')), 'hex'),
          '2099-01-01 00:00:00+00', _r1_int_tests.id(1, 1), 'in_progress');
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id, owner_id)
  values (_r1_int_tests.id(12, p_n), _r1_int_tests.id(10, p_n), _r1_int_tests.id(2, 1), 'browser', 'livekit',
          'screening-' || _r1_int_tests.id(12, p_n)::text, 'created', _r1_int_tests.id(11, p_n), _r1_int_tests.id(1, 1));
  insert into screening_v2.interview_round_attempts (session_id, round_id, attempt_number, persona_id, nonce_digest)
  values (_r1_int_tests.id(12, p_n), _r1_int_tests.id(11, p_n), 1, 'p1_career_switcher',
          encode(sha256(convert_to('r1-int-nonce-' || p_n::text, 'UTF8')), 'hex'));
  return _r1_int_tests.id(12, p_n);
end;
$$;

-- A booking row (an unmatched Ashby booking: the integrity tables only need it to exist).
create function _r1_int_tests.booking(p_n integer) returns uuid
language plpgsql as $$
declare
  v_id uuid := _r1_int_tests.id(20, p_n);
begin
  insert into screening_v2.r1_meet_bookings
  select * from jsonb_populate_record(null::screening_v2.r1_meet_bookings, jsonb_build_object(
    'id', v_id,
    'ashby_interview_event_id', _r1_int_tests.id(21, p_n),
    'ashby_schedule_id', _r1_int_tests.id(22, p_n)::text,
    'ashby_application_id', _r1_int_tests.id(23, p_n)::text,
    'ashby_interview_stage_id', _r1_int_tests.id(24, p_n)::text,
    'ashby_interview_id', _r1_int_tests.id(25, p_n)::text,
    'ashby_scheduled_by_user_id', _r1_int_tests.id(26, 1)::text,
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
create function _r1_int_tests.recording(p_session uuid) returns void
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
create function _r1_int_tests.flag(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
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

-- An utterance row (0219) with sensible defaults (one of her face lines); p_cols override any column.
create function _r1_int_tests.utterance(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
language plpgsql as $$
declare
  v_id uuid;
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
  v_row jsonb := jsonb_build_object(
    'session_id', p_session, 'round_id', v_round, 'episode_id', 'ep-1', 'flag_id', null,
    'kind', 'face_first', 'speaker', 'bot', 'transcript_turn_index', 10,
    'text', 'I can''t see you right now. Could you move back into view?', 'source', 'generated',
    'spoken_at', '2026-12-14T10:41:00+00:00', 'played_ms', 2100, 'interrupted', false) || p_cols;
begin
  insert into screening_v2.r1_integrity_utterances
    (session_id, round_id, episode_id, flag_id, kind, speaker, transcript_turn_index, text, source,
     spoken_at, played_ms, interrupted)
  values ((v_row ->> 'session_id')::uuid, (v_row ->> 'round_id')::uuid, v_row ->> 'episode_id',
          (v_row ->> 'flag_id')::uuid, v_row ->> 'kind', v_row ->> 'speaker',
          (v_row ->> 'transcript_turn_index')::integer, v_row ->> 'text', v_row ->> 'source',
          (v_row ->> 'spoken_at')::timestamptz, (v_row ->> 'played_ms')::integer, (v_row ->> 'interrupted')::boolean)
  returning id into v_id;
  return v_id;
end;
$$;

-- The fixture helpers run as service_role in I11 and I12 (their own privileges decide; the helpers add none).
grant usage on schema _r1_int_tests to service_role;
grant execute on function _r1_int_tests.flag(uuid, jsonb) to service_role;
grant execute on function _r1_int_tests.utterance(uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------------------------
-- I1. Catalog posture
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  f text;
  tables text[] := array['r1_integrity_bindings', 'r1_integrity_flags', 'r1_integrity_interventions',
                         'r1_integrity_reviews', 'r1_integrity_health', 'r1_integrity_candidate_map'];
begin
  foreach t in array tables loop
    perform _r1_int_tests.assert('I1 ' || t || ': RLS on, no policy',
      (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'screening_v2' and c.relname = t)
      and not exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = t));
    perform _r1_int_tests.assert('I1 ' || t || ': nothing for anon, authenticated, PUBLIC',
      not has_table_privilege('anon', 'screening_v2.' || t, 'select, insert, update, delete, truncate, references, trigger')
      and not has_table_privilege('authenticated', 'screening_v2.' || t, 'select, insert, update, delete, truncate, references, trigger')
      and not exists (select 1 from information_schema.role_table_grants g
                       where g.table_schema = 'screening_v2' and g.table_name = t and g.grantee = 'PUBLIC'));
    perform _r1_int_tests.assert('I1 ' || t || ': service_role never deletes, truncates or references',
      has_table_privilege('service_role', 'screening_v2.' || t, 'select')
      and not has_table_privilege('service_role', 'screening_v2.' || t, 'delete')
      and not has_table_privilege('service_role', 'screening_v2.' || t, 'truncate')
      and not has_table_privilege('service_role', 'screening_v2.' || t, 'references')
      and not has_table_privilege('service_role', 'screening_v2.' || t, 'trigger'));
  end loop;
  perform _r1_int_tests.assert('I1 service_role write grants are exactly the API''s',
    not has_table_privilege('service_role', 'screening_v2.r1_integrity_bindings', 'insert')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_bindings', 'update')
    and has_table_privilege('service_role', 'screening_v2.r1_integrity_flags', 'insert, update')
    and has_table_privilege('service_role', 'screening_v2.r1_integrity_interventions', 'insert, update')
    and has_table_privilege('service_role', 'screening_v2.r1_integrity_reviews', 'insert')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_reviews', 'update')
    and has_table_privilege('service_role', 'screening_v2.r1_integrity_candidate_map', 'insert')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_candidate_map', 'update')
    and has_table_privilege('service_role', 'screening_v2.r1_integrity_health', 'insert, update'));

  foreach f in array array['r1_integrity_guard_insert()', 'r1_integrity_flag_update_rule()',
                           'r1_integrity_intervention_update_rule()', 'r1_integrity_append_only()',
                           'erase_r1_integrity_rows()'] loop
    perform _r1_int_tests.assert('I1 trigger function ' || f || ': definer, pinned path, no EXECUTE',
      (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure)
      and not has_function_privilege('anon', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('authenticated', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
  end loop;
  foreach f in array array['r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz)',
                           'r1_integrity_claim_ask(uuid, integer, integer, timestamptz)',
                           'r1_integrity_set_rules(jsonb, uuid)'] loop
    perform _r1_int_tests.assert('I1 ' || f || ': service_role only, definer, pinned path',
      (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure)
      and has_function_privilege('service_role', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('anon', 'screening_v2.' || f, 'execute')
      and not has_function_privilege('authenticated', 'screening_v2.' || f, 'execute'));
  end loop;
  perform _r1_int_tests.assert('I1 the triggers are in place and enabled',
    (select count(*) from pg_trigger g join pg_class c on c.oid = g.tgrelid
      where not g.tgisinternal and g.tgenabled = 'O'
        and g.tgname in ('trg_r1_integrity_flags_guard', 'trg_r1_integrity_interventions_guard',
                         'trg_r1_integrity_reviews_guard', 'trg_r1_integrity_health_guard',
                         'trg_r1_integrity_candidate_map_guard', 'trg_r1_integrity_flags_update_rule',
                         'trg_r1_integrity_interventions_update_rule', 'trg_r1_integrity_reviews_append_only',
                         'trg_r1_integrity_candidate_map_append_only', 'trg_erase_r1_integrity_rows')) = 10);
  perform _r1_int_tests.assert('I1 r1_settings.integrity_rules: jsonb, nullable, null in the row',
    (select c.data_type = 'jsonb' and c.is_nullable = 'YES' from information_schema.columns c
      where c.table_schema = 'screening_v2' and c.table_name = 'r1_settings' and c.column_name = 'integrity_rules')
    and (select s.integrity_rules is null from screening_v2.r1_settings s where s.singleton));
  perform _r1_int_tests.raises('I1 integrity_rules must be an object',
    $q$update screening_v2.r1_settings set integrity_rules = '[1]'::jsonb where singleton$q$, '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I2. r1_integrity_bind
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_int_tests.booking(1);
  bot uuid := _r1_int_tests.id(30, 1);
  other_bot uuid := _r1_int_tests.id(30, 2);
  t timestamptz := '2026-12-14T10:29:00Z';
  res jsonb;
begin
  res := screening_v2.r1_integrity_bind(b, bot, true, null, t);
  perform _r1_int_tests.assert('I2 the first new socket gets epoch 1', res = '{"status":"ok","epoch":1}'::jsonb, res::text);
  res := screening_v2.r1_integrity_bind(b, bot, true, null, t);
  perform _r1_int_tests.assert('I2 a second new socket gets epoch 2', res = '{"status":"ok","epoch":2}'::jsonb, res::text);
  res := screening_v2.r1_integrity_bind(b, bot, null, 2, t);
  perform _r1_int_tests.assert('I2 a re-bind of the current epoch keeps it', res = '{"status":"ok","epoch":2}'::jsonb, res::text);
  res := screening_v2.r1_integrity_bind(b, bot, false, 1, t);
  perform _r1_int_tests.assert('I2 an old epoch is stale', res ->> 'status' = 'stale_epoch', res::text);
  res := screening_v2.r1_integrity_bind(b, other_bot, null, 2, t);
  perform _r1_int_tests.assert('I2 the current epoch for another bot is stale', res ->> 'status' = 'stale_epoch', res::text);
  res := screening_v2.r1_integrity_bind(b, bot, true, 2, t);
  perform _r1_int_tests.assert('I2 both new_socket and epoch: invalid', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.r1_integrity_bind(b, bot, false, null, t);
  perform _r1_int_tests.assert('I2 neither new_socket nor epoch: invalid', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.r1_integrity_bind(_r1_int_tests.id(20, 99), bot, null, 1, t);
  perform _r1_int_tests.assert('I2 an epoch re-bind of a booking never bound is stale', res ->> 'status' = 'stale_epoch', res::text);
  res := screening_v2.r1_integrity_bind(b, other_bot, true, null, t);
  perform _r1_int_tests.assert('I2 a new socket for a replaced bot rises and records the bot',
    res = '{"status":"ok","epoch":3}'::jsonb
    and (select x.recall_bot_id = other_bot from screening_v2.r1_integrity_bindings x where x.booking_id = b), res::text);
  perform _r1_int_tests.raises('I2 a new socket for an unknown booking fails its foreign key',
    format('select screening_v2.r1_integrity_bind(%L, %L, true, null, now())', _r1_int_tests.id(20, 98), bot), '23503');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I3. Flags
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(3);
  b uuid := _r1_int_tests.booking(3);
  bot uuid := _r1_int_tests.id(30, 3);
  f uuid;
  g uuid;
  d uuid := _r1_int_tests.id(40, 3);
begin
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());  -- epoch 2
  f := _r1_int_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 2, 'detection_id', d));
  perform _r1_int_tests.assert('I3 a live flag of the current epoch is stored; flag8 and evidence_frames derived',
    (select x.flag8 = substr(x.id::text, 1, 8) and x.evidence_frames = 0 and x.post_call_status = 'none'
            and x.lexy is null and x.ask_claimed_at is null
       from screening_v2.r1_integrity_flags x where x.id = f));
  perform _r1_int_tests.raises('I3 an old epoch is fenced on insert',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('booking_id', b, 'epoch', 1)), 'P0001', 'r1_integrity_stale_epoch');
  perform _r1_int_tests.raises('I3 a future epoch is fenced on insert',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('booking_id', b, 'epoch', 3)), 'P0001', 'r1_integrity_stale_epoch');
  perform _r1_int_tests.raises('I3 an epoch for a booking with no lease is fenced',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('booking_id', _r1_int_tests.booking(4), 'epoch', 1)), 'P0001', 'r1_integrity_stale_epoch');
  g := _r1_int_tests.flag(s, jsonb_build_object('booking_id', b, 'rule_id', 'participant_joined', 'engine', 'events',
                                                'participant_role', 'host', 'participant_id', 7));
  perform _r1_int_tests.assert('I3 an API-made flag (no epoch) is stored', g is not null);
  perform _r1_int_tests.raises('I3 the same detection id twice',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('detection_id', d)), '23505');
  perform _r1_int_tests.raises('I3 an unknown rule',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"rule_id":"face_absent_x"}'), '23514');
  perform _r1_int_tests.raises('I3 an unknown engine',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"engine":"gpu"}'), '23514');
  perform _r1_int_tests.raises('I3 mode off is never stored',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"mode":"off"}'), '23514');
  perform _r1_int_tests.raises('I3 R2: a rule other than candidate_unclear needs a participant',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"participant_id":null}'), '23514');
  perform _r1_int_tests.raises('I3 R2: candidate_unclear has no participant',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"rule_id":"candidate_unclear","engine":"events","participant_role":"provisional","participant_id":5}'), '23514');
  perform _r1_int_tests.raises('I3 R2: candidate_unclear is provisional',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"rule_id":"candidate_unclear","engine":"events","participant_role":"candidate","participant_id":null}'), '23514');
  perform _r1_int_tests.assert('I3 R2: candidate_unclear stored with no participant, provisional',
    _r1_int_tests.flag(s, '{"rule_id":"candidate_unclear","engine":"events","participant_role":"provisional","participant_id":null}') is not null);
  perform _r1_int_tests.raises('I3 an end before the start',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"ended_at":"2026-12-14T10:39:00+00:00"}'), '23514');
  perform _r1_int_tests.raises('I3 measured must be an object',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, '{"measured":[1]}'), '23514');
  perform _r1_int_tests.raises('I3 measured is under 4 KB',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('measured', jsonb_build_object('k', repeat('x', 4100)))), '23514');
  perform _r1_int_tests.raises('I3 a post-call flag carries no epoch',
    format('select _r1_int_tests.flag(%L, %L::jsonb)', s, jsonb_build_object('origin', 'post_call', 'epoch', 2, 'booking_id', b)), '23514');

  -- The narrow update rule.
  update screening_v2.r1_integrity_flags set ended_at = '2026-12-14T10:41:00+00:00', measured = '{"absent_ratio": 0.97}'
   where id = f;
  perform _r1_int_tests.assert('I3 the end and its final measured are set once',
    (select x.ended_at = '2026-12-14T10:41:00+00:00' and x.measured = '{"absent_ratio": 0.97}'::jsonb
       from screening_v2.r1_integrity_flags x where x.id = f));
  perform _r1_int_tests.raises('I3 the end never changes again',
    format('update screening_v2.r1_integrity_flags set ended_at = %L where id = %L', '2026-12-14T10:42:00+00:00', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 measured never changes without the end',
    format('update screening_v2.r1_integrity_flags set measured = %L where id = %L', '{"x":1}', g), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 the rule never changes',
    format('update screening_v2.r1_integrity_flags set rule_id = %L where id = %L', 'faces_multiple', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 the start never changes',
    format('update screening_v2.r1_integrity_flags set started_at = now() where id = %L', f), 'P0001', 'r1_integrity_flag_immutable');
  update screening_v2.r1_integrity_flags set evidence_mask = 5 where id = f;
  perform _r1_int_tests.assert('I3 stills: bits gained, evidence_frames is their count',
    (select x.evidence_mask = 5 and x.evidence_frames = 2 from screening_v2.r1_integrity_flags x where x.id = f));
  perform _r1_int_tests.raises('I3 stills: a bit is never lost',
    format('update screening_v2.r1_integrity_flags set evidence_mask = 4 where id = %L', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 stills: at most three',
    format('update screening_v2.r1_integrity_flags set evidence_mask = 15 where id = %L', f), '23514');
  update screening_v2.r1_integrity_flags set ask_claimed_at = now(), lexy = 'asked', lexy_at = now() where id = f;
  perform _r1_int_tests.raises('I3 Lexy''s decision is set once',
    format('update screening_v2.r1_integrity_flags set lexy = %L, lexy_at = now() where id = %L', 'push_failed', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 the ask claim is set once',
    format('update screening_v2.r1_integrity_flags set ask_claimed_at = now() + interval %L where id = %L', '1 minute', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 a decision word needs its time',
    format('update screening_v2.r1_integrity_flags set lexy = %L where id = %L', 'none', g), '23514');
  update screening_v2.r1_integrity_flags set lexy_cleared_at = now() where id = f;
  perform _r1_int_tests.raises('I3 the clear is set once',
    format('update screening_v2.r1_integrity_flags set lexy_cleared_at = now() + interval %L where id = %L', '1 minute', f), 'P0001', 'r1_integrity_flag_immutable');
  update screening_v2.r1_integrity_flags set post_call_status = 'pending' where id = f;
  update screening_v2.r1_integrity_flags set post_call_status = 'confirmed', post_call_detection_id = gen_random_uuid() where id = f;
  perform _r1_int_tests.raises('I3 the post-call status only moves forward',
    format('update screening_v2.r1_integrity_flags set post_call_status = %L where id = %L', 'pending', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 the post-call link is set once',
    format('update screening_v2.r1_integrity_flags set post_call_detection_id = gen_random_uuid() where id = %L', f), 'P0001', 'r1_integrity_flag_immutable');
  perform _r1_int_tests.raises('I3 the booking link never moves to another booking',
    format('update screening_v2.r1_integrity_flags set booking_id = %L where id = %L', _r1_int_tests.id(20, 4), f), 'P0001', 'r1_integrity_flag_immutable');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I4. Interventions
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(5);
  f uuid := _r1_int_tests.flag(s);
  f2 uuid := _r1_int_tests.flag(s, '{"rule_id":"faces_multiple"}');
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  f8 text := (select x.flag8 from screening_v2.r1_integrity_flags x where x.id = f);
  f28 text := (select x.flag8 from screening_v2.r1_integrity_flags x where x.id = f2);
begin
  -- The watcher's after-check first, then the worker's report.
  insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, after_check, liveness_response, after_check_at)
  values (s, r, f, f8, 'face_absent', 'resolved', null, now());
  update screening_v2.r1_integrity_interventions
     set outcome = 'spoken', line_turn_index = 41, reply_turn_indexes = '{42}', asked_at = now(),
         spoken_at = now(), neutral_answer_used = false, reported_at = now()
   where session_id = s and flag8 = f8;
  perform _r1_int_tests.assert('I4 either side first: the after-check, then the report',
    (select x.outcome = 'spoken' and x.after_check = 'resolved' and x.reply_turn_indexes = '{42}'
       from screening_v2.r1_integrity_interventions x where x.session_id = s and x.flag8 = f8));
  perform _r1_int_tests.raises('I4 the report is set once',
    format('update screening_v2.r1_integrity_interventions set outcome = %L where session_id = %L and flag8 = %L', 'cap', s, f8), 'P0001', 'r1_integrity_intervention_immutable');
  perform _r1_int_tests.raises('I4 the after-check is set once',
    format('update screening_v2.r1_integrity_interventions set after_check = %L, after_check_at = now() where session_id = %L and flag8 = %L', 'persisted', s, f8), 'P0001', 'r1_integrity_intervention_immutable');
  perform _r1_int_tests.raises('I4 one row per (session, flag8)',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id) values (%L, %L, %L, %L, %L)', s, r, f, f8, 'face_absent'), '23505');
  -- The worker's report first, then the after-check.
  insert into screening_v2.r1_integrity_interventions
    (session_id, round_id, flag_id, flag8, rule_id, outcome, line_turn_index, reply_turn_indexes, asked_at, spoken_at, neutral_answer_used, reported_at)
  values (s, r, f2, f28, 'faces_multiple', 'spoken', null, '{}', now(), now(), true, now());
  update screening_v2.r1_integrity_interventions set after_check = 'persisted', liveness_response = 'unknown', after_check_at = now()
   where session_id = s and flag8 = f28;
  perform _r1_int_tests.assert('I4 either side first: the report (R4: spoken with no line index), then the after-check',
    (select x.line_turn_index is null and x.after_check = 'persisted' and x.liveness_response = 'unknown'
       from screening_v2.r1_integrity_interventions x where x.session_id = s and x.flag8 = f28));
  perform _r1_int_tests.raises('I4 a line index only with spoken',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, outcome, line_turn_index, reply_turn_indexes, asked_at, neutral_answer_used, reported_at) values (%L, %L, %L, %L, %L, %L, 3, %L, now(), false, now())',
           s, r, _r1_int_tests.flag(s), 'abcdef01', 'face_absent', 'cap', '{}'), '23514');
  perform _r1_int_tests.raises('I4 at most three reply indexes',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, outcome, reply_turn_indexes, asked_at, neutral_answer_used, reported_at) values (%L, %L, %L, %L, %L, %L, %L, now(), false, now())',
           s, r, _r1_int_tests.flag(s), 'abcdef02', 'face_absent', 'spoken', '{1,2,3,4}'), '23514');
  perform _r1_int_tests.raises('I4 the report arrives whole',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, outcome) values (%L, %L, %L, %L, %L, %L)',
           s, r, _r1_int_tests.flag(s), 'abcdef03', 'face_absent', 'spoken'), '23514');
  perform _r1_int_tests.raises('I4 a liveness response only with an after-check',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, liveness_response) values (%L, %L, %L, %L, %L, %L)',
           s, r, _r1_int_tests.flag(s), 'abcdef04', 'face_absent', 'done'), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I5. Reviews and the candidate map: append-only
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(6);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  f uuid := _r1_int_tests.flag(s);
  b uuid := _r1_int_tests.booking(6);
  bot uuid := _r1_int_tests.id(30, 6);
begin
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, note, reviewed_by)
  values (f, s, r, 'concern', 'looked away', _r1_int_tests.id(1, 1));
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by)
  values (f, s, r, 'no_concern', _r1_int_tests.id(1, 1));
  perform _r1_int_tests.assert('I5 reviews: append-only rows, the latest wins',
    (select count(*) = 2 from screening_v2.r1_integrity_reviews x where x.flag_id = f));
  perform _r1_int_tests.raises('I5 a review is never updated',
    format('update screening_v2.r1_integrity_reviews set decision = %L where flag_id = %L', 'unclear', f), 'P0001', 'r1_integrity_append_only');
  perform _r1_int_tests.raises('I5 a review decision is closed',
    format('insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by) values (%L, %L, %L, %L, %L)', f, s, r, 'guilty', _r1_int_tests.id(1, 1)), '23514');
  perform _r1_int_tests.raises('I5 a note is at most 1000 characters',
    format('insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, note, reviewed_by) values (%L, %L, %L, %L, %L, %L)', f, s, r, 'unclear', repeat('n', 1001), _r1_int_tests.id(1, 1)), '23514');

  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, session_id, epoch, participant_id, role, decided_by, at)
  values (b, bot, null, 1, 101, 'candidate', 'rule', now());
  perform _r1_int_tests.raises('I5 a candidate-map row is never updated',
    format('update screening_v2.r1_integrity_candidate_map set role = %L where booking_id = %L', 'other', b), 'P0001', 'r1_integrity_append_only');
  perform _r1_int_tests.raises('I5 a candidate-map row of another epoch is fenced',
    format('insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, epoch, participant_id, role, decided_by, at) values (%L, %L, 2, 101, %L, %L, now())', b, bot, 'candidate', 'rule'), 'P0001', 'r1_integrity_stale_epoch');
  perform _r1_int_tests.raises('I5 a candidate-map row needs its epoch',
    format('insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, epoch, participant_id, role, decided_by, at) values (%L, %L, null, 101, %L, %L, now())', b, bot, 'candidate', 'rule'), 'P0001', 'r1_integrity_stale_epoch');
  perform _r1_int_tests.raises('I5 a candidate-map decision is closed',
    format('insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, epoch, participant_id, role, decided_by, at) values (%L, %L, 1, 101, %L, %L, now())', b, bot, 'candidate', 'guess'), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I6. Health
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_int_tests.booking(7);
  bot uuid := _r1_int_tests.id(30, 7);
begin
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());  -- epoch 2
  insert into screening_v2.r1_integrity_health (booking_id, epoch, status, connects) values (b, 2, 'bound', 1);
  insert into screening_v2.r1_integrity_health (booking_id, epoch, status, frames_decoded) values (b, 1, 'lost', 900);
  perform _r1_int_tests.assert('I6 one row per (booking, epoch); an older epoch''s final counters are kept',
    (select count(*) = 2 from screening_v2.r1_integrity_health x where x.booking_id = b));
  perform _r1_int_tests.raises('I6 a second row of one (booking, epoch)',
    format('insert into screening_v2.r1_integrity_health (booking_id, epoch, status) values (%L, 2, %L)', b, 'bound'), '23505');
  perform _r1_int_tests.raises('I6 a future epoch is refused',
    format('insert into screening_v2.r1_integrity_health (booking_id, epoch, status) values (%L, 3, %L)', b, 'bound'), 'P0001', 'r1_integrity_stale_epoch');
  perform _r1_int_tests.raises('I6 counters are non-negative',
    format('update screening_v2.r1_integrity_health set decode_errors = -1 where booking_id = %L', b), '23514');
  perform _r1_int_tests.raises('I6 a percentage is at most 100',
    format('update screening_v2.r1_integrity_health set cam_share_ge_720_pct = 101 where booking_id = %L', b), '23514');
  perform _r1_int_tests.raises('I6 the enrolment word is closed',
    format('update screening_v2.r1_integrity_health set face_enrol = %L where booking_id = %L', 'maybe', b), '23514');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I7. r1_integrity_claim_ask
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(8);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  a1 uuid := _r1_int_tests.flag(s);
  a2 uuid := _r1_int_tests.flag(s);
  a3 uuid := _r1_int_tests.flag(s);
  other uuid := _r1_int_tests.flag(s, '{"rule_id":"faces_multiple"}');
  v1 uuid := _r1_int_tests.flag(s, '{"rule_id":"voice_mismatch"}');
  v2 uuid := _r1_int_tests.flag(s, '{"rule_id":"face_mismatch"}');
  t timestamptz := '2026-12-14T10:40:00Z';
  w text;
  reported uuid;
begin
  w := screening_v2.r1_integrity_claim_ask(a1, 2, 180, t);
  perform _r1_int_tests.assert('I7 the first ask of a rule is claimed', w = 'claimed', w);
  w := screening_v2.r1_integrity_claim_ask(a1, 2, 180, t);
  perform _r1_int_tests.assert('I7 a claim is never made twice', w = 'duplicate', w);
  w := screening_v2.r1_integrity_claim_ask(a2, 2, 180, t + interval '60 seconds');
  perform _r1_int_tests.assert('I7 within the cooldown: refused', w = 'cooldown', w);
  w := screening_v2.r1_integrity_claim_ask(a2, 2, 180, t + interval '181 seconds');
  perform _r1_int_tests.assert('I7 past the cooldown: claimed', w = 'claimed', w);
  w := screening_v2.r1_integrity_claim_ask(a3, 2, 0, t + interval '900 seconds');
  perform _r1_int_tests.assert('I7 at max_per_interview: capped', w = 'capped', w);
  w := screening_v2.r1_integrity_claim_ask(other, 2, 180, t);
  perform _r1_int_tests.assert('I7 another rule has its own count', w = 'claimed', w);
  w := screening_v2.r1_integrity_claim_ask(v1, 1, 0, t);
  perform _r1_int_tests.assert('I7 the same-person group: the first claim', w = 'claimed', w);
  w := screening_v2.r1_integrity_claim_ask(v2, 5, 0, t + interval '1 hour');
  perform _r1_int_tests.assert('I7 the same-person group shares one count, at most one', w = 'capped', w);
  w := screening_v2.r1_integrity_claim_ask(gen_random_uuid(), 2, 0, t);
  perform _r1_int_tests.assert('I7 an unknown flag', w = 'not_found', w);
  -- A flag the worker reported on counts even without a claim (its claim write was lost).
  reported := _r1_int_tests.flag(s, '{"rule_id":"still_face_in_view"}');
  insert into screening_v2.r1_integrity_interventions
    (session_id, round_id, flag_id, flag8, rule_id, outcome, reply_turn_indexes, asked_at, neutral_answer_used, reported_at)
  select s, r, x.id, x.flag8, 'still_face_in_view', 'spoken', '{}', now(), false, now()
    from screening_v2.r1_integrity_flags x
   where x.id = reported;
  w := screening_v2.r1_integrity_claim_ask(_r1_int_tests.flag(s, '{"rule_id":"still_face_in_view"}'), 1, 0, t);
  perform _r1_int_tests.assert('I7 a reported intervention counts towards the cap', w = 'capped', w);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I8. r1_integrity_set_rules
-- ---------------------------------------------------------------------------------------------
do $$
declare
  v jsonb;
begin
  v := screening_v2.r1_integrity_set_rules('{"face_absent": {"enabled": false}}'::jsonb, _r1_int_tests.id(1, 1));
  perform _r1_int_tests.assert('I8 the first rules on a null document', v = '{"face_absent": {"enabled": false}}'::jsonb, v::text);
  v := screening_v2.r1_integrity_set_rules('{"faces_multiple": {"enabled": true}}'::jsonb, _r1_int_tests.id(1, 1));
  perform _r1_int_tests.assert('I8 a partial update keeps the other rules',
    v = '{"face_absent": {"enabled": false}, "faces_multiple": {"enabled": true}}'::jsonb, v::text);
  v := screening_v2.r1_integrity_set_rules('{"face_absent": {"enabled": true}}'::jsonb, _r1_int_tests.id(1, 1));
  perform _r1_int_tests.assert('I8 a rule sent again replaces its value',
    v -> 'face_absent' = '{"enabled": true}'::jsonb and v ? 'faces_multiple', v::text);
  perform _r1_int_tests.assert('I8 the write is the admin''s (updated_by)',
    (select x.updated_by = _r1_int_tests.id(1, 1) from screening_v2.r1_settings x where x.singleton));
  perform _r1_int_tests.raises('I8 a non-object is refused',
    format('select screening_v2.r1_integrity_set_rules(%L::jsonb, %L)', '[1]', _r1_int_tests.id(1, 1)), 'P0001', 'r1_integrity_rules_invalid');
  perform _r1_int_tests.raises('I8 the admin is required',
    format('select screening_v2.r1_integrity_set_rules(%L::jsonb, null)', '{}'), 'P0001', 'r1_integrity_rules_invalid');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I9. The erase
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(9);
  keep uuid := _r1_int_tests.attempt(10);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  b uuid := _r1_int_tests.booking(9);
  bot uuid := _r1_int_tests.id(30, 9);
  f uuid;
  kf uuid;
begin
  perform _r1_int_tests.recording(s);
  perform _r1_int_tests.recording(keep);
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  f := _r1_int_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1));
  kf := _r1_int_tests.flag(keep);
  insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, after_check, after_check_at)
  select s, r, f, x.flag8, 'face_absent', 'unknown', now() from screening_v2.r1_integrity_flags x where x.id = f;
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by)
  values (f, s, r, 'concern', _r1_int_tests.id(1, 1));
  insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, session_id, epoch, participant_id, role, decided_by, at)
  values (b, bot, s, 1, 101, 'candidate', 'rule', now());
  insert into screening_v2.r1_integrity_health (booking_id, epoch, session_id, status) values (b, 1, s, 'bound');

  update screening_v2.interview_round_recordings
     set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now()
   where session_id = s;
  perform _r1_int_tests.assert('I9 the tombstone deletes every integrity row of the session',
    not exists (select 1 from screening_v2.r1_integrity_flags x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_interventions x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_reviews x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_candidate_map x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_health x where x.session_id = s));
  perform _r1_int_tests.assert('I9 and nothing of another session',
    exists (select 1 from screening_v2.r1_integrity_flags x where x.id = kf));
  perform _r1_int_tests.raises('I9 an erased attempt refuses a new flag',
    format('select _r1_int_tests.flag(%L)', s), 'P0001', 'r1_integrity_erased');
  perform _r1_int_tests.raises('I9 an erased attempt refuses a review',
    format('insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by) values (%L, %L, %L, %L, %L)', kf, s, r, 'concern', _r1_int_tests.id(1, 1)), 'P0001', 'r1_integrity_erased');
  perform _r1_int_tests.raises('I9 an erased attempt refuses health',
    format('insert into screening_v2.r1_integrity_health (booking_id, epoch, session_id, status) values (%L, 1, %L, %L)', b, s, 'bound'), 'P0001', 'r1_integrity_erased');
  perform _r1_int_tests.raises('I9 an erased attempt refuses a candidate-map row',
    format('insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, session_id, epoch, participant_id, role, decided_by, at) values (%L, %L, %L, 1, 5, %L, %L, now())', b, bot, s, 'other', 'rule'), 'P0001', 'r1_integrity_erased');

  -- An erase ASKED for (not done yet) refuses too.
  update screening_v2.interview_round_recordings set delete_requested_at = now() where session_id = keep;
  perform _r1_int_tests.raises('I9 an erase-requested attempt refuses a new flag',
    format('select _r1_int_tests.flag(%L)', keep), 'P0001', 'r1_integrity_erased');
  perform _r1_int_tests.raises('I9 an erase-requested attempt refuses an intervention',
    format('insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, after_check, after_check_at) select %L, a.round_id, %L, x.flag8, %L, %L, now() from screening_v2.interview_round_attempts a, screening_v2.r1_integrity_flags x where a.session_id = %L and x.id = %L',
           keep, kf, 'face_absent', 'unknown', keep, kf), 'P0001', 'r1_integrity_erased');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I10. Cascades
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(11);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  b uuid := _r1_int_tests.booking(11);
  bot uuid := _r1_int_tests.id(30, 11);
  f uuid;
begin
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  f := _r1_int_tests.flag(s, jsonb_build_object('booking_id', b, 'epoch', 1));
  insert into screening_v2.r1_integrity_health (booking_id, epoch, session_id, status) values (b, 1, s, 'bound');
  insert into screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, epoch, participant_id, role, decided_by, at)
  values (b, bot, 1, 101, 'candidate', 'rule', now());
  delete from screening_v2.r1_meet_bookings where id = b;
  perform _r1_int_tests.assert('I10 a booking going: flags and health keep their rows (link nulled); lease and map go',
    (select x.booking_id is null from screening_v2.r1_integrity_flags x where x.id = f)
    and (select x.booking_id is null from screening_v2.r1_integrity_health x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_bindings x where x.booking_id = b)
    and not exists (select 1 from screening_v2.r1_integrity_candidate_map x where x.booking_id = b));
  insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, after_check, after_check_at)
  select s, r, f, x.flag8, 'face_absent', 'unknown', now() from screening_v2.r1_integrity_flags x where x.id = f;
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by)
  values (f, s, r, 'unclear', _r1_int_tests.id(1, 1));
  delete from screening_v2.call_sessions where id = s;
  perform _r1_int_tests.assert('I10 the attempt going (its session deleted) removes flags, interventions and reviews',
    not exists (select 1 from screening_v2.r1_integrity_flags x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_interventions x where x.session_id = s)
    and not exists (select 1 from screening_v2.r1_integrity_reviews x where x.session_id = s));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I11. Behavioural privileges
-- ---------------------------------------------------------------------------------------------
do $$
declare
  s uuid := _r1_int_tests.attempt(12);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  f uuid := _r1_int_tests.flag(s);
  b uuid := _r1_int_tests.booking(12);
  t text;
begin
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by)
  values (f, s, r, 'concern', _r1_int_tests.id(1, 1));
  foreach t in array array['r1_integrity_bindings', 'r1_integrity_flags', 'r1_integrity_interventions',
                           'r1_integrity_reviews', 'r1_integrity_health', 'r1_integrity_candidate_map'] loop
    perform _r1_int_tests.raises_as('anon', 'I11 ' || t || ' is closed', format('select * from screening_v2.%I', t), '42501');
    perform _r1_int_tests.raises_as('authenticated', 'I11 ' || t || ' is closed', format('select * from screening_v2.%I', t), '42501');
    perform _r1_int_tests.raises_as('service_role', 'I11 ' || t || ' is never deleted from by the API', format('delete from screening_v2.%I', t), '42501');
    perform _r1_int_tests.works_as('service_role', 'I11 ' || t || ' is readable by the API', format('select * from screening_v2.%I', t));
  end loop;
  perform _r1_int_tests.raises_as('service_role', 'I11 the lease is written only by r1_integrity_bind',
    format('insert into screening_v2.r1_integrity_bindings (booking_id, recall_bot_id, epoch, bound_at) values (%L, gen_random_uuid(), 1, now())', b), '42501');
  perform _r1_int_tests.raises_as('service_role', 'I11 a review is never updated by the API',
    format('update screening_v2.r1_integrity_reviews set note = %L where flag_id = %L', 'x', f), '42501');
  perform _r1_int_tests.works_as('service_role', 'I11 the API stores a flag',
    format('select _r1_int_tests.flag(%L)', s));
  perform _r1_int_tests.works_as('service_role', 'I11 the API binds',
    format('select screening_v2.r1_integrity_bind(%L, gen_random_uuid(), true, null, now())', b));
  perform _r1_int_tests.works_as('service_role', 'I11 the API claims an ask',
    format('select screening_v2.r1_integrity_claim_ask(%L, 2, 0, now())', f));
  perform _r1_int_tests.raises_as('anon', 'I11 bind is closed', format('select screening_v2.r1_integrity_bind(%L, gen_random_uuid(), true, null, now())', b), '42501');
  perform _r1_int_tests.raises_as('authenticated', 'I11 claim_ask is closed', format('select screening_v2.r1_integrity_claim_ask(%L, 2, 0, now())', f), '42501');
  perform _r1_int_tests.raises_as('authenticated', 'I11 set_rules is closed', format('select screening_v2.r1_integrity_set_rules(%L::jsonb, %L)', '{}', _r1_int_tests.id(1, 1)), '42501');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I12. 0219 r1_integrity_utterances
-- ---------------------------------------------------------------------------------------------
-- Catalog posture.
do $$
begin
  perform _r1_int_tests.assert('I12 r1_integrity_utterances exists with RLS on and no policy',
    (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'screening_v2' and c.relname = 'r1_integrity_utterances')
    and not exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = 'r1_integrity_utterances'));
  perform _r1_int_tests.assert('I12 r1_integrity_utterances: nothing for anon, authenticated, PUBLIC',
    not has_table_privilege('anon', 'screening_v2.r1_integrity_utterances', 'select, insert, update, delete, truncate, references, trigger')
    and not has_table_privilege('authenticated', 'screening_v2.r1_integrity_utterances', 'select, insert, update, delete, truncate, references, trigger')
    and not exists (select 1 from information_schema.role_table_grants g
                     where g.table_schema = 'screening_v2' and g.table_name = 'r1_integrity_utterances' and g.grantee = 'PUBLIC'));
  perform _r1_int_tests.assert('I12 r1_integrity_utterances: service_role SELECT and INSERT only',
    has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'select, insert')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'update')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'delete')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'truncate')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'references')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_utterances', 'trigger'));
  perform _r1_int_tests.assert('I12 trigger function r1_integrity_utterance_guard_insert(): definer, pinned path, no EXECUTE',
    (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
       from pg_proc p where p.oid = 'screening_v2.r1_integrity_utterance_guard_insert()'::regprocedure)
    and not has_function_privilege('anon', 'screening_v2.r1_integrity_utterance_guard_insert()', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_integrity_utterance_guard_insert()', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_integrity_utterance_guard_insert()', 'execute'));
  perform _r1_int_tests.assert('I12 the guard, append-only and erase triggers are in place and enabled',
    (select count(*) from pg_trigger g join pg_class c on c.oid = g.tgrelid
      where not g.tgisinternal and g.tgenabled = 'O'
        and ((c.relname = 'r1_integrity_utterances'
              and g.tgname in ('trg_r1_integrity_utterances_guard', 'trg_r1_integrity_utterances_append_only'))
             or (c.relname = 'interview_round_recordings' and g.tgname = 'trg_erase_r1_integrity_rows'))) = 3);
  perform _r1_int_tests.assert('I12 erase_r1_integrity_rows deletes the utterances (and still the 0173 tables)',
    (select position('delete from screening_v2.r1_integrity_utterances where session_id = new.session_id' in p.prosrc) > 0
            and position('delete from screening_v2.r1_integrity_flags where session_id = new.session_id' in p.prosrc) > 0
            and position('delete from screening_v2.r1_integrity_health where session_id = new.session_id' in p.prosrc) > 0
       from pg_proc p where p.oid = 'screening_v2.erase_r1_integrity_rows()'::regprocedure));
end;
$$;

-- The CHECKs, the idempotency key, append-only.
do $$
declare
  s uuid := _r1_int_tests.attempt(13);
  other uuid := _r1_int_tests.attempt(18);
  own_flag uuid;
  other_flag uuid;
  u uuid;
begin
  u := _r1_int_tests.utterance(s);
  perform _r1_int_tests.assert('I12 her face line is stored; interrupted defaults to false, created_at is set',
    (select x.kind = 'face_first' and x.speaker = 'bot' and x.source = 'generated' and x.flag_id is null
            and x.interrupted = false and x.created_at is not null
       from screening_v2.r1_integrity_utterances x where x.id = u));
  perform _r1_int_tests.assert('I12 a held candidate turn is stored with no text and no source',
    _r1_int_tests.utterance(s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":11,"text":null,"source":null,"played_ms":null}') is not null);
  perform _r1_int_tests.assert('I12 every bot kind is accepted, at the turn bounds and at 400 characters',
    _r1_int_tests.utterance(s, jsonb_build_object('kind', 'face_repeat', 'transcript_turn_index', 0, 'source', 'fixed', 'text', repeat('a', 400))) is not null
    and _r1_int_tests.utterance(s, '{"kind":"face_past","transcript_turn_index":100000,"source":"frozen"}') is not null
    and _r1_int_tests.utterance(s, '{"kind":"face_answer","transcript_turn_index":12}') is not null
    and _r1_int_tests.utterance(s, '{"kind":"face_ack","transcript_turn_index":13,"interrupted":true,"played_ms":0}') is not null
    and _r1_int_tests.utterance(s, '{"kind":"video_stopped","transcript_turn_index":14,"spoken_at":null,"played_ms":null}') is not null
    and _r1_int_tests.utterance(s, '{"kind":"second_person_ask","transcript_turn_index":15,"episode_id":"ask-2"}') is not null
    and _r1_int_tests.utterance(s, '{"kind":"step_out","transcript_turn_index":16,"episode_id":"5f0c2a1e-7b9d-4e21-8a40-2b1c9d0e3f47"}') is not null);

  perform _r1_int_tests.raises('I12 a candidate row carries no text',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":20,"source":null}'), '23514');
  perform _r1_int_tests.raises('I12 a candidate row carries no source',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":21,"text":null}'), '23514');
  perform _r1_int_tests.raises('I12 her line needs its text',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":22,"text":null}'), '23514');
  perform _r1_int_tests.raises('I12 her line is never empty',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":23,"text":""}'), '23514');
  perform _r1_int_tests.raises('I12 her line needs its source',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":24,"source":null}'), '23514');
  perform _r1_int_tests.raises('I12 the source is closed',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":25,"source":"pool"}'), '23514');
  perform _r1_int_tests.raises('I12 her text is at most 400 characters',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, jsonb_build_object('transcript_turn_index', 26, 'text', repeat('a', 401))), '23514');
  perform _r1_int_tests.raises('I12 an unknown kind',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":27,"kind":"face_lecture"}'), '23514');
  perform _r1_int_tests.raises('I12 an unknown speaker',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":28,"speaker":"other"}'), '23514');
  perform _r1_int_tests.raises('I12 a held turn is the candidate''s, never hers',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":29,"kind":"candidate_held"}'), '23514');
  perform _r1_int_tests.raises('I12 a candidate row is only a held turn',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":30,"speaker":"candidate","text":null,"source":null}'), '23514');
  perform _r1_int_tests.raises('I12 a turn index below 0',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":-1}'), '23514');
  perform _r1_int_tests.raises('I12 a turn index above 100000',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":100001}'), '23514');
  perform _r1_int_tests.raises('I12 played_ms is never negative',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":31,"played_ms":-1}'), '23514');
  perform _r1_int_tests.raises('I12 played_ms is at most one hour (3600000)',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":31,"played_ms":3600001}'), '23514');
  perform _r1_int_tests.raises('I12 an episode id is bounded (64 characters)',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, jsonb_build_object('transcript_turn_index', 32, 'episode_id', repeat('e', 65))), '23514');
  perform _r1_int_tests.raises('I12 an episode id is never empty',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":33,"episode_id":""}'), '23514');
  perform _r1_int_tests.raises('I12 an episode id is required',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":34,"episode_id":null}'), '23502');
  perform _r1_int_tests.raises('I12 a flag id must be a real flag',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, jsonb_build_object('transcript_turn_index', 35, 'flag_id', gen_random_uuid())), '23503');

  -- The idempotency key: one row per (session, speaker, turn index).
  perform _r1_int_tests.raises('I12 the same (session, speaker, turn index) twice',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"kind":"face_repeat","episode_id":"ep-2"}'), '23505');
  perform _r1_int_tests.assert('I12 the same turn index with the other speaker is its own row',
    _r1_int_tests.utterance(s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":10,"text":null,"source":null}') is not null);
  perform _r1_int_tests.assert('I12 rows of the session read back in turn order through the index columns',
    (select array_agg(x.transcript_turn_index order by x.transcript_turn_index, x.speaker)
       from screening_v2.r1_integrity_utterances x where x.session_id = s)
    = array[0, 10, 10, 11, 12, 13, 14, 15, 16, 100000]);

  -- Append-only.
  perform _r1_int_tests.raises('I12 an utterance is never updated',
    format('update screening_v2.r1_integrity_utterances set interrupted = true where id = %L', u), 'P0001', 'r1_integrity_append_only');
  perform _r1_int_tests.raises('I12 an utterance''s text is never rewritten',
    format('update screening_v2.r1_integrity_utterances set text = %L where id = %L', 'something else', u), 'P0001', 'r1_integrity_append_only');

  -- The flag link: only a flag of the same session (another session's erase would cascade into this row).
  own_flag := _r1_int_tests.flag(s);
  other_flag := _r1_int_tests.flag(other);
  perform _r1_int_tests.raises('I12 a flag of another session is refused',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, jsonb_build_object('transcript_turn_index', 36, 'flag_id', other_flag)),
    'P0001', 'r1_integrity_flag_mismatch');
  u := _r1_int_tests.utterance(s, jsonb_build_object('transcript_turn_index', 37, 'flag_id', own_flag));
  perform _r1_int_tests.assert('I12 a flag of the same session is accepted',
    (select x.flag_id = own_flag from screening_v2.r1_integrity_utterances x where x.id = u));
  u := _r1_int_tests.utterance(s, '{"transcript_turn_index":38,"flag_id":null}');
  perform _r1_int_tests.assert('I12 no flag is accepted',
    (select x.flag_id is null from screening_v2.r1_integrity_utterances x where x.id = u));
  perform _r1_int_tests.assert('I12 the other session''s flag link is accepted for its own session',
    _r1_int_tests.utterance(other, jsonb_build_object('flag_id', other_flag)) is not null);
end;
$$;

-- The erase: the tombstone leaves no row of the session in ANY r1_integrity_* table with a session_id
-- (challenge finding 8: a later migration that replaces the erase must keep every delete).
do $$
declare
  s uuid := _r1_int_tests.attempt(14);
  keep uuid := _r1_int_tests.attempt(15);
  r uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = s);
  f uuid;
  ku uuid;
  t text;
  n bigint;
  tables integer := 0;
begin
  perform _r1_int_tests.recording(s);
  perform _r1_int_tests.recording(keep);
  f := _r1_int_tests.flag(s);
  insert into screening_v2.r1_integrity_interventions (session_id, round_id, flag_id, flag8, rule_id, after_check, after_check_at)
  select s, r, f, x.flag8, 'face_absent', 'unknown', now() from screening_v2.r1_integrity_flags x where x.id = f;
  insert into screening_v2.r1_integrity_reviews (flag_id, session_id, round_id, decision, reviewed_by)
  values (f, s, r, 'concern', _r1_int_tests.id(1, 1));
  perform _r1_int_tests.utterance(s, jsonb_build_object('flag_id', f));
  perform _r1_int_tests.utterance(s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":11,"text":null,"source":null}');
  perform _r1_int_tests.utterance(s, '{"kind":"face_repeat","transcript_turn_index":12,"episode_id":"ep-no-flag"}');
  ku := _r1_int_tests.utterance(keep);

  update screening_v2.interview_round_recordings
     set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now()
   where session_id = s;
  perform _r1_int_tests.assert('I12 the tombstone deletes every utterance of the session',
    not exists (select 1 from screening_v2.r1_integrity_utterances x where x.session_id = s));
  for t in
    select c.relname::text
      from pg_class c
      join pg_namespace ns on ns.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'session_id' and not a.attisdropped
     where ns.nspname = 'screening_v2' and c.relkind in ('r', 'p') and c.relname like 'r1\_integrity\_%'
     order by 1
  loop
    execute format('select count(*) from screening_v2.%I where session_id = $1', t) into n using s;
    perform _r1_int_tests.assert('I12 the tombstone leaves no row of the session in ' || t, n = 0, n::text);
    tables := tables + 1;
  end loop;
  -- Not vacuous: the five 0173 session tables, 0174's jobs and 0219's utterances at least.
  perform _r1_int_tests.assert('I12 the erase check covered every r1_integrity_* table with a session_id', tables >= 7, tables::text);
  perform _r1_int_tests.assert('I12 and nothing of another session',
    exists (select 1 from screening_v2.r1_integrity_utterances x where x.id = ku));
  perform _r1_int_tests.raises('I12 an erased attempt refuses an utterance',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"transcript_turn_index":40}'), 'P0001', 'r1_integrity_erased');
  update screening_v2.interview_round_recordings set delete_requested_at = now() where session_id = keep;
  perform _r1_int_tests.raises('I12 an erase-requested attempt refuses an utterance',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', keep, '{"transcript_turn_index":41}'), 'P0001', 'r1_integrity_erased');
end;
$$;

-- Cascades and privileges.
do $$
declare
  s uuid := _r1_int_tests.attempt(16);
  p uuid := _r1_int_tests.attempt(17);
  f uuid;
  u uuid;
begin
  f := _r1_int_tests.flag(s);
  perform _r1_int_tests.utterance(s, jsonb_build_object('flag_id', f));
  perform _r1_int_tests.utterance(s, '{"kind":"candidate_held","speaker":"candidate","transcript_turn_index":11,"text":null,"source":null}');
  delete from screening_v2.call_sessions where id = s;
  perform _r1_int_tests.assert('I12 the attempt going (its session deleted) removes its utterances',
    not exists (select 1 from screening_v2.r1_integrity_utterances x where x.session_id = s));

  u := _r1_int_tests.utterance(p);
  perform _r1_int_tests.raises_as('anon', 'I12 r1_integrity_utterances is closed', 'select * from screening_v2.r1_integrity_utterances', '42501');
  perform _r1_int_tests.raises_as('authenticated', 'I12 r1_integrity_utterances is closed', 'select * from screening_v2.r1_integrity_utterances', '42501');
  perform _r1_int_tests.raises_as('anon', 'I12 r1_integrity_utterances takes no insert',
    format('insert into screening_v2.r1_integrity_utterances (session_id, round_id, episode_id, kind, speaker, transcript_turn_index, text, source) select %L, a.round_id, %L, %L, %L, 50, %L, %L from screening_v2.interview_round_attempts a where a.session_id = %L',
           p, 'ep-1', 'face_first', 'bot', 'Could you move back into view?', 'generated', p), '42501');
  perform _r1_int_tests.raises_as('authenticated', 'I12 r1_integrity_utterances takes no insert',
    format('insert into screening_v2.r1_integrity_utterances (session_id, round_id, episode_id, kind, speaker, transcript_turn_index, text, source) values (%L, %L, %L, %L, %L, 51, %L, %L)',
           p, (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p), 'ep-1', 'face_first', 'bot', 'Could you move back into view?', 'generated'), '42501');
  perform _r1_int_tests.raises_as('service_role', 'I12 r1_integrity_utterances is never deleted from by the API',
    'delete from screening_v2.r1_integrity_utterances', '42501');
  perform _r1_int_tests.raises_as('service_role', 'I12 r1_integrity_utterances is never updated by the API',
    format('update screening_v2.r1_integrity_utterances set interrupted = true where id = %L', u), '42501');
  perform _r1_int_tests.works_as('service_role', 'I12 r1_integrity_utterances is readable by the API',
    'select * from screening_v2.r1_integrity_utterances');
  perform _r1_int_tests.works_as('service_role', 'I12 the API stores an utterance',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', p, '{"transcript_turn_index":52}'));
  -- The API's idempotent post: a retried row is a no-op, never an error and never a second row. The
  -- check runs inside the role switch (works_as undoes everything after it).
  perform _r1_int_tests.works_as('service_role', 'I12 a retried post (ON CONFLICT DO NOTHING) succeeds and leaves one row',
    format($q$do $x$
begin
  insert into screening_v2.r1_integrity_utterances (session_id, round_id, episode_id, kind, speaker, transcript_turn_index, text, source)
  values (%1$L, %2$L, 'ep-9', 'face_first', 'bot', 53, 'first post', 'generated')
  on conflict (session_id, speaker, transcript_turn_index) do nothing;
  insert into screening_v2.r1_integrity_utterances (session_id, round_id, episode_id, kind, speaker, transcript_turn_index, text, source)
  values (%1$L, %2$L, 'ep-9', 'face_first', 'bot', 53, 'retried post', 'generated')
  on conflict (session_id, speaker, transcript_turn_index) do nothing;
  if (select count(*) from screening_v2.r1_integrity_utterances x
       where x.session_id = %1$L and x.speaker = 'bot' and x.transcript_turn_index = 53) <> 1
     or (select x.text from screening_v2.r1_integrity_utterances x
          where x.session_id = %1$L and x.speaker = 'bot' and x.transcript_turn_index = 53) <> 'first post' then
    raise exception 'the retried post did not leave exactly the first row';
  end if;
end
$x$ $q$, p, (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p)));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I13. 0221 r1_integrity_scene_notes
-- ---------------------------------------------------------------------------------------------
-- A kept scene note (0221) with sensible defaults; p_cols override any column.
create function _r1_int_tests.scene_note(p_session uuid, p_cols jsonb default '{}'::jsonb) returns uuid
language plpgsql as $$
declare
  v_id uuid;
  v_round uuid := (select a.round_id from screening_v2.interview_round_attempts a where a.session_id = p_session);
  v_row jsonb := jsonb_build_object(
    'session_id', p_session, 'round_id', v_round, 'note_id', '1-1', 'epoch', 1, 'reason', 'look',
    'note', '{"faces":"1","glasses":"yes","confidence":"high"}'::jsonb,
    'frame_key', 'r1/' || v_round::text || '/' || p_session::text || '/integrity/scene-1-1.jpg',
    'frame_bytes', 41000, 'model', 'deepseek-vl', 'latency_ms', 1800, 'tokens_in', 900, 'tokens_out', 60) || p_cols;
begin
  insert into screening_v2.r1_integrity_scene_notes
    (session_id, round_id, note_id, epoch, reason, note, frame_key, frame_bytes, model, latency_ms, tokens_in, tokens_out)
  values ((v_row ->> 'session_id')::uuid, (v_row ->> 'round_id')::uuid, v_row ->> 'note_id', (v_row ->> 'epoch')::integer,
          v_row ->> 'reason', v_row -> 'note', v_row ->> 'frame_key', (v_row ->> 'frame_bytes')::integer, v_row ->> 'model',
          (v_row ->> 'latency_ms')::integer, (v_row ->> 'tokens_in')::integer, (v_row ->> 'tokens_out')::integer)
  returning id into v_id;
  return v_id;
end;
$$;
grant execute on function _r1_int_tests.scene_note(uuid, jsonb) to service_role;

-- An utterance row with 0221's two columns (the 0219 helper names only 0219's).
create function _r1_int_tests.scene_utterance(p_session uuid, p_kind text, p_turn integer, p_note_id text, p_subject text) returns uuid
language plpgsql as $$
declare
  v_id uuid;
begin
  insert into screening_v2.r1_integrity_utterances
    (session_id, round_id, episode_id, kind, speaker, transcript_turn_index, text, source, note_id, subject)
  select p_session, a.round_id, 'scene-1', p_kind, 'bot', p_turn, 'Nice glasses, by the way.', 'generated', p_note_id, p_subject
    from screening_v2.interview_round_attempts a where a.session_id = p_session
  returning id into v_id;
  return v_id;
end;
$$;

-- Catalog posture.
do $$
begin
  perform _r1_int_tests.assert('I13 r1_integrity_scene_notes exists with RLS on and no policy',
    (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'screening_v2' and c.relname = 'r1_integrity_scene_notes')
    and not exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = 'r1_integrity_scene_notes'));
  perform _r1_int_tests.assert('I13 r1_integrity_scene_notes: nothing for anon, authenticated, PUBLIC',
    not has_table_privilege('anon', 'screening_v2.r1_integrity_scene_notes', 'select, insert, update, delete, truncate, references, trigger')
    and not has_table_privilege('authenticated', 'screening_v2.' || 'r1_integrity_scene_notes', 'select, insert, update, delete, truncate, references, trigger')
    and not exists (select 1 from information_schema.role_table_grants g
                     where g.table_schema = 'screening_v2' and g.table_name = 'r1_integrity_scene_notes' and g.grantee = 'PUBLIC'));
  perform _r1_int_tests.assert('I13 r1_integrity_scene_notes: service_role SELECT and INSERT only',
    has_table_privilege('service_role', 'screening_v2.r1_integrity_scene_notes', 'select, insert')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_scene_notes', 'update')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_scene_notes', 'delete')
    and not has_table_privilege('service_role', 'screening_v2.r1_integrity_scene_notes', 'truncate'));
  perform _r1_int_tests.assert('I13 trigger function r1_integrity_scene_note_guard_insert(): definer, pinned path, no EXECUTE',
    (select p.prosecdef and p.proconfig = array['search_path=pg_catalog, screening_v2']
       from pg_proc p where p.oid = 'screening_v2.r1_integrity_scene_note_guard_insert()'::regprocedure)
    and not has_function_privilege('anon', 'screening_v2.r1_integrity_scene_note_guard_insert()', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_integrity_scene_note_guard_insert()', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_integrity_scene_note_guard_insert()', 'execute'));
  perform _r1_int_tests.assert('I13 the erase function keeps only its pinned search_path',
    (select p.prosecdef and p.proconfig = array['search_path=pg_catalog, screening_v2']
       from pg_proc p where p.oid = 'screening_v2.erase_r1_integrity_rows()'::regprocedure));
  perform _r1_int_tests.assert('I13 the guard and append-only triggers are in place and enabled',
    (select count(*) from pg_trigger g join pg_class c on c.oid = g.tgrelid
      where not g.tgisinternal and g.tgenabled = 'O' and c.relname = 'r1_integrity_scene_notes'
        and g.tgname in ('trg_r1_integrity_scene_notes_guard', 'trg_r1_integrity_scene_notes_append_only')) = 2);
  perform _r1_int_tests.assert('I13 0219''s inline kind check is gone and chk_r1_integrity_utterances_kind is in place',
    not exists (select 1 from pg_constraint k where k.conrelid = 'screening_v2.r1_integrity_utterances'::regclass
                 and k.conname = 'r1_integrity_utterances_kind_check')
    and exists (select 1 from pg_constraint k where k.conrelid = 'screening_v2.r1_integrity_utterances'::regclass
                 and k.conname = 'chk_r1_integrity_utterances_kind'));
  perform _r1_int_tests.assert('I13 erase_r1_integrity_rows deletes the scene notes (and still every earlier table)',
    (select position('delete from screening_v2.r1_integrity_scene_notes where session_id = new.session_id' in p.prosrc) > 0
            and position('delete from screening_v2.r1_integrity_utterances where session_id = new.session_id' in p.prosrc) > 0
            and position('delete from screening_v2.r1_integrity_flags where session_id = new.session_id' in p.prosrc) > 0
            and position('delete from screening_v2.r1_integrity_health where session_id = new.session_id' in p.prosrc) > 0
       from pg_proc p where p.oid = 'screening_v2.erase_r1_integrity_rows()'::regprocedure));
end;
$$;

-- The CHECKs, the key, append-only, and the utterance kinds and pairings.
do $$
declare
  s uuid := _r1_int_tests.attempt(30);
  n uuid;
begin
  n := _r1_int_tests.scene_note(s);
  perform _r1_int_tests.assert('I13 a kept note is stored with created_at',
    (select x.note_id = '1-1' and x.frame_bytes = 41000 and x.created_at is not null
       from screening_v2.r1_integrity_scene_notes x where x.id = n));
  perform _r1_int_tests.assert('I13 every reason and the bounds are accepted',
    _r1_int_tests.scene_note(s, '{"note_id":"1-2","reason":"first","frame_bytes":307200,"latency_ms":60000,"tokens_in":100000,"tokens_out":10000}') is not null
    and _r1_int_tests.scene_note(s, '{"note_id":"1-3","reason":"periodic","frame_bytes":1,"latency_ms":0,"tokens_in":0,"tokens_out":0}') is not null
    and _r1_int_tests.scene_note(s, '{"note_id":"1-4","reason":"change"}') is not null
    and _r1_int_tests.scene_note(s, '{"note_id":"123456-654321","reason":"second_person"}') is not null);
  perform _r1_int_tests.raises('I13 the same (session, note id) twice',
    format('select _r1_int_tests.scene_note(%L)', s), '23505');
  perform _r1_int_tests.raises('I13 a malformed note id',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1_9"}'), '23514');
  perform _r1_int_tests.raises('I13 an unknown reason',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","reason":"idle"}'), '23514');
  perform _r1_int_tests.raises('I13 an epoch below 1',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","epoch":0}'), '23514');
  perform _r1_int_tests.raises('I13 the note is an object',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","note":["glasses"]}'), '23514');
  perform _r1_int_tests.raises('I13 the note is at most 2 KB',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, jsonb_build_object('note_id', '1-9', 'note', jsonb_build_object('pad', (select string_agg(md5(i::text), '') from generate_series(1, 80) i)))), '23514');
  perform _r1_int_tests.raises('I13 a frame is at most 307200 bytes',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","frame_bytes":307201}'), '23514');
  perform _r1_int_tests.raises('I13 a frame is at least 1 byte',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","frame_bytes":0}'), '23514');
  perform _r1_int_tests.raises('I13 tokens_out is at most 10000',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-9","tokens_out":10001}'), '23514');
  perform _r1_int_tests.raises('I13 a model name is at most 64 characters',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, jsonb_build_object('note_id', '1-9', 'model', repeat('m', 65))), '23514');
  perform _r1_int_tests.raises('I13 a scene note is never updated',
    format('update screening_v2.r1_integrity_scene_notes set model = %L where id = %L', 'other', n), 'P0001', 'r1_integrity_append_only');

  -- The two new utterance kinds and their pairings.
  perform _r1_int_tests.assert('I13 a compliment with its note and subject is stored',
    _r1_int_tests.scene_utterance(s, 'compliment', 60, '1-1', 'glasses') is not null);
  perform _r1_int_tests.assert('I13 a scene answer with or without note and subject is stored',
    _r1_int_tests.scene_utterance(s, 'scene_answer', 61, '1-1', 'top') is not null
    and _r1_int_tests.scene_utterance(s, 'scene_answer', 62, null, null) is not null);
  perform _r1_int_tests.assert('I13 a second-person ask and a step-out may carry a note id',
    _r1_int_tests.scene_utterance(s, 'second_person_ask', 63, '1-2', null) is not null
    and _r1_int_tests.scene_utterance(s, 'step_out', 64, '1-3', null) is not null);
  perform _r1_int_tests.raises('I13 a compliment without a subject is refused',
    format('select _r1_int_tests.scene_utterance(%L, %L, 65, %L, null)', s, 'compliment', '1-1'), '23514');
  perform _r1_int_tests.raises('I13 a compliment without a note id is refused',
    format('select _r1_int_tests.scene_utterance(%L, %L, 66, null, %L)', s, 'compliment', 'hair'), '23514');
  perform _r1_int_tests.raises('I13 a face line carries no note id',
    format('select _r1_int_tests.scene_utterance(%L, %L, 67, %L, null)', s, 'face_first', '1-1'), '23514');
  perform _r1_int_tests.raises('I13 a second-person ask carries no subject',
    format('select _r1_int_tests.scene_utterance(%L, %L, 68, %L, %L)', s, 'second_person_ask', '1-1', 'glasses'), '23514');
  perform _r1_int_tests.raises('I13 an unknown subject',
    format('select _r1_int_tests.scene_utterance(%L, %L, 69, %L, %L)', s, 'compliment', '1-1', 'skin'), '23514');
  perform _r1_int_tests.raises('I13 a malformed utterance note id',
    format('select _r1_int_tests.scene_utterance(%L, %L, 70, %L, %L)', s, 'compliment', 'x-1', 'glasses'), '23514');
end;
$$;

-- The erase: the tombstone removes the scene notes and leaves no row of the session in ANY
-- screening_v2.r1_integrity_% table that has a session_id column (found through information_schema).
do $$
declare
  s uuid := _r1_int_tests.attempt(31);
  keep uuid := _r1_int_tests.attempt(32);
  kn uuid;
  t text;
  n bigint;
  tables integer := 0;
begin
  perform _r1_int_tests.recording(s);
  perform _r1_int_tests.recording(keep);
  perform _r1_int_tests.scene_note(s);
  perform _r1_int_tests.scene_note(s, '{"note_id":"1-2"}');
  perform _r1_int_tests.scene_utterance(s, 'compliment', 10, '1-1', 'glasses');
  perform _r1_int_tests.utterance(s, '{"transcript_turn_index":11}');
  perform _r1_int_tests.flag(s);
  kn := _r1_int_tests.scene_note(keep);

  update screening_v2.interview_round_recordings
     set status = 'deleted', deleted_at = now(), delete_reason = 'consent_withdrawn', updated_at = now()
   where session_id = s;
  perform _r1_int_tests.assert('I13 the erase removes the scene notes',
    not exists (select 1 from screening_v2.r1_integrity_scene_notes x where x.session_id = s));
  for t in
    select distinct c.table_name::text
      from information_schema.columns c
      join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name
     where c.table_schema = 'screening_v2' and c.column_name = 'session_id'
       and c.table_name like 'r1\_integrity\_%' and tb.table_type = 'BASE TABLE'
     order by 1
  loop
    execute format('select count(*) from screening_v2.%I where session_id = $1', t) into n using s;
    perform _r1_int_tests.assert('I13 the tombstone leaves no row of the session in ' || t, n = 0, n::text);
    tables := tables + 1;
  end loop;
  -- Not vacuous: the five 0173 session tables, 0174's jobs, 0219's utterances and 0221's notes at least.
  perform _r1_int_tests.assert('I13 the erase check covered every r1_integrity_* table with a session_id', tables >= 8, tables::text);
  perform _r1_int_tests.assert('I13 and nothing of another session',
    exists (select 1 from screening_v2.r1_integrity_scene_notes x where x.id = kn));
  perform _r1_int_tests.raises('I13 an erased attempt refuses a scene note',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', s, '{"note_id":"1-7"}'), 'P0001', 'r1_integrity_erased');
  update screening_v2.interview_round_recordings set delete_requested_at = now() where session_id = keep;
  perform _r1_int_tests.raises('I13 an erase-requested attempt refuses a scene note',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', keep, '{"note_id":"1-8"}'), 'P0001', 'r1_integrity_erased');
end;
$$;

-- Cascades and privileges.
do $$
declare
  s uuid := _r1_int_tests.attempt(33);
  p uuid := _r1_int_tests.attempt(34);
begin
  perform _r1_int_tests.scene_note(s);
  delete from screening_v2.call_sessions where id = s;
  perform _r1_int_tests.assert('I13 the attempt going (its session deleted) removes its scene notes',
    not exists (select 1 from screening_v2.r1_integrity_scene_notes x where x.session_id = s));

  perform _r1_int_tests.scene_note(p);
  perform _r1_int_tests.raises_as('anon', 'I13 r1_integrity_scene_notes is closed', 'select * from screening_v2.r1_integrity_scene_notes', '42501');
  perform _r1_int_tests.raises_as('authenticated', 'I13 r1_integrity_scene_notes is closed', 'select * from screening_v2.r1_integrity_scene_notes', '42501');
  perform _r1_int_tests.raises_as('service_role', 'I13 r1_integrity_scene_notes is never deleted from by the API',
    'delete from screening_v2.r1_integrity_scene_notes', '42501');
  perform _r1_int_tests.raises_as('service_role', 'I13 r1_integrity_scene_notes is never updated by the API',
    'update screening_v2.r1_integrity_scene_notes set model = ''x''', '42501');
  perform _r1_int_tests.works_as('service_role', 'I13 the API stores a kept note',
    format('select _r1_int_tests.scene_note(%L, %L::jsonb)', p, '{"note_id":"2-1"}'));
  perform _r1_int_tests.works_as('service_role', 'I13 a retried still-done (ON CONFLICT DO NOTHING) succeeds',
    format($q$insert into screening_v2.r1_integrity_scene_notes (session_id, round_id, note_id, epoch, reason, note, frame_key, frame_bytes, model, latency_ms, tokens_in, tokens_out)
select %1$L, a.round_id, '1-1', 1, 'look', '{}'::jsonb, 'k', 1, 'm', 0, 0, 0 from screening_v2.interview_round_attempts a where a.session_id = %1$L
on conflict (session_id, note_id) do nothing$q$, p));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- I14. 0224 identity speaks: three utterance kinds and r1_integrity_health.identity_stats
-- ---------------------------------------------------------------------------------------------
-- Catalog: the swapped kind CHECK and the new column with its named CHECK.
do $$
declare
  k text;
  v_def text := (select pg_get_constraintdef(c.oid) from pg_constraint c
                  where c.conrelid = 'screening_v2.r1_integrity_utterances'::regclass
                    and c.conname = 'chk_r1_integrity_utterances_kind');
begin
  perform _r1_int_tests.assert('I14 chk_r1_integrity_utterances_kind is in place and 0219''s inline kind check is gone',
    v_def is not null
    and not exists (select 1 from pg_constraint c where c.conrelid = 'screening_v2.r1_integrity_utterances'::regclass
                     and c.conname = 'r1_integrity_utterances_kind_check'), coalesce(v_def, 'no constraint'));
  foreach k in array array['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
                           'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment',
                           'identity_first', 'identity_repeat', 'identity_ack']
  loop
    perform _r1_int_tests.assert('I14 the kind CHECK lists ' || k, strpos(v_def, '''' || k || '''') > 0, v_def);
  end loop;
  perform _r1_int_tests.assert('I14 r1_integrity_health.identity_stats is a nullable jsonb column',
    (select c.data_type = 'jsonb' and c.is_nullable = 'YES' from information_schema.columns c
      where c.table_schema = 'screening_v2' and c.table_name = 'r1_integrity_health' and c.column_name = 'identity_stats'));
  perform _r1_int_tests.assert('I14 chk_r1_integrity_health_identity_stats is in place',
    exists (select 1 from pg_constraint c where c.conrelid = 'screening_v2.r1_integrity_health'::regclass
             and c.conname = 'chk_r1_integrity_health_identity_stats' and c.contype = 'c'));
  perform _r1_int_tests.assert('I14 service_role reads, inserts and updates identity_stats (the 0173 table grant)',
    has_column_privilege('service_role', 'screening_v2.r1_integrity_health', 'identity_stats', 'select, insert, update'));
end;
$$;

-- The three identity kinds are her lines; everything else about them is refused.
do $$
declare
  s uuid := _r1_int_tests.attempt(40);
begin
  perform _r1_int_tests.assert('I14 an identity_first row is stored',
    _r1_int_tests.utterance(s, '{"kind":"identity_first","episode_id":"id-face-1-1","transcript_turn_index":20}') is not null);
  perform _r1_int_tests.assert('I14 an identity_repeat row is stored',
    _r1_int_tests.utterance(s, '{"kind":"identity_repeat","episode_id":"id-voice-2-1","transcript_turn_index":22}') is not null);
  perform _r1_int_tests.assert('I14 an identity_ack row is stored',
    _r1_int_tests.utterance(s, '{"kind":"identity_ack","episode_id":"id-lips-3-1","transcript_turn_index":24}') is not null);
  perform _r1_int_tests.assert('I14 the three identity rows are her lines of the session',
    (select count(*) = 3 and bool_and(u.speaker = 'bot' and u.text is not null and u.source is not null)
       from screening_v2.r1_integrity_utterances u
      where u.session_id = s and u.kind in ('identity_first', 'identity_repeat', 'identity_ack')));
  perform _r1_int_tests.raises('I14 an unknown kind is refused by the kind CHECK',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s, '{"kind":"identity_bogus","transcript_turn_index":26}'),
    '23514', 'chk_r1_integrity_utterances_kind');
  perform _r1_int_tests.raises('I14 an identity kind is never a candidate row',
    format('select _r1_int_tests.utterance(%L, %L::jsonb)', s,
      '{"kind":"identity_first","speaker":"candidate","text":null,"source":null,"transcript_turn_index":27}'), '23514');
  perform _r1_int_tests.raises('I14 an identity line carries no note id',
    format('select _r1_int_tests.scene_utterance(%L, %L, 28, %L, null)', s, 'identity_first', '1-1'), '23514');
  perform _r1_int_tests.raises('I14 an identity line carries no subject',
    format('select _r1_int_tests.scene_utterance(%L, %L, 30, null, %L)', s, 'identity_ack', 'glasses'), '23514');
end;
$$;

-- identity_stats: null, or an object of at most 4096 bytes as text; on insert and on update.
do $$
declare
  b uuid := _r1_int_tests.booking(14);
  bot uuid := _r1_int_tests.id(30, 14);
  -- jsonb's text form of {"pad": "<n x>"} is n + 11 bytes.
  at_cap jsonb := jsonb_build_object('pad', repeat('x', 4085));
  over_cap jsonb := jsonb_build_object('pad', repeat('x', 4086));
  bad text;
begin
  perform _r1_int_tests.assert('I14 the fixtures are exactly 4096 and 4097 bytes as identity_stats::text',
    octet_length(at_cap::text) = 4096 and octet_length(over_cap::text) = 4097,
    octet_length(at_cap::text)::text || ' / ' || octet_length(over_cap::text)::text);
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());
  insert into screening_v2.r1_integrity_health (booking_id, epoch, status, identity_stats) values (b, 1, 'bound', at_cap);
  perform _r1_int_tests.assert('I14 an object of exactly 4096 bytes is accepted on insert',
    (select octet_length(x.identity_stats::text) = 4096 from screening_v2.r1_integrity_health x where x.booking_id = b and x.epoch = 1));
  perform screening_v2.r1_integrity_bind(b, bot, true, null, now());  -- epoch 2
  perform _r1_int_tests.raises('I14 an object of 4097 bytes is refused on insert',
    format('insert into screening_v2.r1_integrity_health (booking_id, epoch, status, identity_stats) values (%L, 2, %L, %L::jsonb)',
      b, 'bound', over_cap::text), '23514', 'chk_r1_integrity_health_identity_stats');
  insert into screening_v2.r1_integrity_health (booking_id, epoch, status) values (b, 2, 'bound');
  perform _r1_int_tests.assert('I14 a row without identity_stats is accepted (null)',
    (select x.identity_stats is null from screening_v2.r1_integrity_health x where x.booking_id = b and x.epoch = 2));
  perform _r1_int_tests.raises('I14 an object of 4097 bytes is refused on update',
    format('update screening_v2.r1_integrity_health set identity_stats = %L::jsonb where booking_id = %L and epoch = 2', over_cap::text, b),
    '23514', 'chk_r1_integrity_health_identity_stats');
  update screening_v2.r1_integrity_health set identity_stats = at_cap where booking_id = b and epoch = 2;
  perform _r1_int_tests.assert('I14 an object of exactly 4096 bytes is accepted on update',
    (select octet_length(x.identity_stats::text) = 4096 from screening_v2.r1_integrity_health x where x.booking_id = b and x.epoch = 2));
  foreach bad in array array['[1, 2]', '"voice"', '42', 'true', 'null']
  loop
    perform _r1_int_tests.raises('I14 identity_stats that is not an object is refused: ' || bad,
      format('update screening_v2.r1_integrity_health set identity_stats = %L::jsonb where booking_id = %L and epoch = 2', bad, b),
      '23514', 'chk_r1_integrity_health_identity_stats');
  end loop;
  update screening_v2.r1_integrity_health set identity_stats = '{}'::jsonb where booking_id = b and epoch = 1;
  update screening_v2.r1_integrity_health set identity_stats = null where booking_id = b and epoch = 2;
  perform _r1_int_tests.assert('I14 an empty object and a SQL null are accepted on update',
    (select count(*) = 2 from screening_v2.r1_integrity_health x
      where x.booking_id = b and ((x.epoch = 1 and x.identity_stats = '{}'::jsonb) or (x.epoch = 2 and x.identity_stats is null))));
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _r1_int_tests.passed;
  raise notice 'R1 INTEGRITY: % assertions passed', n;
end;
$$;

rollback;
