-- 0193 (M045 S5b): the phone part of the work probe and release_phone_sweep, proven on real Postgres.
--
-- Executed by scripts/test-m045-phone-probe.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end; every scenario runs in its own subtransaction that is
-- rolled back too, and every real sweep is run in a further subtransaction that is rolled back, so
-- each starts from the same base rows. Any failed assertion raises and stops psql.
--
-- What it proves:
--   1. the frame: work_probe_phone STABLE, SECURITY DEFINER, search_path pinned, service_role only;
--      release_phone_sweep service_role only; work_probe answers the phone key exactly as
--      work_probe_phone when the `phone` group is asked for, and null when it is not;
--   2. the halt switch and the test gate read exactly as phone_due_gate (0186) reads them;
--   3. due_exists: today's due read's filters (state, terminal, clock, reconnect backoff, the M017
--      hold on the ordinary batch only) plus the pass's appointment gate, one state at a time; under
--      a test gate, the gate's engagement only; in dialable mode it IS phone_due_any (list_phone_due);
--   4. PARITY, key by key, against the REAL function at the same instant: probe false => the
--      function finds nothing and changes nothing (every table it writes, row for row); probe true
--      => it acts. reclaim_phone_attempt_leases, expire_phone_appointments (scan and wedge
--      release), sweep_phone_day_rolled, sweep_phone_same_day_retry, sweep_phone_orphan_sessions,
--      sweep_phone_stranded_sessions (its stranded, late-completion and heal scans),
--      sweep_phone_stranded_recordings and finalize_phone_partial_sessions (both arms); and the
--      reconcile read's window (live_attempts);
--   5. release_phone_sweep: releases only the caller's own lease; a later claim then succeeds at once;
--   6. it writes nothing;
--   7. cost: on a production-shaped fixture (20,000 engagements, 20,000 attempts, 20,000 sessions),
--      after ANALYZE, a probe call makes NO sequential scan of phone_engagements,
--      phone_call_attempts or call_sessions (pg_stat_get_xact_numscans), in both due-read modes; the
--      plans of its heaviest statements are printed, and the mean time of a call.
--
-- The clock is pinned: T = 2031-06-18 12:00 IST (06:30 UTC), a date no other suite uses. Made-up
-- people only ("+9162..." numbers that no real line has, "@example.test" addresses).

begin;

create schema _pp;
create table _pp.passed (label text primary key);
create table _pp.base (v jsonb);

