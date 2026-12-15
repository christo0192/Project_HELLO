-- =====================================================================
-- 0199 dial limit: behaviour of admit_phone_attempt on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every
-- migration applied: scripts/test-phone-dial-limit.sh (CI), or locally the
-- PGlite harness.
--
-- Prior dials are written straight into phone_call_attempts (the shape a
-- finished dial leaves, as phone_hangup_cap_assert.sql s10 does), one per
-- IST day, so a case can sit at exactly 2, 3 or 5 dials. Everything that
-- decides an outcome is then driven through the production RPCs
-- (admit_phone_attempt, apply_phone_event, schedule_phone_appointment,
-- set_phone_halt, clear_phone_halt, abandon_phone_attempt_infra) at fixed
-- instants: day N is 2026-11-02 09:05 IST plus N days.
--
-- A failed check raises 'dialcap FAIL <scenario>/<check>: <detail>', so the
-- file fails under ON_ERROR_STOP. On success the last statement raises a
-- NOTICE starting 'REPORT >>' with the number of checks that passed.
--
-- p1 (the parity matrix) is read by
-- app/api/src/__tests__/phone-dial-limit-migration.test.ts, which runs every
-- row through isReachedDial, the Candidates page's "dialed N" rule: the rows
-- between the markers must stay one per line.
-- =====================================================================

-- fixtures.sql leaves client_min_messages at warning; the REPORT line is a NOTICE.
set client_min_messages = notice;

create schema if not exists _dialcap;

create table if not exists _dialcap.result (
  ord        bigserial primary key,
  scenario   text not null,
  check_name text not null
);

create table if not exists _dialcap.saved (k text primary key, v text);

create or replace function _dialcap.ok(
  p_scenario text, p_check text, p_cond boolean, p_detail text default null
) returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'dialcap FAIL %/%: %', p_scenario, p_check,
      coalesce(p_detail, 'condition not true');
  end if;
  insert into _dialcap.result (scenario, check_name) values (p_scenario, p_check);
end;
$$;

create or replace function _dialcap.at(p_day integer, p_minutes integer default 0)
returns timestamptz language sql stable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_minutes);
$$;

-- One finished prior dial on day p_day, in the shape its writer leaves.
create or replace function _dialcap.dial(
  p_eng uuid, p_day integer, p_outcome text default 'no_answer',
  p_answered boolean default false, p_state text default 'ended',
  p_abandon_reason text default null, p_kind text default 'initial'
) returns uuid language plpgsql as $$
declare v_id uuid; v_ep integer; v_sq integer;
begin
  select epoch into v_ep from screening_v2.phone_engagements where id = p_eng;
  select coalesce(max(attempt_seq), 0) + 1 into v_sq
    from screening_v2.phone_call_attempts where engagement_id = p_eng;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, abandon_reason,
     ist_date, ist_day_seq, prior_engagement_state, admitted_at, answered_at, ended_at, created_at)
  values (p_eng, v_sq, v_ep, p_kind, p_state, p_outcome, p_abandon_reason,
          screening_v2.phone_ist_date(_dialcap.at(p_day)),
          1,
          'eligible', _dialcap.at(p_day),
          case when p_answered then _dialcap.at(p_day) + interval '5 seconds' end,
          case when p_state <> 'admitted' then _dialcap.at(p_day, 1) end,
          _dialcap.at(p_day))
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function _dialcap.dials(p_eng uuid, p_n integer)
returns void language plpgsql as $$
begin
  for i in 1 .. p_n loop
    perform _dialcap.dial(p_eng, i);
  end loop;
end;
$$;

create or replace function _dialcap.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns jsonb language sql as $$
  select screening_v2.admit_phone_attempt(p_eng, p_kind, 'dialcap', 180, p_now);
$$;

create or replace function _dialcap.state(p_eng uuid)
returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-')
    from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _dialcap.closed(p_eng uuid)
returns boolean language sql stable as $$
  select state = 'abandoned_no_answer' and state_reason = 'dial_limit_reached'
    from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _dialcap.ledger(p_eng uuid)
returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_events
   where engagement_id = p_eng and event_type = 'engagement.dial_limit_closed';
$$;

create or replace function _dialcap.attempts(p_eng uuid)
returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_attempts where engagement_id = p_eng;
$$;

