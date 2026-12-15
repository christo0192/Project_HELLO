-- =====================================================================
-- 0200 one-time dial-limit close: ASSERT. Runs after the fifth application
-- of 0200 (the second at limit 3), which must have changed nothing.
--
-- A failed check raises 'dialclose FAIL <scenario>/<check>: <detail>'. On
-- success the last statement raises a NOTICE starting 'REPORT >>'.
-- =====================================================================

-- fixtures.sql lowers client_min_messages to warning; the report is a notice.
set client_min_messages = notice;

do $$
declare s constant text := 'a1_order_and_idempotency'; d integer;
begin
  perform _dialclose.ok(s, 'four_stages_ran', (select n from _dialclose.stage) = 4);
  perform _dialclose.ok(s, 'limit_is_the_0199_definition',
    pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure)
      = (select v from _dialclose.saved where k = 'limit_def'));
  d := _dialclose.unchanged_except('{}'::uuid[]);
  perform _dialclose.ok(s, 'second_application_changed_no_row', d = 0, d || ' rows changed');
  perform _dialclose.ok(s, 'second_application_wrote_no_event',
    (select count(*) from screening_v2.phone_call_events)::text
      = (select v from _dialclose.saved where k = 'events_after_close'));
end;
$$;

do $$
declare
  s constant text := 'a2_closed_like_admission';
  k record; e jsonb; o jsonb;
  drop_keys constant text[] := '{state,state_reason,terminal_at,version,updated_at}';
begin
  for k in select * from _dialclose.cases where expect = 'close' order by name loop
    select to_jsonb(x) into e from screening_v2.phone_engagements x where x.id = k.eng;
    select rec into o from _dialclose.snap0 where id = k.eng;
    perform _dialclose.ok(s, k.name || '_state',
      e->>'state' = 'abandoned_no_answer' and e->>'state_reason' = 'dial_limit_reached',
      e->>'state' || '/' || coalesce(e->>'state_reason', '-'));
    perform _dialclose.ok(s, k.name || '_terminal_at_set',
      e->>'terminal_at' is not null and e->>'terminal_at' = e->>'updated_at');
    perform _dialclose.ok(s, k.name || '_version_plus_one',
      (e->>'version')::integer = (o->>'version')::integer + 1,
      (o->>'version') || ' -> ' || (e->>'version'));
    perform _dialclose.ok(s, k.name || '_nothing_else_changed',
      (e - drop_keys) = (o - drop_keys),
      (e - drop_keys)::text || ' vs ' || (o - drop_keys)::text);
  end loop;
  perform _dialclose.ok(s, 'final_pass_one_instant',
    (select count(distinct x.terminal_at) from screening_v2.phone_engagements x
       join _dialclose.cases c on c.eng = x.id
      where c.expect = 'close' and not c.at4) = 1);
end;
$$;

do $$
declare s constant text := 'a3_open_rows_untouched'; k record;
begin
  for k in select * from _dialclose.cases where expect = 'open' order by name loop
    perform _dialclose.ok(s, k.name,
      (select to_jsonb(x) from screening_v2.phone_engagements x where x.id = k.eng)
        = (select rec from _dialclose.snap0 where id = k.eng),
      _dialclose.state(k.eng));
  end loop;
  perform _dialclose.ok(s, 'every_non_case_row_untouched',
    not exists (
      select 1 from _dialclose.snap0 s0
        left join screening_v2.phone_engagements x on x.id = s0.id
       where s0.id not in (select eng from _dialclose.cases)
         and (x.id is null or to_jsonb(x) is distinct from s0.rec)));
  perform _dialclose.ok(s, 'appointments_untouched',
    (select count(*) from screening_v2.phone_appointments
      where engagement_id = _dialclose.eng('k06_live_appointment_3') and status = 'scheduled') = 1
    and (select count(*) from screening_v2.phone_appointments
      where engagement_id = _dialclose.eng('k08_scheduled_3') and status = 'scheduled') = 1
    and (select count(*) from screening_v2.phone_appointments
      where engagement_id = _dialclose.eng('k07_callback_owed') and status = 'missed') = 1);
end;
$$;

