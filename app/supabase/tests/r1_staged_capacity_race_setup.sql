-- Executed by scripts/test-r1-concurrency.sh AFTER its 0131 scenarios, on the same isolated database
-- (r1_concurrency_setup.sql's role c1310000-...0002, owner ...0001 and consent template 9002).
--
-- Fixtures for the 0147 (M037 S08) races: r1_set_admission_hold against the cancel of a Send hold
-- and of an uncounted charge, and two hold changes at once. Everything books into its own month,
-- 2047-01, so that month's counters are exact:
--   H  a Send hold (held_minutes 65, minutes_reserved 65)
--   H2 a second Send hold that stays outstanding through every race
--   G  admitted, then ended without counting: an uncounted charge (minutes_used 65)
-- and admission is left PAUSED, as the activation requires.
create schema if not exists _r1s08;
create table if not exists _r1s08.fixtures (label text primary key, round_id uuid not null);
truncate _r1s08.fixtures;

do $$
declare
  at constant timestamptz := '2047-01-15T12:00:00Z';
  res jsonb; v_round uuid; k integer; v_label text;
begin
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = default,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000,
         dashboard_minutes = 0, dashboard_read_at = null, dashboard_estimate_baseline = null
   where singleton;
  if (select admission_hold_minutes from screening_v2.r1_settings where singleton) <> 65 then
    perform _r1c.fail('0147 race setup starts at hold 65',
      (select admission_hold_minutes::text from screening_v2.r1_settings where singleton));
  end if;
  for k in 1..3 loop
    v_label := (array['h', 'h2', 'g'])[k];
    insert into screening_v2.candidates (id, role_id, name)
    values (_r1c.u(147000 + k), 'c1310000-0000-4000-8000-000000000002', 'r1 0147 race ' || v_label);
    res := screening_v2.r1_send_round(_r1c.u(147000 + k), 'c1310000-0000-4000-8000-000000000002',
      'c1310000-0000-4000-8000-000000000001', _r1c.digest('0147-' || v_label), null,
      at + interval '5 days', at);
    if res->>'status' is distinct from 'ok' then
      perform _r1c.fail('0147 race Send ' || v_label, res::text);
    end if;
    v_round := (res->>'id')::uuid;
    insert into screening_v2.interview_round_consents (round_id, template_id, granted_at)
    values (v_round, 'c1310000-0000-4000-8000-000000000003', at - interval '1 minute');
    insert into _r1s08.fixtures values (v_label, v_round);
  end loop;
  res := screening_v2.r1_admit_attempt((select round_id from _r1s08.fixtures where label = 'g'),
                                       _r1c.digest('0147-g-nonce'), at);
  if res->>'status' is distinct from 'ok' then
    perform _r1c.fail('0147 race admission of g', res::text);
  end if;
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where id = (res->>'session_id')::uuid;
  update screening_v2.r1_settings set paused = true where singleton;
end;
$$;

-- The month's figures and the fixtures' states, checked after each race. p_hold is the hold that
-- must be in force; reserved and used are 2047-01's exact counters.
create or replace function _r1s08.verify(p_label text, p_hold integer, p_reserved numeric, p_used numeric)
returns void language plpgsql as $$
declare
  v_hold integer; v_reserved numeric; v_used numeric; v_h2 integer;
begin
  select admission_hold_minutes into v_hold from screening_v2.r1_settings where singleton;
  select coalesce(max(minutes_reserved), 0), coalesce(max(minutes_used), 0) into v_reserved, v_used
    from screening_v2.r1_budget_month where month_start = '2047-01-01';
  select held_minutes into v_h2 from screening_v2.interview_rounds
   where id = (select round_id from _r1s08.fixtures where label = 'h2');
  if v_hold is distinct from p_hold or v_reserved is distinct from p_reserved
     or v_used is distinct from p_used or v_h2 is distinct from p_hold then
    perform _r1c.fail(p_label, format('hold %s (want %s), reserved %s (want %s), used %s (want %s), h2 held %s',
      v_hold, p_hold, v_reserved, p_reserved, v_used, p_used, v_h2));
  end if;
  if exists (select 1 from screening_v2.interview_rounds where held_minutes > 0 and held_minutes <> p_hold) then
    perform _r1c.fail(p_label, 'a hold is left at the other price');
  end if;
  raise notice 'R1 concurrency PASS: % (hold %, 2047-01 reserved %, used %)', p_label, v_hold, v_reserved, v_used;
end;
$$;

do $$ begin perform _r1s08.verify('0147 race fixtures', 65, 130, 65); end; $$;