create or replace function _dialcap.post(p_att uuid, p_event text, p_now timestamptz)
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.apply_phone_event('internal', p_event, p_att, null, null, null, null, p_now);
  if r->>'status' is distinct from 'applied' then
    raise exception 'dialcap FAIL %: status % reason %', p_event,
      coalesce(r->>'status', 'null'), coalesce(r->>'ignored_reason', 'null');
  end if;
  return r;
end;
$$;

-- A placed dial that rang out, then the day roll that makes the row eligible.
create or replace function _dialcap.must_ring_out(p_att uuid, p_at timestamptz)
returns void language plpgsql as $$
begin
  perform _dialcap.post(p_att, 'sip.originate_timeout', p_at + interval '45 seconds');
  perform screening_v2.sweep_phone_day_rolled(500, p_at + interval '2 days' - interval '4 minutes');
end;
$$;

-- A real dial on day p_day that is answered by a person.
create or replace function _dialcap.answered_dial(p_eng uuid, p_day integer)
returns uuid language plpgsql as $$
declare r jsonb; att uuid;
begin
  r := _dialcap.admit(p_eng, 'initial', _dialcap.at(p_day));
  if r->>'status' is distinct from 'ok' then
    raise exception 'dialcap FAIL admission on day %: %', p_day, r::text;
  end if;
  att := (r->>'attempt_id')::uuid;
  perform _dialcap.post(att, 'call.answered', _dialcap.at(p_day) + interval '5 seconds');
  perform _dialcap.post(att, 'classify.human', _dialcap.at(p_day) + interval '8 seconds');
  return att;
end;
$$;

-- The 0199 limit, replaced and restored inside this session.
create or replace function _dialcap.set_limit(p_body text)
returns void language plpgsql as $$
begin
  execute 'create or replace function screening_v2.phone_max_dials_per_cycle() '
       || 'returns integer language sql immutable set search_path to ''pg_catalog'' '
       || 'as $f$ ' || p_body || ' $f$';
end;
$$;

insert into _dialcap.saved (k, v)
values ('limit_def', pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure))
on conflict (k) do nothing;

-- ═══════════════════════════════════════════════════════════════════════
-- p1: the count is the Candidates page's "dialed N" rule, row by row.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'p1_parity_with_isReachedDial';
  r record; eng uuid; got integer;
begin
  for r in
    select * from (values
      -- ▼ parity matrix (n, state, abandon_reason, outcome_class, answered, counted)
      (1,  'ended',     null,             'no_answer',                false, true),
      (2,  'ended',     null,             'busy',                     false, true),
      (3,  'ended',     null,             'voicemail',                false, true),
      (4,  'ended',     null,             'abandoned_pre_disclosure', true,  true),
      (5,  'ended',     null,             'completed',                true,  true),
      (6,  'ended',     null,             'provider_error',           false, false),
      (7,  'ended',     null,             'provider_error',           true,  false),
      (8,  'ended',     null,             'cancelled',                false, false),
      (9,  'ended',     null,             'cancelled',                true,  true),
      (10, 'ended',     null,             'window_closed',            false, false),
      (11, 'ended',     null,             'window_closed',            true,  true),
      (12, 'abandoned', 'infra_deferred', null,                       false, false),
      (13, 'abandoned', null,             null,                       false, true),
      (14, 'abandoned', null,             null,                       true,  true),
      (15, 'admitted',  null,             null,                       false, true),
      (16, 'ended',     null,             null,                       false, true),
      (17, 'ended',     null,             'callback_deferred',        true,  true),
      (18, 'ended',     null,             'declined',                 true,  true)
      -- ▲ parity matrix
    ) as m(n, st, ar, oc, answered, counted)
  loop
    eng := _phone_canary.fixture('dialcap-p1-' || r.n, '7' || lpad(r.n::text, 4, '0'));
    perform _dialcap.dial(eng, 1, r.oc::text, r.answered, r.st::text, r.ar::text);
    got := screening_v2.phone_engagement_reached_dials(eng);
    perform _dialcap.ok(s, 'row_' || r.n, got = case when r.counted then 1 else 0 end,
      format('row %s (%s/%s/%s/answered=%s): counted %s', r.n, r.st, r.ar, r.oc, r.answered, got));
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- c2 / c3 / c5: at 2 dials the cold dial is placed; at 3 and at 5 it is
-- not, and the row closes in this transaction, in the 0197 shape.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'c2_two_dials_dialled'; eng uuid; r jsonb;
begin
  eng := _phone_canary.fixture('dialcap-c2', '71002');
  perform _dialcap.dials(eng, 2);
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'admitted', r->>'status' = 'ok', r::text);
  perform _dialcap.ok(s, 'dialing', _dialcap.state(eng) like 'dialing/%', _dialcap.state(eng));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

