-- =====================================================================
-- 0197 one-time hang-up close: ASSERT. The last file of the order in
-- phone_hangup_close_setup.sql, after the fifth application of 0197.
--
-- A failed check raises 'hangclose FAIL <scenario>/<check>: <detail>'. On
-- success the last statement raises a NOTICE starting 'REPORT >>' with the
-- number of checks that passed (setup and stage checks included).
-- =====================================================================

-- a1: the stages ran in order, and the last application changed nothing.
do $$
declare s constant text := 'a1_order_and_idempotency'; d integer;
begin
  perform _hangclose.ok(s, 'four_stages_ran', (select n from _hangclose.stage) = 4);
  perform _hangclose.ok(s, 'limit_is_the_0195_definition',
    pg_get_functiondef('screening_v2.phone_max_pre_consent_hangups()'::regprocedure)
      = (select v from _hangclose.saved where k = 'limit_def'));
  d := _hangclose.unchanged_except('{}'::uuid[]);
  perform _hangclose.ok(s, 'second_application_changed_no_row', d = 0, d || ' rows changed');
  perform _hangclose.ok(s, 'second_application_wrote_no_event',
    (select count(*) from screening_v2.phone_call_events)::text
      = (select v from _hangclose.saved where k = 'events_after_close'));
end;
$$;

-- a2: the rows that close are closed exactly as the 0195 cap closes them.
do $$
declare
  s constant text := 'a2_closed_like_the_cap';
  k record; e jsonb; o jsonb;
  drop_keys constant text[] := '{state,state_reason,terminal_at,version,updated_at}';
begin
  for k in select * from _hangclose.cases where expect = 'close' order by name loop
    select to_jsonb(x) into e from screening_v2.phone_engagements x where x.id = k.eng;
    select rec into o from _hangclose.snap0 where id = k.eng;
    perform _hangclose.ok(s, k.name || '_state',
      e->>'state' = 'abandoned_no_answer' and e->>'state_reason' = 'pre_consent_hangup_limit',
      e->>'state' || '/' || coalesce(e->>'state_reason', '-'));
    perform _hangclose.ok(s, k.name || '_terminal_at_set',
      e->>'terminal_at' is not null and e->>'terminal_at' = e->>'updated_at');
    perform _hangclose.ok(s, k.name || '_version_plus_one',
      (e->>'version')::integer = (o->>'version')::integer + 1,
      (o->>'version') || ' -> ' || (e->>'version'));
    perform _hangclose.ok(s, k.name || '_nothing_else_changed',
      (e - drop_keys) = (o - drop_keys),
      (e - drop_keys)::text || ' vs ' || (o - drop_keys)::text);
  end loop;
  -- The final pass closed its rows in one transaction.
  perform _hangclose.ok(s, 'final_pass_one_instant',
    (select count(distinct x.terminal_at) from screening_v2.phone_engagements x
       join _hangclose.cases c on c.eng = x.id
      where c.expect = 'close' and c.name <> 'c10_run4') = 1);
end;
$$;

-- a3: every other case row is byte-identical to the original snapshot.
do $$
declare s constant text := 'a3_open_rows_untouched'; k record;
begin
  for k in select * from _hangclose.cases where expect = 'open' order by name loop
    perform _hangclose.ok(s, k.name,
      (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = k.eng)
        = (select rec from _hangclose.snap0 where id = k.eng),
      _hangclose.state(k.eng));
  end loop;
  perform _hangclose.ok(s, 'every_non_case_row_untouched',
    not exists (
      select 1 from _hangclose.snap0 s0
        left join screening_v2.phone_engagements x on x.id = s0.id
       where s0.id not in (select eng from _hangclose.cases)
         and (x.id is null or to_jsonb(x) is distinct from s0.rec)));
  perform _hangclose.ok(s, 'live_appointment_still_live',
    exists (select 1 from screening_v2.phone_appointments
             where engagement_id = _hangclose.eng('c12_live_appointment_run3')
               and status = 'scheduled'));
end;
$$;

