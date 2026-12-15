-- =====================================================================
-- 0197 one-time hang-up close: SETUP. Builds the rows the close is tested on.
--
-- Run AFTER every migration and scripts/phone-canary/fixtures.sql. The file
-- order is fixed (scripts/test-phone-hangup-close.sh and the local PGlite
-- harness use the same list):
--
--   setup, 0197, stage, 0197, stage, 0197, stage, 0197, stage, 0197, assert
--
-- With 0195 live, the 3rd pre-consent hang-up through apply_phone_event
-- would CLOSE the row, so the hang-ups here are played with
-- phone_max_pre_consent_hangups() at `select null` (production's history
-- before 0195). Its original definition is saved first and restored, and
-- compared, by the stage file. Every call goes through the production RPCs at
-- fixed instants: day N is 2026-11-02 09:05 IST plus N days, one dial per
-- engagement per IST day.
--
-- The setup ends with a snapshot of every engagement row and the row counts
-- of the side tables; the limit is left at null for the first application.
-- =====================================================================

create schema if not exists _hangclose;

create table if not exists _hangclose.result (
  ord        bigserial primary key,
  scenario   text not null,
  check_name text not null
);

-- name -> engagement, and what the final application must do to it.
create table if not exists _hangclose.cases (
  name   text primary key,
  eng    uuid not null,
  expect text not null check (expect in ('close','open'))
);

create table if not exists _hangclose.saved (
  k text primary key,
  v text
);

create table if not exists _hangclose.stage (n integer not null);

create table if not exists _hangclose.snap (
  id  uuid primary key,
  rec jsonb not null
);

create table if not exists _hangclose.snap0 (
  id  uuid primary key,
  rec jsonb not null
);

create table if not exists _hangclose.counts (
  tbl text primary key,
  n   bigint not null
);

create or replace function _hangclose.ok(
  p_scenario text, p_check text, p_cond boolean, p_detail text default null
) returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'hangclose FAIL %/%: %', p_scenario, p_check,
      coalesce(p_detail, 'condition not true');
  end if;
  insert into _hangclose.result (scenario, check_name) values (p_scenario, p_check);
end;
$$;

create or replace function _hangclose.at(p_day integer, p_minutes integer default 0)
returns timestamptz language sql stable as $$
  select '2026-11-02T03:35:00Z'::timestamptz
         + make_interval(days => p_day, mins => p_minutes);
$$;

create or replace function _hangclose.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'hangclose', 180, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'hangclose FAIL admission: refused with status % (kind %)',
      coalesce(r->>'status', 'null'), p_kind;
  end if;
  return (r->>'attempt_id')::uuid;
end;
$$;

create or replace function _hangclose.post(
  p_att uuid, p_source text, p_event text, p_now timestamptz
) returns jsonb language sql as $$
  select screening_v2.apply_phone_event(
    p_source, p_event, p_att, null,
    case when p_source in ('livekit_webhook','provider_callback')
         then 'hangclose-' || replace(p_att::text, '-', '') || '-' || replace(p_event, '.', '_') end,
    null, null, p_now);
$$;

create or replace function _hangclose.must_apply(p_what text, r jsonb)
returns jsonb language plpgsql as $$
begin
  if r->>'status' is distinct from 'applied' then
    raise exception 'hangclose FAIL %: status % reason %', p_what,
      coalesce(r->>'status', 'null'), coalesce(r->>'ignored_reason', 'null');
  end if;
  return r;
end;
$$;

create or replace function _hangclose.answer(p_att uuid, p_now timestamptz)
returns void language plpgsql as $$
begin
  perform _hangclose.must_apply('call.answered',
    _hangclose.post(p_att, 'internal', 'call.answered', p_now + interval '5 seconds'));
  perform _hangclose.must_apply('classify.human',
    _hangclose.post(p_att, 'internal', 'classify.human', p_now + interval '8 seconds'));
end;
$$;

-- Dial, pick up, hang up before the disclosure, on day p_day.
create or replace function _hangclose.hangup(
  p_eng uuid, p_day integer, p_kind text default 'initial',
  p_event text default 'sip.participant_left'
) returns void language plpgsql as $$
declare att uuid;
begin
  att := _hangclose.admit(p_eng, p_kind, _hangclose.at(p_day));
  perform _hangclose.answer(att, _hangclose.at(p_day));
  perform _hangclose.must_apply(p_event,
    _hangclose.post(att, 'internal', p_event, _hangclose.at(p_day) + interval '20 seconds'));
end;
$$;

-- "Call me later" before the disclosure, on day p_day.
create or replace function _hangclose.defer(p_eng uuid, p_day integer)
returns uuid language plpgsql as $$
declare att uuid;
begin
  att := _hangclose.admit(p_eng, 'initial', _hangclose.at(p_day));
  perform _hangclose.answer(att, _hangclose.at(p_day));
  perform _hangclose.must_apply('candidate.deferred_pre_disclosure',
    _hangclose.post(att, 'internal', 'candidate.deferred_pre_disclosure',
                    _hangclose.at(p_day) + interval '20 seconds'));
  return att;