do $$
declare
  s constant text := 'c3_three_dials_closed';
  eng uuid; r jsonb; before screening_v2.phone_engagements%rowtype; after screening_v2.phone_engagements%rowtype;
  n_att bigint; n_job bigint; n_appt bigint; n_sup bigint; n_aud bigint; n_ash bigint; n_ev bigint;
  ev record;
begin
  eng := _phone_canary.fixture('dialcap-c3', '71003');
  perform _dialcap.dials(eng, 3);
  perform _dialcap.ok(s, 'three_counted', screening_v2.phone_engagement_reached_dials(eng) = 3);
  select * into before from screening_v2.phone_engagements where id = eng;
  select count(*) into n_att from screening_v2.phone_call_attempts;
  select count(*) into n_job from screening_v2.job_queue;
  select count(*) into n_appt from screening_v2.phone_appointments;
  select count(*) into n_sup from screening_v2.phone_suppressions;
  select count(*) into n_aud from screening_v2.audit_events;
  select count(*) into n_ash from screening_v2.ashby_operations;
  select count(*) into n_ev from screening_v2.phone_call_events;

  r := _dialcap.admit(eng, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'refused_engagement_terminal',
    r->>'status' = 'engagement_terminal' and r->>'state' = 'abandoned_no_answer'
      and r->>'reason' = 'dial_limit_reached', r::text);
  select * into after from screening_v2.phone_engagements where id = eng;
  perform _dialcap.ok(s, 'closed', _dialcap.closed(eng), _dialcap.state(eng));
  perform _dialcap.ok(s, 'terminal_at_is_p_now', after.terminal_at = _dialcap.at(5));
  perform _dialcap.ok(s, 'updated_at_is_p_now', after.updated_at = _dialcap.at(5));
  perform _dialcap.ok(s, 'version_plus_one', after.version = before.version + 1,
    before.version || ' -> ' || after.version);
  perform _dialcap.ok(s, 'nothing_else_on_the_row',
    (to_jsonb(after) - array['state','state_reason','terminal_at','updated_at','version'])
      = (to_jsonb(before) - array['state','state_reason','terminal_at','updated_at','version']));
  perform _dialcap.ok(s, 'no_attempt', (select count(*) from screening_v2.phone_call_attempts) = n_att);
  perform _dialcap.ok(s, 'no_job', (select count(*) from screening_v2.job_queue) = n_job);
  perform _dialcap.ok(s, 'no_appointment', (select count(*) from screening_v2.phone_appointments) = n_appt);
  perform _dialcap.ok(s, 'no_suppression', (select count(*) from screening_v2.phone_suppressions) = n_sup);
  perform _dialcap.ok(s, 'no_audit', (select count(*) from screening_v2.audit_events) = n_aud);
  perform _dialcap.ok(s, 'no_ashby', (select count(*) from screening_v2.ashby_operations) = n_ash);
  perform _dialcap.ok(s, 'one_event', (select count(*) from screening_v2.phone_call_events) = n_ev + 1);
  select * into ev from screening_v2.phone_call_events
   where engagement_id = eng and event_type = 'engagement.dial_limit_closed';
  perform _dialcap.ok(s, 'ledger_shape',
    ev.source = 'internal' and ev.provider_event_id = 'dialcap:' || eng::text
      and ev.attempt_id is null and ev.epoch is null and ev.applied
      and ev.received_at = _dialcap.at(5)
      and ev.metadata = jsonb_build_object('prior_state', 'eligible', 'dials', 3, 'limit', 3,
                                           'reason', 'dial_limit_reached'),
    to_jsonb(ev)::text);

  -- Asked again, the row is terminal and nothing more is written.
  r := _dialcap.admit(eng, 'no_answer_retry', _dialcap.at(6));
  perform _dialcap.ok(s, 'second_ask_terminal', r->>'status' = 'engagement_terminal', r::text);
  perform _dialcap.ok(s, 'second_ask_no_ledger', _dialcap.ledger(eng) = 1);
end;
$$;