-- a4: the audit trail: one ledger row per closed engagement, and nothing else written.
do $$
declare s constant text := 'a4_ledger_and_side_tables'; k record; ev record; cnt integer;
begin
  select count(*) into cnt from screening_v2.phone_call_events
   where event_type = 'engagement.hangup_limit_closed';
  perform _hangclose.ok(s, 'five_ledger_rows', cnt = 5, cnt::text);
  for k in select * from _hangclose.cases order by name loop
    select count(*) into cnt from screening_v2.phone_call_events
     where provider_event_id = 'hangupclose:' || k.eng::text;
    perform _hangclose.ok(s, k.name || '_ledger_count',
      cnt = case when k.expect = 'close' then 1 else 0 end, cnt::text);
  end loop;
  for ev in
    select c.name, x.*
      from screening_v2.phone_call_events x
      join _hangclose.cases c on x.provider_event_id = 'hangupclose:' || c.eng::text
  loop
    perform _hangclose.ok(s, ev.name || '_ledger_shape',
      ev.source = 'internal' and ev.engagement_id = (select eng from _hangclose.cases where name = ev.name)
        and ev.attempt_id is null and ev.epoch is null and ev.applied and ev.ignored_reason is null
        and ev.event_type = 'engagement.hangup_limit_closed');
  end loop;
  perform _hangclose.ok(s, 'c01_metadata',
    (select metadata from screening_v2.phone_call_events
      where provider_event_id = 'hangupclose:' || _hangclose.eng('c01_eligible_run3')::text)
      = '{"prior_state":"eligible","run":3,"limit":3,"reason":"pre_consent_hangup_limit"}'::jsonb);
  perform _hangclose.ok(s, 'c03_metadata',
    (select metadata from screening_v2.phone_call_events
      where provider_event_id = 'hangupclose:' || _hangclose.eng('c03_awaiting_retry_run3')::text)
      = '{"prior_state":"awaiting_retry","run":3,"limit":3,"reason":"pre_consent_hangup_limit"}'::jsonb);
  perform _hangclose.ok(s, 'c07_metadata_run3',
    (select (metadata->>'run')::integer from screening_v2.phone_call_events
      where provider_event_id = 'hangupclose:' || _hangclose.eng('c07_skips_between')::text) = 3);

  perform _hangclose.ok(s, 'events_grew_by_the_closed_count',
    (select count(*) from screening_v2.phone_call_events)
      = (select c.n from _hangclose.counts c where c.tbl = 'phone_call_events') + 5);
  perform _hangclose.ok(s, 'attempts_equal',
    (select count(*) from screening_v2.phone_call_attempts) = (select c.n from _hangclose.counts c where c.tbl = 'phone_call_attempts'));
  perform _hangclose.ok(s, 'jobs_equal',
    (select count(*) from screening_v2.job_queue) = (select c.n from _hangclose.counts c where c.tbl = 'job_queue'));
  perform _hangclose.ok(s, 'appointments_equal',
    (select count(*) from screening_v2.phone_appointments) = (select c.n from _hangclose.counts c where c.tbl = 'phone_appointments'));
  perform _hangclose.ok(s, 'suppressions_equal',
    (select count(*) from screening_v2.phone_suppressions) = (select c.n from _hangclose.counts c where c.tbl = 'phone_suppressions'));
  perform _hangclose.ok(s, 'audit_equal',
    (select count(*) from screening_v2.audit_events) = (select c.n from _hangclose.counts c where c.tbl = 'audit_events'));
  perform _hangclose.ok(s, 'ashby_operations_equal',
    (select count(*) from screening_v2.ashby_operations) = (select c.n from _hangclose.counts c where c.tbl = 'ashby_operations'));
  perform _hangclose.ok(s, 'ashby_progress_equal',
    (select count(*) from screening_v2.ashby_application_progress) = (select c.n from _hangclose.counts c where c.tbl = 'ashby_application_progress'));
  perform _hangclose.ok(s, 'sessions_equal',
    (select count(*) from screening_v2.call_sessions) = (select c.n from _hangclose.counts c where c.tbl = 'call_sessions'));
end;
$$;

