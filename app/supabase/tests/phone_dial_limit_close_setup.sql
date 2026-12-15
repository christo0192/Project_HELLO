-- =====================================================================
-- 0200 one-time dial-limit close: SETUP. Builds the rows the close is
-- tested on.
--
-- Run AFTER every migration and scripts/phone-canary/fixtures.sql, on a
-- database of its own. The order is fixed (scripts/test-phone-dial-limit.sh
-- and the local PGlite harness use the same list):
--
--   setup, 0200, stage, 0200, stage, 0200, stage, 0200, stage, 0200, assert
--
-- With 0199 live, a cold dial at 3 dials closes the row at admission, so the
-- history is played with phone_max_dials_per_cycle() at `select null`
-- (production's history before 0199); its definition is saved here and
-- restored, and compared, by the stage file. Prior dials are written
-- straight into phone_call_attempts, one per IST day (the shape a finished
-- dial leaves); the states that need a real path (awaiting_retry, dialing,
-- scheduled, a rescreened cycle 3) are reached through the production RPCs.
-- Day N is 2026-11-02 09:05 IST plus N days.
--
-- The setup ends with a snapshot of every engagement row and the row counts
-- of the side tables; the limit is left at null for the first application.
-- =====================================================================

create schema if not exists _dialclose;

create table if not exists _dialclose.result (
  ord        bigserial primary key,
  scenario   text not null,
  check_name text not null
);

-- name -> engagement, what the real close (limit 3) must do, and at limit 4.
create table if not exists _dialclose.cases (
  name    text primary key,
  eng     uuid not null,
  expect  text not null check (expect in ('close','open')),
  at4     boolean not null default false
);

create table if not exists _dialclose.saved (k text primary key, v text);
create table if not exists _dialclose.stage (n integer not null);
create table if not exists _dialclose.snap  (id uuid primary key, rec jsonb not null);
create table if not exists _dialclose.snap0 (id uuid primary key, rec jsonb not null);
create table if not exists _dialclose.counts (tbl text primary key, n bigint not null);

create or replace function _dialclose.ok(
  p_scenario text, p_check text, p_cond boolean, p_detail text default null
) returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'dialclose FAIL %/%: %', p_scenario, p_check,
      coalesce(p_detail, 'condition not true');
  end if;
  insert into _dialclose.result (scenario, check_name) values (p_scenario, p_check);
end;
$$;

create or replace function _dialclose.at(p_day integer, p_minutes integer default 0)
returns timestamptz language sql stable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_minutes);
$$;

create or replace function _dialclose.dial(
  p_eng uuid, p_day integer, p_outcome text default 'no_answer',
  p_answered boolean default false, p_state text default 'ended',
  p_abandon_reason text default null
) returns void language plpgsql as $$
declare v_ep integer; v_sq integer;
begin
  select epoch into v_ep from screening_v2.phone_engagements where id = p_eng;
  select coalesce(max(attempt_seq), 0) + 1 into v_sq
    from screening_v2.phone_call_attempts where engagement_id = p_eng;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, abandon_reason,
     ist_date, ist_day_seq, prior_engagement_state, admitted_at, answered_at, ended_at, created_at)
  values (p_eng, v_sq, v_ep, 'initial', p_state, p_outcome, p_abandon_reason,
          screening_v2.phone_ist_date(_dialclose.at(p_day)), 1, 'eligible', _dialclose.at(p_day),
          case when p_answered then _dialclose.at(p_day) + interval '5 seconds' end,
          _dialclose.at(p_day, 1), _dialclose.at(p_day));
end;
$$;

create or replace function _dialclose.dials(p_eng uuid, p_n integer)
returns void language plpgsql as $$
begin
  for i in 1 .. p_n loop
    perform _dialclose.dial(p_eng, i);
  end loop;
end;
$$;

create or replace function _dialclose.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'dialclose', 180, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'dialclose FAIL admission: refused with status % (kind %)',
      coalesce(r->>'status', 'null'), p_kind;
  end if;
  return (r->>'attempt_id')::uuid;
end;
$$;

create or replace function _dialclose.must_apply(p_what text, r jsonb)
returns jsonb language plpgsql as $$
begin
  if r->>'status' is distinct from 'applied' then
    raise exception 'dialclose FAIL %: status % reason %', p_what,
      coalesce(r->>'status', 'null'), coalesce(r->>'ignored_reason', 'null');
  end if;
  return r;
end;
$$;

create or replace function _dialclose.state(p_eng uuid)
returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-')
    from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _dialclose.cand(p_eng uuid)
returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _dialclose.eng(p_name text)
returns uuid language sql stable as $$
  select eng from _dialclose.cases where name = p_name;
$$;

create or replace function _dialclose.cancel(p_eng uuid, p_now timestamptz)
returns void language plpgsql as $$
begin
  perform _dialclose.must_apply('hr.cancelled', screening_v2.apply_phone_event(
    'internal', 'hr.cancelled', null, p_eng, null, null, null, p_now));
end;
$$;

create or replace function _dialclose.rescreen(p_cand uuid, p_request text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb; child uuid;
begin
  r := screening_v2.request_phone_rescreen(p_cand, 'candidate_requested', p_request,
                                           'automation', null, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'dialclose FAIL rescreen: status %', coalesce(r->>'status', 'null');
  end if;
  child := (r->>'engagement_id')::uuid;
  if (select state from screening_v2.phone_engagements where id = child) = 'pending_prereqs' then
    perform _dialclose.must_apply('prereq.satisfied', screening_v2.apply_phone_event(
      'internal', 'prereq.satisfied', null, child, null, null, null, p_now));
  end if;
  if (select state from screening_v2.phone_engagements where id = child) <> 'eligible' then
    raise exception 'dialclose FAIL rescreen: child is %', _dialclose.state(child);
  end if;
  return child;
end;
$$;

-- Every engagement row equals its snapshot, apart from the listed ids.
create or replace function _dialclose.unchanged_except(p_ids uuid[])
returns integer language sql stable as $$
  select count(*)::integer
    from _dialclose.snap s
    left join screening_v2.phone_engagements e on e.id = s.id
   where not (s.id = any(p_ids))
     and (e.id is null or to_jsonb(e) is distinct from s.rec);
$$;

-- ── The 0199 limit is switched off while history is played ────────────
insert into _dialclose.saved (k, v)
values ('limit_def', pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure));

create or replace function screening_v2.phone_max_dials_per_cycle()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select null::integer $$;

do $$
declare
  e uuid; c uuid; child uuid; att uuid; sess uuid; r jsonb;
  slot timestamptz;
begin
  -- k01: eligible, 3 dials: closes (the dialing hop).
  e := _phone_canary.fixture('dialclose-k01', '73001');
  perform _dialclose.dials(e, 3);
  insert into _dialclose.cases values ('k01_eligible_3', e, 'close', false);

  -- k02: eligible, 2 dials: stays open.
  e := _phone_canary.fixture('dialclose-k02', '73002');
  perform _dialclose.dials(e, 2);
  insert into _dialclose.cases values ('k02_eligible_2', e, 'open', false);

  -- k03: 2 dials, then a real dial that rings out: awaiting_retry at 3: closes.
  e := _phone_canary.fixture('dialclose-k03', '73003');
  perform _dialclose.dials(e, 2);
  att := _dialclose.admit(e, 'initial', _dialclose.at(5));
  perform _dialclose.must_apply('sip.originate_timeout', screening_v2.apply_phone_event(
    'internal', 'sip.originate_timeout', att, null, null, null, null, _dialclose.at(5) + interval '45 seconds'));
  insert into _dialclose.cases values ('k03_awaiting_retry_3', e, 'close', false);

  -- k04: eligible, 5 dials: closes (already at the limit-4 stage).
  e := _phone_canary.fixture('dialclose-k04', '73004');
  perform _dialclose.dials(e, 5);
  insert into _dialclose.cases values ('k04_eligible_5', e, 'close', true);

  -- k15: eligible, exactly 4 dials: closes at limit 4 too.
  e := _phone_canary.fixture('dialclose-k15', '73015');
  perform _dialclose.dials(e, 4);
  insert into _dialclose.cases values ('k15_eligible_4', e, 'close', true);

  -- k05: 3 dials, bound to a session (consent given): stays open.
  e := _phone_canary.fixture('dialclose-k05', '73005');
  perform _dialclose.dials(e, 3);
  sess := _phone_canary.new_session(_dialclose.cand(e), _dialclose.at(3, 30));
  update screening_v2.phone_engagements set session_id = sess where id = e;
  insert into _dialclose.cases values ('k05_bound_3', e, 'open', false);

  -- k06: 3 dials, eligible, holding a live (scheduled) appointment: open.
  e := _phone_canary.fixture('dialclose-k06', '73006');
  perform _dialclose.dials(e, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _dialclose.at(40), _dialclose.at(40, 30), screening_v2.phone_ist_date(_dialclose.at(40)),
          'scheduled', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialclose.at(3, 30), _dialclose.at(3, 30));
  insert into _dialclose.cases values ('k06_live_appointment_3', e, 'open', false);

  -- k07: 3 dials, then a booked slot that was missed with no dial since:
  -- the callback is owed: open.
  e := _phone_canary.fixture('dialclose-k07', '73007');
  perform _dialclose.dials(e, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _dialclose.at(4), _dialclose.at(4, 30), screening_v2.phone_ist_date(_dialclose.at(4)),
          'missed', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialclose.at(3, 30), _dialclose.at(4, 120));
  perform _dialclose.dial(e, 5, 'provider_error');
  insert into _dialclose.cases values ('k07_callback_owed', e, 'open', false);

  -- k07b: the same, but a placed dial followed the slot: paid: closes.
  e := _phone_canary.fixture('dialclose-k07b', '73017');
  perform _dialclose.dials(e, 2);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _dialclose.at(3), _dialclose.at(3, 30), screening_v2.phone_ist_date(_dialclose.at(3)),
          'fulfilled', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialclose.at(2, 30), _dialclose.at(3));
  perform _dialclose.dial(e, 3);
  insert into _dialclose.cases values ('k07b_callback_paid', e, 'close', false);

  -- k08: 3 dials, then booked through the production RPC: scheduled: open.
  e := _phone_canary.fixture('dialclose-k08', '73008');
  perform _dialclose.dials(e, 3);
  slot := _dialclose.at(30, 60);
  r := screening_v2.schedule_phone_appointment(e, slot, slot + interval '30 minutes',
                                               'hr_manual', null, null, _dialclose.at(4));
  if _dialclose.state(e) not like 'scheduled/%' then
    raise exception 'dialclose FAIL setup k08: %', r::text;
  end if;
  insert into _dialclose.cases values ('k08_scheduled_3', e, 'open', false);

  -- k16: as k08, but the slot is set to cancelled behind the scheduled row
  -- (a shape no writer leaves): only the waiting-state filter keeps it open.
  e := _phone_canary.fixture('dialclose-k16', '73016');
  perform _dialclose.dials(e, 3);
  r := screening_v2.schedule_phone_appointment(e, slot, slot + interval '30 minutes',
                                               'hr_manual', null, null, _dialclose.at(4));
  update screening_v2.phone_appointments set status = 'cancelled' where engagement_id = e;
  if _dialclose.state(e) not like 'scheduled/%' then
    raise exception 'dialclose FAIL setup k16: %', r::text;
  end if;
  insert into _dialclose.cases values ('k16_scheduled_no_live_slot_3', e, 'open', false);

  -- k10: 3 dials, then cancelled by HR: terminal, untouched.
  e := _phone_canary.fixture('dialclose-k10', '73010');
  perform _dialclose.dials(e, 3);
  perform _dialclose.cancel(e, _dialclose.at(4));
  insert into _dialclose.cases values ('k10_cancelled_3', e, 'open', false);

  -- k12: cycle 1 has 3 dials and is cancelled; cycle 2 (the rescreen) has
  -- one dial: counted per row, cycle 2 stays open, cycle 1 is untouched.
  e := _phone_canary.fixture('dialclose-k12', '73012');
  perform _dialclose.dials(e, 3);
  perform _dialclose.cancel(e, _dialclose.at(4));
  child := _dialclose.rescreen(_dialclose.cand(e), 'dialclose-k12', _dialclose.at(4, 5));
  perform _dialclose.dial(child, 6);
  insert into _dialclose.cases values ('k12_cycle1_terminal', e, 'open', false);
  insert into _dialclose.cases values ('k12_cycle2_one_dial', child, 'open', false);

  -- k11: cycles 1 and 2 cancelled, cycle 3 has 3 dials: closes, and is
  -- reported in the NOTICE's cycle-3 count.
  e := _phone_canary.fixture('dialclose-k11', '73011');
  c := _dialclose.cand(e);
  perform _dialclose.cancel(e, _dialclose.at(1, 1));
  child := _dialclose.rescreen(c, 'dialclose-k11-a', _dialclose.at(1, 2));
  perform _dialclose.cancel(child, _dialclose.at(1, 3));
  child := _dialclose.rescreen(c, 'dialclose-k11-b', _dialclose.at(1, 4));
  if (select cycle_number from screening_v2.phone_engagements where id = child) <> 3 then
    raise exception 'dialclose FAIL setup k11: not cycle 3';
  end if;
  perform _dialclose.dial(child, 2);
  perform _dialclose.dial(child, 3);
  perform _dialclose.dial(child, 4);
  insert into _dialclose.cases values ('k11_cycle3_3', child, 'close', false);

  -- k13: 2 dials plus a provider_error, an unanswered cancel and an
  -- infra_deferred abandonment: 2 counted: open.
  e := _phone_canary.fixture('dialclose-k13', '73013');
  perform _dialclose.dials(e, 2);
  perform _dialclose.dial(e, 3, 'provider_error');
  perform _dialclose.dial(e, 4, 'cancelled');
  perform _dialclose.dial(e, 5, null, false, 'abandoned', 'infra_deferred');
  insert into _dialclose.cases values ('k13_uncounted_shapes', e, 'open', false);

  -- k14: eligible with no attempts at all: untouched.
  e := _phone_canary.fixture('dialclose-k14', '73014');
  insert into _dialclose.cases values ('k14_no_attempts', e, 'open', false);

  -- k09: 2 dials, then a LIVE dial (dialing, live attempt; 3 counted): open.
  e := _phone_canary.fixture('dialclose-k09', '73009');
  perform _dialclose.dials(e, 2);
  perform _dialclose.admit(e, 'initial', _dialclose.at(30));
  insert into _dialclose.cases values ('k09_dialing_live_3', e, 'open', false);
