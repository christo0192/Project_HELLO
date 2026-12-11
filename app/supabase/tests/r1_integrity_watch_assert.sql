-- 0175 (M044 S03): what each Recall bot streams to the integrity watcher, and its pre-wake, run for
-- real.
--
-- Executed by scripts/test-r1-meet.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   W1 catalog posture: RLS on with no policy; anon / authenticated / PUBLIC have nothing; service_role
--      has SELECT and INSERT of exactly the four columns it writes, never UPDATE, DELETE or TRUNCATE;
--      the trigger function has no EXECUTE for anyone; r1_integrity_prewake_mark is service_role only.
--   W2 the row: the CHECKs (video only with a stream, no pre-wake without a stream), insert once.
--   W3 r1_integrity_prewake_mark: running, ok (final), failed, kept, no_stream, not_found, invalid.
--   W4 the update rule: nothing changes outside r1_integrity_prewake_mark.
--   W5 the cascade: a booking going removes its bots.
--   W6 behavioural privilege proof as anon, authenticated and service_role.
--
-- Fixture ids live in 7e000000-0000-4000-8000-<kind:4><n:8>; no real data.

begin;

create schema _r1_watch_tests;

create function _r1_watch_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'R1 WATCH FAIL: % (%)', p_label, p_detail;
  end if;
  raise notice 'R1 WATCH PASS: %', p_label;
end;
$$;

create function _r1_watch_tests.raises(p_label text, p_sql text, p_sqlstate text, p_message text default null)
returns void language plpgsql as $$
declare
  v_state text;
  v_message text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    perform _r1_watch_tests.assert(p_label || ' (rejected with ' || p_sqlstate || ')',
      v_state = p_sqlstate and (p_message is null or strpos(v_message, p_message) > 0),
      'got ' || v_state || ': ' || v_message);
    return;
  end;
  raise exception 'R1 WATCH FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _r1_watch_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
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
    raise exception 'r1 watch raises_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
  end;
  if not v_switched then
    raise exception 'R1 WATCH FAIL: % (could not switch to role %: %)', p_label, p_role, v_state;
  end if;
  if v_accepted then
    raise exception 'R1 WATCH FAIL: % as % (statement was accepted)', p_label, p_role;
  end if;
  perform _r1_watch_tests.assert(p_label || ' as ' || p_role || ' (rejected with ' || p_sqlstate || ')',
    v_state = p_sqlstate and current_user = v_before, 'got ' || coalesce(v_state, 'null') || ' as ' || current_user);
end;
$$;

create function _r1_watch_tests.works_as(p_role text, p_label text, p_sql text)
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
    raise exception 'r1 watch works_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = message_text;
  end;
  perform _r1_watch_tests.assert(p_label || ' as ' || p_role, v_done and current_user = v_before, coalesce(v_state, 'null'));
end;
$$;

create function _r1_watch_tests.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7e000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- A booking row (an unmatched Ashby booking: the bots table only needs it to exist).
create function _r1_watch_tests.booking(p_n integer) returns uuid
language plpgsql as $$
declare
  v_id uuid := _r1_watch_tests.id(20, p_n);
