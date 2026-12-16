-- M042 Call now (0214): "Call now (Christy)" as an Ashby partner assessment, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete migration chain (never stubs), after the Christy (0213) assert file.
-- Everything runs in ONE transaction that is rolled back. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: routing switches off, roles (screening, cold agent), job mappings (enabled, paused,
--      cold lane), the home connection (phone), the ordinary phone type and the Call now type.
--   P  posture: the new columns and checks, the new functions and the re-declared ones SECURITY
--      DEFINER with a pinned search_path and service_role only; the urgent read STABLE.
--   A  the stamp: a ready eligible cycle is stamped (call_now_at, next_eligible_at kept when already
--      due), updated_at, version and state untouched, the start's job and then the press's own job
--      (counted before and after), the urgent read returns it.
--   W  every waiting reason: not imported, no cycle, prerequisites (pending_prereqs, consent, import
--      not ready), calling hours closed, cold calling off, job paused, a call in progress (the cycle,
--      another cycle of the person).
--   R  every refused reason: booked (with the appointment untouched), finished, 3 calls (dials, and a
--      cycle closed for no answer), 2 calls today, called today on another application (Guard B),
--      do-not-call, no valid number, application closed.
--   O  order by first press; at most 5 rows; the 30-minute honour and its renewal.
--   L  lapse at the end of the IST day; a request after closing time is for the next day.
--   N  the 100 a day cap; a repeated start keeps the first press, an ended request is asked again.
--   X  cancel (N17): a Call now cancel only withdraws the request, alone or beside the ordinary row
--      (never a stop, never a stop pending, the cycle untouched but for the stamp); cancelling the
--      ordinary row beside an open Call now row stops Christy as 0213 does.
--   C  a live call: waiting, the stamp kept, never returned; then `called` once an attempt follows
--      the request, and never returned again.
--   U  an undialable row is never returned (suppressed, paused job, next try moved later).
--   F  an eligible cycle whose no-answer retry is later keeps its time (waiting_hold, N18); 2 today.
--   T  N15: a missed call's retry (awaiting_retry) brought forward exactly as #27b moves it, with one
--      ledger row, then admitted as a no_answer_retry; refused with 2 dials today or 3 in the cycle and
--      every waiting reason with nothing moved; yesterday's attempt; both sweeps before and after;
--      the stamp expiring and the request lapsing; called after an unanswered call; cancel after a move.
--   H  N18: every kind of hold kept with the row unchanged, the ordinary read and admission still
--      waiting; the view's hold time; at the hold's end the press stamps.
--   B  N19: press then cancel (alone, beside the ordinary row), lapse at closing time, closed, another
--      outcome: the moved retry gets its original time back and list_phone_due offers it then, not
--      before; a second press brings it forward again; two dials that day: the next day's opening;
--      nothing put back when a call went out after the move.
--   K  N17: a Call now cancel with a booking, beside an open ordinary row and as the only row leaves
--      Christy running; 0213's reconcile after it stops nothing; the ordinary cancel with a Call now row
--      open stops her, booked call included, and the Call now row then reads the stop.
--   M  review minors: a bound session exempts the 3-dial refusal (as admission); an infra_deferred
--      attempt is not `called`; a dead bound session answers before any write.
--   V  the view carries the request for a Call now row only; the reconcile lists open requests (ids
--      only, N21) and the API presses each.
--
-- The clock is pinned to 5 December 2045 (06:00Z = 11:30 IST). Fixture ids live in
-- 7f214000-0000-4000-8000-<kind:4><n:8>: 1 connections, 2 roles, 3 types, 9 users, 10 candidates,
-- 13 mappings, 22 applications, 26 Ashby candidates. Emails are @example.invalid, numbers are fake.

begin;

create schema _cn;
create table _cn.passed (label text primary key);

create function _cn.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER CALL NOW FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _cn.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER CALL NOW PASS: %', p_label;
end;
$$;

create function _cn.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f214000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _cn.app(p_n integer) returns text language sql immutable as $$ select _cn.id(22, p_n)::text $$;

create function _cn.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-call-now-test:' || p_tag, 'UTF8')), 'hex') $$;

-- 11:30 IST on 5 December 2045, plus minutes.
create function _cn.at(p_min integer default 0) returns timestamptz language sql immutable as $$
  select '2045-12-05T06:00:00Z'::timestamptz + make_interval(mins => p_min)
$$;

-- A start with the arguments the API sends. Type 2 is Call now, type 1 the ordinary phone type.
create function _cn.start(p_n integer, p_now timestamptz default _cn.at(), p_type integer default 2, p_tag text default '',
                          p_job text default 'cn-job')
returns jsonb language sql as $$
  select screening_v2.partner_start_phone_assessment(
    _cn.id(1, 1), _cn.id(3, p_type), _cn.app(p_n), _cn.id(26, p_n)::text, p_job, 'Inside Sales Associate',
    _cn.digest('req:' || p_n || ':' || p_type || ':' || p_tag), p_now)
$$;

-- The newest partner row of an application for a type.
create function _cn.aid(p_n integer, p_type integer default 2) returns uuid language sql stable as $$
  select a.id from screening_v2.partner_assessments a
   where a.external_application_id = _cn.app(p_n) and a.assessment_type_id = _cn.id(3, p_type)
   order by a.created_at desc, a.id desc limit 1
$$;

create function _cn.press(p_n integer, p_now timestamptz default _cn.at()) returns jsonb language sql as $$
  select screening_v2.partner_press_call_now(_cn.id(1, 1), _cn.aid(p_n), p_now)
$$;

create function _cn.outcome(p_n integer) returns text language sql stable as $$
  select call_now_outcome from screening_v2.partner_assessments where id = _cn.aid(p_n)
$$;

-- Start, then press, as the API does; the outcome.
create function _cn.go(p_n integer, p_now timestamptz default _cn.at()) returns text language plpgsql as $$
declare r jsonb;
begin
  r := _cn.start(p_n, p_now);
  if r ->> 'status' not in ('ok', 'replay') then
    raise exception 'ASHBY PARTNER CALL NOW FAIL: start % answered %', p_n, r;
  end if;
  return _cn.press(p_n, p_now) ->> 'outcome';
end;
$$;

-- The engagement ids the urgent read returns.
create function _cn.urgent(p_now timestamptz default _cn.at(), p_limit integer default 5) returns uuid[]
language sql stable as $$
  select coalesce(array_agg(d.id), '{}') from screening_v2.list_phone_call_now_due(p_now, p_limit, 60, false) d
$$;

-- An imported home applicant ready for a call: a candidate with a fake valid number and granted
-- consent, a link with its import ready. Returns the link.
create function _cn.person(p_n integer, p_mapping integer default 1, p_lane text default null,
                           p_consent boolean default true, p_resume boolean default true,
                           p_role integer default 2, p_candidate integer default null)
returns uuid language plpgsql as $$
declare v uuid; s text; c uuid := _cn.id(10, coalesce(p_candidate, p_n));
begin
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (c, _cn.id(2, p_role), 'Call Now Test ' || p_n, 'call-now-' || p_n || '@example.invalid',
          '+9198' || lpad(coalesce(p_candidate, p_n)::text, 8, '0'), true)
  on conflict (id) do nothing;
  if p_consent and not exists (select 1 from screening_v2.consent_records where candidate_id = c) then
    insert into screening_v2.consent_records (candidate_id, status, consents, version)
    values (c, 'granted', '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
            '2026-08-04.1');
  end if;
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, external_job_id, candidate_id, job_mapping_id,
     external_resume_file_handle, call_lane)
  values ('ashby', _cn.app(p_n), _cn.id(26, p_n)::text, 'cn-job', c, _cn.id(13, p_mapping),
          case when p_resume then repeat('h', 64) end, p_lane)
  returning id into v;
  if p_resume then
    foreach s in array array['queued', 'fetching', 'scanning', 'extracting', 'structuring', 'ready'] loop
      perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
    end loop;
  end if;
  return v;
end;
$$;

create function _cn.link(p_n integer) returns uuid language sql stable as $$
  select id from screening_v2.ashby_application_links where provider = 'ashby' and external_application_id = _cn.app(p_n)
$$;

-- The application's cycle (created the day before).
create function _cn.eng(p_n integer, p_state text default 'eligible', p_role integer default 2) returns uuid
language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.phone_engagements
    (application_link_id, candidate_id, role_id, cycle_number, state, terminal_at, created_at, updated_at)
  select l.id, l.candidate_id, _cn.id(2, p_role), 1, p_state,
         case when p_state in ('completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled')
              then '2045-12-04T07:00:00Z'::timestamptz end,
         '2045-12-04T06:00:00Z', '2045-12-04T06:00:00Z'
    from screening_v2.ashby_application_links l where l.id = _cn.link(p_n)
  returning id into v;
  return v;
end;
$$;

-- One ended no-answer dial of a cycle, created at p_at.
create function _cn.dial(p_eng uuid, p_seq integer, p_at timestamptz, p_day_seq integer default 1) returns void language sql as $$
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (p_eng, p_seq, 0, case when p_seq = 1 then 'initial' else 'no_answer_retry' end, 'ended', 'no_answer',
          screening_v2.phone_ist_date(p_at), p_day_seq, 'eligible', p_at, p_at + interval '1 minute', p_at)
$$;

-- A live dial (ringing, leased) of a cycle.
create function _cn.ringing(p_eng uuid, p_seq integer, p_at timestamptz default _cn.at(-1)) returns void language sql as $$
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq, prior_engagement_state,
     admitted_at, lease_expires_at, lease_token, lease_owner, created_at)
  values (p_eng, p_seq, 0, 'initial', 'ringing', screening_v2.phone_ist_date(p_at), p_seq, 'eligible',
          p_at, p_at + interval '10 minutes', gen_random_uuid(), 'call-now-test', p_at)