end;
$$;

-- Shape checks on what was built (each would make a later check vacuous).
do $$
declare s constant text := 'setup';
begin
  perform _dialclose.ok(s, 'k01_eligible', _dialclose.state(_dialclose.eng('k01_eligible_3')) like 'eligible/%');
  perform _dialclose.ok(s, 'k03_awaiting_retry',
    _dialclose.state(_dialclose.eng('k03_awaiting_retry_3')) like 'awaiting_retry/%',
    _dialclose.state(_dialclose.eng('k03_awaiting_retry_3')));
  perform _dialclose.ok(s, 'k07_owed', screening_v2.phone_engagement_callback_owed(_dialclose.eng('k07_callback_owed')));
  perform _dialclose.ok(s, 'k07b_paid', not screening_v2.phone_engagement_callback_owed(_dialclose.eng('k07b_callback_paid')));
  perform _dialclose.ok(s, 'k09_dialing', _dialclose.state(_dialclose.eng('k09_dialing_live_3')) like 'dialing/%');
  perform _dialclose.ok(s, 'k10_cancelled', _dialclose.state(_dialclose.eng('k10_cancelled_3')) like 'cancelled/%');
  perform _dialclose.ok(s, 'k11_cycle3_eligible',
    _dialclose.state(_dialclose.eng('k11_cycle3_3')) like 'eligible/%'
      and (select cycle_number from screening_v2.phone_engagements where id = _dialclose.eng('k11_cycle3_3')) = 3);
  perform _dialclose.ok(s, 'counts',
    (select bool_and(screening_v2.phone_engagement_reached_dials(eng) =
       case name when 'k01_eligible_3' then 3 when 'k02_eligible_2' then 2
                 when 'k03_awaiting_retry_3' then 3 when 'k04_eligible_5' then 5
                 when 'k15_eligible_4' then 4 when 'k13_uncounted_shapes' then 2
                 when 'k14_no_attempts' then 0 when 'k12_cycle2_one_dial' then 1
                 when 'k09_dialing_live_3' then 3 else 3 end)
       from _dialclose.cases));