begin
  insert into screening_v2.r1_meet_bookings
  select * from jsonb_populate_record(null::screening_v2.r1_meet_bookings, jsonb_build_object(
    'id', v_id,
    'ashby_interview_event_id', _r1_watch_tests.id(21, p_n),
    'ashby_schedule_id', _r1_watch_tests.id(22, p_n)::text,
    'ashby_application_id', _r1_watch_tests.id(23, p_n)::text,
    'ashby_interview_stage_id', _r1_watch_tests.id(24, p_n)::text,
    'ashby_interview_id', _r1_watch_tests.id(25, p_n)::text,
    'ashby_scheduled_by_user_id', _r1_watch_tests.id(26, 1)::text,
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

-- ---------------------------------------------------------------------------------------------
-- W1. Catalog posture
-- ---------------------------------------------------------------------------------------------
do $$
declare
  v_role text;
begin
  perform _r1_watch_tests.assert('W1 RLS is on',
    (select c.relrowsecurity from pg_class c where c.oid = 'screening_v2.r1_integrity_bots'::regclass));
  perform _r1_watch_tests.assert('W1 no policy',
    not exists (select 1 from pg_policy p where p.polrelid = 'screening_v2.r1_integrity_bots'::regclass));
  foreach v_role in array array['anon', 'authenticated'] loop
    perform _r1_watch_tests.assert('W1 ' || v_role || ' has no table privilege',
      not has_table_privilege(v_role, 'screening_v2.r1_integrity_bots', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'));
    perform _r1_watch_tests.assert('W1 ' || v_role || ' cannot run the mark',
      not has_function_privilege(v_role, 'screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz)', 'EXECUTE'));
  end loop;
  perform _r1_watch_tests.assert('W1 service_role reads',
    has_table_privilege('service_role', 'screening_v2.r1_integrity_bots', 'SELECT'));
  perform _r1_watch_tests.assert('W1 service_role never updates, deletes or truncates',
    not has_table_privilege('service_role', 'screening_v2.r1_integrity_bots', 'UPDATE, DELETE, TRUNCATE'));
  perform _r1_watch_tests.assert('W1 service_role inserts exactly the four columns',
    (select array_agg(a.attname::text order by a.attname::text)
       from pg_attribute a
      where a.attrelid = 'screening_v2.r1_integrity_bots'::regclass and a.attnum > 0 and not a.attisdropped
        and has_column_privilege('service_role', 'screening_v2.r1_integrity_bots', a.attname, 'INSERT'))
      = array['booking_id', 'recall_bot_id', 'watch_stream', 'watch_video']);
  perform _r1_watch_tests.assert('W1 service_role runs the mark',
    has_function_privilege('service_role', 'screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz)', 'EXECUTE'));
  perform _r1_watch_tests.assert('W1 nobody runs the trigger function',
    not has_function_privilege('service_role', 'screening_v2.r1_integrity_bot_update_rule()', 'EXECUTE')
    and not has_function_privilege('anon', 'screening_v2.r1_integrity_bot_update_rule()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'screening_v2.r1_integrity_bot_update_rule()', 'EXECUTE'));
  perform _r1_watch_tests.assert('W1 both functions are security definer with a pinned search_path',
    (select bool_and(p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2'])
       from pg_proc p
      where p.oid in ('screening_v2.r1_integrity_bot_update_rule()'::regprocedure,
                      'screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz)'::regprocedure)));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- W2. The row
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_watch_tests.booking(1);
begin
  insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video)
  values (_r1_watch_tests.id(30, 1), b, true, true);
  perform _r1_watch_tests.assert('W2 a streaming bot starts with no pre-wake',
    (select prewake = 'none' and prewake_reason is null and prewake_runs = 0 and prewake_at is null
       from screening_v2.r1_integrity_bots where recall_bot_id = _r1_watch_tests.id(30, 1)));
  insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video)
  values (_r1_watch_tests.id(30, 1), b, false, false) on conflict (recall_bot_id) do nothing;
  perform _r1_watch_tests.assert('W2 a replayed insert writes nothing new',
    (select watch_stream from screening_v2.r1_integrity_bots where recall_bot_id = _r1_watch_tests.id(30, 1)));
  perform _r1_watch_tests.raises('W2 live video needs a stream',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video) values (%L, %L, false, true)',
      _r1_watch_tests.id(30, 2), b), '23514');
  perform _r1_watch_tests.raises('W2 a pre-wake needs a stream',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video, prewake, prewake_reason, prewake_at) values (%L, %L, false, false, %L, %L, now())',
      _r1_watch_tests.id(30, 3), b, 'failed', 'not_ready'), '23514');
  perform _r1_watch_tests.raises('W2 a finished pre-wake needs a reason',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video, prewake, prewake_at) values (%L, %L, true, false, %L, now())',
      _r1_watch_tests.id(30, 4), b, 'ok'), '23514');
  perform _r1_watch_tests.raises('W2 an unknown pre-wake word',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video, prewake) values (%L, %L, true, false, %L)',
      _r1_watch_tests.id(30, 5), b, 'maybe'), '23514');
  perform _r1_watch_tests.raises('W2 a bot of no booking',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video) values (%L, %L, true, false)',
      _r1_watch_tests.id(30, 6), _r1_watch_tests.id(20, 99)), '23503');
  insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video)
  values (_r1_watch_tests.id(30, 7), b, false, false);
  perform _r1_watch_tests.assert('W2 a bot that does not stream is recorded too', true);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- W3. r1_integrity_prewake_mark
