-- =====================================================================
-- 0200 one-time dial-limit close: STAGE. Runs after each of the first four
-- applications of 0200 (see phone_dial_limit_close_setup.sql for the
-- order). Each run first checks what the application just before it did,
-- then sets the limit for the next one:
--
--   n=0  after 0200 at limit null: nothing changed;   next limit 0
--   n=1  after 0200 at limit 0:    nothing changed;   next limit 4
--   n=2  after 0200 at limit 4:    only the rows at 4 and 5 dials closed,
--        every row at 3 untouched (a literal 3 would close them); the
--        limit is restored to its saved 0199 definition (`select 3`)
--   n=3  after 0200 at limit 3:    the real close happened; snapshot every
--        row so the assert file can prove the NEXT application changed
--        nothing
-- =====================================================================

do $stage$
declare
  st integer;
  d integer;
  s text;
  ev integer;
begin
  select n into st from _dialclose.stage;
  s := 'stage' || st;

  if st in (0, 1) then
    d := _dialclose.unchanged_except('{}'::uuid[]);
    perform _dialclose.ok(s, 'every_row_unchanged', d = 0, d || ' rows changed');
    select count(*) into ev from screening_v2.phone_call_events
     where event_type = 'engagement.dial_limit_closed';
    perform _dialclose.ok(s, 'no_ledger_row', ev = 0, ev::text);
  elsif st = 2 then
    d := _dialclose.unchanged_except(array(select eng from _dialclose.cases where at4));
    perform _dialclose.ok(s, 'only_rows_at_4_changed', d = 0, d || ' other rows changed');
    perform _dialclose.ok(s, 'rows_at_4_closed',
      (select bool_and(_dialclose.state(eng) = 'abandoned_no_answer/dial_limit_reached')
         from _dialclose.cases where at4));
    perform _dialclose.ok(s, 'row_at_3_open_at_limit4',
      _dialclose.state(_dialclose.eng('k01_eligible_3')) like 'eligible/%');
    select count(*) into ev from screening_v2.phone_call_events
     where event_type = 'engagement.dial_limit_closed';
    perform _dialclose.ok(s, 'two_ledger_rows', ev = 2, ev::text);
    perform _dialclose.ok(s, 'k15_ledger_metadata',
      (select metadata = jsonb_build_object('prior_state', 'eligible', 'dials', 4, 'limit', 4,
                                            'reason', 'dial_limit_reached', 'cycle', 1)
         from screening_v2.phone_call_events
        where provider_event_id = 'dialcap:' || _dialclose.eng('k15_eligible_4')::text));
  elsif st = 3 then
    delete from _dialclose.snap;
    insert into _dialclose.snap (id, rec)
    select e.id, to_jsonb(e) from screening_v2.phone_engagements e;
    insert into _dialclose.saved (k, v)
    values ('events_after_close', (select count(*) from screening_v2.phone_call_events)::text);
    perform _dialclose.ok(s, 'snapshot_taken', true);
  else
    raise exception 'dialclose FAIL stage: unexpected stage %', st;
  end if;

  if st = 0 then
    execute 'create or replace function screening_v2.phone_max_dials_per_cycle() '
         || 'returns integer language sql immutable set search_path to ''pg_catalog'' '
         || 'as ''select 0''';
  elsif st = 1 then
    execute 'create or replace function screening_v2.phone_max_dials_per_cycle() '
         || 'returns integer language sql immutable set search_path to ''pg_catalog'' '
         || 'as ''select 4''';
  elsif st = 2 then
    execute (select sv.v from _dialclose.saved sv where sv.k = 'limit_def');
    perform _dialclose.ok(s, 'limit_restored_byte_for_byte',
      pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure)
        = (select sv.v from _dialclose.saved sv where sv.k = 'limit_def'));
    perform _dialclose.ok(s, 'limit_drift_probe',
      position('select 3' in pg_get_functiondef(
        'screening_v2.phone_max_dials_per_cycle()'::regprocedure)) > 0);
    perform _dialclose.ok(s, 'limit_is_3', screening_v2.phone_max_dials_per_cycle() = 3);
  end if;

  update _dialclose.stage set n = st + 1;
end
$stage$;
