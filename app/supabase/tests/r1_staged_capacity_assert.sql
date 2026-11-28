-- Executed by scripts/test-r1-foundation.sh inside the complete 0001..latest Supabase schema, LAST
-- (after the 0126 block). Covers migration 0147 (M037 S08): the staged usage bound, the admission
-- hold read from r1_settings instead of the 65 literal, and r1_set_admission_hold, the paused and
-- idempotent 65 -> 85 activation and its 85 -> 65 rollback.
--
-- ONE transaction, rolled back at the end: the hold, the settings row and every fixture are gone
-- afterwards, so nothing later in supabase-test.sh sees hold 85. Fixtures live in 47000000-... and
-- book only far-future months (2045-03, -04, -05) that no other suite touches, so each month's
-- counters are exact. The racing callers (activation against cancel and refund, two activations at
-- once) run in scripts/test-r1-concurrency.sh on an isolated database.
begin;

create schema if not exists _r1_s08;
create or replace function _r1_s08.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then raise exception 'R1 0147 FAIL: % (%)', p_label, p_detail; end if;
  raise notice 'R1 0147 PASS: %', p_label;
end;
$$;
create or replace function _r1_s08.u(p_n integer) returns uuid language sql immutable as $$
  select ('47000000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid;
$$;
create or replace function _r1_s08.digest(p_tag text) returns text language sql immutable as $$
  select encode(sha256(convert_to('r1-0147-' || p_tag, 'UTF8')), 'hex');
$$;
create or replace function _r1_s08.reserved(p_month date) returns numeric language sql stable as $$
  select coalesce((select minutes_reserved from screening_v2.r1_budget_month where month_start = p_month), 0);
$$;
create or replace function _r1_s08.used(p_month date) returns numeric language sql stable as $$
  select coalesce((select minutes_used from screening_v2.r1_budget_month where month_start = p_month), 0);
$$;
create or replace function _r1_s08.hold() returns integer language sql stable as $$
  select admission_hold_minutes from screening_v2.r1_settings where singleton;
$$;
create or replace function _r1_s08.set_paused(p_paused boolean) returns void language sql as $$
  update screening_v2.r1_settings set paused = p_paused where singleton;
$$;
-- A fresh candidate and its Send at p_at; the link stays valid for 40 days.
create or replace function _r1_s08.send(p_n integer, p_at timestamptz) returns jsonb language plpgsql as $$
declare v_role uuid;
begin
  select r.id into v_role from screening_v2.roles r where r.interview_kind = 'sales_r1' order by r.id limit 1;
  insert into screening_v2.candidates (id, role_id, name) values (_r1_s08.u(p_n), v_role, 'r1 0147 ' || p_n);
  return screening_v2.r1_send_round(_r1_s08.u(p_n), v_role, _r1_s08.u(1), _r1_s08.digest('link-' || p_n),
                                    null, p_at + interval '40 days', p_at);
end;
$$;
-- Consent (the newest active notice) and admission at p_at; answers the admission jsonb.
create or replace function _r1_s08.admit(p_round uuid, p_at timestamptz, p_tag text) returns jsonb language plpgsql as $$
declare v_tpl screening_v2.interview_round_consent_templates%rowtype;
begin
  -- A refused Send has no round: say so, instead of failing later on a NULL round_id.
  if p_round is null then raise exception 'R1 0147 setup: admit without a round (the Send before it was refused)'; end if;
  select t.* into v_tpl from screening_v2.interview_round_consent_templates t
   where t.is_active and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x where x.is_active)
   order by t.locale limit 1;
  if not exists (select 1 from screening_v2.interview_round_consents c where c.round_id = p_round and c.withdrawn_at is null) then
    insert into screening_v2.interview_round_consents (round_id, template_id, consents, granted_at)
    values (p_round, v_tpl.id, v_tpl.required_consents, p_at - interval '1 minute');
  end if;
  return screening_v2.r1_admit_attempt(p_round, _r1_s08.digest('nonce-' || p_tag), p_at);
end;
$$;
create or replace function _r1_s08.end_session(p_session uuid) returns void language sql as $$
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error' where id = p_session;
$$;