do $$
declare s constant text := 'c5_five_dials_closed_on_no_answer_retry'; eng uuid; r jsonb;
begin
  eng := _phone_canary.fixture('dialcap-c5', '71005');
  perform _dialcap.dials(eng, 5);
  r := _dialcap.admit(eng, 'no_answer_retry', _dialcap.at(7));
  perform _dialcap.ok(s, 'refused', r->>'status' = 'engagement_terminal', r::text);
  perform _dialcap.ok(s, 'closed', _dialcap.closed(eng), _dialcap.state(eng));
  perform _dialcap.ok(s, 'ledger_dials_5',
    (select (metadata->>'dials')::integer from screening_v2.phone_call_events
      where engagement_id = eng and event_type = 'engagement.dial_limit_closed') = 5);
  perform _dialcap.ok(s, 'no_attempt', _dialcap.attempts(eng) = 5);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- n1: what does not reach the phone is not counted. Two dials plus a
-- provider_error, an infra_deferred abandonment (through the real RPC) and
-- an unanswered cancelled / window_closed attempt: still 2, dialled.
-- n2: an ANSWERED cancelled attempt counts: 3, closed.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'n1_uncounted_shapes'; eng uuid; r jsonb; att uuid;
begin
  eng := _phone_canary.fixture('dialcap-n1', '71011');
  perform _dialcap.dials(eng, 2);
  perform _dialcap.dial(eng, 3, 'provider_error');
  perform _dialcap.dial(eng, 4, 'cancelled');
  perform _dialcap.dial(eng, 5, 'window_closed');
  r := _dialcap.admit(eng, 'initial', _dialcap.at(6));
  att := (r->>'attempt_id')::uuid;
  r := screening_v2.abandon_phone_attempt_infra(att, 300, _dialcap.at(6, 1));
  perform _dialcap.ok(s, 'infra_deferred_abandon',
    (select state = 'abandoned' and abandon_reason = 'infra_deferred'
       from screening_v2.phone_call_attempts where id = att), r::text);
  perform _dialcap.ok(s, 'six_attempts_two_counted',
    _dialcap.attempts(eng) = 6 and screening_v2.phone_engagement_reached_dials(eng) = 2,
    _dialcap.attempts(eng) || '/' || screening_v2.phone_engagement_reached_dials(eng));
  r := _dialcap.admit(eng, 'initial', _dialcap.at(7));
  perform _dialcap.ok(s, 'dialled', r->>'status' = 'ok', r::text);
end;
$$;

do $$
declare s constant text := 'n2_answered_cancel_counts'; eng uuid; r jsonb;
begin
  eng := _phone_canary.fixture('dialcap-n2', '71012');
  perform _dialcap.dials(eng, 2);
  perform _dialcap.dial(eng, 3, 'cancelled', true);
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'closed', r->>'status' = 'engagement_terminal' and _dialcap.closed(eng), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- e1..e5: every exception, each with its other side.
-- ═══════════════════════════════════════════════════════════════════════
-- e1: bound to a session (consent was given): never closed here.
do $$
declare s constant text := 'e1_bound_session'; eng uuid; r jsonb; sess uuid;
begin
  eng := _phone_canary.fixture('dialcap-e1', '71021');
  perform _dialcap.dials(eng, 3);
  sess := _phone_canary.new_session(
    (select candidate_id from screening_v2.phone_engagements where id = eng), _dialcap.at(3, 30));
  update screening_v2.phone_engagements set session_id = sess where id = eng;
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'not_refused_by_limit', r->>'reason' is distinct from 'dial_limit_reached', r::text);
  perform _dialcap.ok(s, 'not_closed', not _dialcap.closed(eng), _dialcap.state(eng));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