end;
$$;

-- The read model's marks from the setup are cleared, so the close's own marks are visible.
delete from screening_v2.candidate_list_dirty;

insert into _dialclose.snap (id, rec)
select e.id, to_jsonb(e) from screening_v2.phone_engagements e;
insert into _dialclose.snap0 (id, rec)
select e.id, to_jsonb(e) from screening_v2.phone_engagements e;

insert into _dialclose.counts (tbl, n) values
  ('phone_call_attempts', (select count(*) from screening_v2.phone_call_attempts)),
  ('job_queue',           (select count(*) from screening_v2.job_queue)),
  ('phone_appointments',  (select count(*) from screening_v2.phone_appointments)),
  ('phone_suppressions',  (select count(*) from screening_v2.phone_suppressions)),
  ('audit_events',        (select count(*) from screening_v2.audit_events)),
  ('ashby_operations',    (select count(*) from screening_v2.ashby_operations)),
  ('ashby_application_progress', (select count(*) from screening_v2.ashby_application_progress)),
  ('call_sessions',       (select count(*) from screening_v2.call_sessions)),
  ('consent_records',     (select count(*) from screening_v2.consent_records)),
  ('phone_call_events',   (select count(*) from screening_v2.phone_call_events));

insert into _dialclose.stage (n) values (0);
