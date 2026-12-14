-- =====================================================================
-- 0197 one-time hang-up close: STAGE. Runs after each of the first four
-- applications of 0197 (see phone_hangup_close_setup.sql for the order).
-- Each run first checks what the application just before it did, then sets
-- the limit for the next one:
--
--   n=0  after 0197 at limit null: nothing changed;     next limit 0
--   n=1  after 0197 at limit 0:    nothing changed;     next limit 4
--   n=2  after 0197 at limit 4:    only the run-4 row closed, every run-3
--        row is untouched (a literal 3 would close them);
--        the limit is restored to its saved 0195 definition (`select 3`)
--   n=3  after 0197 at limit 3:    the real close happened; snapshot every
--        row so the assert file can prove the NEXT application changed
--        nothing (idempotency)
-- =====================================================================

do $stage$
declare
  st integer;
  d integer;
  s text;
  ev integer;
begin
  select n into st from _hangclose.stage;
  s := 'stage' || st;

  if st in (0, 1) then
    d := _hangclose.unchanged_except('{}'::uuid[]);
    perform _hangclose.ok(s, 'every_row_unchanged', d = 0, d || ' rows changed');
    select count(*) into ev from screening_v2.phone_call_events
     where event_type = 'engagement.hangup_limit_closed';
    perform _hangclose.ok(s, 'no_ledger_row', ev = 0, ev::text);
  elsif st = 2 then
    d := _hangclose.unchanged_except(array[_hangclose.eng('c10_run4')]);
    perform _hangclose.ok(s, 'only_run4_changed', d = 0, d || ' other rows changed');
    perform _hangclose.ok(s, 'run4_closed_at_limit4',
      _hangclose.state(_hangclose.eng('c10_run4')) = 'abandoned_no_answer/pre_consent_hangup_limit',
      _hangclose.state(_hangclose.eng('c10_run4')));
    perform _hangclose.ok(s, 'run3_still_open_at_limit4',
      _hangclose.state(_hangclose.eng('c01_eligible_run3')) like 'eligible/%');
    select count(*) into ev from screening_v2.phone_call_events
     where event_type = 'engagement.hangup_limit_closed';
    perform _hangclose.ok(s, 'one_ledger_row', ev = 1, ev::text);
    perform _hangclose.ok(s, 'run4_ledger_metadata',
      (select metadata = jsonb_build_object('prior_state', 'eligible', 'run', 4, 'limit', 4,
                                            'reason', 'pre_consent_hangup_limit')
         from screening_v2.phone_call_events
        where provider_event_id = 'hangupclose:' || _hangclose.eng('c10_run4')::text));
  elsif st = 3 then
    delete from _hangclose.snap;
    insert into _hangclose.snap (id, rec)
    select e.id, to_jsonb(e) from screening_v2.phone_engagements e;
    insert into _hangclose.saved (k, v)
    values ('events_after_close', (select count(*) from screening_v2.phone_call_events)::text);
    perform _hangclose.ok(s, 'snapshot_taken', true);
  else
    raise exception 'hangclose FAIL stage: unexpected stage %', st;
  end if;

  if st = 0 then
    execute 'create or replace function screening_v2.phone_max_pre_consent_hangups() '
         || 'returns integer language sql immutable set search_path to ''pg_catalog'' '
         || 'as ''select 0''';
  elsif st = 1 then
    execute 'create or replace function screening_v2.phone_max_pre_consent_hangups() '
         || 'returns integer language sql immutable set search_path to ''pg_catalog'' '
         || 'as ''select 4''';
  elsif st = 2 then
    execute (select sv.v from _hangclose.saved sv where sv.k = 'limit_def');
    perform _hangclose.ok(s, 'limit_restored_byte_for_byte',
      pg_get_functiondef('screening_v2.phone_max_pre_consent_hangups()'::regprocedure)
        = (select sv.v from _hangclose.saved sv where sv.k = 'limit_def'));
    perform _hangclose.ok(s, 'limit_drift_probe',
      position('select 3' in pg_get_functiondef(
        'screening_v2.phone_max_pre_consent_hangups()'::regprocedure)) > 0);
    perform _hangclose.ok(s, 'limit_is_3', screening_v2.phone_max_pre_consent_hangups() = 3);
  end if;

  update _hangclose.stage set n = st + 1;
end
$stage$;