$$;

-- What the API's reconcile tick does (N21): read the open requests (ids only), then press each one.
-- Returns how many were pressed.
create function _cn.reconcile(p_now timestamptz) returns integer language plpgsql as $$
declare r jsonb; q jsonb; n integer := 0;
begin
  r := screening_v2.partner_reconcile_call_now(p_now, 1000);
  if r ->> 'status' <> 'ok' then
    raise exception 'ASHBY PARTNER CALL NOW FAIL: reconcile answered %', r;
  end if;
  for q in select * from jsonb_array_elements(r -> 'requests') loop
    perform screening_v2.partner_press_call_now((q ->> 'connection_id')::uuid, (q ->> 'assessment_id')::uuid, p_now);
    n := n + 1;
  end loop;
  return n;
end;
$$;

create function _cn.jobs(p_assessment uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.job_queue j
   where j.name = 'ashby-partner-update' and j.payload ->> 'assessment_id' = p_assessment::text
$$;

-- ── S. Setup ─────────────────────────────────────────────────────────────────────────────────
do $$
begin
  insert into auth.users (id, email) values (_cn.id(9, 1), 'partner-call-now-owner@example.invalid')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title) values (_cn.id(2, 2), 'Call now screening role');
  insert into screening_v2.roles (id, title, bot_type, is_active, screening_template) values
    (_cn.id(2, 3), 'Call now cold agent', 'cold', true,
     jsonb_build_array(jsonb_build_object('id', 'q1', 'question', 'Question one?', 'mandatory', true)));
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id, screening_mode)
  values (_cn.id(13, 1), 'cn-job', _cn.id(2, 2), _cn.id(9, 1), 'enabled', 'cn-hc', 'cn-ta', 'phone_primary'),
         (_cn.id(13, 2), 'cn-job-paused', _cn.id(2, 2), _cn.id(9, 1), 'paused', 'cn-hc-2', 'cn-ta-2', 'phone_primary');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id, screening_mode,
     delivery_mode, cold_role_id, activation_at)
  values (_cn.id(13, 3), 'cn-job-cold', _cn.id(2, 2), _cn.id(9, 1), 'enabled', 'cn-hc-3', 'cn-ta-3', 'phone_primary',
          'manual', _cn.id(2, 3), '2045-10-01T00:00:00Z');
  update screening_v2.phone_routing_control
     set cold_on = false, warm_on = false, cold_on_at = null, warm_on_at = null,
         cold_first_on_at = null, warm_first_on_at = null
   where control_key = 'default';
  update screening_v2.partner_connections set is_home = false where is_home;
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_cn.id(1, 1), 'Partner Call now home', 'active', true, array['r1', 'phone'], 50, 50, _cn.id(9, 1));
  update screening_v2.partner_assessment_types set active = false where product = 'phone' and active;
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
  values (_cn.id(3, 1), _cn.id(1, 1), 'phone', null, 'AI phone screening (Christy)', true, false),
         (_cn.id(3, 2), _cn.id(1, 1), 'phone', null, 'Call now (Christy)', true, true);
  perform _cn.assert('S fixtures: one home connection, the ordinary phone type and the Call now type, both active',
    (select count(*) = 2 from screening_v2.partner_assessment_types where connection_id = _cn.id(1, 1) and active));
  perform _cn.assert('S the clock is inside calling hours', screening_v2.phone_ist_window_open(_cn.at()));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  fn regprocedure;
begin
  perform _cn.assert('P phone_engagements.call_now_at: timestamptz, nullable, no default',
    exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'phone_engagements' and c.column_name = 'call_now_at'
             and c.data_type = 'timestamp with time zone' and c.is_nullable = 'YES' and c.column_default is null));
  perform _cn.assert('P partner_assessments: call_now NOT NULL default false, requested_at, day, outcome',
    exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessments' and c.column_name = 'call_now'
             and c.is_nullable = 'NO' and c.column_default = 'false')
    and (select count(*) = 3 from information_schema.columns c where c.table_schema = 'screening_v2'
          and c.table_name = 'partner_assessments'
          and c.column_name in ('call_now_requested_at', 'call_now_day', 'call_now_outcome')));
  foreach fn in array array[
    'screening_v2.partner_call_now_day(timestamptz)'::regprocedure,
    'screening_v2.partner_call_now_open(text)'::regprocedure,
    'screening_v2.partner_call_now_requests(uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_call_now_clear(text)'::regprocedure,
    'screening_v2.partner_press_call_now(uuid, uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_reconcile_call_now(timestamptz, integer)'::regprocedure,
    'screening_v2.list_phone_call_now_due(timestamptz, integer, integer, boolean)'::regprocedure,
    'screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)'::regprocedure,
    'screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_assessment_view(uuid, uuid)'::regprocedure]
  loop
    perform _cn.assert('P ' || fn::text || ': SECURITY DEFINER with a pinned search_path',
      (select x.prosecdef and exists (select 1 from unnest(x.proconfig) cf where cf like 'search_path=pg_catalog,%screening_v2')
         from pg_proc x where x.oid = fn));
    perform _cn.assert('P ' || fn::text || ': executable by service_role only',
      has_function_privilege('service_role', fn, 'execute')
      and not has_function_privilege('anon', fn, 'execute')
      and not has_function_privilege('authenticated', fn, 'execute')
      and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = fn and a.grantee = 0));
  end loop;
  perform _cn.assert('P the reconcile is STABLE (ids only, it writes nothing; N21)',
    (select provolatile = 's' from pg_proc
      where oid = 'screening_v2.partner_reconcile_call_now(timestamptz, integer)'::regprocedure));
  perform _cn.assert('P the urgent read is STABLE (it writes nothing)',
    (select provolatile = 's' from pg_proc
      where oid = 'screening_v2.list_phone_call_now_due(timestamptz, integer, integer, boolean)'::regprocedure));
end;
$$;

do $$
declare ok boolean;
begin
  begin
    insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
        external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now)
    values (_cn.id(1, 1), _cn.id(3, 2), 'phone', 'p-1', 'p-1', 'j', _cn.digest('p1'), 'active', 'phone', 'home_link', true);
    ok := false;
  exception when check_violation then ok := true;
  end;
  perform _cn.assert('P a Call now row must carry its request time and day', ok);
  begin
    insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
        external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now,
        call_now_requested_at, call_now_day, call_now_outcome)
    values (_cn.id(1, 1), _cn.id(3, 2), 'phone', 'p-2', 'p-2', 'j', _cn.digest('p2'), 'active', 'phone', 'home_link', true,
            _cn.at(), '2045-12-05', 'not_an_outcome');
    ok := false;
  exception when check_violation then ok := true;
  end;
  perform _cn.assert('P the outcome is a closed list', ok);
  begin
    insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
        external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now_outcome)
    values (_cn.id(1, 1), _cn.id(3, 1), 'phone', 'p-3', 'p-3', 'j', _cn.digest('p3'), 'active', 'phone', 'home_link', 'stamped');
    ok := false;
  exception when check_violation then ok := true;
  end;
  perform _cn.assert('P a row that is not Call now carries no request', ok);
end;
$$;

-- ── A. The stamp ─────────────────────────────────────────────────────────────────────────────
do $$
declare
  e uuid; before screening_v2.phone_engagements%rowtype; after screening_v2.phone_engagements%rowtype;
  r jsonb; a uuid;