end;
$$;

-- A ring-out on day p_day.
create or replace function _hangclose.miss(p_eng uuid, p_day integer, p_kind text default 'initial')
returns void language plpgsql as $$
declare att uuid;
begin
  att := _hangclose.admit(p_eng, p_kind, _hangclose.at(p_day));
  perform _hangclose.must_apply('sip.originate_timeout',
    _hangclose.post(att, 'livekit_webhook', 'sip.originate_timeout',
                    _hangclose.at(p_day) + interval '45 seconds'));
end;
$$;

create or replace function _hangclose.state(p_eng uuid)
returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-')
    from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _hangclose.cancel(p_eng uuid, p_now timestamptz)
returns void language plpgsql as $$
begin
  perform _hangclose.must_apply('hr.cancelled', screening_v2.apply_phone_event(
    'internal', 'hr.cancelled', null, p_eng, null, null, null, p_now));
end;
$$;

-- A rescreen cycle, made dialable (as the 0195 test does it).
create or replace function _hangclose.rescreen(p_cand uuid, p_request text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb; child uuid;
begin
  r := screening_v2.request_phone_rescreen(p_cand, 'candidate_requested', p_request,
                                           'automation', null, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'hangclose FAIL rescreen: status %', coalesce(r->>'status', 'null');
  end if;
  child := (r->>'engagement_id')::uuid;
  if (select state from screening_v2.phone_engagements where id = child) = 'pending_prereqs' then
    perform _hangclose.must_apply('prereq.satisfied', screening_v2.apply_phone_event(
      'internal', 'prereq.satisfied', null, child, null, null, null, p_now));
  end if;
  if (select state from screening_v2.phone_engagements where id = child) <> 'eligible' then
    raise exception 'hangclose FAIL rescreen: child is %', _hangclose.state(child);
  end if;
  return child;
end;
$$;

create or replace function _hangclose.cand(p_eng uuid)
returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _hangclose.eng(p_name text)
returns uuid language sql stable as $$
  select eng from _hangclose.cases where name = p_name;
$$;

-- Every engagement row equals its snapshot, apart from the listed ids.
create or replace function _hangclose.unchanged_except(p_ids uuid[])
returns integer language sql stable as $$
  select count(*)::integer
    from _hangclose.snap s
    left join screening_v2.phone_engagements e on e.id = s.id
   where not (s.id = any(p_ids))
     and (e.id is null or to_jsonb(e) is distinct from s.rec);
$$;

-- 0199 closes a row at its next cold admission once it has 3 dials; the
-- histories below dial one row up to 5 times, so 0199's limit is switched off
-- for this database (the job's own container). 0197 does not read it.
create or replace function screening_v2.phone_max_dials_per_cycle()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select null::integer $$;

-- ── The limit is switched off while history is played ─────────────────
insert into _hangclose.saved (k, v)
values ('limit_def', pg_get_functiondef('screening_v2.phone_max_pre_consent_hangups()'::regprocedure));

create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select null::integer $$;

do $$
declare
  e uuid; c uuid; child uuid; att uuid; r jsonb; sess uuid;
begin
  -- c07: H, M, H, M, H (skips do not break the run): closes. Built first,
  -- because the day-roll sweep is global.
  e := _phone_canary.fixture('hangclose-c07', '71007');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.miss(e, 2);
  perform screening_v2.sweep_phone_day_rolled(500, _hangclose.at(3, -4));
  perform _hangclose.hangup(e, 3, 'no_answer_retry');
  perform _hangclose.miss(e, 4);
  perform screening_v2.sweep_phone_day_rolled(500, _hangclose.at(5, -4));
  perform _hangclose.hangup(e, 5, 'no_answer_retry');
  insert into _hangclose.cases values ('c07_skips_between', e, 'close');

  -- c06: H, H, H, a lease-reclaimed ANSWERED leg, H: run 1, stays open.
  -- Built before any live attempt exists (the reclaim is global).
  e := _phone_canary.fixture('hangclose-c06', '71006');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  att := _hangclose.admit(e, 'initial', _hangclose.at(4));
  perform _hangclose.answer(att, _hangclose.at(4));
  perform screening_v2.reclaim_phone_attempt_leases(50, _hangclose.at(4, 60));
  if (select state <> 'abandoned' or answered_at is null
        from screening_v2.phone_call_attempts where id = att) then
    raise exception 'hangclose FAIL setup c06: the answered leg was not reclaimed';
  end if;
  perform _hangclose.hangup(e, 5);
  insert into _hangclose.cases values ('c06_reclaimed_answered_ends_run', e, 'open');

  -- c01: H, H, H on an eligible row: closes (the dialing hop).
  e := _phone_canary.fixture('hangclose-c01', '71001');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2, 'initial', 'sip.connection_aborted');
  perform _hangclose.hangup(e, 3);
  insert into _hangclose.cases values ('c01_eligible_run3', e, 'close');

  -- c02: H, H: run 2, stays open.
  e := _phone_canary.fixture('hangclose-c02', '71002');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  insert into _hangclose.cases values ('c02_run2', e, 'open');

  -- c03: H, H, H, M: awaiting_retry with a run of 3: closes.
  e := _phone_canary.fixture('hangclose-c03', '71003');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  perform _hangclose.miss(e, 4);
  insert into _hangclose.cases values ('c03_awaiting_retry_run3', e, 'close');

  -- c04a/c/d: a run of 3 in scheduled, reconnecting, in_call: stay open.
  -- (pending_prereqs has no incoming edge from a state that can hold
  -- attempts, so a run in it cannot exist.)
  e := _phone_canary.fixture('hangclose-c04a', '71041');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  update screening_v2.phone_engagements set state = 'scheduled' where id = e;
  insert into _hangclose.cases values ('c04a_scheduled_run3', e, 'open');

  e := _phone_canary.fixture('hangclose-c04c', '71043');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  update screening_v2.phone_engagements set state = 'reconnecting' where id = e;
  insert into _hangclose.cases values ('c04c_reconnecting_run3', e, 'open');

  e := _phone_canary.fixture('hangclose-c04d', '71044');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  update screening_v2.phone_engagements set state = 'in_call' where id = e;
  insert into _hangclose.cases values ('c04d_in_call_run3', e, 'open');

  -- c05: H, H, H, a deferral, H: the deferral ends the run, stays open.
  e := _phone_canary.fixture('hangclose-c05', '71005');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  perform _hangclose.defer(e, 4);
  perform _hangclose.hangup(e, 5);
  insert into _hangclose.cases values ('c05_deferral_ends_run', e, 'open');

  -- c15: as c05, but the deferred attempt ALSO carries an applied hang-up
  -- event (a synthetic shape no writer produces today): the deferral still
  -- ends the run, so the row stays open. This pins the rule's deferral
  -- clause, which no RPC-built history can reach.
  e := _phone_canary.fixture('hangclose-c15', '71015');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  att := _hangclose.defer(e, 4);
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values ('internal', 'hangclose-synthetic-' || att::text, e, att,
          (select epoch from screening_v2.phone_call_attempts where id = att),
          'sip.participant_left', _hangclose.at(4) + interval '25 seconds', true, null, null,
          _hangclose.at(4) + interval '25 seconds');
  perform _hangclose.hangup(e, 5);
  insert into _hangclose.cases values ('c15_deferral_with_applied_left', e, 'open');

  -- c08: H, H, H on an eligible row bound to a session: never closed (M2).
  e := _phone_canary.fixture('hangclose-c08', '71008');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  sess := _phone_canary.new_session(_hangclose.cand(e), _hangclose.at(3, 30));
  update screening_v2.phone_engagements set session_id = sess where id = e;
  insert into _hangclose.cases values ('c08_bound_run3', e, 'open');

  -- c09: cycle 1 has H, H, H and is cancelled; cycle 2 (the rescreen) has
  -- one H: the run is counted per engagement row, cycle 2 stays open, and
  -- the terminal cycle 1 is untouched.
  e := _phone_canary.fixture('hangclose-c09', '71009');
  c := _hangclose.cand(e);
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  perform _hangclose.cancel(e, _hangclose.at(3, 60));
  child := _hangclose.rescreen(c, 'hangclose-c09', _hangclose.at(3, 90));
  perform _hangclose.hangup(child, 4);
  insert into _hangclose.cases values ('c09_cycle1_terminal', e, 'open');
  insert into _hangclose.cases values ('c09_cycle2_after_rescreen', child, 'open');

  -- c10: a run of 4: closes (already at the limit-4 stage).
  e := _phone_canary.fixture('hangclose-c10', '71010');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  perform _hangclose.hangup(e, 4);
  insert into _hangclose.cases values ('c10_run4', e, 'close');

  -- c11: cycles 1 and 2 cancelled, cycle 3 has H, H, H: closes, and a
  -- rescreen then answers cycle_limit_reached (the rollback limit).
  e := _phone_canary.fixture('hangclose-c11', '71011');
  c := _hangclose.cand(e);
  perform _hangclose.cancel(e, _hangclose.at(1, 1));
  child := _hangclose.rescreen(c, 'hangclose-c11-a', _hangclose.at(1, 2));
  perform _hangclose.cancel(child, _hangclose.at(1, 3));
  child := _hangclose.rescreen(c, 'hangclose-c11-b', _hangclose.at(1, 4));
  if (select cycle_number from screening_v2.phone_engagements where id = child) <> 3 then
    raise exception 'hangclose FAIL setup c11: not cycle 3';
  end if;
  perform _hangclose.hangup(child, 2);
  perform _hangclose.hangup(child, 3);
  perform _hangclose.hangup(child, 4);
  insert into _hangclose.cases values ('c11_cycle3_run3', child, 'close');

  -- c12: H, H, H on an eligible row holding a live appointment: stays open.
  e := _phone_canary.fixture('hangclose-c12', '71012');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _hangclose.at(40), _hangclose.at(40, 30),
          screening_v2.phone_ist_date(_hangclose.at(40)), 'scheduled', 'hr_manual',
          '00000000-0000-0000-0000-000000000000'::uuid, _hangclose.at(3, 30), _hangclose.at(3, 30));
  insert into _hangclose.cases values ('c12_live_appointment_run3', e, 'open');

  -- c13: an eligible row with no attempts at all: untouched.
  e := _phone_canary.fixture('hangclose-c13', '71013');
  insert into _hangclose.cases values ('c13_no_attempts', e, 'open');

  -- c04b: H, H, H then a LIVE dial (dialing, live attempt): stays open.
  -- Built last: its lease must not meet a global reclaim.
  e := _phone_canary.fixture('hangclose-c04b', '71042');
  perform _hangclose.hangup(e, 1);
  perform _hangclose.hangup(e, 2);
  perform _hangclose.hangup(e, 3);
  perform _hangclose.admit(e, 'initial', _hangclose.at(30));
  insert into _hangclose.cases values ('c04b_dialing_live_run3', e, 'open');
end;
$$;

-- Shape checks on what was built (each would make a later check vacuous).
do $$
declare s constant text := 'setup';
begin
  perform _hangclose.ok(s, 'c01_eligible', _hangclose.state(_hangclose.eng('c01_eligible_run3')) like 'eligible/%');
  perform _hangclose.ok(s, 'c03_awaiting_retry', _hangclose.state(_hangclose.eng('c03_awaiting_retry_run3')) like 'awaiting_retry/%');
  perform _hangclose.ok(s, 'c07_eligible', _hangclose.state(_hangclose.eng('c07_skips_between')) like 'eligible/%');
  perform _hangclose.ok(s, 'c10_eligible', _hangclose.state(_hangclose.eng('c10_run4')) like 'eligible/%');
  perform _hangclose.ok(s, 'c11_eligible', _hangclose.state(_hangclose.eng('c11_cycle3_run3')) like 'eligible/%');
  perform _hangclose.ok(s, 'c04b_dialing_live',
    _hangclose.state(_hangclose.eng('c04b_dialing_live_run3')) like 'dialing/%'
      and exists (select 1 from screening_v2.phone_call_attempts
                   where engagement_id = _hangclose.eng('c04b_dialing_live_run3')
                     and state in ('admitted','ringing','answered_unclassified','human','machine')));
  perform _hangclose.ok(s, 'c08_bound',
    (select session_id is not null from screening_v2.phone_engagements where id = _hangclose.eng('c08_bound_run3')));
  perform _hangclose.ok(s, 'c09_cycle1_cancelled',
    _hangclose.state(_hangclose.eng('c09_cycle1_terminal')) like 'cancelled/%');
  perform _hangclose.ok(s, 'all_unbound_but_c08',
    not exists (select 1 from _hangclose.cases k join screening_v2.phone_engagements e on e.id = k.eng
                 where e.session_id is not null and k.name <> 'c08_bound_run3'));
end;
$$;

-- The read model's marks from the setup are cleared, so the close's own marks are visible.
delete from screening_v2.candidate_list_dirty;

insert into _hangclose.snap (id, rec)
select e.id, to_jsonb(e) from screening_v2.phone_engagements e;

insert into _hangclose.snap0 (id, rec)
select e.id, to_jsonb(e) from screening_v2.phone_engagements e;

insert into _hangclose.counts (tbl, n) values
  ('phone_call_attempts', (select count(*) from screening_v2.phone_call_attempts)),
  ('job_queue',           (select count(*) from screening_v2.job_queue)),
  ('phone_appointments',  (select count(*) from screening_v2.phone_appointments)),
  ('phone_suppressions',  (select count(*) from screening_v2.phone_suppressions)),
  ('audit_events',        (select count(*) from screening_v2.audit_events)),
  ('ashby_operations',    (select count(*) from screening_v2.ashby_operations)),
  ('ashby_application_progress', (select count(*) from screening_v2.ashby_application_progress)),
  ('call_sessions',       (select count(*) from screening_v2.call_sessions)),
  ('phone_call_events',   (select count(*) from screening_v2.phone_call_events));

insert into _hangclose.stage (n) values (0);