-- e2: a live appointment (scheduled); its other side is a cancelled one.
do $$
declare s constant text := 'e2_live_appointment'; eng uuid; eng2 uuid; r jsonb;
begin
  eng := _phone_canary.fixture('dialcap-e2', '71022');
  perform _dialcap.dials(eng, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (eng, _dialcap.at(40), _dialcap.at(40, 30), screening_v2.phone_ist_date(_dialcap.at(40)),
          'scheduled', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialcap.at(3, 30), _dialcap.at(3, 30));
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'not_refused_by_limit', r->>'reason' is distinct from 'dial_limit_reached', r::text);
  perform _dialcap.ok(s, 'not_closed', not _dialcap.closed(eng), _dialcap.state(eng));

  eng2 := _phone_canary.fixture('dialcap-e2b', '71023');
  perform _dialcap.dials(eng2, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (eng2, _dialcap.at(40), _dialcap.at(40, 30), screening_v2.phone_ist_date(_dialcap.at(40)),
          'cancelled', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialcap.at(3, 30), _dialcap.at(3, 30));
  r := _dialcap.admit(eng2, 'initial', _dialcap.at(5));
  perform _dialcap.ok(s, 'cancelled_slot_closes', _dialcap.closed(eng2), r::text);
end;
$$;

-- e3: a booked slot that has not bought a placed dial (M1). The missed slot
-- is owed one dial; a provider_error, an infra_deferred abandonment, an
-- unanswered cancelled attempt or a reconnect leg after its start does not pay it; the first placed cold dial
-- does, and the next cold dial closes the row.
do $$
declare s constant text := 'e3_callback_owed'; eng uuid; r jsonb; att uuid;
begin
  eng := _phone_canary.fixture('dialcap-e3', '71031');
  perform _dialcap.dials(eng, 3);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (eng, _dialcap.at(4), _dialcap.at(4, 30), screening_v2.phone_ist_date(_dialcap.at(4)),
          'missed', 'hr_manual', '00000000-0000-0000-0000-000000000000'::uuid,
          _dialcap.at(3, 30), _dialcap.at(4, 120));
  perform _dialcap.ok(s, 'owed', screening_v2.phone_engagement_callback_owed(eng));
  perform _dialcap.dial(eng, 5, 'provider_error');
  perform _dialcap.dial(eng, 6, null, false, 'abandoned', 'infra_deferred');
  perform _dialcap.dial(eng, 7, 'disconnected', true, 'ended', null, 'reconnect');
  perform _dialcap.dial(eng, 8, 'cancelled', false);
  perform _dialcap.ok(s, 'still_owed_after_unplaced_and_reconnect',
    screening_v2.phone_engagement_callback_owed(eng));
  perform _dialcap.ok(s, 'reconnect_leg_counts', screening_v2.phone_engagement_reached_dials(eng) = 4);

  r := _dialcap.admit(eng, 'initial', _dialcap.at(9));
  perform _dialcap.ok(s, 'owed_dial_placed', r->>'status' = 'ok', r::text);
  att := (r->>'attempt_id')::uuid;
  perform _dialcap.ok(s, 'paid', not screening_v2.phone_engagement_callback_owed(eng));
  perform _dialcap.must_ring_out(att, _dialcap.at(9));
  r := _dialcap.admit(eng, 'no_answer_retry', _dialcap.at(11));
  perform _dialcap.ok(s, 'next_cold_dial_closes',
    r->>'status' = 'engagement_terminal' and _dialcap.closed(eng), r::text || ' ' || _dialcap.state(eng));
end;
$$;

-- e4: kind scheduled. The 3rd call ends in "call me later" before the
-- disclosure; the booking moves the row to scheduled and the booked dial is
-- placed, whatever the count. (M3, booked branch.)
do $$
declare
  s constant text := 'e4_third_call_deferral_then_booking';
  eng uuid; r jsonb; att uuid; slot timestamptz := _dialcap.at(5, 60);
begin
  eng := _phone_canary.fixture('dialcap-e4', '71041');
  perform _dialcap.dials(eng, 2);
  att := _dialcap.answered_dial(eng, 3);
  perform _dialcap.post(att, 'candidate.deferred_pre_disclosure', _dialcap.at(3) + interval '20 seconds');
  perform _dialcap.ok(s, 'deferral_keeps_eligible', _dialcap.state(eng) like 'eligible/%', _dialcap.state(eng));
  perform _dialcap.ok(s, 'three_counted', screening_v2.phone_engagement_reached_dials(eng) = 3);
  r := screening_v2.schedule_phone_appointment(eng, slot, slot + interval '30 minutes',
                                               'hr_manual', null, null, _dialcap.at(3, 5));
  perform _dialcap.ok(s, 'booked', r->>'status' in ('ok','ok_prereqs_pending'), r::text);
  perform _dialcap.ok(s, 'scheduled', _dialcap.state(eng) like 'scheduled/%', _dialcap.state(eng));
  r := _dialcap.admit(eng, 'scheduled', slot);
  perform _dialcap.ok(s, 'booked_dial_placed', r->>'status' = 'ok', r::text);
  perform _dialcap.ok(s, 'appointment_fulfilled',
    exists (select 1 from screening_v2.phone_appointments where engagement_id = eng and status = 'fulfilled'));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

-- e4b: kind scheduled alone. A booked dial always has its live slot when it
-- is admitted, so e4 is also exempt as a live appointment; here the slot is
-- set to cancelled behind the scheduled row (a shape no writer leaves), so
-- only the kind exempts it.
do $$
declare
  s constant text := 'e4b_scheduled_kind_alone';
  eng uuid; r jsonb; slot timestamptz := _dialcap.at(5, 60);
begin
  eng := _phone_canary.fixture('dialcap-e4b', '71042');
  perform _dialcap.dials(eng, 3);
  r := screening_v2.schedule_phone_appointment(eng, slot, slot + interval '30 minutes',
                                               'hr_manual', null, null, _dialcap.at(4));
  perform _dialcap.ok(s, 'booked', _dialcap.state(eng) like 'scheduled/%', r::text);
  update screening_v2.phone_appointments set status = 'cancelled' where engagement_id = eng;
  perform _dialcap.ok(s, 'no_live_slot_not_owed',
    not exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = eng and status in ('scheduled','confirmed'))
    and not screening_v2.phone_engagement_callback_owed(eng));
  r := _dialcap.admit(eng, 'scheduled', slot);
  perform _dialcap.ok(s, 'not_refused_by_limit', r->>'reason' is distinct from 'dial_limit_reached', r::text);
  perform _dialcap.ok(s, 'not_closed', not _dialcap.closed(eng), _dialcap.state(eng));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