do $$
declare s constant text := 'a4_ledger_and_side_tables'; k record; ev record; cnt integer;
begin
  select count(*) into cnt from screening_v2.phone_call_events
   where event_type = 'engagement.dial_limit_closed';
  perform _dialclose.ok(s, 'six_ledger_rows', cnt = 6, cnt::text);
  for k in select * from _dialclose.cases order by name loop
    select count(*) into cnt from screening_v2.phone_call_events
     where provider_event_id = 'dialcap:' || k.eng::text;
    perform _dialclose.ok(s, k.name || '_ledger_count',
      cnt = case when k.expect = 'close' then 1 else 0 end, cnt::text);
  end loop;
  for ev in
    select c.name, x.*
      from screening_v2.phone_call_events x
      join _dialclose.cases c on x.provider_event_id = 'dialcap:' || c.eng::text
  loop
    perform _dialclose.ok(s, ev.name || '_ledger_shape',
      ev.source = 'internal' and ev.engagement_id = (select eng from _dialclose.cases where name = ev.name)
        and ev.attempt_id is null and ev.epoch is null and ev.applied and ev.ignored_reason is null
        and ev.event_type = 'engagement.dial_limit_closed');
  end loop;
  perform _dialclose.ok(s, 'k01_metadata',
    (select metadata from screening_v2.phone_call_events
      where provider_event_id = 'dialcap:' || _dialclose.eng('k01_eligible_3')::text)
      = '{"prior_state":"eligible","dials":3,"limit":3,"reason":"dial_limit_reached","cycle":1}'::jsonb);
  perform _dialclose.ok(s, 'k03_metadata',
    (select metadata from screening_v2.phone_call_events
      where provider_event_id = 'dialcap:' || _dialclose.eng('k03_awaiting_retry_3')::text)
      = '{"prior_state":"awaiting_retry","dials":3,"limit":3,"reason":"dial_limit_reached","cycle":1}'::jsonb);
  perform _dialclose.ok(s, 'k11_metadata_cycle3',
    (select (metadata->>'cycle')::integer from screening_v2.phone_call_events
      where provider_event_id = 'dialcap:' || _dialclose.eng('k11_cycle3_3')::text) = 3);

  perform _dialclose.ok(s, 'events_grew_by_the_closed_count',
    (select count(*) from screening_v2.phone_call_events)
      = (select c.n from _dialclose.counts c where c.tbl = 'phone_call_events') + 6);
  for k in select tbl, n from _dialclose.counts where tbl <> 'phone_call_events' loop
    execute format('select count(*) from screening_v2.%I', k.tbl) into cnt;
    perform _dialclose.ok(s, k.tbl || '_equal', cnt = k.n, cnt || ' vs ' || k.n);
  end loop;
end;
$$;

do $$
declare s constant text := 'a5_list_marked_dirty'; k record;
begin
  for k in select * from _dialclose.cases order by name loop
    if k.expect = 'close' then
      perform _dialclose.ok(s, k.name || '_marked',
        exists (select 1 from screening_v2.candidate_list_dirty
                 where candidate_id = _dialclose.cand(k.eng) and claim_token is null));
    elsif k.name in ('k02_eligible_2', 'k14_no_attempts', 'k05_bound_3', 'k06_live_appointment_3',
                     'k07_callback_owed', 'k13_uncounted_shapes', 'k08_scheduled_3') then
      perform _dialclose.ok(s, k.name || '_not_marked',
        not exists (select 1 from screening_v2.candidate_list_dirty
                     where candidate_id = _dialclose.cand(k.eng)));
    end if;
  end loop;
end;
$$;

do $$
declare s constant text := 'a6_after_the_close'; r jsonb; n integer; e uuid;
begin
  e := _dialclose.eng('k01_eligible_3');
  select count(*) into n from screening_v2.phone_call_attempts where engagement_id = e;
  r := screening_v2.admit_phone_attempt(e, 'initial', 'dialclose', 180, _dialclose.at(50));
  perform _dialclose.ok(s, 'admission_refused_terminal', r->>'status' = 'engagement_terminal', r::text);
  perform _dialclose.ok(s, 'no_attempt_written',
    (select count(*) from screening_v2.phone_call_attempts where engagement_id = e) = n);
  -- A closed cycle-3 row is final: a rescreen is refused at the cycle limit.
  r := screening_v2.request_phone_rescreen(_dialclose.cand(_dialclose.eng('k11_cycle3_3')),
         'candidate_requested', 'dialclose-k11-c', 'automation', null, _dialclose.at(50));
  perform _dialclose.ok(s, 'cycle3_rescreen_refused', r->>'status' is distinct from 'ok', r::text);
  -- A closed cycle-1 row can be rescreened into a new cycle that starts at 0.
  r := screening_v2.request_phone_rescreen(_dialclose.cand(e),
         'candidate_requested', 'dialclose-k01-b', 'automation', null, _dialclose.at(50));
  perform _dialclose.ok(s, 'cycle1_rescreen_ok', r->>'status' = 'ok', r::text);
  perform _dialclose.ok(s, 'new_cycle_starts_at_zero',
    screening_v2.phone_engagement_reached_dials((r->>'engagement_id')::uuid) = 0);
end;
$$;

do $$
declare n integer; k integer;
begin
  select count(*), count(distinct scenario) into n, k from _dialclose.result;
  raise notice 'REPORT >> dialclose: % checks passed in % scenarios', n, k;
end;
$$;