-- ---------------------------------------------------------------------------------------------
do $$
declare
  bot uuid := _r1_watch_tests.id(30, 1);
  v text;
  r screening_v2.r1_integrity_bots%rowtype;
begin
  v := screening_v2.r1_integrity_prewake_mark(bot, 'running', null, null, null, '2026-12-14T10:24:00Z');
  select * into r from screening_v2.r1_integrity_bots where recall_bot_id = bot;
  perform _r1_watch_tests.assert('W3 running: ok, one run, at the time given',
    v = 'ok' and r.prewake = 'running' and r.prewake_runs = 1 and r.prewake_at = '2026-12-14T10:24:00Z' and r.prewake_reason is null);
  v := screening_v2.r1_integrity_prewake_mark(bot, 'failed', 'partial', 2, 1, '2026-12-14T10:26:00Z');
  select * into r from screening_v2.r1_integrity_bots where recall_bot_id = bot;
  perform _r1_watch_tests.assert('W3 failed: the reason and the machine counts',
    v = 'ok' and r.prewake = 'failed' and r.prewake_reason = 'partial' and r.prewake_machines = 2 and r.prewake_ready = 1);
  v := screening_v2.r1_integrity_prewake_mark(bot, 'running', null, null, null, '2026-12-14T10:28:00Z');
  select * into r from screening_v2.r1_integrity_bots where recall_bot_id = bot;
  perform _r1_watch_tests.assert('W3 a new run after a failure: runs 2, the old result cleared',
    v = 'ok' and r.prewake = 'running' and r.prewake_runs = 2 and r.prewake_machines is null and r.prewake_reason is null);
  perform _r1_watch_tests.raises('W3 a ready count above the machines is refused',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, %L, 1, 2, now())', bot, 'ok', 'ready'), '23514');
  perform _r1_watch_tests.raises('W3 ok with another reason is refused',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, %L, 2, 2, now())', bot, 'ok', 'partial'), '23514');
  v := screening_v2.r1_integrity_prewake_mark(bot, 'ok', 'ready', 2, 2, '2026-12-14T10:29:00Z');
  select * into r from screening_v2.r1_integrity_bots where recall_bot_id = bot;
  perform _r1_watch_tests.assert('W3 ok: ready on every machine', v = 'ok' and r.prewake = 'ok' and r.prewake_ready = 2);
  perform _r1_watch_tests.assert('W3 ok is final: a later failure is kept out',
    screening_v2.r1_integrity_prewake_mark(bot, 'failed', 'not_ready', 2, 0, now()) = 'kept'
    and screening_v2.r1_integrity_prewake_mark(bot, 'running', null, null, null, now()) = 'kept'
    and (select prewake = 'ok' and prewake_runs = 2 from screening_v2.r1_integrity_bots where recall_bot_id = bot));
  perform _r1_watch_tests.assert('W3 a bot that does not stream has no pre-wake',
    screening_v2.r1_integrity_prewake_mark(_r1_watch_tests.id(30, 7), 'running', null, null, null, now()) = 'no_stream'
    and (select prewake = 'none' from screening_v2.r1_integrity_bots where recall_bot_id = _r1_watch_tests.id(30, 7)));
  perform _r1_watch_tests.assert('W3 an unknown bot is not_found',
    screening_v2.r1_integrity_prewake_mark(_r1_watch_tests.id(30, 50), 'running', null, null, null, now()) = 'not_found');
  perform _r1_watch_tests.raises('W3 an unknown status',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, null, null, null, now())', bot, 'none'), 'P0001', 'r1_integrity_prewake_invalid');
  perform _r1_watch_tests.raises('W3 no time',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, null, null, null, null)', bot, 'running'), 'P0001', 'r1_integrity_prewake_invalid');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- W4. The update rule