-- e5: kind reconnect (a reconnecting row, here left unbound so only the
-- kind exempts it): never closed here.
do $$
declare s constant text := 'e5_reconnect_kind'; eng uuid; r jsonb;
begin
  eng := _phone_canary.fixture('dialcap-e5', '71051');
  perform _dialcap.dials(eng, 3);
  update screening_v2.phone_engagements set state = 'dialing' where id = eng;
  update screening_v2.phone_engagements set state = 'reconnecting' where id = eng;
  r := _dialcap.admit(eng, 'reconnect', _dialcap.at(5));
  perform _dialcap.ok(s, 'not_refused_by_limit', r->>'reason' is distinct from 'dial_limit_reached', r::text);
  perform _dialcap.ok(s, 'not_closed', not _dialcap.closed(eng), _dialcap.state(eng));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- m3: the 3rd call's deferral with no booking closes the row at the next
-- admission, with no attempt and no job; "not the candidate" on the 3rd
-- call ends the row as wrong_number, as before 0199.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'm3_third_call_deferral_no_booking'; eng uuid; r jsonb; att uuid; n_job bigint;
begin
  eng := _phone_canary.fixture('dialcap-m3a', '71061');
  perform _dialcap.dials(eng, 2);
  att := _dialcap.answered_dial(eng, 3);
  perform _dialcap.post(att, 'candidate.deferred_pre_disclosure', _dialcap.at(3) + interval '20 seconds');
  select count(*) into n_job from screening_v2.job_queue;
  r := _dialcap.admit(eng, 'initial', _dialcap.at(4));
  perform _dialcap.ok(s, 'closed', r->>'status' = 'engagement_terminal' and _dialcap.closed(eng), r::text);
  perform _dialcap.ok(s, 'no_attempt', _dialcap.attempts(eng) = 3);
  perform _dialcap.ok(s, 'no_job', (select count(*) from screening_v2.job_queue) = n_job);
end;
$$;