begin
  perform _cn.person(1); e := _cn.eng(1);
  select * into before from screening_v2.phone_engagements where id = e;
  r := _cn.start(1);
  perform _cn.assert('A the start answers ok and records the request',
    r ->> 'status' = 'ok' and (select call_now and call_now_requested_at = _cn.at() and call_now_day = '2045-12-05'
                                      and call_now_outcome is null
                                 from screening_v2.partner_assessments where id = _cn.aid(1)), r::text);
  a := _cn.aid(1);
  perform _cn.assert('A the start never touches the cycle', (select call_now_at is null from screening_v2.phone_engagements where id = e));
  perform _cn.assert('A the start queues one update job', _cn.jobs(a) = 1);
  -- The start's job is taken by the worker; the press must queue its own.
  delete from screening_v2.job_queue where name = 'ashby-partner-update' and payload ->> 'assessment_id' = a::text;
  r := _cn.press(1);
  perform _cn.assert('A a ready eligible cycle is stamped', r ->> 'outcome' = 'stamped' and (r ->> 'changed')::boolean, r::text);
  select * into after from screening_v2.phone_engagements where id = e;
  perform _cn.assert('A call_now_at = now; next_eligible_at (already due) kept',
    after.call_now_at = _cn.at() and after.next_eligible_at is not distinct from before.next_eligible_at);
  perform _cn.assert('A updated_at, version and state untouched (the ordinary due order is unchanged)',
    after.updated_at = before.updated_at and after.version = before.version and after.state = 'eligible'
    and (to_jsonb(after) - 'call_now_at') = (to_jsonb(before) - 'call_now_at'));
  perform _cn.assert('A the changed outcome queues exactly one update job', _cn.jobs(a) = 1);
  delete from screening_v2.job_queue where name = 'ashby-partner-update' and payload ->> 'assessment_id' = a::text;
  perform _cn.assert('A the urgent read returns it', _cn.urgent() = array[e]);
  perform _cn.assert('A list_phone_due still returns it (an ordinary due row; N9: the probe sees it)',
    exists (select 1 from screening_v2.list_phone_due(_cn.at(), 200, 60) d where d.id = e));
  r := _cn.press(1, _cn.at(1));
  perform _cn.assert('A a press a minute later keeps the stamp and changes nothing (no job)',
    r ->> 'outcome' = 'stamped' and not (r ->> 'changed')::boolean and _cn.jobs(a) = 0
    and (select call_now_at = _cn.at() from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.assert('A no attempt, appointment or cycle was created',
    not exists (select 1 from screening_v2.phone_call_attempts where engagement_id = e)
    and not exists (select 1 from screening_v2.phone_appointments where engagement_id = e)
    and (select count(*) = 1 from screening_v2.phone_engagements where application_link_id = _cn.link(1)));
end;
$$;

-- ── W. Every waiting reason ──────────────────────────────────────────────────────────────────
do $$
declare e uuid; e2 uuid; r jsonb;
begin
  perform _cn.assert('W not imported', _cn.go(101) = 'waiting_not_imported');
  perform _cn.person(102);
  perform _cn.assert('W imported, no cycle (not in Hello Christy or New Lead)', _cn.go(102) = 'waiting_stage');
  perform _cn.person(103); perform _cn.eng(103, 'pending_prereqs');
  perform _cn.assert('W pending_prereqs', _cn.go(103) = 'waiting_prereqs');
  perform _cn.person(104, p_consent => false); perform _cn.eng(104);
  perform _cn.assert('W eligible without consent', _cn.go(104) = 'waiting_prereqs');
  perform _cn.person(105, p_resume => false); perform _cn.eng(105);
  perform _cn.assert('W eligible with the import not ready', _cn.go(105) = 'waiting_prereqs');
  perform _cn.person(106); e := _cn.eng(106);
  r := to_jsonb(_cn.go(106, _cn.at(600)));
  perform _cn.assert('W calling hours closed (21:30 IST)', r #>> '{}' = 'waiting_window'
    and (select call_now_at is null from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.person(107, p_mapping => 3, p_lane => 'cold'); perform _cn.eng(107, p_role => 3);
  r := to_jsonb(_cn.go(107));
  perform _cn.assert('W cold calling off', r #>> '{}' = 'waiting_cold_off', r::text);
  perform _cn.person(108); perform _cn.eng(108);
  update screening_v2.ashby_application_links set job_mapping_id = _cn.id(13, 2) where id = _cn.link(108);
  perform _cn.assert('W the job paused (a cycle exists, so the start is allowed)', _cn.go(108) = 'waiting_job_paused');
  perform _cn.person(109); e := _cn.eng(109, 'in_call');
  perform _cn.assert('W the cycle is in a call', _cn.go(109) = 'waiting_in_call');
  -- Another application of the same person has a live call (Guard A).
  perform _cn.person(110, p_candidate => 110); e := _cn.eng(110);
  perform _cn.person(111, p_candidate => 110); e2 := _cn.eng(111, 'dialing');
  perform _cn.ringing(e2, 1);
  perform _cn.assert('W another cycle of the person is in a call', _cn.go(110) = 'waiting_in_call');
  perform _cn.assert('W none of them is in the urgent read', not (_cn.urgent() && array(
    select e.id from screening_v2.phone_engagements e
     where e.application_link_id in (select _cn.link(n) from generate_series(101, 111) n))));
end;
$$;

-- ── R. Every refused reason ──────────────────────────────────────────────────────────────────
do $$
declare e uuid; e2 uuid; ap uuid; before jsonb;
begin
  perform _cn.person(201); e := _cn.eng(201, 'scheduled');
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'confirmed', 'hr_manual',
          _cn.id(9, 1), '2045-12-04T06:00:00Z', '2045-12-04T06:00:00Z')
  returning id into ap;
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  perform _cn.assert('R a booked call', _cn.go(201) = 'refused_booked');
  perform _cn.assert('R the booked call and its cycle untouched',
    (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before
    and (select status = 'confirmed' from screening_v2.phone_appointments where id = ap));
  perform _cn.person(202); perform _cn.eng(202, 'completed');
  perform _cn.assert('R screening finished', _cn.go(202) = 'refused_finished');
  perform _cn.person(203); e := _cn.eng(203);
  perform _cn.dial(e, 1, '2045-12-01T06:00:00Z'); perform _cn.dial(e, 2, '2045-12-02T06:00:00Z');
  perform _cn.dial(e, 3, '2045-12-03T06:00:00Z');
  perform _cn.assert('R 3 dials reached (0199)', _cn.go(203) = 'refused_three_calls');
  perform _cn.person(204); perform _cn.eng(204, 'abandoned_no_answer');
  perform _cn.assert('R a cycle closed for no answer', _cn.go(204) = 'refused_three_calls');
  perform _cn.person(205); e := _cn.eng(205);
  perform _cn.dial(e, 1, _cn.at(-180)); perform _cn.dial(e, 2, _cn.at(-120), 2);
  perform _cn.assert('R 2 calls today', _cn.go(205) = 'refused_two_today');
  perform _cn.person(206, p_candidate => 206); perform _cn.eng(206);
  perform _cn.person(207, p_candidate => 206); e2 := _cn.eng(207, 'awaiting_retry');
  perform _cn.dial(e2, 1, _cn.at(-120));
  perform _cn.assert('R called today on another application (Guard B)', _cn.go(206) = 'refused_called_today');
  perform _cn.person(208); perform _cn.eng(208);
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_cn.id(10, 208), _cn.digest('line-208'), 'candidate_opt_out', 'candidate');
  perform _cn.assert('R do-not-call', _cn.go(208) = 'refused_do_not_call');
  perform _cn.person(209); perform _cn.eng(209);
  update screening_v2.candidates set phone_valid = false where id = _cn.id(10, 209);
  perform _cn.assert('R no valid number', _cn.go(209) = 'refused_no_number');
  perform _cn.person(210); perform _cn.eng(210);
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _cn.link(210);
  perform _cn.assert('R application closed', _cn.go(210) = 'refused_closed');
  perform _cn.assert('R a refusal is final: the next press answers final and changes nothing',
    _cn.press(208) = jsonb_build_object('status', 'final', 'outcome', 'refused_do_not_call'));
  perform _cn.assert('R none of them is stamped',
    not exists (select 1 from screening_v2.phone_engagements x
                 where x.application_link_id in (select _cn.link(n) from generate_series(201, 210) n)
                   and x.call_now_at is not null));
end;
$$;

-- ── O. Order by first press, at most 5, the 30-minute honour ─────────────────────────────────
do $$
declare e int[] := '{}'; ids uuid[]; n integer; got uuid[];
begin
  -- Six ready people pressed in the order 306, 301, 305, 302, 304, 303 (one minute apart).
  foreach n in array array[306, 301, 305, 302, 304, 303] loop
    perform _cn.person(n); perform _cn.eng(n);
  end loop;
  foreach n in array array[306, 301, 305, 302, 304, 303] loop
    perform _cn.assert('O ' || n || ' stamped', _cn.go(n, _cn.at(2 + array_position(array[306, 301, 305, 302, 304, 303], n))) = 'stamped');
  end loop;
  select array_agg(x.id order by array_position(array[306, 301, 305, 302, 304, 303], k.n))
    into ids
    from (select unnest(array[306, 301, 305, 302, 304, 303]) n) k
    join screening_v2.phone_engagements x on x.application_link_id = _cn.link(k.n);
  -- Person 1 (section A) pressed first of all.
  got := _cn.urgent(_cn.at(10));
  perform _cn.assert('O at most 5 rows, first requested first',
    array_length(got, 1) = 5
    and got = array[(select id from screening_v2.phone_engagements where application_link_id = _cn.link(1))] || ids[1:4],
    got::text);
  perform _cn.assert('O a limit above 5 is still 5', array_length(_cn.urgent(_cn.at(10), 50), 1) = 5);
  perform _cn.assert('O a limit of 2 is 2', _cn.urgent(_cn.at(10), 2) = got[1:2]);
  -- 31 minutes after person 1's stamp (06:00): no longer honoured, the others still are.
  got := _cn.urgent(_cn.at(31));
  perform _cn.assert('O a stamp is honoured for 30 minutes', not (got @> array[(select id from screening_v2.phone_engagements
                     where application_link_id = _cn.link(1))]) and got = ids[1:5], got::text);
  -- The reconcile's press renews it (same request, same place in the order).
  perform _cn.assert('O the press renews an old stamp', _cn.press(1, _cn.at(31)) ->> 'outcome' = 'stamped');
  perform _cn.assert('O renewed to the time of the press', (select call_now_at = _cn.at(31) from screening_v2.phone_engagements where application_link_id = _cn.link(1)));
  got := _cn.urgent(_cn.at(31));
  perform _cn.assert('O renewed, it is first again', got[1] = (select id from screening_v2.phone_engagements
                     where application_link_id = _cn.link(1)), got::text);
end;
$$;

-- ── L. Lapse and the next-day request ────────────────────────────────────────────────────────
do $$
declare e uuid; r jsonb;
begin
  perform _cn.person(401); e := _cn.eng(401);
  update screening_v2.ashby_application_links set job_mapping_id = _cn.id(13, 2) where id = _cn.link(401);
  perform _cn.assert('L a request waits (job paused)', _cn.go(401) = 'waiting_job_paused');
  perform _cn.assert('L still waiting at 20:59 IST', _cn.press(401, _cn.at(569)) ->> 'outcome' = 'waiting_job_paused');
  perform _cn.assert('L after closing time it is for the next day only if made then: this one lapses at 21:00 IST',
    _cn.press(401, _cn.at(571)) ->> 'outcome' = 'lapsed');
  perform _cn.assert('L a lapse ends only the urgency: the assessment stays open',
    (select state = 'active' from screening_v2.partner_assessments where id = _cn.aid(401)));
  -- A stamped request lapses and its stamp is cleared.
  perform _cn.person(402); e := _cn.eng(402);
  perform _cn.assert('L stamped', _cn.go(402) = 'stamped');
  perform _cn.assert('L lapsed at 21:00 IST', _cn.press(402, _cn.at(600)) ->> 'outcome' = 'lapsed');
  perform _cn.assert('L the stamp cleared', (select call_now_at is null from screening_v2.phone_engagements where id = e));
  -- A request made after closing time is for the next IST day: it waits, then is stamped at 09:30.
  perform _cn.person(403); e := _cn.eng(403);
  r := _cn.start(403, _cn.at(600));
  perform _cn.assert('L a request at 21:30 IST is for the next day',
    (select call_now_day = '2045-12-06' from screening_v2.partner_assessments where id = _cn.aid(403)));
  perform _cn.assert('L it waits for calling hours', _cn.press(403, _cn.at(600)) ->> 'outcome' = 'waiting_window');
  perform _cn.assert('L still waiting at 08:59 IST next day', _cn.press(403, _cn.at(1289)) ->> 'outcome' = 'waiting_window');
  perform _cn.assert('L stamped at 09:30 IST next day, not lapsed', _cn.press(403, _cn.at(1320)) ->> 'outcome' = 'stamped');
  perform _cn.assert('L the urgent read is empty while calling hours are closed', _cn.urgent(_cn.at(600)) = '{}');
end;
$$;

-- ── N. The cap, the repeated press ───────────────────────────────────────────────────────────
do $$
declare r jsonb; a uuid; n integer;
begin
  perform _cn.person(501); perform _cn.eng(501);
  r := _cn.start(501);
  a := _cn.aid(501);
  r := _cn.start(501, _cn.at(5), p_tag => 'again');
  perform _cn.assert('N a repeated start answers with the existing row', r ->> 'status' = 'replay' and (r ->> 'assessment_id')::uuid = a, r::text);
  perform _cn.assert('N the first press time is kept', (select call_now_requested_at = _cn.at() from screening_v2.partner_assessments where id = a));
  perform _cn.press(501);
  update screening_v2.partner_assessments set call_now_outcome = 'lapsed' where id = a;
  r := _cn.start(501, _cn.at(60), p_tag => 'third');
  perform _cn.assert('N an ended request is asked again from now', r ->> 'status' = 'replay'
    and (select call_now_requested_at = _cn.at(60) and call_now_outcome is null
           from screening_v2.partner_assessments where id = a), r::text);
  -- 100 requests a day per connection.
  insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
      external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now,
      call_now_requested_at, call_now_day, call_now_outcome, created_at)
  select _cn.id(1, 1), _cn.id(3, 2), 'phone', 'cap-' || g, 'cap-' || g, 'cn-job', _cn.digest('cap' || g), 'cancelled',
         'phone', 'home_link', true, _cn.at(-60), '2045-12-05', 'cancelled', _cn.at(-60)
    from generate_series(1, 100 - screening_v2.partner_call_now_requests(_cn.id(1, 1), _cn.at())) g;
  perform _cn.assert('N 100 requests today', screening_v2.partner_call_now_requests(_cn.id(1, 1), _cn.at()) = 100);
  perform _cn.person(502); perform _cn.eng(502);
  r := _cn.start(502);
  perform _cn.assert('N the 101st request is refused', r = jsonb_build_object('status', 'call_now_cap_reached'), r::text);
  perform _cn.assert('N the ordinary phone type is not capped by it', _cn.start(502, p_type => 1) ->> 'status' = 'ok');
  update screening_v2.partner_assessments set call_now_outcome = 'lapsed' where id = a;
  r := _cn.start(501, _cn.at(70), p_tag => 'fourth');
  perform _cn.assert('N asking an ended request again is capped too', r = jsonb_build_object('status', 'call_now_cap_reached'), r::text);
  perform _cn.assert('N the next IST day has a fresh cap', screening_v2.partner_call_now_requests(_cn.id(1, 1), _cn.at(1440)) = 0);
  delete from screening_v2.partner_assessments where external_application_id like 'cap-%';
  delete from screening_v2.partner_assessments where external_application_id = _cn.app(502);
end;
$$;

-- ── X. Cancel (N17: a Call now cancel only withdraws the request) ────────────────────────────
do $$
declare e uuid; r jsonb; before jsonb;
begin
  -- Alone: the request withdrawn, the stamp cleared, Christy NOT stopped, no stop pending.
  perform _cn.person(601); e := _cn.eng(601);
  perform _cn.assert('X stamped', _cn.go(601) = 'stamped');
  select to_jsonb(x) - 'call_now_at' into before from screening_v2.phone_engagements x where x.id = e;
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(601), _cn.at(1));
  perform _cn.assert('X a Call now cancel with no other open row only withdraws the request',
    r = jsonb_build_object('status', 'cancelled', 'stop', 'withdrawn'), r::text);
  perform _cn.assert('X its request is cancelled, the row settled, no stop pending, the stamp cleared, the cycle otherwise untouched',
    _cn.outcome(601) = 'cancelled'
    and (select state = 'cancelled' and cancel_code = 'cancelled_in_ashby' and not phone_stop_pending
           from screening_v2.partner_assessments where id = _cn.aid(601))
    and (select call_now_at is null from screening_v2.phone_engagements where id = e)
    and (select to_jsonb(x) - 'call_now_at' from screening_v2.phone_engagements x where x.id = e) = before);
  perform _cn.assert('X never in the urgent read again; the ordinary read still has it',
    not (_cn.urgent(_cn.at(2)) @> array[e])
    and exists (select 1 from screening_v2.list_phone_due(_cn.at(2), 1000, 60) d where d.id = e));
  -- Beside the ordinary type's open row: the same.
  perform _cn.person(602); e := _cn.eng(602);
  perform _cn.assert('X the ordinary type is open', _cn.start(602, p_type => 1) ->> 'status' = 'ok');
  perform _cn.assert('X stamped', _cn.go(602) = 'stamped');
  select to_jsonb(x) - 'call_now_at' into before from screening_v2.phone_engagements x where x.id = e;
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(602), _cn.at(1));
  perform _cn.assert('X beside another open phone row: withdrawn too', r = jsonb_build_object('status', 'cancelled', 'stop', 'withdrawn'), r::text);
  perform _cn.assert('X the request cancelled, the stamp cleared, the cycle otherwise untouched, the ordinary row open',
    _cn.outcome(602) = 'cancelled'
    and (select call_now_at is null from screening_v2.phone_engagements where id = e)
    and (select to_jsonb(x) - 'call_now_at' from screening_v2.phone_engagements x where x.id = e) = before
    and (select state in ('starting', 'active') and not phone_stop_pending
           from screening_v2.partner_assessments where id = _cn.aid(602, 1)));
  perform _cn.assert('X never in the urgent read again', not (_cn.urgent(_cn.at(2)) @> array[e]));
  -- The ordinary row cancelled while the Call now row is open: Christy stops, as 0213.
  perform _cn.person(603); e := _cn.eng(603);
  perform _cn.start(603, p_type => 1);
  perform _cn.assert('X stamped', _cn.go(603) = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(603, 1), _cn.at(1));
  perform _cn.assert('X cancelling the ordinary row beside an open Call now row stops Christy (0213)',
    r = jsonb_build_object('status', 'cancelled', 'stop', 'stopped')
    and (select state = 'cancelled' and state_reason = 'cancelled_in_ashby' from screening_v2.phone_engagements where id = e)
    and not (_cn.urgent(_cn.at(2)) @> array[e]), r::text);
end;
$$;

-- ── C. A live call, then called ──────────────────────────────────────────────────────────────
do $$
declare e uuid; r jsonb;
begin
  perform _cn.person(701); e := _cn.eng(701);
  perform _cn.assert('C stamped', _cn.go(701) = 'stamped');
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  r := _cn.press(701, _cn.at(1));
  perform _cn.assert('C in a call: waiting, the stamp kept, not in the urgent read',
    r ->> 'outcome' = 'waiting_in_call'
    and (select call_now_at is not null from screening_v2.phone_engagements where id = e)
    and not (_cn.urgent(_cn.at(1)) @> array[e]), r::text);
  -- The attempt the dialler made for it (after the request); the call ends with no answer and the
  -- cycle is eligible again within 30 minutes: never urgent again.
  perform _cn.dial(e, 1, _cn.at(1));
  update screening_v2.phone_engagements set state = 'awaiting_retry', no_answer_attempts = 1 where id = e;
  update screening_v2.phone_engagements set state = 'eligible' where id = e;
  perform _cn.assert('C an attempt after the request: never urgent again (even before the reconcile)',
    not (_cn.urgent(_cn.at(5)) @> array[e]));
  r := _cn.press(701, _cn.at(5));
  perform _cn.assert('C the press answers called and clears the stamp', r ->> 'outcome' = 'called'
    and (select call_now_at is null from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.assert('C called is final', _cn.press(701, _cn.at(6)) ->> 'status' = 'final');
end;
$$;

-- ── U. An undialable row is never returned ───────────────────────────────────────────────────
do $$
declare e1 uuid; e2 uuid; e3 uuid;
begin
  perform _cn.person(801); e1 := _cn.eng(801);
  perform _cn.person(802); e2 := _cn.eng(802);
  perform _cn.person(803); e3 := _cn.eng(803);
  perform _cn.assert('U three stamped', _cn.go(801, _cn.at(40)) = 'stamped' and _cn.go(802, _cn.at(40)) = 'stamped'
    and _cn.go(803, _cn.at(40)) = 'stamped');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_cn.id(10, 801), _cn.digest('line-801'), 'operator', 'operator');
  update screening_v2.ashby_application_links set job_mapping_id = _cn.id(13, 2) where id = _cn.link(802);
  update screening_v2.phone_engagements set next_eligible_at = _cn.at(120) where id = e3;
  perform _cn.assert('U suppressed, paused, or moved later after the stamp: none is returned',
    not (_cn.urgent(_cn.at(41)) && array[e1, e2, e3]));
  perform _cn.assert('U and the press answers why', _cn.press(801, _cn.at(41)) ->> 'outcome' = 'refused_do_not_call'
    and _cn.press(802, _cn.at(41)) ->> 'outcome' = 'waiting_job_paused');
end;
$$;

-- ── F. A waiting no-answer retry on an eligible cycle keeps its time (N18) ─────────────────────
do $$
declare e uuid; e2 uuid; before jsonb; r jsonb;
begin
  perform _cn.person(901); e := _cn.eng(901);
  perform _cn.dial(e, 1, '2045-12-04T05:00:00Z');
  update screening_v2.phone_engagements set no_answer_attempts = 1, next_eligible_at = _cn.at(150) where id = e;
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  r := to_jsonb(_cn.go(901));
  perform _cn.assert('F an eligible cycle with its next try later: waiting_hold, never shortened', r #>> '{}' = 'waiting_hold', r::text);
  perform _cn.assert('F the row unchanged, not in the urgent read',
    (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before
    and not (_cn.urgent(_cn.at(1)) @> array[e]));
  -- Today's limit used up: refused before any hold is looked at.
  perform _cn.person(902); e2 := _cn.eng(902);
  perform _cn.dial(e2, 1, _cn.at(-200)); perform _cn.dial(e2, 2, _cn.at(-100), 2);
  update screening_v2.phone_engagements set no_answer_attempts = 2 where id = e2;
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e2;
  r := to_jsonb(_cn.go(902));
  perform _cn.assert('F today''s 2 calls used: refused', r #>> '{}' = 'refused_two_today', r::text);
  perform _cn.assert('F next try untouched', (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e2) = before);
end;
$$;

-- ── T. N15: a missed call's retry brought forward ────────────────────────────────────────────
-- A no-answer lands the cycle in awaiting_retry. A press that passes every check moves it to
-- eligible exactly as apply_phone_event's #27b does (state, state_reason, version, updated_at) with
-- ONE ledger row, then stamps it. Any failed check moves nothing.
create function _cn.retrying(p_n integer, p_dials timestamptz[], p_candidate integer default null,
                             p_mapping integer default 1, p_lane text default null, p_consent boolean default true)
returns uuid language plpgsql as $$
declare e uuid; i integer := 0; t timestamptz; day_seq integer;
begin
  perform _cn.person(p_n, p_mapping => p_mapping, p_lane => p_lane, p_consent => p_consent, p_candidate => p_candidate);
  e := _cn.eng(p_n, 'awaiting_retry');
  foreach t in array p_dials loop
    i := i + 1;
    select count(*) + 1 into day_seq from screening_v2.phone_call_attempts a
     where a.engagement_id = e and a.ist_date = screening_v2.phone_ist_date(t);
    perform _cn.dial(e, i, t, day_seq);
  end loop;
  update screening_v2.phone_engagements
     set no_answer_attempts = i, last_attempt_at = p_dials[i] + interval '1 minute'
   where id = e;
  return e;
end;
$$;

create function _cn.ledger(p_eng uuid, p_type text default 'engagement.call_now_retry') returns integer
language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_events where engagement_id = p_eng and event_type = p_type
$$;

do $$
declare e uuid; e2 uuid; r jsonb; before jsonb; after jsonb; v0 integer; ap uuid;
begin
  -- T1: one no-answer dial today, the 5-hour same-day wait still running.
  e := _cn.retrying(1001, array[_cn.at(-10)]);
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  r := screening_v2.sweep_phone_same_day_retry(200, _cn.at());
  perform _cn.assert('T the same-day sweep does not move it yet (the wait is running)',
    (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e)
    and _cn.ledger(e, 'retry.same_day_due') = 0, r::text);
  r := to_jsonb(_cn.go(1001));
  perform _cn.assert('T a waiting retry is brought forward and stamped', r #>> '{}' = 'stamped');
  select to_jsonb(x) into after from screening_v2.phone_engagements x where x.id = e;
  perform _cn.assert('T moved exactly as #27b moves it: state, state_reason, version, updated_at (and the stamp)',
    after ->> 'state' = 'eligible' and after ->> 'state_reason' = 'call_now'
    and (after ->> 'version')::integer = (before ->> 'version')::integer + 1
    and (after ->> 'updated_at')::timestamptz = _cn.at()
    and (after ->> 'call_now_at')::timestamptz = _cn.at()
    and (after - '{state,state_reason,version,updated_at,call_now_at}'::text[])
        = (before - '{state,state_reason,version,updated_at,call_now_at}'::text[]), after::text);
  perform _cn.assert('T one applied ledger row, internal, prior state and reason call_now',
    _cn.ledger(e) = 1
    and (select ev.applied and ev.source = 'internal' and ev.metadata ->> 'reason' = 'call_now'
                and ev.metadata ->> 'prior_state' = 'awaiting_retry'
           from screening_v2.phone_call_events ev where ev.engagement_id = e and ev.event_type = 'engagement.call_now_retry'));
  perform _cn.assert('T it is due: the urgent read and the ordinary read both return it',
    _cn.urgent(_cn.at(1)) @> array[e]
    and exists (select 1 from screening_v2.list_phone_due(_cn.at(1), 1000, 60) d where d.id = e));
  r := _cn.press(1001, _cn.at(2));
  perform _cn.assert('T a second press neither moves again nor writes a second ledger row',
    r ->> 'outcome' = 'stamped' and _cn.ledger(e) = 1
    and (select version from screening_v2.phone_engagements where id = e) = (after ->> 'version')::integer, r::text);
  r := screening_v2.sweep_phone_same_day_retry(200, _cn.at(400));
  r := screening_v2.sweep_phone_day_rolled(200, '2045-12-06T04:00:00Z');
  perform _cn.assert('T both sweeps after the move find nothing to do for it',
    _cn.ledger(e, 'retry.same_day_due') = 0 and _cn.ledger(e, 'day.rolled') = 0
    and (select state = 'eligible' and version = (after ->> 'version')::integer
           from screening_v2.phone_engagements where id = e));
  r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'call-now-test', 60, _cn.at(3));
  perform _cn.assert('T admit_phone_attempt really admits it as a no_answer_retry (the second dial today)',
    r ->> 'status' = 'ok'
    and (select a.kind = 'no_answer_retry' and a.ist_day_seq = 2 from screening_v2.phone_call_attempts a
          where a.engagement_id = e order by a.attempt_seq desc limit 1), r::text);
  -- c. The call is not answered: the request is `called` and nothing urgent happens again by itself.
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'no_answer', ended_at = _cn.at(4)
   where engagement_id = e and state <> 'ended';
  update screening_v2.phone_engagements set state = 'awaiting_retry', no_answer_attempts = 2, last_attempt_at = _cn.at(4)
   where id = e;
  r := _cn.press(1001, _cn.at(5));
  perform _cn.assert('T unanswered: the request is called, the stamp cleared, the retry NOT moved again',
    r ->> 'outcome' = 'called'
    and (select state = 'awaiting_retry' and call_now_at is null from screening_v2.phone_engagements where id = e)
    and _cn.ledger(e) = 1, r::text);
  r := _cn.press(1001, _cn.at(11));
  perform _cn.assert('T called is final: a later press leaves it',
    r = jsonb_build_object('status', 'final', 'outcome', 'called')
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e)
    and not (_cn.urgent(_cn.at(11)) @> array[e]));

  -- T2: two dials today: refused, nothing moved, no ledger row.
  e := _cn.retrying(1002, array[_cn.at(-300), _cn.at(-20)]);
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  r := to_jsonb(_cn.go(1002));
  perform _cn.assert('T 2 dials today: refused_two_today', r #>> '{}' = 'refused_two_today');
  perform _cn.assert('T 2 dials today: nothing moved, no ledger row',
    (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before and _cn.ledger(e) = 0);
  -- T3: three dials in the cycle: refused, nothing moved.
  e := _cn.retrying(1003, array['2045-12-03T06:00:00Z'::timestamptz, '2045-12-04T06:00:00Z', _cn.at(-20)]);
  update screening_v2.phone_engagements set no_answer_attempts = 2 where id = e;
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  r := to_jsonb(_cn.go(1003));
  perform _cn.assert('T 3 dials in the cycle: refused_three_calls', r #>> '{}' = 'refused_three_calls');
  perform _cn.assert('T 3 dials in the cycle: nothing moved, no ledger row',
    (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before and _cn.ledger(e) = 0);

  -- T4: every waiting reason leaves it awaiting_retry with no ledger row.
  e := _cn.retrying(1004, array[_cn.at(-20)], p_mapping => 2);
  r := to_jsonb(_cn.go(1004));
  perform _cn.assert('T job paused: waiting, still awaiting_retry', r #>> '{}' = 'waiting_job_paused'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 0);
  e := _cn.retrying(1005, array[_cn.at(-20)], p_mapping => 3, p_lane => 'cold');
  r := to_jsonb(_cn.go(1005));
  perform _cn.assert('T cold calling off: waiting, still awaiting_retry', r #>> '{}' = 'waiting_cold_off'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 0);
  e := _cn.retrying(1006, array[_cn.at(-20)], p_consent => false);
  r := to_jsonb(_cn.go(1006));
  perform _cn.assert('T no consent: waiting_prereqs, still awaiting_retry', r #>> '{}' = 'waiting_prereqs'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 0);
  e := _cn.retrying(1007, array['2045-12-04T06:00:00Z'::timestamptz]);
  r := to_jsonb(_cn.go(1007, '2045-12-05T16:00:00Z'));
  perform _cn.assert('T outside calling hours: waiting_window, still awaiting_retry',
    r #>> '{}' = 'waiting_window'
    and (select state = 'awaiting_retry' and call_now_at is null from screening_v2.phone_engagements where id = e)
    and _cn.ledger(e) = 0);
  e := _cn.retrying(1008, array[_cn.at(-20)], p_candidate => 1008);
  perform _cn.person(1009, p_candidate => 1008); e2 := _cn.eng(1009, 'dialing');
  perform _cn.ringing(e2, 1);
  r := to_jsonb(_cn.go(1008));
  perform _cn.assert('T a call in progress for the person: waiting_in_call, still awaiting_retry',
    r #>> '{}' = 'waiting_in_call'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 0);
  e := _cn.retrying(1010, array[_cn.at(-20)], p_candidate => 1010);
  perform _cn.person(1011, p_candidate => 1010); e2 := _cn.eng(1011, 'awaiting_retry');
  perform _cn.dial(e2, 1, _cn.at(-60));
  r := to_jsonb(_cn.go(1010));
  perform _cn.assert('T called today on another application (Guard B): refused, still awaiting_retry',
    r #>> '{}' = 'refused_called_today'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 0);
  e := _cn.retrying(1012, array[_cn.at(-20)]);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'scheduled', 'candidate_voice',
          _cn.id(9, 1), _cn.at(-5), _cn.at(-5))
  returning id into ap;
  r := to_jsonb(_cn.go(1012));
  perform _cn.assert('T a live appointment: refused_booked, still awaiting_retry, the booking untouched',
    r #>> '{}' = 'refused_booked'
    and (select state = 'awaiting_retry' from screening_v2.phone_engagements where id = e)
    and (select status = 'scheduled' from screening_v2.phone_appointments where id = ap) and _cn.ledger(e) = 0);

  -- T5: yesterday's no-answer (the day roll's case): brought forward; the day roll then finds nothing.
  e := _cn.retrying(1013, array['2045-12-04T09:00:00Z'::timestamptz]);
  r := to_jsonb(_cn.go(1013));
  perform _cn.assert('T yesterday''s attempt: brought forward and stamped', r #>> '{}' = 'stamped'
    and (select state = 'eligible' from screening_v2.phone_engagements where id = e) and _cn.ledger(e) = 1, r::text);
  r := screening_v2.sweep_phone_day_rolled(200, _cn.at(1));
  perform _cn.assert('T the day roll after it: no event, no error', _cn.ledger(e, 'day.rolled') = 0, r::text);

  -- T6: the sweep first, then the press: the press finds it eligible and moves nothing.
  e := _cn.retrying(1014, array[_cn.at(-320)]);
  r := screening_v2.sweep_phone_same_day_retry(200, _cn.at());
  perform _cn.assert('T the same-day sweep moved it first', _cn.ledger(e, 'retry.same_day_due') = 1
    and (select state = 'eligible' and state_reason = 'same_day_retry_due' from screening_v2.phone_engagements where id = e),
    r::text);
  r := to_jsonb(_cn.go(1014));
  perform _cn.assert('T the press after the sweep stamps it and writes no ledger row',
    r #>> '{}' = 'stamped' and _cn.ledger(e) = 0
    and (select state_reason = 'same_day_retry_due' from screening_v2.phone_engagements where id = e));
  r := screening_v2.sweep_phone_same_day_retry(200, _cn.at(2));
  perform _cn.assert('T the sweep again: no second event', _cn.ledger(e, 'retry.same_day_due') = 1, r::text);

  -- T7: the stamp expires: an ordinary eligible row that still obeys the daily limit.
  e := _cn.retrying(1015, array[_cn.at(-20)]);
  r := to_jsonb(_cn.go(1015));
  perform _cn.assert('T7 moved and stamped', r #>> '{}' = 'stamped');
  perform _cn.assert('T after 30 minutes the urgent read drops it; the ordinary read still has it',
    not (_cn.urgent(_cn.at(31)) @> array[e])
    and exists (select 1 from screening_v2.list_phone_due(_cn.at(31), 1000, 60) d where d.id = e));
  perform _cn.dial(e, 2, _cn.at(32), 2);
  r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'call-now-test', 60, _cn.at(33));
  perform _cn.assert('T no third dial today: admission refuses it', r ->> 'status' <> 'ok', r::text);
  -- The request lapses at the end of the day: the row stays an ordinary eligible row.
  e := _cn.retrying(1016, array[_cn.at(-20)]);
  r := to_jsonb(_cn.go(1016));
  perform _cn.assert('T moved and stamped (to lapse)', r #>> '{}' = 'stamped');
  r := _cn.press(1016, '2045-12-05T16:00:00Z');
  perform _cn.assert('T lapsed: stamp cleared, still eligible, out of the urgent read',
    r ->> 'outcome' = 'lapsed'
    and (select state = 'eligible' and call_now_at is null from screening_v2.phone_engagements where id = e)
    and not (_cn.urgent('2045-12-06T04:00:00Z') @> array[e]), r::text);

  -- T8: cancel after a moved retry.
  e := _cn.retrying(1017, array[_cn.at(-20)]);
  r := to_jsonb(_cn.go(1017));
  perform _cn.assert('T8 moved and stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1017), _cn.at(1));
  perform _cn.assert('T cancel alone after a move: request withdrawn, Christy not stopped, the retry put back (N17, N19)',
    r ->> 'status' = 'cancelled' and r ->> 'stop' = 'withdrawn'
    and (select call_now_outcome = 'cancelled' from screening_v2.partner_assessments where id = _cn.aid(1017))
    and (select state = 'eligible' and call_now_at is null
                and next_eligible_at = _cn.at(-19) + screening_v2.phone_same_day_retry_delay()
           from screening_v2.phone_engagements where id = e), r::text);
  e := _cn.retrying(1018, array[_cn.at(-20)]);
  perform _cn.assert('T8 the ordinary type starts', _cn.start(1018, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1018));
  perform _cn.assert('T8 moved and stamped (beside the ordinary row)', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1018), _cn.at(1));
  perform _cn.assert('T cancel beside the ordinary row: stamp cleared, the cycle stays eligible at its original time',
    r ->> 'status' = 'cancelled'
    and (select state = 'eligible' and call_now_at is null
                and next_eligible_at = _cn.at(-19) + screening_v2.phone_same_day_retry_delay()
           from screening_v2.phone_engagements where id = e), r::text);

  -- b. After refused_booked the booking is untouched by the press, the reconcile and a cancel of the
  -- Call now row beside the open ordinary row. Cancelling the LAST open phone row stops Christy as
  -- 0213's cancel does (N10), and that stop cancels her live appointments too.
  perform _cn.person(1019); e := _cn.eng(1019, 'scheduled');
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'confirmed', 'candidate_voice',
          _cn.id(9, 1), _cn.at(-5), _cn.at(-5))
  returning id into ap;
  perform _cn.assert('T b the ordinary type starts', _cn.start(1019, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1019));
  perform _cn.assert('T b refused_booked', r #>> '{}' = 'refused_booked', r::text);
  perform _cn.reconcile(_cn.at(3));
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1019), _cn.at(4));
  perform _cn.assert('T b cancel of the Call now row beside the ordinary row: the booking and its cycle untouched',
    r ->> 'status' = 'cancelled'
    and (select status = 'confirmed' from screening_v2.phone_appointments where id = ap)
    and (select state = 'scheduled' from screening_v2.phone_engagements where id = e), r::text);
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1019, 1), _cn.at(5));
  perform _cn.assert('T b then cancelling the ordinary row stops Christy and her booking (0213, N17)',
    r ->> 'stop' = 'stopped'
    and (select status = 'cancelled' from screening_v2.phone_appointments where id = ap)
    and (select state = 'cancelled' from screening_v2.phone_engagements where id = e), r::text);
end;
$$;

-- ── H. N18: holds are kept ───────────────────────────────────────────────────────────────────
-- An eligible cycle whose next try is later (the candidate asked in the call to be called later,
-- provider pacing, a reclaimed lease, the questions grace) answers waiting_hold: nothing is written,
-- the ordinary read and admission still wait for the hold. At the hold's end the press stamps it.
create function _cn.due(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_due(p_now, 1000, 60) d where d.id = p_eng)
$$;

create function _cn.eng_of(p_n integer) returns uuid language sql stable as $$
  select e.id from screening_v2.phone_engagements e where e.application_link_id = _cn.link(p_n)
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1
$$;

do $$
declare e uuid; r jsonb; before jsonb; v jsonb; i integer;
  reasons text[] := array['callback_deferred_in_call', 'infra_deferred', 'lease_reclaimed', null];
begin
  for i in 1..4 loop
    perform _cn.person(1100 + i); e := _cn.eng(1100 + i);
    perform _cn.dial(e, 1, _cn.at(-30));
    update screening_v2.phone_engagements
       set state_reason = reasons[i], next_eligible_at = _cn.at(90), last_attempt_at = _cn.at(-29)
     where id = e;
    select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
    r := to_jsonb(_cn.go(1100 + i));
    perform _cn.assert('H hold ' || coalesce(reasons[i], 'without a reason') || ': waiting_hold',
      r #>> '{}' = 'waiting_hold', r::text);
    perform _cn.assert('H hold ' || coalesce(reasons[i], 'without a reason') || ': the row unchanged',
      (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before);
    perform _cn.assert('H hold ' || coalesce(reasons[i], 'without a reason') || ': not urgent, not due',
      not (_cn.urgent(_cn.at(1)) @> array[e]) and not _cn.due(e, _cn.at(9)));
    r := screening_v2.admit_phone_attempt(e, 'initial', 'call-now-test', 60, _cn.at(9));
    perform _cn.assert('H hold ' || coalesce(reasons[i], 'without a reason') || ': admission still refuses',
      r ->> 'status' <> 'ok', r::text);
  end loop;
  v := screening_v2.partner_assessment_view(_cn.id(1, 1), _cn.aid(1101));
  perform _cn.assert('H the view carries the hold time and that the candidate asked to be called later',
    (v -> 'call_now' ->> 'hold_until')::timestamptz = _cn.at(90)
    and (v -> 'call_now' ->> 'asked_later')::boolean, v::text);
  v := screening_v2.partner_assessment_view(_cn.id(1, 1), _cn.aid(1104));
  perform _cn.assert('H a hold with no reason: the time, not asked later',
    (v -> 'call_now' ->> 'hold_until')::timestamptz = _cn.at(90)
    and not (v -> 'call_now' ->> 'asked_later')::boolean, v::text);
  r := _cn.press(1101, _cn.at(91));
  perform _cn.assert('H at the end of the hold the press stamps it',
    r ->> 'outcome' = 'stamped' and _cn.urgent(_cn.at(92)) @> array[_cn.eng_of(1101)], r::text);
end;
$$;

-- ── B. N19: a withdrawn request puts a moved retry back ──────────────────────────────────────
-- When the stamp is cleared (cancel, lapse, closed, another outcome) and no call went out since the
-- move, the moved retry stays eligible with its original time: last_attempt_at + the same-day delay,
-- or the next day's opening when that day's two dials are used. The ordinary read and admission then
-- wait for that time.
do $$
declare e uuid; r jsonb; before jsonb; back timestamptz;
begin
  -- B1: cancel of the Call now row, the only row.
  e := _cn.retrying(1111, array[_cn.at(-10)]);
  back := _cn.at(-9) + screening_v2.phone_same_day_retry_delay();
  r := to_jsonb(_cn.go(1111));
  perform _cn.assert('B1 moved and stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1111), _cn.at(1));
  perform _cn.assert('B1 cancel alone: withdrawn, Christy not stopped',
    r ->> 'status' = 'cancelled' and r ->> 'stop' = 'withdrawn', r::text);
  perform _cn.assert('B1 the retry gets its original time back, still eligible, stamp cleared',
    (select state = 'eligible' and call_now_at is null and next_eligible_at = back
       from screening_v2.phone_engagements where id = e));
  perform _cn.assert('B1 the ordinary read waits for that time, then offers it',
    not _cn.due(e, _cn.at(2)) and not _cn.due(e, back - interval '1 minute') and _cn.due(e, back));
  r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'call-now-test', 60, _cn.at(3));
  perform _cn.assert('B1 admission refuses it before that time', r ->> 'status' <> 'ok', r::text);

  -- B2: cancel of the Call now row beside an open ordinary row (review M2).
  e := _cn.retrying(1112, array[_cn.at(-10)]);
  perform _cn.assert('B2 the ordinary type starts', _cn.start(1112, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1112));
  perform _cn.assert('B2 moved and stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1112), _cn.at(1));
  perform _cn.assert('B2 put back beside the ordinary row: not due 2 minutes later, due at the original time',
    r ->> 'status' = 'cancelled'
    and (select state = 'eligible' and next_eligible_at = back from screening_v2.phone_engagements where id = e)
    and not _cn.due(e, _cn.at(3)) and _cn.due(e, back), r::text);
  r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'call-now-test', 60, _cn.at(3));
  perform _cn.assert('B2 admission refuses it 2 minutes later', r ->> 'status' <> 'ok', r::text);

  -- B3: the request lapses when calling hours close (a dial at 19:00 IST, moved at 19:10).
  e := _cn.retrying(1113, array['2045-12-05T13:30:00Z'::timestamptz]);
  back := '2045-12-05T13:31:00Z'::timestamptz + screening_v2.phone_same_day_retry_delay();
  r := to_jsonb(_cn.go(1113, '2045-12-05T13:40:00Z'));
  perform _cn.assert('B3 moved and stamped', r #>> '{}' = 'stamped');
  r := _cn.press(1113, '2045-12-05T15:31:00Z');
  perform _cn.assert('B3 lapsed at closing time: put back', r ->> 'outcome' = 'lapsed'
    and (select state = 'eligible' and call_now_at is null and next_eligible_at = back
           from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.assert('B3 the ordinary read waits for the original time',
    not _cn.due(e, '2045-12-05T15:32:00Z') and not _cn.due(e, back - interval '1 minute') and _cn.due(e, back));

  -- B4: the assessment closes (expired): put back.
  e := _cn.retrying(1114, array[_cn.at(-10)]);
  back := _cn.at(-9) + screening_v2.phone_same_day_retry_delay();
  r := to_jsonb(_cn.go(1114));
  perform _cn.assert('B4 moved and stamped', r #>> '{}' = 'stamped');
  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'phone_expired' where id = _cn.aid(1114);
  r := _cn.press(1114, _cn.at(1));
  perform _cn.assert('B4 closed: put back', r ->> 'outcome' = 'closed'
    and (select state = 'eligible' and call_now_at is null and next_eligible_at = back
           from screening_v2.phone_engagements where id = e)
    and not _cn.due(e, _cn.at(2)), r::text);

  -- B5: another outcome (the job paused), then a second press once it is enabled again.
  e := _cn.retrying(1115, array[_cn.at(-10)]);
  r := to_jsonb(_cn.go(1115));
  perform _cn.assert('B5 moved and stamped', r #>> '{}' = 'stamped');
  update screening_v2.ashby_application_links set job_mapping_id = _cn.id(13, 2) where id = _cn.link(1115);
  r := _cn.press(1115, _cn.at(1));
  perform _cn.assert('B5 job paused: put back', r ->> 'outcome' = 'waiting_job_paused'
    and (select state = 'eligible' and call_now_at is null and next_eligible_at = back
           from screening_v2.phone_engagements where id = e), r::text);
  update screening_v2.ashby_application_links set job_mapping_id = _cn.id(13, 1) where id = _cn.link(1115);
  r := _cn.press(1115, _cn.at(3));
  perform _cn.assert('B5 a second press brings it forward again (no second move, no second ledger row)',
    r ->> 'outcome' = 'stamped' and _cn.ledger(e) = 1
    and (select state = 'eligible' and next_eligible_at = _cn.at(3) and call_now_at = _cn.at(3)
           from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.assert('B5 and the urgent read has it', _cn.urgent(_cn.at(4)) @> array[e]);

  -- B6: that day's two dials used (one dated before the request, so no call followed it): the next
  -- day's opening.
  e := _cn.retrying(1116, array[_cn.at(-200)]);
  r := to_jsonb(_cn.go(1116));
  perform _cn.assert('B6 moved and stamped', r #>> '{}' = 'stamped');
  perform _cn.dial(e, 2, _cn.at(-5), 2);
  update screening_v2.phone_engagements set last_attempt_at = _cn.at(-4) where id = e;
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1116), _cn.at(1));
  perform _cn.assert('B6 two dials that day: put back to the next day''s opening (09:00 IST)',
    (select state = 'eligible' and next_eligible_at = '2045-12-06T03:30:00Z'
       from screening_v2.phone_engagements where id = e), r::text);

  -- B7: a call went out after the move: nothing is put back.
  e := _cn.retrying(1117, array[_cn.at(-10)]);
  r := to_jsonb(_cn.go(1117));
  perform _cn.assert('B7 moved and stamped', r #>> '{}' = 'stamped');
  r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'call-now-test', 60, _cn.at(1));
  perform _cn.assert('B7 admitted', r ->> 'status' = 'ok', r::text);
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'no_answer', ended_at = _cn.at(2)
   where engagement_id = e and state <> 'ended';
  update screening_v2.phone_engagements set state = 'awaiting_retry', no_answer_attempts = 2, last_attempt_at = _cn.at(2),
         next_eligible_at = '2045-12-06T03:30:00Z'
   where id = e;
  select to_jsonb(x) - 'call_now_at' into before from screening_v2.phone_engagements x where x.id = e;
  r := _cn.press(1117, _cn.at(3));
  perform _cn.assert('B7 called: the stamp cleared, nothing else touched', r ->> 'outcome' = 'called'
    and (select call_now_at is null from screening_v2.phone_engagements where id = e)
    and (select to_jsonb(x) - 'call_now_at' from screening_v2.phone_engagements x where x.id = e) = before, r::text);
end;
$$;

-- ── K. N17: cancelling a Call now row only withdraws the request ─────────────────────────────
do $$
declare e uuid; r jsonb; ap uuid; n0 integer;
begin
  -- K1: with a booking, as the only row.
  perform _cn.person(1121); e := _cn.eng(1121, 'scheduled');
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'confirmed', 'candidate_voice',
          _cn.id(9, 1), _cn.at(-5), _cn.at(-5))
  returning id into ap;
  r := to_jsonb(_cn.go(1121));
  perform _cn.assert('K1 refused_booked', r #>> '{}' = 'refused_booked', r::text);
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1121), _cn.at(1));
  perform _cn.assert('K1 cancel with a booking: withdrawn, no stop pending, the booking and its cycle untouched',
    r ->> 'status' = 'cancelled' and r ->> 'stop' = 'withdrawn'
    and (select state = 'cancelled' and not phone_stop_pending and call_now_outcome = 'refused_booked'
           from screening_v2.partner_assessments where id = _cn.aid(1121))
    and (select status = 'confirmed' from screening_v2.phone_appointments where id = ap)
    and (select state = 'scheduled' from screening_v2.phone_engagements where id = e), r::text);
  -- K2: beside an open ordinary row.
  perform _cn.person(1122); e := _cn.eng(1122);
  perform _cn.assert('K2 the ordinary type starts', _cn.start(1122, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1122));
  perform _cn.assert('K2 stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1122), _cn.at(1));
  perform _cn.assert('K2 cancel beside the ordinary row: Christy still calls, the ordinary row untouched',
    r ->> 'stop' = 'withdrawn'
    and (select state = 'eligible' and call_now_at is null from screening_v2.phone_engagements where id = e)
    and (select state in ('starting', 'active') and not phone_stop_pending
           from screening_v2.partner_assessments where id = _cn.aid(1122, 1))
    and _cn.due(e, _cn.at(2)), r::text);
  -- K3: the only row, no booking.
  perform _cn.person(1123); e := _cn.eng(1123);
  r := to_jsonb(_cn.go(1123));
  perform _cn.assert('K3 stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1123), _cn.at(1));
  perform _cn.assert('K3 cancel as the only row: Christy still calls',
    r ->> 'stop' = 'withdrawn' and (select call_now_outcome = 'cancelled' and not phone_stop_pending
                                       from screening_v2.partner_assessments where id = _cn.aid(1123))
    and (select state = 'eligible' and terminal_at is null from screening_v2.phone_engagements where id = e)
    and _cn.due(e, _cn.at(2)), r::text);
  -- K5: 0213's reconcile after those cancels stops nothing.
  n0 := (select count(*) from screening_v2.phone_call_events where event_type like 'engagement.%cancel%');
  r := screening_v2.partner_reconcile_phone_assessments(_cn.at(5), 1000);
  perform _cn.assert('K5 0213''s reconcile after cancelled Call now rows stops nothing',
    (select state = 'scheduled' from screening_v2.phone_engagements where id = _cn.eng_of(1121))
    and (select status = 'confirmed' from screening_v2.phone_appointments where id = ap)
    and (select state = 'eligible' from screening_v2.phone_engagements where id = _cn.eng_of(1122))
    and (select state = 'eligible' from screening_v2.phone_engagements where id = _cn.eng_of(1123))
    and (select count(*) from screening_v2.phone_call_events where event_type like 'engagement.%cancel%') = n0, r::text);
  -- K4: cancelling the ORDINARY row with a Call now row open stops Christy, booked call included.
  perform _cn.person(1124); e := _cn.eng(1124, 'scheduled');
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'confirmed', 'candidate_voice',
          _cn.id(9, 1), _cn.at(-5), _cn.at(-5))
  returning id into ap;
  perform _cn.assert('K4 the ordinary type starts', _cn.start(1124, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1124));
  perform _cn.assert('K4 the Call now row: refused_booked', r #>> '{}' = 'refused_booked', r::text);
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1124, 1), _cn.at(1));
  perform _cn.assert('K4 cancel of the ordinary row stops Christy and her booking (0213)',
    r ->> 'stop' = 'stopped'
    and (select status = 'cancelled' from screening_v2.phone_appointments where id = ap)
    and (select state = 'cancelled' from screening_v2.phone_engagements where id = e), r::text);
  perform _cn.assert('K4 the Call now row reads the stop: no booked time, the cycle cancelled in Ashby',
    (select v -> 'call_now' ->> 'call_at' is null
            and v -> 'phone' -> 'engagement' ->> 'state' = 'cancelled'
       from (select screening_v2.partner_assessment_view(_cn.id(1, 1), _cn.aid(1124)) v) q));
  -- K6: an open Call now request beside it, the ordinary row cancelled: the request then reads the stop.
  perform _cn.person(1125); e := _cn.eng(1125);
  perform _cn.assert('K6 the ordinary type starts', _cn.start(1125, _cn.at(), 1) ->> 'status' = 'ok');
  r := to_jsonb(_cn.go(1125));
  perform _cn.assert('K6 stamped', r #>> '{}' = 'stamped');
  r := screening_v2.partner_cancel_phone_assessment(_cn.id(1, 1), _cn.aid(1125, 1), _cn.at(1));
  perform _cn.assert('K6 the ordinary cancel stops Christy', r ->> 'stop' = 'stopped'
    and (select state = 'cancelled' from screening_v2.phone_engagements where id = e), r::text);
  r := _cn.press(1125, _cn.at(2));
  perform _cn.assert('K6 the Call now request then answers refused_finished and leaves the urgent read',
    r ->> 'outcome' = 'refused_finished' and not (_cn.urgent(_cn.at(2)) @> array[e]), r::text);
end;
$$;

-- ── M. Review minors: 3-dial exemptions, infra_deferred, a dead bound session ────────────────
do $$
declare e uuid; r jsonb; s uuid; before jsonb;
begin
  -- m2: 3 dials reached, but the cycle is bound to a live session (consent given): exempt, as admission.
  perform _cn.person(1131); e := _cn.eng(1131);
  perform _cn.dial(e, 1, '2045-12-02T06:00:00Z'); perform _cn.dial(e, 2, '2045-12-03T06:00:00Z');
  perform _cn.dial(e, 3, '2045-12-04T06:00:00Z');
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, phone_engagement_id)
  values (_cn.id(10, 1131), _cn.id(2, 2), 'live', 'livekit', 'created', _cn.at(-60), e)
  returning id into s;
  update screening_v2.phone_engagements set session_id = s, no_answer_attempts = 2 where id = e;
  r := to_jsonb(_cn.go(1131));
  perform _cn.assert('M m2 3 dials but a bound session: exempt as admission is, stamped', r #>> '{}' = 'stamped', r::text);
  -- m5: an attempt abandoned infra_deferred never went out: not `called`. Later in the day, so the
  -- earlier sections' stamps (30 minutes) no longer fill the urgent read's 5 places.
  perform _cn.person(1132); e := _cn.eng(1132);
  r := to_jsonb(_cn.go(1132, _cn.at(200)));
  perform _cn.assert('M m5 stamped', r #>> '{}' = 'stamped');
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, abandon_reason, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (e, 1, 0, 'initial', 'abandoned', 'infra_deferred', screening_v2.phone_ist_date(_cn.at(201)), 1, 'eligible',
          _cn.at(201), _cn.at(201), _cn.at(201));
  r := _cn.press(1132, _cn.at(202));
  perform _cn.assert('M m5 an infra_deferred attempt is not a call: still stamped and in the urgent read',
    r ->> 'outcome' = 'stamped' and _cn.urgent(_cn.at(203)) @> array[e], r::text);
  -- m6: a retry bound to a dead session: waiting_retry, nothing moved.
  e := _cn.retrying(1133, array[_cn.at(-10)]);
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, phone_engagement_id)
  values (_cn.id(10, 1133), _cn.id(2, 2), 'live', 'livekit', 'created', _cn.at(-60), e)
  returning id into s;
  update screening_v2.call_sessions set status = 'failed' where id = s;
  update screening_v2.phone_engagements set session_id = s where id = e;
  select to_jsonb(x) into before from screening_v2.phone_engagements x where x.id = e;
  r := to_jsonb(_cn.go(1133));
  perform _cn.assert('M m6 a dead bound session: waiting_retry, the row unchanged, no ledger row',
    r #>> '{}' = 'waiting_retry'
    and (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = e) = before and _cn.ledger(e) = 0, r::text);
end;
$$;

-- ── V. The view and the reconcile ────────────────────────────────────────────────────────────
do $$
declare v jsonb; r jsonb;
begin
  v := screening_v2.partner_assessment_view(_cn.id(1, 1), _cn.aid(201));
  perform _cn.assert('V a Call now row carries its request and the booked time',
    v -> 'call_now' ->> 'outcome' = 'refused_booked'
    and (v -> 'call_now' ->> 'call_at')::timestamptz = '2045-12-06T06:00:00Z'
    and (v -> 'call_now' ->> 'requested_at')::timestamptz = _cn.at()
    and v -> 'call_now' ->> 'day' = '2045-12-05'
    and v -> 'call_now' ? 'opens_at'
    and jsonb_typeof(v -> 'phone') = 'object', v::text);
  v := screening_v2.partner_assessment_view(_cn.id(1, 1), _cn.aid(602, 1));
  perform _cn.assert('V an ordinary phone row carries none', v -> 'call_now' = 'null'::jsonb and jsonb_typeof(v -> 'phone') = 'object', v::text);
  r := screening_v2.partner_reconcile_call_now(_cn.at(20), 1000);
  perform _cn.assert('V the reconcile lists the open requests, ids only, first requested first',
    r ->> 'status' = 'ok' and jsonb_array_length(r -> 'requests') >= 10
    and not exists (select 1 from jsonb_array_elements(r -> 'requests') q
                     where (select array_agg(k order by k) from jsonb_object_keys(q) k) <> array['assessment_id', 'connection_id'])
    and not exists (select 1 from jsonb_array_elements(r -> 'requests') q
                      join screening_v2.partner_assessments a on a.id = (q ->> 'assessment_id')::uuid
                     where not screening_v2.partner_call_now_open(a.call_now_outcome)), r::text);
  perform _cn.assert('V and the API presses each', _cn.reconcile(_cn.at(20)) >= 10);
  perform _cn.assert('V the reconcile leaves final requests alone',
    (select call_now_outcome from screening_v2.partner_assessments where id = _cn.aid(208)) = 'refused_do_not_call'
    and (select call_now_outcome from screening_v2.partner_assessments where id = _cn.aid(701)) = 'called');
  perform _cn.assert('V bad input', screening_v2.partner_reconcile_call_now(_cn.at(), 0) = jsonb_build_object('status', 'invalid_request')
    and screening_v2.partner_press_call_now(null, _cn.aid(1), _cn.at()) = jsonb_build_object('status', 'invalid_request')
    and screening_v2.partner_press_call_now(_cn.id(1, 1), _cn.aid(602, 1), _cn.at()) = jsonb_build_object('status', 'not_found'));
end;
$$;

do $$
begin
  perform _cn.assert('Z every section ran',
    (select count(distinct left(label, 2)) from _cn.passed) >= 12);
  raise notice 'ASHBY PARTNER CALL NOW: % assertions passed', (select count(*) from _cn.passed);
end;
$$;

rollback;