-- Base state: nothing live, R1 on, the self-hosted target with one slot and an allocation far above
-- anything below (the capacity block narrows it on purpose).
do $$
begin
  insert into auth.users (id, email) values (_r1_s08.u(1), 'r1-0147-assert@example.test') on conflict (id) do nothing;
  if not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1') then
    insert into screening_v2.roles (id, title, interview_kind) values (_r1_s08.u(2), 'R1 0147 role', 'sales_r1');
  end if;
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 1,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000,
         dashboard_minutes = 0, dashboard_read_at = null, dashboard_estimate_baseline = null
   where singleton;
end;
$$;

-- 1. Schema and privileges: the widened CHECKs, the untouched default and row, the helpers.
do $$
declare refused text;
begin
  perform _r1_s08.assert('0147: the shipped hold is still 65, and so is the column default',
    coalesce(_r1_s08.hold() = 65, false)
      and coalesce((select column_default from information_schema.columns
                     where table_schema = 'screening_v2' and table_name = 'r1_settings'
                       and column_name = 'admission_hold_minutes'), '<none>') = '65');
  perform _r1_s08.assert('0147: at hold 65 the helpers answer 65 and 2190 (legacy)',
    screening_v2.r1_current_hold_minutes() = 65 and screening_v2.r1_usage_max_seconds() = 2190);
  refused := null;
  begin
    update screening_v2.r1_settings set admission_hold_minutes = 75 where singleton;
    raise exception '0147 admission_hold_minutes CHECK unexpectedly accepted 75';
  exception when check_violation then get stacked diagnostics refused = constraint_name;
  end;
  perform _r1_s08.assert('0147: admission_hold_minutes refuses 75 by the same named CHECK',
    coalesce(refused = 'chk_r1_settings_admission_hold_minutes', false), coalesce(refused, '<none>'));
  perform _r1_s08.assert('0147: the three CHECKs admit exactly the staged values',
    (select pg_get_constraintdef(c.oid) from pg_constraint c
      where c.conrelid = 'screening_v2.r1_settings'::regclass and c.conname = 'chk_r1_settings_admission_hold_minutes')
      ~ '65.*85'
    and (select pg_get_constraintdef(c.oid) from pg_constraint c
          where c.conrelid = 'screening_v2.interview_rounds'::regclass and c.conname = 'chk_interview_round_held_minutes')
      ~ '0.*65.*85'
    and (select pg_get_constraintdef(c.oid) from pg_constraint c
          where c.conrelid = 'screening_v2.r1_usage_ledger'::regclass and c.conname = 'chk_r1_usage_event_bounds')
      ~ '2490'
    and exists (select 1 from pg_constraint where conrelid = 'screening_v2.interview_rounds'::regclass
                 and conname = 'chk_interview_round_hold_month' and convalidated));
  perform _r1_s08.assert('0147: r1_set_admission_hold is callable by no API role',
    not has_function_privilege('anon', 'screening_v2.r1_set_admission_hold(integer,integer,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_set_admission_hold(integer,integer,timestamptz)', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_set_admission_hold(integer,integer,timestamptz)', 'execute'));
  perform _r1_s08.assert('0147: the helpers are service_role only (the capacity view runs as its caller)',
    has_function_privilege('service_role', 'screening_v2.r1_current_hold_minutes()', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_usage_max_seconds()', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_current_hold_minutes()', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_current_hold_minutes()', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_usage_max_seconds()', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_usage_max_seconds()', 'execute'));
  perform _r1_s08.assert('0147: the re-declared RPCs keep their 0128/0131/0143 grants',
    has_function_privilege('service_role', 'screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_admit_attempt(uuid,text,timestamptz)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_transition_round(uuid,text,integer,text,timestamptz,timestamptz)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_capacity_snapshot(timestamptz,numeric,numeric,numeric)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_record_usage(uuid,uuid,text,text,numeric,text,timestamptz)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.r1_meet_public_capacity(timestamptz,timestamptz,timestamptz)', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_refund_uncounted_charge(uuid,timestamptz)', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_meet_public_refusal(uuid,text,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_admit_attempt(uuid,text,timestamptz)', 'execute')
    and not exists (select 1 from information_schema.role_table_grants g
                     where g.table_schema = 'screening_v2' and g.table_name = 'v_webrtc_minutes_estimate'
                       and g.grantee in ('anon', 'authenticated', 'PUBLIC')));
end;
$$;

-- 2. Legacy fixtures at hold 65, and the refusals of the activation.
create table _r1_s08.ids (label text primary key, id uuid not null);
create table _r1_s08.base (label text primary key, n numeric not null);
do $$
declare
  a constant timestamptz := '2045-03-15T12:00:00Z';
  b constant timestamptz := '2045-04-15T12:00:00Z';
  res jsonb; v_round uuid; v_session uuid; refused text;
begin
  -- H_A: a Send hold booked in 2045-03.
  res := _r1_s08.send(10, a);
  perform _r1_s08.assert('0147 legacy: a Send at hold 65 holds 65 in its month',
    coalesce(res->>'status' = 'ok', false)
      and (select held_minutes = 65 and hold_month = '2045-03-01' from screening_v2.interview_rounds where id = (res->>'id')::uuid)
      and _r1_s08.reserved('2045-03-01') = 65, res::text);
  insert into _r1_s08.ids values ('h_a', (res->>'id')::uuid);

  -- G_B: admitted in 2045-04 and ended without counting: an uncounted charge kept for the link.
  res := _r1_s08.send(11, b);
  perform _r1_s08.assert('0147 legacy: the Send of the 2045-04 charge fixture is accepted',
    coalesce(res->>'status' = 'ok', false), res::text);
  v_round := (res->>'id')::uuid;
  res := _r1_s08.admit(v_round, b, 'g_b');
  perform _r1_s08.assert('0147 legacy: admission at hold 65 converts the hold into a 65 charge',
    coalesce(res->>'status' = 'ok', false) and _r1_s08.used('2045-04-01') = 65 and _r1_s08.reserved('2045-04-01') = 0, res::text);
  insert into _r1_s08.ids values ('g_b', v_round);
  v_session := (res->>'session_id')::uuid;

  -- The activation refuses while admission is open, then while a session is live.
  res := screening_v2.r1_set_admission_hold(65, 85, b);
  perform _r1_s08.assert('0147: activation refuses while admission is not paused',
    coalesce(res->>'status' = 'not_paused', false) and _r1_s08.hold() = 65, res::text);
  perform _r1_s08.set_paused(true);
  res := screening_v2.r1_set_admission_hold(65, 85, b);
  perform _r1_s08.assert('0147: activation refuses while an R1 session is live, and changes nothing',
    coalesce(res->>'status' = 'sessions_live' and (res->>'live_sessions')::int = 1, false)
      and _r1_s08.hold() = 65 and _r1_s08.reserved('2045-03-01') = 65 and _r1_s08.used('2045-04-01') = 65, res::text);
  perform _r1_s08.end_session(v_session);
  -- (S08 review) The session ended a minute ago and the worker has not settled it yet: the charge
  -- looks uncounted, but a settle may still count it, so nothing may be re-priced until it lands.
  -- started_at moves with ended_at: the admission stamped it with the real clock (column default
  -- now()), and an ended_at in 2045-04 with a 2026 start reads as an 18-year session to the
  -- unmetered fallback of v_webrtc_minutes_estimate (millions of minutes in 2045-04), so every
  -- later capacity check of that month would refuse. The fixture session ran no time at all.
  update screening_v2.call_sessions
     set started_at = b - interval '1 minute', ended_at = b - interval '1 minute'
   where id = v_session;
  res := screening_v2.r1_set_admission_hold(65, 85, b);
  perform _r1_s08.assert('0147: activation refuses while a just-ended attempt is unsettled, and changes nothing',
    coalesce(res->>'status' = 'attempts_unsettled' and (res->>'unsettled_attempts')::int = 1, false)
      and _r1_s08.hold() = 65 and _r1_s08.reserved('2045-03-01') = 65 and _r1_s08.used('2045-04-01') = 65, res::text);
  res := screening_v2.r1_settle_attempt(v_session, 'configuration_failed', b);
  perform _r1_s08.assert('0147: the settle records it uncounted, so the link keeps its charge',
    coalesce(res->>'status' = 'ok' and (res->>'counted')::boolean = false, false)
      and (select charged_attempt_number > attempts_counted from screening_v2.interview_rounds where id = v_round), res::text);
  perform _r1_s08.assert('0147 fixture: the ended session meters nothing in 2045-04 (no estimate skews its capacity checks)',
    coalesce((screening_v2.r1_capacity_snapshot(b, 0)->>'r1_estimate')::numeric = 0
      and (screening_v2.r1_capacity_snapshot(b, 0)->>'r1_actual')::numeric = 0, false),
    screening_v2.r1_capacity_snapshot(b, 0)::text);
  -- (S08 review) The widened CHECK would let a hand-made UPDATE change the hold without re-pricing.
  refused := null;
  begin
    update screening_v2.r1_settings set admission_hold_minutes = 85 where singleton;
    raise exception '0147 guard unexpectedly let a direct UPDATE change the hold';
  exception when object_not_in_prerequisite_state then get stacked diagnostics refused = message_text;
  end;
  perform _r1_s08.assert('0147: a direct UPDATE of the hold is refused by the guard, and the hold stays 65',
    coalesce(refused like '%only through screening_v2.r1_set_admission_hold%', false) and _r1_s08.hold() = 65,
    coalesce(refused, '<none>'));
  res := screening_v2.r1_set_admission_hold(85, 85, b);
  perform _r1_s08.assert('0147: a hold that is neither expected nor target is a conflict',
    coalesce(res->>'status' = 'hold_conflict' and (res->>'hold_minutes')::int = 65, false), res::text);
  perform _r1_s08.assert('0147: only 65 and 85 are accepted, and nulls are refused',
    screening_v2.r1_set_admission_hold(65, 70, b)->>'status' = 'invalid_request'
    and screening_v2.r1_set_admission_hold(55, 85, b)->>'status' = 'invalid_request'
    and screening_v2.r1_set_admission_hold(65, 85, null)->>'status' = 'invalid_request'
    and screening_v2.r1_set_admission_hold(null, 85, b)->>'status' = 'invalid_request');
  perform _r1_s08.set_paused(false);

  -- C_B: admitted in 2045-04 and COUNTED: a spent charge the activation must not touch.
  res := _r1_s08.send(12, b);
  perform _r1_s08.assert('0147 legacy: the Send of the 2045-04 counted fixture is accepted',
    coalesce(res->>'status' = 'ok', false), res::text);
  v_round := (res->>'id')::uuid;
  res := _r1_s08.admit(v_round, b, 'c_b');
  perform _r1_s08.assert('0147 legacy: a second admission books a second 65', coalesce(res->>'status' = 'ok', false)
    and _r1_s08.used('2045-04-01') = 130, res::text);
  perform _r1_s08.end_session((res->>'session_id')::uuid);
  update screening_v2.interview_round_attempts set counted = true where session_id = (res->>'session_id')::uuid;
  update screening_v2.interview_rounds set attempts_counted = 1 where id = v_round;
  insert into _r1_s08.ids values ('c_b', v_round);

  insert into _r1_s08.base values
    ('reserved_a', _r1_s08.reserved('2045-03-01')),
    ('used_b', _r1_s08.used('2045-04-01')),
    ('snapshot_used_b', (screening_v2.r1_capacity_snapshot(b, 0)->>'minutes_used')::numeric),
    ('cap', (select monthly_cap_minutes from screening_v2.r1_settings where singleton));
end;
$$;

-- 3. Activation 65 -> 85: each hold and uncounted charge re-priced by +20 in the month that booked
-- it, the counted charge left alone, the month's net usage unchanged, and a repeat is a no-op.
do $$
declare
  b constant timestamptz := '2045-04-15T12:00:00Z';
  res jsonb; again jsonb;
begin
  perform _r1_s08.set_paused(true);
  res := screening_v2.r1_set_admission_hold(65, 85, b);
  perform _r1_s08.assert('0147 activate: ok, changed, from 65 to 85, at least the fixture hold and charge re-priced',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and (res->>'previous_hold_minutes')::int = 65
      and (res->>'hold_minutes')::int = 85 and (res->>'repriced_holds')::int >= 1
      and (res->>'repriced_charges')::int >= 1 and (res->>'capacity_exhausted')::boolean = false, false)
      and _r1_s08.hold() = 85, res::text);
  perform _r1_s08.assert('0147 activate: the Send hold is 85 and its own month (2045-03) reserves the +20',
    (select held_minutes = 85 from screening_v2.interview_rounds where id = (select id from _r1_s08.ids where label = 'h_a'))
      and _r1_s08.reserved('2045-03-01') = (select n from _r1_s08.base where label = 'reserved_a') + 20,
    _r1_s08.reserved('2045-03-01')::text);
  perform _r1_s08.assert('0147 activate: only the UNCOUNTED charge is re-priced (+20 once, not +40), in 2045-04',
    _r1_s08.used('2045-04-01') = (select n from _r1_s08.base where label = 'used_b') + 20,
    _r1_s08.used('2045-04-01')::text);
  perform _r1_s08.assert('0147 activate: the month''s net minutes_used (booked minus uncounted) is unchanged',
    (screening_v2.r1_capacity_snapshot(b, 0)->>'minutes_used')::numeric = (select n from _r1_s08.base where label = 'snapshot_used_b'));
  perform _r1_s08.assert('0147 activate: no hold is left at 65 and the allocation is not raised',
    not exists (select 1 from screening_v2.interview_rounds where held_minutes = 65)
      and (select monthly_cap_minutes from screening_v2.r1_settings where singleton) = (select n from _r1_s08.base where label = 'cap')
      and (res->>'monthly_cap_minutes')::numeric = (select n from _r1_s08.base where label = 'cap'));
  perform _r1_s08.assert('0147 activate: at hold 85 the helpers answer 85 and 2490',
    screening_v2.r1_current_hold_minutes() = 85 and screening_v2.r1_usage_max_seconds() = 2490);

  again := screening_v2.r1_set_admission_hold(65, 85, b);
  perform _r1_s08.assert('0147 activate: asking again is a no-op, never a second +20',
    coalesce(again->>'status' = 'ok' and (again->>'changed')::boolean = false and (again->>'hold_minutes')::int = 85, false)
      and _r1_s08.reserved('2045-03-01') = (select n from _r1_s08.base where label = 'reserved_a') + 20
      and _r1_s08.used('2045-04-01') = (select n from _r1_s08.base where label = 'used_b') + 20, again::text);
  again := screening_v2.r1_set_admission_hold(85, 85, b);
  perform _r1_s08.assert('0147 activate: the target already in force is a no-op whatever was expected',
    coalesce(again->>'status' = 'ok' and (again->>'changed')::boolean = false, false), again::text);
end;
$$;

-- 4. At hold 85: Send, admission across a month end, the 2490 s ledger bound, the refund, and the
-- capacity checks of Send and the public slot picker all use 85.
do $$
declare
  b constant timestamptz := '2045-04-15T12:00:00Z';
  c constant timestamptz := '2045-05-15T12:00:00Z';
  res jsonb; v_round uuid; v_session uuid; used_c numeric; committed numeric;
begin
  perform _r1_s08.set_paused(false);
  -- H_A was Sent in 2045-03 and starts in 2045-04: its re-priced 85 moves within 2045-03.
  res := _r1_s08.admit((select id from _r1_s08.ids where label = 'h_a'), b, 'h_a');
  perform _r1_s08.assert('0147 staged: a hold Sent last month converts its 85 in the month that booked it',
    coalesce(res->>'status' = 'ok', false)
      and _r1_s08.reserved('2045-03-01') = (select n from _r1_s08.base where label = 'reserved_a') + 20 - 85
      and _r1_s08.used('2045-03-01') = 85, res::text);
  perform _r1_s08.end_session((res->>'session_id')::uuid);

  res := _r1_s08.send(20, c);
  v_round := (res->>'id')::uuid;
  perform _r1_s08.assert('0147 staged: a Send at hold 85 holds 85 and reserves 85',
    coalesce(res->>'status' = 'ok', false)
      and (select held_minutes = 85 from screening_v2.interview_rounds where id = v_round)
      and _r1_s08.reserved('2045-05-01') = 85, res::text);
  used_c := _r1_s08.used('2045-05-01');
  res := _r1_s08.admit(v_round, c, 'h_c');
  perform _r1_s08.assert('0147 staged: admission converts 85', coalesce(res->>'status' = 'ok', false)
    and _r1_s08.reserved('2045-05-01') = 0 and _r1_s08.used('2045-05-01') = used_c + 85, res::text);
  v_session := (res->>'session_id')::uuid;
  update screening_v2.call_sessions set status = 'waiting' where id = v_session;
  res := screening_v2.r1_record_usage(v_session, v_round, 'candidate', 'usage', 2490, 'r1-0147-2490', c);
  perform _r1_s08.assert('0147 staged: r1_record_usage accepts a 2490 s row at hold 85',
    coalesce(res->>'status' = 'ok' and res->>'duplicate' = 'false', false), res::text);
  res := screening_v2.r1_record_usage(v_session, v_round, 'candidate', 'usage', 2491, 'r1-0147-2491', c);
  perform _r1_s08.assert('0147 staged: r1_record_usage refuses 2491 s and writes nothing',
    coalesce(res->>'status' = 'invalid_usage', false)
      and not exists (select 1 from screening_v2.r1_usage_ledger where session_id = v_session and event_key = 'r1-0147-2491'), res::text);
  perform _r1_s08.end_session(v_session);
  res := screening_v2.r1_transition_round(v_round, 'cancel',
    (select version from screening_v2.interview_rounds where id = v_round), null, null, c);
  perform _r1_s08.assert('0147 staged: cancelling the link refunds the uncounted 85 from its month',
    coalesce(res->>'status' = 'ok', false) and _r1_s08.used('2045-05-01') = used_c
      and (select charged_attempt_number = attempts_counted from screening_v2.interview_rounds where id = v_round), res::text);

  -- Leave room for one 65 but not one 85.
  committed := (screening_v2.r1_capacity_snapshot(c, 0)->>'r1_committed')::numeric;
  update screening_v2.r1_settings set monthly_cap_minutes = floor(committed)::integer + 70 where singleton;
  perform _r1_s08.assert('0147 staged: the snapshot itself would still admit a 65',
    coalesce((screening_v2.r1_capacity_snapshot(c, 65)->>'admits')::boolean, false));
  perform _r1_s08.assert('0147 staged: the public slot picker answers admits false at hold 85',
    coalesce((screening_v2.r1_meet_public_capacity(c, c + interval '1 day', c)->>'admits')::boolean = false, false));
  res := _r1_s08.send(21, c);
  perform _r1_s08.assert('0147 staged: a Send is refused when 85 does not fit, though 65 would',
    coalesce(res->>'status' = 'capacity_exhausted', false), res::text);
end;
$$;

-- 5. Rollback 85 -> 65: everything outstanding returns to its 65 price in its own month, and the
-- same narrow allocation now admits a 65; re-activating with that 65 outstanding REPORTS the
-- exhaustion and does not raise the allocation.
do $$
declare
  b constant timestamptz := '2045-04-15T12:00:00Z';
  c constant timestamptz := '2045-05-15T12:00:00Z';
  res jsonb; cap integer;
begin
  perform _r1_s08.set_paused(true);
  res := screening_v2.r1_set_admission_hold(85, 65, b);
  perform _r1_s08.assert('0147 rollback: ok, changed, back to 65',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and (res->>'hold_minutes')::int = 65, false)
      and _r1_s08.hold() = 65 and screening_v2.r1_usage_max_seconds() = 2190, res::text);
  perform _r1_s08.assert('0147 rollback: the uncounted charge in 2045-04 is back to its 65 price exactly',
    _r1_s08.used('2045-04-01') = (select n from _r1_s08.base where label = 'used_b')
      and (screening_v2.r1_capacity_snapshot(b, 0)->>'minutes_used')::numeric = (select n from _r1_s08.base where label = 'snapshot_used_b'),
    _r1_s08.used('2045-04-01')::text);
  perform _r1_s08.assert('0147 rollback: no hold is left at 85',
    not exists (select 1 from screening_v2.interview_rounds where held_minutes = 85));
  res := screening_v2.r1_set_admission_hold(85, 65, b);
  perform _r1_s08.assert('0147 rollback: asking again is a no-op',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean = false, false), res::text);

  perform _r1_s08.set_paused(false);
  perform _r1_s08.assert('0147 rollback: the public slot picker admits again at hold 65',
    coalesce((screening_v2.r1_meet_public_capacity(c, c + interval '1 day', c)->>'admits')::boolean, false));
  res := _r1_s08.send(22, c);
  perform _r1_s08.assert('0147 rollback: the same allocation admits a 65 Send',
    coalesce(res->>'status' = 'ok', false)
      and (select held_minutes = 65 from screening_v2.interview_rounds where id = (res->>'id')::uuid), res::text);

  perform _r1_s08.set_paused(true);
  cap := (select monthly_cap_minutes from screening_v2.r1_settings where singleton);
  res := screening_v2.r1_set_admission_hold(65, 85, c);
  perform _r1_s08.assert('0147 activate: exhaustion after re-pricing is reported, the allocation is not raised',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and (res->>'capacity_exhausted')::boolean
      and (res->>'admits')::boolean = false, false)
      and (select monthly_cap_minutes from screening_v2.r1_settings where singleton) = cap
      and _r1_s08.reserved('2045-05-01') = 85, res::text);
end;
$$;

rollback;