do $$
declare s constant text := 'm3_third_call_not_the_candidate'; eng uuid; att uuid;
begin
  eng := _phone_canary.fixture('dialcap-m3b', '71062');
  perform _dialcap.dials(eng, 2);
  att := _dialcap.answered_dial(eng, 3);
  perform _dialcap.post(att, 'candidate.wrong_number', _dialcap.at(3) + interval '20 seconds');
  perform _dialcap.ok(s, 'wrong_number', _dialcap.state(eng) = 'wrong_number/wrong_number', _dialcap.state(eng));
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- h1: halted = nothing closes (the block sits after the halt read).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'h1_halted_closes_nothing'; eng uuid; r jsonb; snap jsonb;
begin
  eng := _phone_canary.fixture('dialcap-h1', '71071');
  perform _dialcap.dials(eng, 3);
  select to_jsonb(e) into snap from screening_v2.phone_engagements e where id = eng;
  r := screening_v2.set_phone_halt('operator_pause', null, _dialcap.at(5));
  perform _dialcap.ok(s, 'halt_raised', r->>'status' = 'ok', r::text);
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5, 1));
  perform _dialcap.ok(s, 'refused_halted', r->>'status' = 'halted', r::text);
  perform _dialcap.ok(s, 'row_unchanged',
    (select to_jsonb(e) from screening_v2.phone_engagements e where id = eng) = snap);
  perform _dialcap.ok(s, 'no_ledger', _dialcap.ledger(eng) = 0);
  r := screening_v2.clear_phone_halt('00000000-0000-4000-8000-0000000000d1', _dialcap.at(5, 2));
  perform _dialcap.ok(s, 'halt_cleared', r->>'status' = 'ok', r::text);
  r := _dialcap.admit(eng, 'initial', _dialcap.at(5, 3));
  perform _dialcap.ok(s, 'closed_once_resumed', _dialcap.closed(eng), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- l1: limit null or 0 = today's behaviour (dialled at 3 and more); 4
-- dials at a limit of 4 closes. The limit is replaced inside this session
-- after admissions above have run (plan-cache proof), then restored.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'l1_limit_off_and_raised'; e_null uuid; e_zero uuid; e_four uuid; e_four2 uuid; r jsonb;
begin
  e_null := _phone_canary.fixture('dialcap-l1a', '71081');
  e_zero := _phone_canary.fixture('dialcap-l1b', '71082');
  e_four := _phone_canary.fixture('dialcap-l1c', '71083');
  e_four2 := _phone_canary.fixture('dialcap-l1d', '71084');
  perform _dialcap.dials(e_null, 5);
  perform _dialcap.dials(e_zero, 3);
  perform _dialcap.dials(e_four, 3);
  perform _dialcap.dials(e_four2, 4);

  perform _dialcap.set_limit('select null::integer');
  r := _dialcap.admit(e_null, 'initial', _dialcap.at(8));
  perform _dialcap.ok(s, 'null_dials_at_5', r->>'status' = 'ok', r::text);

  perform _dialcap.set_limit('select 0');
  r := _dialcap.admit(e_zero, 'initial', _dialcap.at(8));
  perform _dialcap.ok(s, 'zero_dials_at_3', r->>'status' = 'ok', r::text);

  perform _dialcap.set_limit('select 4');
  r := _dialcap.admit(e_four, 'initial', _dialcap.at(8));
  perform _dialcap.ok(s, 'four_dials_at_3', r->>'status' = 'ok', r::text);
  r := _dialcap.admit(e_four2, 'initial', _dialcap.at(8));
  perform _dialcap.ok(s, 'four_closes_at_4', _dialcap.closed(e_four2), r::text);

  execute (select v from _dialcap.saved where k = 'limit_def');
  perform _dialcap.ok(s, 'restored',
    pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure)
      = (select v from _dialcap.saved where k = 'limit_def')
    and screening_v2.phone_max_dials_per_cycle() = 3);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- g1: posture of the three helpers.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'g1_posture'; f text;
begin
  foreach f in array array['screening_v2.phone_max_dials_per_cycle()',
                           'screening_v2.phone_engagement_reached_dials(uuid)',
                           'screening_v2.phone_engagement_callback_owed(uuid)'] loop
    perform _dialcap.ok(s, f || '_not_definer',
      not (select prosecdef from pg_proc where oid = f::regprocedure));
    perform _dialcap.ok(s, f || '_search_path',
      exists (select 1 from pg_proc p, unnest(p.proconfig) c
               where p.oid = f::regprocedure and c like 'search_path=%'));
    perform _dialcap.ok(s, f || '_service_role_only',
      has_function_privilege('service_role', f, 'execute')
      and not has_function_privilege('anon', f, 'execute')
      and not has_function_privilege('authenticated', f, 'execute'));
  end loop;
  perform _dialcap.ok(s, 'admit_still_definer',
    (select prosecdef from pg_proc
      where oid = 'screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)'::regprocedure));
  perform _dialcap.ok(s, 'drift_token',
    position('dial_limit_reached' in pg_get_functiondef(
      'screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)'::regprocedure)) > 0);
end;
$$;

do $$
declare n integer; k integer;
begin
  select count(*), count(distinct scenario) into n, k from _dialcap.result;
  raise notice 'REPORT >> dialcap: % checks passed in % scenarios', n, k;
end;
$$;