-- ---------------------------------------------------------------------------------------------
do $$
declare
  b uuid := _r1_watch_tests.booking(2);
  bot uuid := _r1_watch_tests.id(30, 20);
begin
  insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video) values (bot, b, true, false);
  perform _r1_watch_tests.raises('W4 a direct pre-wake update (even as the owner)',
    format('update screening_v2.r1_integrity_bots set prewake = %L, prewake_reason = %L, prewake_at = now() where recall_bot_id = %L', 'ok', 'ready', bot),
    'P0001', 'r1_integrity_bot_immutable');
  perform _r1_watch_tests.raises('W4 the stream fact never changes',
    format('update screening_v2.r1_integrity_bots set watch_video = true where recall_bot_id = %L', bot), 'P0001', 'r1_integrity_bot_immutable');
  perform screening_v2.r1_integrity_prewake_mark(bot, 'running', null, null, null, now());
  perform _r1_watch_tests.raises('W4 the writer flag does not outlive the mark',
    format('update screening_v2.r1_integrity_bots set prewake_runs = 9 where recall_bot_id = %L', bot), 'P0001', 'r1_integrity_bot_immutable');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- W5. The cascade
-- ---------------------------------------------------------------------------------------------
do $$
begin
  delete from screening_v2.r1_meet_bookings where id = _r1_watch_tests.id(20, 2);
  perform _r1_watch_tests.assert('W5 a booking going removes its bots',
    not exists (select 1 from screening_v2.r1_integrity_bots where booking_id = _r1_watch_tests.id(20, 2)));
  perform _r1_watch_tests.assert('W5 other bookings keep theirs',
    exists (select 1 from screening_v2.r1_integrity_bots where booking_id = _r1_watch_tests.id(20, 1)));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- W6. Behavioural privileges
-- ---------------------------------------------------------------------------------------------
grant usage on schema _r1_watch_tests to service_role;
do $$
declare
  b uuid := _r1_watch_tests.id(20, 1);
begin
  perform _r1_watch_tests.raises_as('anon', 'W6 the table is closed', 'select * from screening_v2.r1_integrity_bots', '42501');
  perform _r1_watch_tests.raises_as('authenticated', 'W6 the table is closed', 'select * from screening_v2.r1_integrity_bots', '42501');
  perform _r1_watch_tests.raises_as('anon', 'W6 the mark is closed',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, null, null, null, now())', _r1_watch_tests.id(30, 7), 'running'), '42501');
  perform _r1_watch_tests.works_as('service_role', 'W6 the API reads', 'select * from screening_v2.r1_integrity_bots');
  perform _r1_watch_tests.works_as('service_role', 'W6 the API inserts a bot',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video) values (%L, %L, true, false) on conflict (recall_bot_id) do nothing',
      _r1_watch_tests.id(30, 40), b));
  perform _r1_watch_tests.raises_as('service_role', 'W6 the API never inserts a pre-wake',
    format('insert into screening_v2.r1_integrity_bots (recall_bot_id, booking_id, watch_stream, watch_video, prewake, prewake_reason, prewake_at) values (%L, %L, true, false, %L, %L, now())',
      _r1_watch_tests.id(30, 41), b, 'ok', 'ready'), '42501');
  perform _r1_watch_tests.raises_as('service_role', 'W6 the API never updates',
    format('update screening_v2.r1_integrity_bots set prewake_runs = 1 where recall_bot_id = %L', _r1_watch_tests.id(30, 1)), '42501');
  perform _r1_watch_tests.raises_as('service_role', 'W6 the API never deletes',
    'delete from screening_v2.r1_integrity_bots', '42501');
  perform _r1_watch_tests.works_as('service_role', 'W6 the API runs the mark',
    format('select screening_v2.r1_integrity_prewake_mark(%L, %L, null, null, null, now())', _r1_watch_tests.id(30, 7), 'running'));
end;
$$;

do $$ begin raise notice 'R1 WATCH: all assertions passed'; end $$;

rollback;