create function _pp.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'phone probe FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _pp.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _pp.t() returns timestamptz language sql immutable as $$ select timestamptz '2031-06-18 06:30:00+00' $$;
create function _pp.ago(p_secs numeric) returns timestamptz language sql immutable as $$ select _pp.t() - make_interval(secs => p_secs) $$;
create function _pp.id(p_kind integer, p_n integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _pp.probe(p_params jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select screening_v2.work_probe_phone(_pp.t(), p_params)
$$;

-- The tables a phone sweep can write, fingerprinted row for row.
create function _pp.fp() returns text language plpgsql as $$
declare
  t text;
  v text;
  acc text := '';
begin
  foreach t in array array['phone_engagements', 'phone_call_attempts', 'call_sessions', 'phone_appointments',
                           'phone_call_events', 'job_queue', 'assessments', 'phone_sweep_leases'] loop
    execute format('select md5(coalesce(string_agg(x::text, %L order by x::text), %L)) from screening_v2.%I x', '|', '', t) into v;
    acc := acc || t || ':' || v || ';';
  end loop;
  return acc;
end;
$$;

-- Run one real function (p_call returns jsonb) in a rolled-back subtransaction: {result, changed, raised}.
create function _pp.act(p_call text) returns jsonb language plpgsql as $$
declare
  v_before text;
  v_after text;
  v_res jsonb;
  v_out jsonb;
begin
  begin
    v_before := _pp.fp();
    execute p_call into v_res;
    v_after := _pp.fp();
    v_out := jsonb_build_object('result', v_res, 'changed', v_before is distinct from v_after, 'raised', null);
    raise exception using errcode = 'P0001', message = 'pp_rollback';
  exception
    when sqlstate 'P0001' then
      if sqlerrm <> 'pp_rollback' then
        v_out := jsonb_build_object('result', null, 'changed', true, 'raised', sqlerrm);
      end if;
    when others then
      v_out := jsonb_build_object('result', null, 'changed', true, 'raised', sqlerrm);
  end;
  return v_out;
end;
$$;

-- The base answer (read with `full`), before any scenario row: a key already true here (a row another
-- suite or the seed left) keeps only its parity checks (probe false => the real function finds nothing
-- and changes nothing; probe true => it acts), never a constant.
create function _pp.expect(p_path text[], p_value boolean) returns boolean language sql as $$
  select case when ((select b.v from _pp.base b) #>> p_path)::boolean then null else p_value end
$$;

-- Whether the base answered no work at all (no key true). The scan counters of the cost section
-- measure an IDLE lane; with work another suite or the seed left, a key that is true goes on to read
-- its candidate rows (for example the appointment expiry's terminal-engagement check under an overdue
-- slot), so the counters are read only on an idle base; the plan checks below run in every case.
create function _pp.base_idle() returns boolean language sql as $$
  select not exists (
    select 1 from _pp.base b, jsonb_each(b.v - 'sweeps' - 'halt_reason' - 'control_present' - 'halted') x where x.value = 'true'::jsonb
    union all
    select 1 from _pp.base b, jsonb_each(b.v -> 'sweeps') x where x.value = 'true'::jsonb)
$$;

-- The parity rule for one key in one state: p_acted is the function's own "it acted" read of its
-- answer (a jsonb path expression over `result`).
create function _pp.parity(p_label text, p_path text[], p_expect boolean, p_call text, p_acted text,
                           p_params jsonb default '{}'::jsonb)
returns void language plpgsql as $$
declare
  v_probe boolean := (_pp.probe(p_params) #>> p_path)::boolean;
  v jsonb := _pp.act(p_call);
  v_acted boolean;
  v_exp boolean := _pp.expect(p_path, p_expect);
begin
  if v ->> 'raised' is not null then
    v_acted := true;
    raise notice 'phone probe: % raised in the real function (%): it touched a row', p_label, v ->> 'raised';
  else
    execute format('select coalesce((%s), false) from (select %L::jsonb as r) x', p_acted, v -> 'result') into v_acted;
  end if;
  if v_exp is not null then
    perform _pp.ok(p_label || ': probe answers ' || v_exp::text, v_probe = v_exp, coalesce(v_probe::text, 'null'));
  end if;
  perform _pp.ok(p_label || ': probe false => the function finds nothing and changes nothing',
    v_probe or (not v_acted and not (v ->> 'changed')::boolean), v::text);
  if v_exp is true then
    perform _pp.ok(p_label || ': probe true and the function acts', v_acted or (v ->> 'changed')::boolean, v::text);
  end if;
end;
$$;

create function _pp.scenario(p_label text, p_setup text, p_checks text) returns void language plpgsql as $$
begin
  begin
    execute p_setup;
    execute p_checks;
    raise exception using errcode = 'P0001', message = 'pp_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'pp_rollback' then
      raise;
    end if;
  end;
  insert into _pp.passed (label) values ('scenario: ' || p_label) on conflict do nothing;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Frame
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  f oid;
  p record;
  v jsonb;
  w jsonb;
begin
  foreach f in array array['screening_v2.work_probe_phone(timestamptz, jsonb)'::regprocedure,
                           'screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean)'::regprocedure,
                           'screening_v2.release_phone_sweep(text, text)'::regprocedure] loop
    select provolatile, prosecdef, proconfig, proname into p from pg_proc where oid = f;
    perform _pp.ok('frame: ' || p.proname || ' SECURITY DEFINER', p.prosecdef, '');
    perform _pp.ok('frame: ' || p.proname || ' search_path pinned', p.proconfig @> array['search_path=pg_catalog, screening_v2'], coalesce(p.proconfig::text, 'null'));
    perform _pp.ok('frame: ' || p.proname || ' service_role may execute', has_function_privilege('service_role', f, 'execute'), '');
    perform _pp.ok('frame: ' || p.proname || ' anon may not execute', not has_function_privilege('anon', f, 'execute'), '');
    perform _pp.ok('frame: ' || p.proname || ' authenticated may not execute', not has_function_privilege('authenticated', f, 'execute'), '');
    perform _pp.ok('frame: ' || p.proname || ' no PUBLIC grant', not exists (select 1 from pg_proc, aclexplode(proacl) a where oid = f and a.grantee = 0), '');
  end loop;
  perform _pp.ok('frame: work_probe_phone is STABLE',
    (select provolatile from pg_proc where oid = 'screening_v2.work_probe_phone(timestamptz, jsonb)'::regprocedure) = 's', '');
  perform _pp.ok('frame: work_probe is still STABLE',
    (select provolatile from pg_proc where oid = 'screening_v2.work_probe(timestamptz, jsonb)'::regprocedure) = 's', '');
  -- The reclaim grace is >= 0, which makes the probe's `lease_expires_at <= p_now` conjunct implied.
  perform _pp.ok('frame: the answered reclaim grace is not negative', screening_v2.phone_answered_reclaim_grace() >= interval '0 seconds', '');

  v := _pp.probe();
  perform _pp.ok('shape: exactly the phone keys',
    (select array_agg(k order by k) from jsonb_object_keys(v) k)
      = array['appointments_overdue', 'control_present', 'due_exists', 'expired_attempt_leases', 'halt_reason',
              'halted', 'live_attempts', 'sweeps', 'test_gate'],
    (select string_agg(k, ',' order by k) from jsonb_object_keys(v) k));
  perform _pp.ok('shape: the six sweeps',
    (select array_agg(k order by k) from jsonb_object_keys(v -> 'sweeps') k)
      = array['dayroll', 'orphansess', 'partialfin', 'recstrand', 'sameday', 'stranded'], v::text);
  perform _pp.ok('shape: booleans and a reason only',
    (select bool_and(jsonb_typeof(x.value) = 'boolean') from jsonb_each(v - 'halt_reason' - 'sweeps') x)
    -- Without `full` the five long-grace sweeps are not looked at (null); partialfin always is.
    and (select bool_and(case when x.key = 'partialfin' then jsonb_typeof(x.value) = 'boolean' else jsonb_typeof(x.value) = 'null' end)
           from jsonb_each(v -> 'sweeps') x)
    and (select bool_and(jsonb_typeof(x.value) = 'boolean') from jsonb_each(_pp.probe('{"full": true}') -> 'sweeps') x)
    and jsonb_typeof(v -> 'halt_reason') in ('null', 'string'), v::text);

  w := screening_v2.work_probe(_pp.t(), '{"groups": ["phone"]}');
  perform _pp.ok('work_probe: the phone group answers work_probe_phone', w -> 'phone' = v, w::text);
  w := screening_v2.work_probe(_pp.t(), '{"groups": ["phone"], "phone_due_dialable": 1, "phone_reconnect_backoff_seconds": 30}');
  perform _pp.ok('work_probe: the phone knobs reach the phone part',
    w -> 'phone' = _pp.probe('{"phone_due_dialable": 1, "phone_reconnect_backoff_seconds": 30}'), w::text);
  w := screening_v2.work_probe(_pp.t(), '{"groups": ["queues"]}');
  perform _pp.ok('work_probe: not asked, the phone key is null (nothing read)', jsonb_typeof(w -> 'phone') = 'null', w::text);
  w := screening_v2.work_probe(_pp.t(), '{}');
  perform _pp.ok('work_probe: every group asked, the phone key is an object', jsonb_typeof(w -> 'phone') = 'object', w::text);
  perform _pp.ok('params: a non-object is the defaults', screening_v2.work_probe_phone(_pp.t(), '"x"'::jsonb) = v, '');
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Base rows (made-up people) and the base answer
-- ═══════════════════════════════════════════════════════════════════════
insert into auth.users (id, email) values (_pp.id(1, 1), 'm045-phone-probe@example.test') on conflict (id) do nothing;
insert into screening_v2.roles (id, title) values (_pp.id(2, 1), 'M045 phone probe role');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, ai_screening_stage_id, ta_screening_stage_id, owner_id, status, screening_mode)
values (_pp.id(3, 1), 'pp-job-1', _pp.id(2, 1), 'pp-stage-1', 'pp-stage-2', _pp.id(1, 1), 'enabled', 'phone_primary');
insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null, updated_at = _pp.ago(86400)
 where control_key = 'default';
update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
-- Read with `full`, so the base also sees the five long-grace sweep keys (without it they answer null,
-- and a row another suite or the seed left, for example a recording stranded long before the pinned
-- instant, would make a scenario's "false" expectation fail on the CI database).
insert into _pp.base values (_pp.probe('{"full": true}'));

do $$
declare
  v jsonb := (select b.v from _pp.base b);
begin
  perform _pp.ok('base: the switch reads running', (v ->> 'control_present')::boolean and not (v ->> 'halted')::boolean, v::text);
  perform _pp.ok('base: the pinned instant is inside the IST calling window', screening_v2.phone_ist_window_open(_pp.t()), '');
  perform _pp.ok('base: the pinned IST day is used by no other suite',
    not exists (select 1 from screening_v2.phone_call_attempts where ist_date = screening_v2.phone_ist_date(_pp.t())), '');
  raise notice 'phone probe: base answer %', v;
end $$;

-- One engagement chain: candidate id(10,n), link id(11,n), engagement id(25,n), with the triggers off.
create function _pp.chain(p_n integer, p_state text, p_set text default '', p_intake text default 'resume_parsing')
returns uuid language plpgsql as $$
begin
  alter table screening_v2.candidates disable trigger user;
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (_pp.id(10, p_n), _pp.id(2, 1), 'PP person ' || p_n, 'pp-' || p_n || '@example.test',
          '+9162' || lpad(p_n::text, 8, '0'), true);
  alter table screening_v2.candidates enable trigger user;
  alter table screening_v2.ashby_application_links disable trigger user;
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, intake_type, created_at, updated_at)
  values (_pp.id(11, p_n), 'pp-app-' || p_n, 'pp-job-1', 'pp-stage-1', _pp.id(3, 1), _pp.id(10, p_n), p_intake, _pp.ago(86400), _pp.ago(86400));
  alter table screening_v2.ashby_application_links enable trigger user;
  alter table screening_v2.phone_engagements disable trigger user;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, terminal_at, created_at, updated_at)
  values (_pp.id(25, p_n), _pp.id(11, p_n), _pp.id(10, p_n), _pp.id(2, 1), p_state,
          case when p_state in ('completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled') then _pp.ago(3600) end,
          _pp.ago(86400), _pp.ago(86400));
  if p_set <> '' then
    execute format('update screening_v2.phone_engagements set %s where id = %L', p_set, _pp.id(25, p_n));
  end if;
  alter table screening_v2.phone_engagements enable trigger user;
  return _pp.id(25, p_n);
end;
$$;

-- A session id(24,n) of candidate id(10,c), with the triggers off.
create function _pp.session(p_n integer, p_c integer, p_status text, p_set text default '') returns uuid language plpgsql as $$
begin
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, terminal_reason,
                                          started_at, ended_at, updated_at)
  values (_pp.id(24, p_n), _pp.id(10, p_c), _pp.id(2, 1), 'live', 'livekit', 'phone-' || _pp.id(24, p_n)::text, p_status,
          case p_status when 'completed' then 'conversation_complete' when 'expired' then 'idle_timeout'
                        when 'failed' then 'worker_error' when 'cancelled' then 'duplicate_session' end,
          _pp.ago(7200), case when p_status in ('completed', 'failed', 'cancelled', 'expired') then _pp.ago(3600) end, _pp.ago(3600));
  if p_set <> '' then
    execute format('update screening_v2.call_sessions set %s where id = %L', p_set, _pp.id(24, p_n));
  end if;
  alter table screening_v2.call_sessions enable trigger user;
  return _pp.id(24, p_n);
end;
$$;

-- An attempt id(23,n) on engagement id(25,e), with the triggers off.
create function _pp.attempt(p_n integer, p_e integer, p_state text, p_set text default '') returns uuid language plpgsql as $$
begin
  alter table screening_v2.phone_call_attempts disable trigger user;
  insert into screening_v2.phone_call_attempts (id, engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq,
                                                prior_engagement_state, admitted_at, lease_expires_at, ended_at)
  values (_pp.id(23, p_n), _pp.id(25, p_e), p_n, 0, 'initial', p_state, screening_v2.phone_ist_date(_pp.ago(600)), 1 + (p_n - 1) % 2,
          'eligible', _pp.ago(600),
          case when p_state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine') then _pp.ago(-60) end,
          case when p_state not in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine') then _pp.ago(300) end);
  if p_set <> '' then
    execute format('update screening_v2.phone_call_attempts set %s where id = %L', p_set, _pp.id(23, p_n));
  end if;
  alter table screening_v2.phone_call_attempts enable trigger user;
  return _pp.id(23, p_n);
end;
$$;

create function _pp.appointment(p_e integer, p_status text, p_starts timestamptz, p_source text default 'hr_manual')
returns void language plpgsql as $$
begin
  alter table screening_v2.phone_appointments disable trigger user;
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
  values (_pp.id(25, p_e), p_starts, p_starts + interval '15 minutes', screening_v2.phone_ist_date(p_starts), p_status, p_source);
  alter table screening_v2.phone_appointments enable trigger user;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. The halt switch and the test gate, exactly as phone_due_gate reads them
-- ═══════════════════════════════════════════════════════════════════════
create function _pp.gate_check(p_label text) returns void language plpgsql as $$
declare
  v jsonb := _pp.probe();
  g jsonb := screening_v2.phone_due_gate(_pp.t());
begin
  perform _pp.ok(p_label || ': the switch as phone_due_gate reads it',
    (v ->> 'control_present')::boolean = (g #>> '{admission,control_present}')::boolean
    and (v ->> 'halted')::boolean = (g #>> '{admission,halted}')::boolean
    and (v ->> 'halt_reason') is not distinct from (g #>> '{admission,halt_reason}'), v::text || ' / ' || g::text);
  perform _pp.ok(p_label || ': the test gate as phone_due_gate reads it',
    (v ->> 'test_gate')::boolean = (jsonb_typeof(g -> 'test_gate') = 'object'), v::text || ' / ' || g::text);
end;
$$;

select _pp.scenario('gate clear', $s$ select 1; $s$, $c$ select _pp.gate_check('gate clear'); $c$);
select _pp.scenario('gate halted', $s$
  update screening_v2.phone_control set halted_at = _pp.ago(60), halt_reason = 'operator_pause', halt_actor_id = _pp.id(1, 1) where control_key = 'default';
$s$, $c$ select _pp.gate_check('halted operator_pause'); $c$);
select _pp.scenario('gate legal hold', $s$
  update screening_v2.phone_control set halted_at = _pp.ago(60), halt_reason = 'legal_hold', halt_actor_id = _pp.id(1, 1) where control_key = 'default';
$s$, $c$ select _pp.gate_check('halted legal_hold'); $c$);
select _pp.scenario('gate missing control row', $s$ delete from screening_v2.phone_control where control_key = 'default'; $s$,
  $c$ select _pp.gate_check('missing control row'); select _pp.ok('missing control row: halted, halt_unreadable',
      (_pp.probe() ->> 'halted')::boolean and _pp.probe() ->> 'halt_reason' = 'halt_unreadable', _pp.probe()::text); $c$);
select _pp.scenario('gate active', $s$
  select _pp.chain(1, 'eligible');
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  values (_pp.id(10, 1), _pp.id(25, 1), _pp.id(1, 1), 'pp-gate-1', _pp.ago(-600));
$s$, $c$ select _pp.gate_check('active test gate'); select _pp.ok('active test gate: reported', (_pp.probe() ->> 'test_gate')::boolean); $c$);
select _pp.scenario('gate expired', $s$
  select _pp.chain(1, 'eligible');
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  values (_pp.id(10, 1), _pp.id(25, 1), _pp.id(1, 1), 'pp-gate-1', _pp.ago(1));
$s$, $c$ select _pp.gate_check('expired test gate'); select _pp.ok('expired test gate: not reported', not (_pp.probe() ->> 'test_gate')::boolean); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 4. due_exists
-- ═══════════════════════════════════════════════════════════════════════
create function _pp.due(p_label text, p_expect boolean, p_params jsonb default '{}'::jsonb) returns void language plpgsql as $$
declare
  v boolean := (_pp.probe(p_params) ->> 'due_exists')::boolean;
  e boolean := _pp.expect(array['due_exists'], p_expect);
begin
  if e is not null then
    perform _pp.ok('due: ' || p_label, v = e, v::text);
  end if;
  -- Dialable mode IS list_phone_due (0186), whatever the state.
  perform _pp.ok('due (dialable mode is list_phone_due): ' || p_label,
    (_pp.probe(p_params || '{"phone_due_dialable": 1}') ->> 'due_exists')::boolean
    = exists (select 1 from screening_v2.list_phone_due(_pp.t(), 2,
                coalesce((p_params ->> 'phone_reconnect_backoff_seconds')::integer, 120), null,
                coalesce((p_params ->> 'phone_exclude_phone_parsing')::integer, 0) = 1)), '');
end;
$$;

select _pp.scenario('due eligible', $s$ select _pp.chain(1, 'eligible'); $s$, $c$ select _pp.due('eligible, no eligibility time', true); $c$);
select _pp.scenario('due eligible now', $s$ select _pp.chain(1, 'eligible', format('next_eligible_at = %L', _pp.t())); $s$,
  $c$ select _pp.due('eligible at exactly now', true); $c$);
select _pp.scenario('due eligible later', $s$ select _pp.chain(1, 'eligible', format('next_eligible_at = %L', _pp.ago(-60))); $s$,
  $c$ select _pp.due('eligible a minute from now', false); $c$);
select _pp.scenario('due reconnect in backoff', $s$ select _pp.chain(1, 'reconnecting', format('updated_at = %L', _pp.ago(60))); $s$,
  $c$ select _pp.due('reconnect 60 s after the drop (backoff 120)', false);
      select _pp.due('reconnect 60 s after the drop (backoff 30)', true, '{"phone_reconnect_backoff_seconds": 30}'); $c$);
select _pp.scenario('due reconnect due', $s$ select _pp.chain(1, 'reconnecting', format('updated_at = %L', _pp.ago(120))); $s$,
  $c$ select _pp.due('reconnect 120 s after the drop (backoff 120)', true); $c$);
select _pp.scenario('due scheduled no slot', $s$ select _pp.chain(1, 'scheduled'); $s$,
  $c$ select _pp.due('scheduled with no live appointment', false); $c$);
select _pp.scenario('due scheduled started', $s$ select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'confirmed', _pp.ago(60)); $s$,
  $c$ select _pp.due('scheduled, the slot started a minute ago', true); $c$);
select _pp.scenario('due scheduled ahead', $s$ select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'scheduled', _pp.ago(-600)); $s$,
  $c$ select _pp.due('scheduled, the slot is ten minutes ahead', false); $c$);
select _pp.scenario('due scheduled cancelled slot', $s$ select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'cancelled', _pp.ago(60)); $s$,
  $c$ select _pp.due('scheduled, the only slot is cancelled', false); $c$);
select _pp.scenario('due terminal and waiting states', $s$
  select _pp.chain(1, 'completed'); select _pp.chain(2, 'awaiting_retry'); select _pp.chain(3, 'dialing'); select _pp.chain(4, 'pending_prereqs');
$s$, $c$ select _pp.due('completed, awaiting_retry, dialing and pending_prereqs are not due', false); $c$);
select _pp.scenario('due hold', $s$ select _pp.chain(1, 'eligible', '', 'phone_parsing'); $s$,
  $c$ select _pp.due('phone_parsing, no hold', true);
      select _pp.due('phone_parsing under the M017 hold', false, '{"phone_exclude_phone_parsing": 1}'); $c$);
select _pp.scenario('due hold reconnect', $s$ select _pp.chain(1, 'reconnecting', format('updated_at = %L', _pp.ago(300)), 'phone_parsing'); $s$,
  $c$ select _pp.due('a phone_parsing reconnect is never held', true, '{"phone_exclude_phone_parsing": 1}'); $c$);
select _pp.scenario('due gate', $s$
  select _pp.chain(1, 'eligible');
  select _pp.chain(2, 'eligible', format('next_eligible_at = %L', _pp.ago(-3600)));
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  values (_pp.id(10, 2), _pp.id(25, 2), _pp.id(1, 1), 'pp-gate-2', _pp.ago(-600));
$s$, $c$ select _pp.ok('due: under a test gate only the gate''s engagement counts (not due)',
      not (_pp.probe() ->> 'due_exists')::boolean and not (_pp.probe('{"phone_due_dialable": 1}') ->> 'due_exists')::boolean); $c$);
select _pp.scenario('due gate due', $s$
  select _pp.chain(1, 'eligible', format('next_eligible_at = %L', _pp.ago(-3600)));
  select _pp.chain(2, 'eligible');
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  values (_pp.id(10, 2), _pp.id(25, 2), _pp.id(1, 1), 'pp-gate-2', _pp.ago(-600));
$s$, $c$ select _pp.ok('due: under a test gate the gate''s due engagement counts (legacy read, as the pass reads it)',
      (_pp.probe() ->> 'due_exists')::boolean and (_pp.probe('{"phone_due_dialable": 1}') ->> 'due_exists')::boolean); $c$);

-- 0251 (M064 P1): with the retry slot on, a re-dial (newest counted attempt yesterday) held at 09:30 IST
-- before its slot is not due in dialable mode (list_phone_due through phone_due_any); one second after
-- its slot it is. Probed at explicit instants of the pinned IST day (09:30 = T - 2 h 30 min).
select _pp.scenario('due retry slot held', $s$
  update screening_v2.phone_dial_rules set retry_slot_on = true where id;
  select _pp.chain(1, 'eligible', format('next_eligible_at = %L, last_attempt_at = %L, no_answer_attempts = 1',
                                         _pp.ago(3 * 3600), _pp.ago(86400 + 7200)));
  select _pp.attempt(1, 1, 'ended', format('ist_date = %L, ist_day_seq = 1, admitted_at = %L, ended_at = %L',
                                           screening_v2.phone_ist_date(_pp.t()) - 1, _pp.ago(86400 + 7300), _pp.ago(86400 + 7200)));
$s$, $c$
  select _pp.ok('due (0251 P1): the slot is after 09:30 IST and inside 10:00-19:59 IST',
    screening_v2.phone_retry_slot_at(_pp.id(25, 1), _pp.ago(9000)) > _pp.ago(9000)
    and screening_v2.phone_retry_slot_at(_pp.id(25, 1), _pp.ago(9000)) + interval '1 second' < _pp.ago(-8 * 3600 + 60),
    screening_v2.phone_retry_slot_at(_pp.id(25, 1), _pp.ago(9000))::text);
  select _pp.ok('due (0251 P1): at 09:30 the held re-dial is the only due row, and dialable mode is not due',
    _pp.expect(array['due_exists'], false) is null
    or not (screening_v2.work_probe_phone(_pp.ago(9000), '{"phone_due_dialable": 1}') ->> 'due_exists')::boolean,
    (screening_v2.work_probe_phone(_pp.ago(9000), '{"phone_due_dialable": 1}'))::text);
  select _pp.ok('due (0251 P1): one second after its slot dialable mode is due',
    (screening_v2.work_probe_phone(screening_v2.phone_retry_slot_at(_pp.id(25, 1), _pp.ago(9000)) + interval '1 second',
                                   '{"phone_due_dialable": 1}') ->> 'due_exists')::boolean,
    (screening_v2.work_probe_phone(screening_v2.phone_retry_slot_at(_pp.id(25, 1), _pp.ago(9000)) + interval '1 second',
                                   '{"phone_due_dialable": 1}'))::text);
$c$);

-- 0252 (M064 P2): with the rejection rule on (limit 2), a first decline at 11:00 IST leaves the row
-- awaiting_retry with next_eligible_at = tomorrow's opening. At 16:05 (11:00 + the 5 h retry delay + 5
-- min) the full probe sees the same-day sweep's work and no due row; after that sweep runs at 16:05 the
-- row is eligible with tomorrow's opening kept, and still nothing is due.
select _pp.scenario('due first decline', $s$
  update screening_v2.phone_dial_rules set reject_limit = 2 where id;
  select _pp.chain(1, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 1, next_eligible_at = %L',
    _pp.ago(3600),
    screening_v2.phone_next_window_open((screening_v2.phone_ist_date(_pp.t()) + 1)::timestamp at time zone 'Asia/Kolkata')));
  select _pp.attempt(1, 1, 'ended', format('ist_date = %L, ist_day_seq = 1, admitted_at = %L, dial_started_at = %L, ended_at = %L, outcome_class = %L, rejection = %L',
    screening_v2.phone_ist_date(_pp.t()), _pp.ago(3610), _pp.ago(3605), _pp.ago(3600), 'busy', 'declined'));
$s$, $c$
  select _pp.ok('due (0252 P2): at 16:05 the full probe answers due_exists false',
    _pp.expect(array['due_exists'], false) is null
    or not (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{"full": true}') ->> 'due_exists')::boolean,
    (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{"full": true}'))::text);
  select _pp.ok('due (0252 P2): at 16:05 the full probe answers sweeps.sameday true',
    (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{"full": true}') #>> '{sweeps,sameday}')::boolean,
    (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{"full": true}'))::text);
  select screening_v2.sweep_phone_same_day_retry(25, _pp.ago(-4 * 3600 - 300));
  select _pp.ok('due (0252 P2): after the 16:05 sweep the row is eligible with tomorrow''s opening kept',
    (select e.state = 'eligible'
            and e.next_eligible_at = screening_v2.phone_next_window_open(
                  (screening_v2.phone_ist_date(_pp.t()) + 1)::timestamp at time zone 'Asia/Kolkata')
       from screening_v2.phone_engagements e where e.id = _pp.id(25, 1)),
    (select row(e.state, e.state_reason, e.next_eligible_at)::text from screening_v2.phone_engagements e where e.id = _pp.id(25, 1)));
  select _pp.ok('due (0252 P2): after the 16:05 sweep due_exists is still false (both modes)',
    _pp.expect(array['due_exists'], false) is null
    or (not (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{}') ->> 'due_exists')::boolean
        and not (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{"phone_due_dialable": 1}') ->> 'due_exists')::boolean),
    (screening_v2.work_probe_phone(_pp.ago(-4 * 3600 - 300), '{}'))::text);
$c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Parity against the real functions
-- ═══════════════════════════════════════════════════════════════════════
-- expired_attempt_leases <-> reclaim_phone_attempt_leases
create function _pp.reclaim(p_label text, p_expect boolean) returns void language sql as $$
  select _pp.parity(p_label, array['expired_attempt_leases'], p_expect,
    format('select screening_v2.reclaim_phone_attempt_leases(50, %L::timestamptz)', _pp.t()), $a$(r ->> 'reclaimed')::int > 0$a$)
$$;
select _pp.scenario('reclaim ringing expired', $s$ select _pp.chain(1, 'dialing'); select _pp.attempt(1, 1, 'ringing', format('lease_expires_at = %L', _pp.ago(10))); $s$,
  $c$ select _pp.reclaim('reclaim: an unanswered leg 10 s past its lease', true); $c$);
select _pp.scenario('reclaim ringing held', $s$ select _pp.chain(1, 'dialing'); select _pp.attempt(1, 1, 'ringing', format('lease_expires_at = %L', _pp.ago(-10))); $s$,
  $c$ select _pp.reclaim('reclaim: a lease still held', false); $c$);
select _pp.scenario('reclaim human in grace', $s$ select _pp.chain(1, 'in_call');
  select _pp.attempt(1, 1, 'human', format('lease_expires_at = %L, answered_at = %L', _pp.ago(60), _pp.ago(400))); $s$,
  $c$ select _pp.reclaim('reclaim: an answered leg inside the 120 s grace', false); $c$);
select _pp.scenario('reclaim human past grace', $s$ select _pp.chain(1, 'in_call');
  select _pp.attempt(1, 1, 'human', format('lease_expires_at = %L, answered_at = %L', _pp.ago(121), _pp.ago(400))); $s$,
  $c$ select _pp.reclaim('reclaim: an answered leg past the grace', true); $c$);
select _pp.scenario('reclaim machine', $s$ select _pp.chain(1, 'in_call');
  select _pp.attempt(1, 1, 'machine', format('lease_expires_at = %L, answered_at = %L', _pp.ago(1), _pp.ago(400))); $s$,
  $c$ select _pp.reclaim('reclaim: voicemail gets no grace', true); $c$);
select _pp.scenario('reclaim ended', $s$ select _pp.chain(1, 'awaiting_retry'); select _pp.attempt(1, 1, 'ended', format('lease_expires_at = %L', _pp.ago(100))); $s$,
  $c$ select _pp.reclaim('reclaim: an ended leg', false); $c$);

-- appointments_overdue <-> expire_phone_appointments (scan and wedge release)
create function _pp.expire(p_label text, p_expect boolean) returns void language sql as $$
  select _pp.parity(p_label, array['appointments_overdue'], p_expect,
    format('select screening_v2.expire_phone_appointments(900, 50, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'expired')::int + (r ->> 'released')::int > 0$a$)
$$;
select _pp.scenario('expire missed', $s$ select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'scheduled', _pp.ago(7200)); $s$,
  $c$ select _pp.expire('expire: a slot that ended 1 h 45 min ago', true); $c$);
select _pp.scenario('expire in grace', $s$ select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'scheduled', _pp.ago(1500)); $s$,
  $c$ select _pp.expire('expire: a slot that ended 10 min ago (grace 15 min)', false); $c$);
select _pp.scenario('expire held by halt', $s$
  select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'scheduled', _pp.ago(7200));
  update screening_v2.phone_control set halted_at = _pp.ago(9000), halt_reason = 'operator_pause', halt_actor_id = _pp.id(1, 1), updated_at = _pp.ago(9000) where control_key = 'default';
$s$, $c$ select _pp.expire('expire: a slot passed while the lane is halted is held', false); $c$);
select _pp.scenario('expire halted terminal', $s$
  select _pp.chain(1, 'cancelled'); select _pp.appointment(1, 'scheduled', _pp.ago(7200));
  update screening_v2.phone_control set halted_at = _pp.ago(9000), halt_reason = 'operator_pause', halt_actor_id = _pp.id(1, 1), updated_at = _pp.ago(9000) where control_key = 'default';
$s$, $c$ select _pp.expire('expire: a terminal engagement''s slot expires even while halted', true); $c$);
select _pp.scenario('expire just lifted', $s$
  select _pp.chain(1, 'scheduled'); select _pp.appointment(1, 'scheduled', _pp.ago(7200));
  update screening_v2.phone_control set updated_at = _pp.ago(300) where control_key = 'default';
$s$, $c$ select _pp.expire('expire: a lift 5 min ago gives the due pass one grace', false); $c$);
select _pp.scenario('expire wedge', $s$ select _pp.chain(1, 'scheduled', format('updated_at = %L', _pp.ago(1200))); $s$,
  $c$ select _pp.expire('expire: a scheduled engagement with no slot, rested 20 min', true); $c$);
select _pp.scenario('expire wedge young', $s$ select _pp.chain(1, 'scheduled', format('updated_at = %L', _pp.ago(300))); $s$,
  $c$ select _pp.expire('expire: a scheduled engagement with no slot, rested 5 min', false); $c$);

-- sweeps.dayroll <-> sweep_phone_day_rolled; sweeps.sameday <-> sweep_phone_same_day_retry
create function _pp.sweep(p_label text, p_key text, p_expect boolean, p_call text, p_acted text default $a$(r ->> 'examined')::int > 0$a$,
                          p_params jsonb default '{}'::jsonb)
returns void language sql as $$
  select _pp.parity(p_label, array['sweeps', p_key], p_expect, p_call, p_acted, p_params)
$$;
create function _pp.dayroll(p_label text, p_expect boolean) returns void language sql as $$
  -- Read only on the once-a-minute `full` probe.
  select _pp.sweep(p_label, 'dayroll', p_expect, format('select screening_v2.sweep_phone_day_rolled(25, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'examined')::int > 0$a$, '{"full": true}')
$$;
create function _pp.sameday(p_label text, p_expect boolean) returns void language sql as $$
  -- Read only on the once-a-minute `full` probe.
  select _pp.sweep(p_label, 'sameday', p_expect, format('select screening_v2.sweep_phone_same_day_retry(25, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'examined')::int > 0$a$, '{"full": true}')
$$;
select _pp.scenario('dayroll yesterday', $s$ select _pp.chain(1, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 1', _pp.ago(86400))); $s$,
  $c$ select _pp.dayroll('dayroll: last dial yesterday (IST)', true); select _pp.sameday('sameday: last dial yesterday', false); $c$);
select _pp.scenario('dayroll today', $s$ select _pp.chain(1, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 1', _pp.ago(3600))); $s$,
  $c$ select _pp.dayroll('dayroll: last dial an hour ago (same IST day)', false); select _pp.sameday('sameday: an hour ago (delay 5 h)', false); $c$);
select _pp.scenario('sameday due', $s$ select _pp.chain(1, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 1', _pp.ago(6 * 3600))); $s$,
  $c$ select _pp.sameday('sameday: six hours ago, one dial today', true); select _pp.dayroll('dayroll: six hours ago, same IST day', false); $c$);
select _pp.scenario('sameday spent', $s$
  select _pp.chain(1, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 2', _pp.ago(6 * 3600)));
  select _pp.attempt(1, 1, 'ended', format('ist_date = %L, ist_day_seq = 1', screening_v2.phone_ist_date(_pp.t())));
  select _pp.attempt(2, 1, 'ended', format('ist_date = %L, ist_day_seq = 2, kind = %L', screening_v2.phone_ist_date(_pp.t()), 'no_answer_retry'));
$s$, $c$ select _pp.sameday('sameday: the day''s two dials are spent', false); $c$);
select _pp.scenario('dayroll terminal', $s$ select _pp.chain(1, 'abandoned_no_answer', format('last_attempt_at = %L', _pp.ago(86400))); $s$,
  $c$ select _pp.dayroll('dayroll: a terminal engagement', false); $c$);

-- sweeps.orphansess <-> sweep_phone_orphan_sessions (the API passes no grace: 14400 s)
create function _pp.orphan(p_label text, p_expect boolean) returns void language sql as $$
  -- Read only on the once-a-minute `full` probe.
  select _pp.sweep(p_label, 'orphansess', p_expect, format('select screening_v2.sweep_phone_orphan_sessions(25, null, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'examined')::int > 0$a$, '{"full": true}')
$$;
select _pp.scenario('orphan old', $s$ select _pp.chain(1, 'eligible'); select _pp.session(1, 1, 'waiting', format('started_at = %L', _pp.ago(5 * 3600))); $s$,
  $c$ select _pp.orphan('orphan: a waiting session 5 h old, never dialled', true); $c$);
select _pp.scenario('orphan young', $s$ select _pp.chain(1, 'eligible'); select _pp.session(1, 1, 'waiting', format('started_at = %L', _pp.ago(3 * 3600))); $s$,
  $c$ select _pp.orphan('orphan: a waiting session 3 h old', false); $c$);
select _pp.scenario('orphan dialled', $s$ select _pp.chain(1, 'eligible'); select _pp.session(1, 1, 'waiting', format('started_at = %L', _pp.ago(5 * 3600)));
  select _pp.attempt(1, 1, 'ended', format('session_id = %L', _pp.id(24, 1))); $s$,
  $c$ select _pp.orphan('orphan: an attempt names the session', false); $c$);
select _pp.scenario('orphan bound', $s$ select _pp.session(1, 1, 'waiting', format('started_at = %L', _pp.ago(5 * 3600)))
    from (select _pp.chain(1, 'eligible')) x;
  alter table screening_v2.phone_engagements disable trigger user;
  update screening_v2.phone_engagements set session_id = _pp.id(24, 1) where id = _pp.id(25, 1);
  alter table screening_v2.phone_engagements enable trigger user; $s$,
  $c$ select _pp.orphan('orphan: the engagement''s current session', false); $c$);
select _pp.scenario('orphan call in flight', $s$ select _pp.chain(1, 'eligible'); select _pp.session(1, 1, 'waiting', format('started_at = %L', _pp.ago(5 * 3600)));
  select _pp.chain(2, 'dialing');
  alter table screening_v2.phone_engagements disable trigger user;
  update screening_v2.phone_engagements set candidate_id = _pp.id(10, 1) where id = _pp.id(25, 2);
  alter table screening_v2.phone_engagements enable trigger user;
  select _pp.attempt(2, 2, 'ringing'); $s$,
  $c$ select _pp.orphan('orphan: a call to the same person is in flight', false); $c$);

-- sweeps.stranded <-> sweep_phone_stranded_sessions (its three scans)
create function _pp.stranded(p_label text, p_expect boolean) returns void language sql as $$
  select _pp.sweep(p_label, 'stranded', p_expect, format('select screening_v2.sweep_phone_stranded_sessions(25, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'examined')::int + (r ->> 'late_completed')::int + (r ->> 'zero_answer_relabelled')::int + (r ->> 'zero_answer_relabel_errors')::int > 0$a$,
    -- The once-a-minute `full` probe: the only one that reads the heal scan.
    '{"full": true}')
$$;
create function _pp.bind(p_e integer, p_s integer) returns void language plpgsql as $$
begin
  alter table screening_v2.phone_engagements disable trigger user;
  update screening_v2.phone_engagements set session_id = _pp.id(24, p_s) where id = _pp.id(25, p_e);
  alter table screening_v2.phone_engagements enable trigger user;
end;
$$;
create function _pp.assessment(p_s integer, p_c integer, p_grade text, p_answered integer) returns void language plpgsql as $$
begin
  alter table screening_v2.assessments disable trigger user;
  insert into screening_v2.assessments (session_id, candidate_id, source, recommendation, scoring_status, evidence_grade, evidence_answered,
                                        evidence_reason, overall_score, provenance, created_at)
  values (_pp.id(24, p_s), _pp.id(10, p_c), 'phone', 'reject', 'complete', p_grade, p_answered,
          case p_grade when 'insufficient' then 'partial_thin' else 'complete_call' end, 1,
          '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"pp-test","timestamp":"2031-06-01T00:00:00Z"}'::jsonb,
          _pp.ago(3000));
  alter table screening_v2.assessments enable trigger user;
end;
$$;
select _pp.scenario('stranded old', $s$ select _pp.chain(1, 'eligible', format('updated_at = %L', _pp.ago(1800)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(1800))); select _pp.bind(1, 1); $s$,
  $c$ select _pp.stranded('stranded: bound to a session that ended 30 min ago', true);
      select _pp.ok('stranded: without `full` it is not looked at (null), whatever is there',
        jsonb_typeof(_pp.probe() #> '{sweeps,stranded}') = 'null', _pp.probe()::text); $c$);
select _pp.scenario('stranded in grace', $s$ select _pp.chain(1, 'eligible', format('updated_at = %L', _pp.ago(300)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(1800))); select _pp.bind(1, 1); $s$,
  $c$ select _pp.stranded('stranded: the engagement moved 5 min ago (grace 15 min)', false); $c$);
select _pp.scenario('stranded live session', $s$ select _pp.chain(1, 'reconnecting', format('updated_at = %L', _pp.ago(1800)));
  select _pp.session(1, 1, 'in_progress'); select _pp.bind(1, 1); $s$,
  $c$ select _pp.stranded('stranded: the bound session is live', false); $c$);
select _pp.scenario('stranded callback booked', $s$ select _pp.chain(1, 'scheduled', format('updated_at = %L', _pp.ago(1800)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(1800))); select _pp.bind(1, 1);
  select _pp.appointment(1, 'confirmed', _pp.ago(-3600), 'candidate_voice'); $s$,
  $c$ select _pp.stranded('stranded: a booked candidate callback waits', false); $c$);
select _pp.scenario('stranded scoring job', $s$ select _pp.chain(1, 'eligible', format('updated_at = %L', _pp.ago(1800)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(1800))); select _pp.bind(1, 1);
  insert into screening_v2.job_queue (name, status, scheduled_at, dedup_key) values ('phone.assessment', 'pending', _pp.ago(60), 'phone.assessment:' || _pp.id(24, 1)::text); $s$,
  $c$ select _pp.stranded('stranded: its scoring job is still pending', false); $c$);
select _pp.scenario('stranded late score', $s$ select _pp.chain(1, 'failed', format('state_reason = %L, updated_at = %L', 'assessment_aborted', _pp.ago(1800)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(3600))); select _pp.bind(1, 1);
  insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, event_type, applied)
  values ('internal', 'stranded:' || _pp.id(24, 1)::text || ':assessment.aborted', _pp.id(25, 1), 'assessment.aborted', true);
  select _pp.assessment(1, 1, 'decision', 5); $s$,
  $c$ select _pp.stranded('stranded: a late score on an engagement this sweep aborted', true); $c$);
select _pp.scenario('stranded aborted unscored', $s$ select _pp.chain(1, 'failed', format('state_reason = %L, updated_at = %L', 'assessment_aborted', _pp.ago(1800)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(3600))); select _pp.bind(1, 1);
  insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, event_type, applied)
  values ('internal', 'stranded:' || _pp.id(24, 1)::text || ':assessment.aborted', _pp.id(25, 1), 'assessment.aborted', true); $s$,
  $c$ select _pp.stranded('stranded: an aborted engagement with no score yet', false); $c$);
select _pp.scenario('stranded heal', $s$
  insert into screening_v2.system_config (key, value) values ('phone_zero_answer_relabel_heal', jsonb_build_object('since', _pp.ago(30 * 86400)))
    on conflict (key) do update set value = excluded.value;
  select _pp.chain(1, 'completed', format('terminal_at = %L', _pp.ago(86400)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(86400))); select _pp.bind(1, 1);
  select _pp.assessment(1, 1, 'insufficient', 0); $s$,
  $c$ select _pp.stranded('stranded: a completed engagement scored on 0 answers (the heal)', true);
      select _pp.ok('stranded: without `full` the heal is not looked at (null: waits, neither work nor a no)',
        (_pp.probe() #>> '{sweeps,stranded}') is null and jsonb_typeof(_pp.probe() #> '{sweeps,stranded}') = 'null', _pp.probe()::text); $c$);
select _pp.scenario('stranded heal answered', $s$
  insert into screening_v2.system_config (key, value) values ('phone_zero_answer_relabel_heal', jsonb_build_object('since', _pp.ago(30 * 86400)))
    on conflict (key) do update set value = excluded.value;
  select _pp.chain(1, 'completed', format('terminal_at = %L', _pp.ago(86400)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(86400))); select _pp.bind(1, 1);
  select _pp.assessment(1, 1, 'insufficient', 2); $s$,
  $c$ select _pp.stranded('stranded: a completed engagement with answers is not healed', false); $c$);
select _pp.scenario('stranded heal off', $s$
  delete from screening_v2.system_config where key = 'phone_zero_answer_relabel_heal';
  select _pp.chain(1, 'completed', format('terminal_at = %L', _pp.ago(86400)));
  select _pp.session(1, 1, 'completed', format('ended_at = %L', _pp.ago(86400))); select _pp.bind(1, 1);
  select _pp.assessment(1, 1, 'insufficient', 0); $s$,
  $c$ select _pp.stranded('stranded: no heal without its system_config gate', false); $c$);

-- sweeps.recstrand <-> sweep_phone_stranded_recordings (grace 7200 s)
create function _pp.recstrand(p_label text, p_expect boolean) returns void language sql as $$
  -- Read only on the once-a-minute `full` probe.
  select _pp.sweep(p_label, 'recstrand', p_expect, format('select screening_v2.sweep_phone_stranded_recordings(25, null, %L::timestamptz)', _pp.t()),
    $a$(r ->> 'examined')::int > 0$a$, '{"full": true}')
$$;
select _pp.scenario('recstrand old', $s$ select _pp.chain(1, 'in_call');
  select _pp.session(1, 1, 'in_progress', format('recording_egress_id = %L, recording_egress_status = %L, updated_at = %L, started_at = %L', 'EG_ppone1', 'active', _pp.ago(3 * 3600), _pp.ago(4 * 3600))); $s$,
  $c$ select _pp.recstrand('recstrand: a crashed call with a live egress, quiet 3 h', true); $c$);
select _pp.scenario('recstrand recent', $s$ select _pp.chain(1, 'in_call');
  select _pp.session(1, 1, 'in_progress', format('recording_egress_id = %L, recording_egress_status = %L, updated_at = %L, started_at = %L', 'EG_ppone1', 'active', _pp.ago(3600), _pp.ago(4 * 3600))); $s$,
  $c$ select _pp.recstrand('recstrand: touched an hour ago (grace 2 h)', false); $c$);
select _pp.scenario('recstrand stored', $s$ select _pp.chain(1, 'in_call');
  select _pp.session(1, 1, 'in_progress', format('recording_egress_id = %L, recording_egress_status = %L, recording_object_key = %L, updated_at = %L, started_at = %L', 'EG_ppone1', 'active', 'pp/1.ogg', _pp.ago(3 * 3600), _pp.ago(4 * 3600))); $s$,
  $c$ select _pp.recstrand('recstrand: the recording is already stored', false); $c$);

-- sweeps.partialfin <-> finalize_phone_partial_sessions (the API's grace, default 180 s)
create function _pp.partial(p_label text, p_expect boolean, p_grace integer default 180) returns void language sql as $$
  select _pp.parity(p_label, array['sweeps', 'partialfin'], p_expect,
    format('select screening_v2.finalize_phone_partial_sessions(25, %s, %L::timestamptz)', p_grace, _pp.t()),
    $a$(r ->> 'examined')::int > 0$a$, jsonb_build_object('phone_partial_finalize_grace_seconds', p_grace))
$$;
select _pp.scenario('partial ended', $s$ select _pp.chain(1, 'in_call'); select _pp.session(1, 1, 'in_progress');
  select _pp.attempt(1, 1, 'ended', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(600), _pp.ago(900))); $s$,
  $c$ select _pp.partial('partialfin: a leg that ended 10 min ago on a live session', true);
      select _pp.partial('partialfin: the same with a 15 min grace', false, 900); $c$);
select _pp.scenario('partial in grace', $s$ select _pp.chain(1, 'in_call'); select _pp.session(1, 1, 'in_progress');
  select _pp.attempt(1, 1, 'ended', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(60), _pp.ago(900))); $s$,
  $c$ select _pp.partial('partialfin: a leg that ended 1 min ago (grace 3 min)', false); $c$);
select _pp.scenario('partial scored', $s$ select _pp.chain(1, 'in_call'); select _pp.session(1, 1, 'in_progress');
  select _pp.attempt(1, 1, 'ended', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(600), _pp.ago(900)));
  select _pp.assessment(1, 1, 'decision', 5); $s$,
  $c$ select _pp.partial('partialfin: the session already carries its phone score', false); $c$);
select _pp.scenario('partial reconnecting', $s$ select _pp.chain(1, 'reconnecting'); select _pp.session(1, 1, 'in_progress'); select _pp.bind(1, 1);
  select _pp.attempt(1, 1, 'ended', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(600), _pp.ago(900))); $s$,
  $c$ select _pp.partial('partialfin: a reconnect is pending (held 30 min)', false); $c$);
select _pp.scenario('partial expired arm', $s$ select _pp.chain(1, 'eligible');
  select _pp.session(1, 1, 'expired', format('terminal_reason = %L', 'grace_timeout'));
  select _pp.attempt(1, 1, 'abandoned', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(3600), _pp.ago(4000))); $s$,
  $c$ select _pp.partial('partialfin: crash residue (expired, grace_timeout), never scored', true); $c$);
select _pp.scenario('partial expired idle', $s$ select _pp.chain(1, 'eligible');
  select _pp.session(1, 1, 'expired');
  select _pp.attempt(1, 1, 'abandoned', format('session_id = %L, ended_at = %L, admitted_at = %L', _pp.id(24, 1), _pp.ago(3600), _pp.ago(4000))); $s$,
  $c$ select _pp.partial('partialfin: an expired session that is not crash residue', false); $c$);

-- live_attempts: the reconcile read's window (min age 90 s, lookback 6 h, lease held)
create function _pp.live(p_label text, p_expect boolean, p_params jsonb default '{}'::jsonb) returns void language plpgsql as $$
declare
  v boolean := (_pp.probe(p_params) ->> 'live_attempts')::boolean;
  e boolean := _pp.expect(array['live_attempts'], p_expect);
  -- The read itself (livekit-phone/stores.ts listDueAttempts), as PostgREST runs it.
  r boolean := exists (
    select 1 from screening_v2.phone_call_attempts a join screening_v2.phone_engagements e on e.id = a.engagement_id
     where a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
       and a.admitted_at <= _pp.t() - make_interval(secs => coalesce((p_params ->> 'phone_reconcile_min_age_seconds')::int, 90))
       and a.admitted_at >= _pp.t() - make_interval(secs => 21600)
       and a.lease_expires_at > _pp.t());
begin
  if e is not null then
    perform _pp.ok('live: ' || p_label, v = e, v::text);
  end if;
  perform _pp.ok('live (the read agrees): ' || p_label, v = r, v::text || ' / ' || r::text);
end;
$$;
select _pp.scenario('live ringing', $s$ select _pp.chain(1, 'dialing'); select _pp.attempt(1, 1, 'ringing', format('admitted_at = %L', _pp.ago(100))); $s$,
  $c$ select _pp.live('a ringing leg admitted 100 s ago, lease held', true); select _pp.live('the same, min age 120 s', false, '{"phone_reconcile_min_age_seconds": 120}'); $c$);
select _pp.scenario('live young', $s$ select _pp.chain(1, 'dialing'); select _pp.attempt(1, 1, 'ringing', format('admitted_at = %L', _pp.ago(30))); $s$,
  $c$ select _pp.live('a leg admitted 30 s ago', false); $c$);
select _pp.scenario('live lapsed', $s$ select _pp.chain(1, 'dialing'); select _pp.attempt(1, 1, 'ringing', format('admitted_at = %L, lease_expires_at = %L', _pp.ago(300), _pp.ago(1))); $s$,
  $c$ select _pp.live('a leg whose lease lapsed (the reclaimer''s)', false); $c$);
select _pp.scenario('live old', $s$ select _pp.chain(1, 'in_call'); select _pp.attempt(1, 1, 'human', format('admitted_at = %L', _pp.ago(7 * 3600))); $s$,
  $c$ select _pp.live('a leg admitted 7 h ago (lookback 6 h)', false); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 6. release_phone_sweep
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
begin
  begin
    delete from screening_v2.phone_sweep_leases where sweep in ('pp_a', 'pp_b');
    perform _pp.ok('release: a claim by A', screening_v2.claim_phone_sweep('pp_a', 'pp-owner-a', 240, _pp.t()) ->> 'status' = 'ok');
    perform _pp.ok('release: B is refused while A holds it', screening_v2.claim_phone_sweep('pp_a', 'pp-owner-b', 240, _pp.t()) ->> 'status' = 'held_by_other');
    v := screening_v2.release_phone_sweep('pp_a', 'pp-owner-b');
    perform _pp.ok('release: B cannot release A''s lease', v = '{"status": "ok", "released": false}'::jsonb
      and exists (select 1 from screening_v2.phone_sweep_leases where sweep = 'pp_a' and owner = 'pp-owner-a'), v::text);
    v := screening_v2.release_phone_sweep('pp_a', 'pp-owner-a');
    perform _pp.ok('release: A releases its own lease', v = '{"status": "ok", "released": true}'::jsonb
      and not exists (select 1 from screening_v2.phone_sweep_leases where sweep = 'pp_a'), v::text);
    perform _pp.ok('release: B claims at once, without waiting out the TTL',
      screening_v2.claim_phone_sweep('pp_a', 'pp-owner-b', 240, _pp.t()) ->> 'status' = 'ok');
    v := screening_v2.release_phone_sweep('pp_b', 'pp-owner-a');
    perform _pp.ok('release: nothing held is a quiet no', v = '{"status": "ok", "released": false}'::jsonb, v::text);
    perform _pp.ok('release: null input', screening_v2.release_phone_sweep(null, 'x') = '{"status": "invalid_input"}'::jsonb
      and screening_v2.release_phone_sweep('x', null) = '{"status": "invalid_input"}'::jsonb);
    raise exception using errcode = 'P0001', message = 'pp_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'pp_rollback' then raise; end if;
  end;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 7. It writes nothing (a call with work in every key)
-- ═══════════════════════════════════════════════════════════════════════
select _pp.scenario('writes nothing', $s$
  select _pp.chain(1, 'eligible');
  select _pp.chain(2, 'dialing'); select _pp.attempt(2, 2, 'ringing', format('admitted_at = %L, lease_expires_at = %L', _pp.ago(300), _pp.ago(10)));
  select _pp.chain(3, 'scheduled', format('updated_at = %L', _pp.ago(1200)));
  select _pp.chain(4, 'awaiting_retry', format('last_attempt_at = %L, no_answer_attempts = 1', _pp.ago(86400)));
  select _pp.chain(5, 'eligible'); select _pp.session(5, 5, 'waiting', format('started_at = %L', _pp.ago(5 * 3600)));
  select _pp.chain(6, 'dialing'); select _pp.attempt(6, 6, 'ringing', format('admitted_at = %L', _pp.ago(100)));
$s$, $c$
  do $d$
  declare
    before text := _pp.fp();
    v jsonb := _pp.probe('{"full": true}');
  begin
    perform _pp.ok('writes nothing: keys true', (v ->> 'due_exists')::boolean and (v ->> 'expired_attempt_leases')::boolean
      and (v ->> 'appointments_overdue')::boolean and (v #>> '{sweeps,dayroll}')::boolean and (v #>> '{sweeps,orphansess}')::boolean
      and (v ->> 'live_attempts')::boolean, v::text);
    perform _pp.ok('writes nothing: every table unchanged', _pp.fp() = before, '');
  end $d$;
$c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 8. Cost: a production-shaped phone lane, idle
-- ═══════════════════════════════════════════════════════════════════════
-- 20,000 people, links and engagements: 8,000 completed long ago, 4,000 failed, 2,000 abandoned,
-- 3,000 eligible not yet due (a ladder), 2,000 awaiting_retry dialled an hour ago, 700 scheduled with
-- a slot tomorrow, 300 pending_prereqs. 20,000 ended attempts over a month; 20,000 finished sessions.
alter table screening_v2.candidates disable trigger user;
insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
select _pp.id(40, i), _pp.id(2, 1), 'PP load ' || i, 'pp-load-' || i || '@example.test', '+9163' || lpad(i::text, 8, '0'), true
  from generate_series(1, 20000) i;
alter table screening_v2.candidates enable trigger user;
alter table screening_v2.ashby_application_links disable trigger user;
insert into screening_v2.ashby_application_links
  (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, intake_type, created_at, updated_at)
select _pp.id(41, i), 'pp-load-app-' || i, 'pp-job-1', 'pp-stage-1', _pp.id(3, 1), _pp.id(40, i), 'resume_parsing', _pp.ago(40 * 86400), _pp.ago(40 * 86400)
  from generate_series(1, 20000) i;
alter table screening_v2.ashby_application_links enable trigger user;
alter table screening_v2.call_sessions disable trigger user;
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, terminal_reason, started_at, ended_at, updated_at,
                                        recording_object_key, recording_egress_id, recording_egress_status)
select _pp.id(42, i), _pp.id(40, i), _pp.id(2, 1), 'live', 'livekit', 'phone-' || _pp.id(42, i)::text, 'completed', 'conversation_complete',
       _pp.ago(i * 120 + 600), _pp.ago(i * 120), _pp.ago(i * 120), 'pp/load/' || i || '.ogg', 'EG_ppload' || i, 'complete'
  from generate_series(1, 20000) i;
alter table screening_v2.call_sessions enable trigger user;
alter table screening_v2.phone_engagements disable trigger user;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, state_reason, terminal_at,
                                            next_eligible_at, last_attempt_at, no_answer_attempts, session_id, created_at, updated_at)
select _pp.id(43, i), _pp.id(41, i), _pp.id(40, i), _pp.id(2, 1), s.state, s.reason,
       case when s.state in ('completed', 'failed', 'abandoned_no_answer') then _pp.ago(10 * 86400 + i) end,
       case when s.state = 'eligible' then _pp.ago(-86400 - i) end,
       case when s.state = 'awaiting_retry' then _pp.ago(3600) end,
       case when s.state in ('awaiting_retry', 'abandoned_no_answer') then 1 else 0 end,
       case when s.state = 'completed' then _pp.id(42, i) end,
       _pp.ago(40 * 86400), _pp.ago(10 * 86400 + i)
  from generate_series(1, 20000) i
  cross join lateral (select case when i <= 8000 then 'completed' when i <= 12000 then 'failed' when i <= 14000 then 'abandoned_no_answer'
                                  when i <= 17000 then 'eligible' when i <= 19000 then 'awaiting_retry' when i <= 19700 then 'scheduled'
                                  else 'pending_prereqs' end as state,
                             case when i > 8000 and i <= 12000 then 'no_answer_exhausted' end as reason) s;
alter table screening_v2.phone_engagements enable trigger user;
alter table screening_v2.phone_appointments disable trigger user;
insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
select _pp.id(43, i), _pp.ago(-86400 - i), _pp.ago(-86400 - i) + interval '15 minutes', screening_v2.phone_ist_date(_pp.ago(-86400 - i)), 'scheduled', 'hr_manual'
  from generate_series(19001, 19700) i;
alter table screening_v2.phone_appointments enable trigger user;
alter table screening_v2.phone_call_attempts disable trigger user;
insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq, prior_engagement_state,
                                              admitted_at, ended_at, session_id)
select _pp.id(43, i), 1, 0, 'initial', 'ended', date '2031-05-01' + (i % 30), 1, 'eligible', _pp.ago(i * 120 + 700), _pp.ago(i * 120 + 600),
       case when i <= 8000 then _pp.id(42, i) end
  from generate_series(1, 20000) i;
alter table screening_v2.phone_call_attempts enable trigger user;
analyze screening_v2.candidates;
analyze screening_v2.ashby_application_links;
analyze screening_v2.phone_engagements;
analyze screening_v2.phone_call_attempts;
analyze screening_v2.call_sessions;
analyze screening_v2.phone_appointments;
analyze screening_v2.assessments;

create function _pp.plan(p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (costs off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

do $$
declare
  pe bigint;
  pa bigint;
  cs bigint;
  v jsonb;
  t0 timestamptz;
  i integer;
  mode jsonb;
  q text;
  p text;
begin
  if not _pp.base_idle() then
    raise notice 'phone probe: the base already answers work (rows another suite or the seed left): the scan counters are not read, the plan checks are';
  end if;
  foreach mode in array array['{}'::jsonb, '{"phone_due_dialable": 1}'::jsonb, '{"full": true}'::jsonb] loop
    pe := pg_stat_get_xact_numscans('screening_v2.phone_engagements'::regclass);
    pa := pg_stat_get_xact_numscans('screening_v2.phone_call_attempts'::regclass);
    cs := pg_stat_get_xact_numscans('screening_v2.call_sessions'::regclass);
    v := _pp.probe(mode);
    -- No work beyond what the base already saw (a row another suite or the seed left keeps its key true).
    perform _pp.ok('cost ' || mode::text || ': the idle lane answers no work',
      (not (v ->> 'due_exists')::boolean or _pp.expect(array['due_exists'], true) is null)
      and (not (v ->> 'expired_attempt_leases')::boolean or _pp.expect(array['expired_attempt_leases'], true) is null)
      and (not (v ->> 'appointments_overdue')::boolean or _pp.expect(array['appointments_overdue'], true) is null)
      and (not (v ->> 'live_attempts')::boolean or _pp.expect(array['live_attempts'], true) is null)
      and not exists (select 1 from jsonb_each(v -> 'sweeps') x
                       where x.value = 'true'::jsonb and _pp.expect(array['sweeps', x.key], true) is not null)
      and (select bool_and(jsonb_typeof(x.value) = case when mode ? 'full' or x.key = 'partialfin' then 'boolean' else 'null' end)
             from jsonb_each(v -> 'sweeps') x), v::text);
    perform _pp.ok('cost ' || mode::text || ': no sequential scan of phone_engagements',
      not _pp.base_idle() or pg_stat_get_xact_numscans('screening_v2.phone_engagements'::regclass) = pe, (pg_stat_get_xact_numscans('screening_v2.phone_engagements'::regclass) - pe)::text);
    perform _pp.ok('cost ' || mode::text || ': no sequential scan of phone_call_attempts',
      not _pp.base_idle() or pg_stat_get_xact_numscans('screening_v2.phone_call_attempts'::regclass) = pa, (pg_stat_get_xact_numscans('screening_v2.phone_call_attempts'::regclass) - pa)::text);
    perform _pp.ok('cost ' || mode::text || ': no sequential scan of call_sessions',
      not _pp.base_idle() or pg_stat_get_xact_numscans('screening_v2.call_sessions'::regclass) = cs, (pg_stat_get_xact_numscans('screening_v2.call_sessions'::regclass) - cs)::text);
    t0 := clock_timestamp();
    for i in 1..20 loop
      v := _pp.probe(mode);
    end loop;
    raise notice 'phone probe EXPLAIN mean of 20 calls on the idle load %: % ms', mode, round((extract(epoch from clock_timestamp() - t0) * 1000 / 20)::numeric, 2);
  end loop;

  -- The whole work_probe with every group, as the API asks it with every switch on.
  t0 := clock_timestamp();
  for i in 1..20 loop
    v := screening_v2.work_probe(_pp.t(), '{}');
  end loop;
  raise notice 'phone probe EXPLAIN mean of 20 work_probe calls (every group) on the idle load: % ms', round((extract(epoch from clock_timestamp() - t0) * 1000 / 20)::numeric, 2);

  -- The heaviest statements of the phone part, planned with the same predicates.
  foreach q in array array[
    format($q$select 1 from screening_v2.phone_engagements e join screening_v2.ashby_application_links l on l.id = e.application_link_id
              where e.terminal_at is null and e.state in ('eligible', 'reconnecting', 'scheduled')
              and case when e.state = 'reconnecting' then e.updated_at <= %1$L::timestamptz - interval '120 seconds'
                       else e.next_eligible_at is null or e.next_eligible_at <= %1$L::timestamptz end
              and (e.state <> 'scheduled' or exists (select 1 from screening_v2.phone_appointments a where a.engagement_id = e.id
                     and a.status in ('scheduled', 'confirmed') and a.starts_at <= %1$L::timestamptz)) limit 1$q$, _pp.t()),
    format($q$select 1 from screening_v2.phone_call_attempts where state in ('admitted','ringing','answered_unclassified','human','machine')
              and lease_expires_at is not null and lease_expires_at <= %1$L::timestamptz limit 1$q$, _pp.t()),
    format($q$select 1 from screening_v2.phone_engagements e where e.state = 'awaiting_retry' and e.terminal_at is null
              and screening_v2.phone_ist_date(%1$L::timestamptz) > screening_v2.phone_ist_date(coalesce(e.last_attempt_at, %1$L::timestamptz)) limit 1$q$, _pp.t()),
    format($q$select 1 from screening_v2.call_sessions s where s.mode = 'live' and s.status = 'waiting' and s.started_at is not null
              and s.started_at <= %1$L::timestamptz - interval '14400 seconds'
              and not exists (select 1 from screening_v2.phone_engagements e where e.session_id = s.id and e.terminal_at is null) limit 1$q$, _pp.t()),
    format($q$select 1 from screening_v2.phone_engagements e join screening_v2.call_sessions s on s.id = e.session_id
              where e.terminal_at is null and e.state in ('eligible','scheduled','reconnecting') and e.session_id is not null
              and s.status in ('completed','failed','cancelled','expired') limit 1$q$),
    $q$select 1 from screening_v2.phone_engagements e where e.state = 'failed' and e.state_reason = 'assessment_aborted' and e.session_id is not null limit 1$q$,
    format($q$select 1 from screening_v2.phone_engagements e where e.state = 'completed' and e.terminal_at is not null
              and e.terminal_at >= %1$L::timestamptz - interval '7 days' and e.session_id is not null limit 1$q$, _pp.t()),
    $q$select 1 from screening_v2.call_sessions s where s.status = 'in_progress' and s.recording_egress_id is not null limit 1$q$,
    $q$select 1 from screening_v2.call_sessions s where s.mode = 'live' and s.started_at is not null and s.status = 'expired' and s.terminal_reason = 'grace_timeout' limit 1$q$,
    format($q$select 1 from screening_v2.phone_appointments where status in ('scheduled', 'confirmed') and ends_at + interval '900 seconds' <= %1$L::timestamptz limit 1$q$, _pp.t()),
    format($q$select 1 from screening_v2.phone_engagements e where e.state = 'scheduled' and e.terminal_at is null
              and e.updated_at + interval '900 seconds' <= %1$L::timestamptz limit 1$q$, _pp.t())
  ] loop
    p := _pp.plan(q);
    raise notice 'phone probe EXPLAIN %', replace(p, E'\n', ' / ');
    perform _pp.ok('cost: plan reads an index, no Seq Scan of a phone table: ' || left(regexp_replace(q, '\s+', ' ', 'g'), 70),
      p !~* 'seq scan on (phone_engagements|phone_call_attempts|call_sessions)', p);
  end loop;
end $$;

-- The same lane with a backlog that cannot dial (300 eligible profile-only rows due now, none with
-- consent): the
-- legacy read answers due at its first row; the dialable read pays list_phone_due's per-row checks.
alter table screening_v2.phone_engagements disable trigger user;
update screening_v2.phone_engagements set next_eligible_at = _pp.ago(60)
 where id in (select _pp.id(43, i) from generate_series(14001, 14300) i);
alter table screening_v2.phone_engagements enable trigger user;
-- Profile-only applications (no resume to wait for), so admission's first refusal is the missing
-- consent: list_phone_due drops them (a resume-backed one would be kept as starving, by design).
alter table screening_v2.ashby_application_links disable trigger user;
update screening_v2.ashby_application_links set intake_type = 'phone_parsing'
 where id in (select _pp.id(41, i) from generate_series(14001, 14300) i);
alter table screening_v2.ashby_application_links enable trigger user;
analyze screening_v2.phone_engagements;
do $$
declare
  v jsonb;
  t0 timestamptz;
  i integer;
  mode jsonb;
  pe bigint;
begin
  foreach mode in array array['{}'::jsonb, '{"phone_due_dialable": 1}'::jsonb] loop
    pe := pg_stat_get_xact_numscans('screening_v2.phone_engagements'::regclass);
    v := _pp.probe(mode);
    perform _pp.ok('cost (undialable backlog) ' || mode::text || ': legacy due, dialable not',
      -- (a dialable due row another suite or the seed left keeps the dialable answer true: see the base)
      case when mode ? 'phone_due_dialable'
           then not (v ->> 'due_exists')::boolean or _pp.expect(array['due_exists'], true) is null
           else (v ->> 'due_exists')::boolean end, v::text);
    perform _pp.ok('cost (undialable backlog) ' || mode::text || ': no sequential scan of phone_engagements',
      not _pp.base_idle() or pg_stat_get_xact_numscans('screening_v2.phone_engagements'::regclass) = pe, '');
    t0 := clock_timestamp();
    for i in 1..5 loop
      v := _pp.probe(mode);
    end loop;
    raise notice 'phone probe EXPLAIN mean of 5 calls with 300 undialable due rows %: % ms', mode,
      round((extract(epoch from clock_timestamp() - t0) * 1000 / 5)::numeric, 2);
  end loop;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  raise notice 'phone probe: % assertions passed', (select count(*) from _pp.passed);
end $$;

rollback;