-- a5: the candidate list read model is told: a mark for every closed
-- candidate, none for a candidate whose rows did not change.
do $$
declare s constant text := 'a5_list_marked_dirty'; k record;
begin
  for k in select * from _hangclose.cases order by name loop
    if k.expect = 'close' then
      perform _hangclose.ok(s, k.name || '_marked',
        exists (select 1 from screening_v2.candidate_list_dirty
                 where candidate_id = _hangclose.cand(k.eng) and claim_token is null));
    elsif k.name in ('c02_run2', 'c13_no_attempts', 'c08_bound_run3', 'c12_live_appointment_run3',
                     'c05_deferral_ends_run', 'c06_reclaimed_answered_ends_run') then
      perform _hangclose.ok(s, k.name || '_not_marked',
        not exists (select 1 from screening_v2.candidate_list_dirty
                     where candidate_id = _hangclose.cand(k.eng)));
    end if;
  end loop;
end;
$$;

-- a6: a closed row cannot be admitted or moved, and HR rescreen works on it.
do $$
declare s constant text := 'a6_after_the_close'; r jsonb; n integer; e uuid;
begin
  e := _hangclose.eng('c01_eligible_run3');
  select count(*) into n from screening_v2.phone_call_attempts where engagement_id = e;
  r := screening_v2.admit_phone_attempt(e, 'initial', 'hangclose', 180, _hangclose.at(50));
  perform _hangclose.ok(s, 'admission_refused_terminal', r->>'status' = 'engagement_terminal', r::text);
  perform _hangclose.ok(s, 'no_attempt_written',
    (select count(*) from screening_v2.phone_call_attempts where engagement_id = e) = n);

  r := screening_v2.apply_phone_event('internal', 'day.rolled', null,
         _hangclose.eng('c03_awaiting_retry_run3'), null, null, null, _hangclose.at(50));
  perform _hangclose.ok(s, 'day_roll_ignored_terminal',
    r->>'status' = 'ignored' and r->>'ignored_reason' = 'terminal', r::text);
  perform _hangclose.ok(s, 'c03_still_closed',
    _hangclose.state(_hangclose.eng('c03_awaiting_retry_run3')) = 'abandoned_no_answer/pre_consent_hangup_limit');

  r := screening_v2.request_phone_rescreen(_hangclose.cand(e), 'candidate_requested', 'hangclose-a6',
                                           'automation', null, _hangclose.at(50, 5));
  perform _hangclose.ok(s, 'rescreen_ok', r->>'status' = 'ok', r::text);
  perform _hangclose.ok(s, 'rescreen_new_cycle',
    (select cycle_number = 2 and terminal_at is null
       from screening_v2.phone_engagements where id = (r->>'engagement_id')::uuid));

  r := screening_v2.request_phone_rescreen(_hangclose.cand(_hangclose.eng('c11_cycle3_run3')),
         'candidate_requested', 'hangclose-a6-c11', 'automation', null, _hangclose.at(50, 5));
  perform _hangclose.ok(s, 'cycle3_rescreen_limit', r->>'status' = 'cycle_limit_reached', r::text);
end;
$$;

-- a7: the guard the hop works around is real: a direct
-- eligible -> abandoned_no_answer UPDATE is refused.
do $$
declare s constant text := 'a7_direct_edge_refused'; refused boolean := false;
begin
  begin
    update screening_v2.phone_engagements
       set state = 'abandoned_no_answer', state_reason = 'pre_consent_hangup_limit', terminal_at = now()
     where id = _hangclose.eng('c13_no_attempts');
  exception when sqlstate 'P0001' then
    refused := sqlerrm like 'invalid phone engagement transition eligible -> abandoned_no_answer%';
  end;
  perform _hangclose.ok(s, 'p0001_invalid_transition', refused);
  perform _hangclose.ok(s, 'c13_still_eligible',
    _hangclose.state(_hangclose.eng('c13_no_attempts')) like 'eligible/%');
end;
$$;

-- fixtures.sql lowers client_min_messages to warning; the report is a notice.
set client_min_messages = notice;

do $$
declare n integer; k integer;
begin
  select count(*), count(distinct scenario) into n, k from _hangclose.result;
  raise notice 'REPORT >> hangclose: % checks passed in % scenarios', n, k;
end;
$$;
