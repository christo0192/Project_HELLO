-- =====================================================================
-- 0258 assertions: the inbound call server's row, claim, sweep and pilot list on real rows.
--
-- Run against the complete migration chain, in ONE transaction that is rolled back (safe to run twice).
-- A failed check raises 'm065_server FAIL <check>: ...'. The two-session races are in
-- scripts/test-phone-inbound-server.sh; here everything is one session.
--
--   S01 the claim           S07 left awake           S13 the worker's messages
--   S02 a void claim        S08 a long call          S14 a release after `registered`
--   S03 release too early   S09 callers do not hide  S15 a server that stays awake
--   S04 stale `suspending`      a machine awake      S16 a machine Fly no longer has
--   S05 a lost snapshot     S10 a crash loop         S17 the pilot list
--   S06 the wrong phase     S11 45 minutes           S18 the early claim, and the real answer
--                           S12 the daily check      S19 health     S20 catalog
--   S21 a start that Fly refuses
-- =====================================================================
\set ON_ERROR_STOP on
set client_min_messages = notice;
begin;

create schema _m065s;
create table _m065s.done (name text);
create function _m065s.ok(p_name text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'm065_server FAIL %: %', p_name, coalesce(p_detail, 'condition not true');
  end if;
  insert into _m065s.done values (p_name);
end;
$$;
-- 1 March 2027 (a Monday), 11:00 IST, plus seconds.
create function _m065s.at(p_s numeric default 0) returns timestamptz language sql immutable as $$
  select '2027-03-01T05:30:00Z'::timestamptz + make_interval(secs => p_s::double precision); $$;
create function _m065s.cu(p text) returns text language sql immutable as $$
  select md5('m065s:' || p)::uuid::text; $$;
create function _m065s.num(p_n integer) returns text language sql immutable as $$
  select '+' || '91' || '9' || lpad(p_n::text, 9, '0'); $$;
create function _m065s.r() returns screening_v2.phone_inbound_server language sql as $$
  select * from screening_v2.phone_inbound_server where machine_id = 'aaaaaa1'; $$;
create function _m065s.take(p text, p_s numeric) returns boolean language sql as $$
  select screening_v2.phone_inbound_server_take(_m065s.cu(p), _m065s.at(p_s)); $$;
create function _m065s.post(p_event text, p_s numeric, p_boot text default 'b0000001', p_code text default null,
                            p_ok boolean default null) returns jsonb language sql as $$
  select screening_v2.phone_inbound_server_post('aaaaaa1', p_boot, p_event, p_code, p_ok, _m065s.at(p_s)); $$;
-- One sweep with Fly's answer read p_lag seconds before; returns 'stop', 'start' or '-'.
create function _m065s.sweep(p_state text, p_s numeric, p_mode text default 'suspend', p_lag numeric default 0.5)
returns text language sql as $$
  select coalesce((select string_agg(e->>'action', ',') from jsonb_array_elements(
    screening_v2.phone_inbound_server_sweep(jsonb_build_array(jsonb_build_object('id', 'aaaaaa1', 'state', p_state)),
      p_mode, _m065s.at(p_s - p_lag), _m065s.at(p_s))) e), '-'); $$;
-- An empty table, then one machine asleep since second 0.
create function _m065s.fresh() returns void language plpgsql as $$
begin
  delete from screening_v2.phone_inbound_server where machine_id is not null;
  perform _m065s.sweep('suspended', 0);
end; $$;
-- One machine whose worker is parked and awake since second p_s.
create function _m065s.parked(p_s numeric default 0) returns void language plpgsql as $$
begin
  delete from screening_v2.phone_inbound_server where machine_id is not null;
  perform _m065s.sweep('started', p_s - 30);
  perform _m065s.post('loading', p_s - 29);
  perform _m065s.post('parked', p_s);
end; $$;

update screening_v2.phone_dial_rules set inbound_bot_on = true where id;

do $$
declare
  v screening_v2.phone_inbound_server;
  j jsonb;
  k integer;
begin
  -- ── S01 the claim ──────────────────────────────────────────────────
  delete from screening_v2.phone_inbound_server where machine_id is not null;
  perform _m065s.ok('S01 no machine, no claim', not _m065s.take('a', 0));
  perform _m065s.fresh();
  perform _m065s.ok('S01 taken from suspended', _m065s.take('a', 5));
  v := _m065s.r();
  perform _m065s.ok('S01 row', v.phase = 'claimed' and v.claim_prev_phase = 'suspended' and v.claim_kind = 'call'
                    and v.last_start_at = _m065s.at(5) and v.awake_since = _m065s.at(5));
  perform _m065s.ok('S01 the same call again', _m065s.take('a', 6));
  perform _m065s.ok('S01 a second caller', not _m065s.take('b', 6));
  perform screening_v2.phone_inbound_server_release(_m065s.cu('b'));
  perform _m065s.ok('S01 only the holder releases', (_m065s.r()).phase = 'claimed');
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  v := _m065s.r();
  perform _m065s.ok('S01 released', v.phase = 'suspended' and v.phase_at = _m065s.at(0) and v.claim_call_uuid is null);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  perform _m065s.ok('S01 free again', _m065s.take('b', 7));
  perform _m065s.ok('S01 bad arguments', not screening_v2.phone_inbound_server_take('x', _m065s.at(0))
                    and not screening_v2.phone_inbound_server_take(null, _m065s.at(0))
                    and not screening_v2.phone_inbound_server_take(_m065s.cu('a'), 'infinity'));
  perform _m065s.parked();
  perform _m065s.ok('S01 taken from parked', _m065s.take('a', 2) and (_m065s.r()).claim_prev_phase = 'parked');

  -- ── S02 the API died between the claim and the start: the claim is void after 20 seconds ─────
  perform _m065s.fresh();
  perform _m065s.take('a', 10);
  perform _m065s.ok('S02 19 s', not _m065s.take('b', 29));
  perform _m065s.ok('S02 20 s, no sweep needed', _m065s.take('b', 30));
  perform _m065s.ok('S02 the phase before is kept', (_m065s.r()).claim_prev_phase = 'suspended');
  perform _m065s.ok('S02 the first call lost it', screening_v2.phone_inbound_server_claim(_m065s.cu('a')) is null
                    and screening_v2.phone_inbound_server_claim(_m065s.cu('b'))->>'phase' = 'claimed');
  perform _m065s.ok('S02 the sweep leaves a young claim', _m065s.sweep('suspended', 45) = '-' and (_m065s.r()).phase = 'claimed');
  perform _m065s.ok('S02 the sweep clears a void one', _m065s.sweep('suspended', 60) = '-' and (_m065s.r()).phase = 'suspended'
                    and (_m065s.r()).claim_call_uuid is null);
  -- The same with a worker that is awake: its next message finds no claim.
  perform _m065s.parked();
  perform _m065s.take('a', 1);
  j := _m065s.post('poll', 21.5);
  perform _m065s.ok('S02 the worker is told', j->'claim' = 'null'::jsonb and j->>'phase' = 'parked', j::text);

  -- ── S03 the release ran before the claim was committed ─────────────
  perform _m065s.fresh();
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  perform _m065s.take('a', 1);
  j := _m065s.post('poll', 3);      -- another process id: nothing known of it yet
  perform _m065s.ok('S03 stale process', j->>'status' = 'stale');
  perform _m065s.ok('S03 free after 20 s', _m065s.take('b', 21));

  -- ── S04 `suspending` whose confirmation never came ─────────────────
  perform _m065s.parked();
  j := _m065s.post('ask_sleep', 10);
  perform _m065s.ok('S04 allowed to sleep', (j->>'sleep')::boolean and j->>'phase' = 'suspending', j::text);
  perform _m065s.ok('S04 29 s', not _m065s.take('a', 39));
  j := _m065s.post('ask_sleep', 30);
  perform _m065s.ok('S04 asking again renews', (j->>'sleep')::boolean and not _m065s.take('a', 59));
  perform _m065s.ok('S04 30 s after the last one', _m065s.take('a', 60) and (_m065s.r()).claim_prev_phase = 'suspended');
  perform _m065s.ok('S04 a late confirmation changes nothing', not screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(61))
                    and (_m065s.r()).phase = 'claimed');
  j := _m065s.post('ask_sleep', 62);
  perform _m065s.ok('S04 never asleep under a claim', not (j->>'sleep')::boolean and j->'claim'->>'kind' = 'call', j::text);
  perform _m065s.parked();
  perform _m065s.post('ask_sleep', 10);
  perform _m065s.ok('S04 confirmed', screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(14)) and _m065s.take('a', 15));
  perform _m065s.parked();
  perform _m065s.post('ask_sleep', 10);
  perform _m065s.ok('S04 the sweep writes it when the API could not', _m065s.sweep('suspended', 50) = '-'
                    and (_m065s.r()).phase = 'suspended');

  -- ── S05 the snapshot was lost: the start is a cold boot ────────────
  perform _m065s.fresh();
  perform _m065s.take('a', 1);
  j := _m065s.post('loading', 3, 'b0000002');
  perform _m065s.ok('S05 the caller is let go at once', j->>'phase' = 'loading'
                    and screening_v2.phone_inbound_server_claim(_m065s.cu('a')) is null, j::text);
  perform _m065s.ok('S05 not while loading', not _m065s.take('b', 20));
  perform _m065s.post('parked', 31, 'b0000002');
  perform _m065s.ok('S05 then it works', _m065s.take('b', 32));

  -- ── S06 the row and Fly disagree ───────────────────────────────────
  foreach j in array array['"parked"','"loading"','"registered"','"finishing"','"suspending"']::jsonb[] loop
    perform _m065s.parked();
    if j #>> '{}' = 'registered' then perform _m065s.take('a', 1); perform _m065s.post('registered', 2);
    elsif j #>> '{}' = 'finishing' then perform _m065s.post('finishing', 2);
    elsif j #>> '{}' = 'suspending' then perform _m065s.post('ask_sleep', 2);
    elsif j #>> '{}' = 'loading' then perform _m065s.post('loading', 2, 'b0000002'); end if;
    perform _m065s.ok('S06 fixture ' || (j #>> '{}'), (_m065s.r()).phase = j #>> '{}');
    perform _m065s.sweep('suspended', 25);
    perform _m065s.ok('S06 not a row touched just now ' || (j #>> '{}'), (_m065s.r()).phase = j #>> '{}');
    perform _m065s.sweep('suspended', 40);
    v := _m065s.r();
    perform _m065s.ok('S06 repaired ' || (j #>> '{}'), v.phase = 'suspended' and v.claim_call_uuid is null, v.phase);
    perform _m065s.ok('S06 claimable ' || (j #>> '{}'), _m065s.take('b', 41));
  end loop;
  perform _m065s.fresh();
  perform _m065s.ok('S06 stopped: started once', _m065s.sweep('stopped', 60) = 'start');
  perform _m065s.ok('S06 not again within the minute', _m065s.sweep('stopped', 100) = '-');
  perform _m065s.ok('S06 then 2 minutes', _m065s.sweep('stopped', 130) = '-' and _m065s.sweep('stopped', 185) = 'start'
                    and _m065s.sweep('stopped', 300) = '-');
  k := 0;
  for i in 6..120 loop
    if _m065s.sweep('stopped', i * 60) = 'start' then k := k + 1; end if;
  end loop;
  perform _m065s.ok('S06 a machine that never comes: slower, never given up', k between 7 and 9
                    and (_m065s.r()).alarm = 'phone_inbound_server_no_start', k::text);
  perform _m065s.parked();
  perform _m065s.post('finishing', 5);
  perform _m065s.ok('S06 between two processes nothing is started', _m065s.sweep('stopped', 10) = '-');

  -- ── S07 left awake ─────────────────────────────────────────────────
  perform _m065s.parked();
  perform _m065s.ok('S07 10 minutes less a second, loading counts', _m065s.sweep('started', 569) = '-');
  perform _m065s.ok('S07 10 minutes', _m065s.sweep('started', 570) = 'stop');
  v := _m065s.r();
  perform _m065s.ok('S07 out of reach before the stop', v.phase = 'stopped' and v.want_start and v.alarm = 'phone_inbound_server_awake'
                    and not _m065s.take('a', 600));
  perform _m065s.ok('S07 wait for the stop', _m065s.sweep('stopping', 620) = '-');
  perform _m065s.ok('S07 started once it is down', _m065s.sweep('stopped', 621) = 'start');
  perform _m065s.post('loading', 625, 'b0000002');
  perform _m065s.post('parked', 655, 'b0000002');
  perform _m065s.ok('S07 usable again', (_m065s.r()).phase = 'parked');
  perform _m065s.ok('S07 a second time within the hour', _m065s.sweep('started', 1300) = 'stop');
  v := _m065s.r();
  perform _m065s.ok('S07 stays down', v.phase = 'stopped' and not v.want_start and v.restarts_hour = 2
                    and _m065s.sweep('stopped', 1400) = '-' and _m065s.sweep('stopped', 9000) = '-');
  perform _m065s.ok('S07 the next morning it gets another chance', _m065s.sweep('stopped', 78400) = 'start');
  perform _m065s.post('loading', 78402, 'b0000003');
  perform _m065s.post('parked', 78431, 'b0000003');
  v := _m065s.r();
  perform _m065s.ok('S07 healed', v.phase = 'parked' and v.last_check_ok and v.alarm is null, to_jsonb(v)::text);
  perform _m065s.parked();
  perform _m065s.post('finishing', 100);
  perform _m065s.ok('S07 finishing below 5 minutes', _m065s.sweep('started', 399) = '-');
  perform _m065s.ok('S07 finishing 5 minutes', _m065s.sweep('started', 400) = 'stop');
  perform _m065s.fresh();
  perform _m065s.ok('S07 Fly awake, row asleep, no message', _m065s.sweep('started', 59) = '-' and _m065s.sweep('started', 61) = 'stop');
  -- The stop did not work: said again. Started and silent: stopped for good.
  perform _m065s.ok('S07 the stop is repeated', _m065s.sweep('started', 100) = '-' and _m065s.sweep('started', 125) = 'stop');
  perform _m065s.ok('S07 then started', _m065s.sweep('stopped', 130) = 'start');
  perform _m065s.ok('S07 silent after the start', _m065s.sweep('started', 700) = '-' and _m065s.sweep('started', 731) = 'stop'
                    and not (_m065s.r()).want_start);

  -- A call of half an hour whose end was not heard (the API was starting again): the time of the call is not idle.
  perform _m065s.parked();
  perform _m065s.take('a', 10);
  perform _m065s.post('registered', 12);
  perform _m065s.post('loading', 1900, 'b0000002');
  perform _m065s.ok('S07 loading after a long call', _m065s.sweep('started', 1910) = '-');
  perform _m065s.post('parked', 1930, 'b0000002');
  perform _m065s.ok('S07 parked after a long call', _m065s.sweep('started', 1960) = '-' and _m065s.take('b', 1961));
  perform _m065s.parked();
  perform _m065s.take('a', 10);
  perform _m065s.post('registered', 12);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  perform _m065s.post('parked', 1930, 'b0000002');
  perform _m065s.ok('S07 the same when only parked is heard', _m065s.sweep('started', 1960) = '-' and _m065s.sweep('started', 2529) = '-');
  perform _m065s.ok('S07 and from then on it counts', _m065s.sweep('started', 2530) = 'stop');

  -- ── S09 callers who come and go do not hide a machine that hangs ───
  perform _m065s.parked();
  for i in 1..9 loop
    perform _m065s.take('n' || i, i * 60);
    perform screening_v2.phone_inbound_server_release(_m065s.cu('n' || i));
  end loop;
  perform _m065s.ok('S09 still ten minutes', (_m065s.r()).phase_at = _m065s.at(0) and _m065s.sweep('started', 600) = 'stop');

  -- ── S10 a process that starts over and over ────────────────────────
  perform _m065s.parked();
  for i in 1..20 loop
    perform _m065s.post('loading', 100 + i * 29, 'b00000' || (10 + i));
  end loop;
  perform _m065s.ok('S10 the first time counts', (_m065s.r()).phase_at = _m065s.at(129) and _m065s.sweep('started', 730) = 'stop');

  perform _m065s.ok('S10 told', (_m065s.r()).alarm = 'phone_inbound_server_awake' and not _m065s.take('a', 731));
  -- It crashes while it loads: nobody gets it at any moment, also when Fly has given up and it is down.
  perform _m065s.parked();
  for i in 1..5 loop
    perform _m065s.post('loading', 100 + i * 5, 'b00000' || (10 + i));
    perform _m065s.ok('S10 a crash loop is no server ' || i, not _m065s.take('a', 101 + i * 5));
  end loop;
  perform _m065s.ok('S10 Fly has given up: started', _m065s.sweep('stopped', 160) = 'start');
  perform _m065s.ok('S10 a machine that is down is no server', (_m065s.r()).phase = 'stopped' and not _m065s.take('a', 161));
  perform _m065s.ok('S10 the start is left alone', _m065s.sweep('started', 180) = '-' and _m065s.sweep('started', 240) = '-');
  k := 0;
  for i in 5..60 loop
    if _m065s.sweep('stopped', i * 60) = 'start' then k := k + 1; end if;
    if i % 7 = 0 then perform _m065s.post('loading', i * 60 + 5, 'c00000' || (10 + i)); end if;
    if _m065s.take('a', i * 60 + 6) then raise exception 'm065_server FAIL S10 a machine that never parks was given to a caller at %', i; end if;
  end loop;
  perform _m065s.ok('S10 seen: it does not start', k between 3 and 8 and (_m065s.r()).alarm = 'phone_inbound_server_no_start', k::text);
  -- It crashes before it can say anything, after a deploy on a machine that slept.
  perform _m065s.fresh();
  perform _m065s.ok('S10 silent: stopped within a minute or so', _m065s.sweep('started', 61) = 'stop' and not _m065s.take('a', 62)
                    and _m065s.sweep('stopped', 70) = 'start' and not _m065s.take('a', 71)
                    and _m065s.sweep('started', 680) = 'stop' and not _m065s.take('a', 681)
                    and (_m065s.r()).alarm = 'phone_inbound_server_awake' and _m065s.sweep('stopped', 5000) = '-');
  -- Down, started, and it parks: a server again.
  perform _m065s.fresh();
  perform _m065s.sweep('stopped', 60);
  perform _m065s.ok('S10 down is not ready', not _m065s.take('a', 61));
  perform _m065s.post('loading', 63, 'b0000002');
  perform _m065s.post('parked', 80, 'b0000002');
  perform _m065s.ok('S10 ready once it has parked', _m065s.take('a', 81) and (_m065s.r()).start_tries = 1);
  -- It parks, never sleeps, and starts over: from outside it looks alive at every moment. The first time counts.
  perform _m065s.parked();
  k := 0;
  for i in 1..12 loop
    if _m065s.sweep('started', i * 85 - 10) = 'stop' then k := i; exit; end if;
    perform _m065s.post('ask_sleep', i * 85 - 5, case when i = 1 then 'b0000001' else 'd00000' || (9 + i) end);
    perform _m065s.post('finishing', i * 85, case when i = 1 then 'b0000001' else 'd00000' || (9 + i) end, 'suspend_failed');
    perform _m065s.post('loading', i * 85 + 1, 'd00000' || (10 + i));
    perform _m065s.post('parked', i * 85 + 15, 'd00000' || (10 + i));
  end loop;
  perform _m065s.ok('S10 awake without a call or a sleep: stopped after ten minutes', k = 7 and (_m065s.r()).alarm = 'phone_inbound_server_awake', k::text);
  -- The worker's parent gives up after five faults and the machine is down. Started a few times, then left for the
  -- morning: a start that brings a worker which cannot sleep costs money and serves nobody.
  perform _m065s.fresh();
  perform _m065s.sweep('stopped', 60);
  k := 1;
  for i in 2..720 loop
    if _m065s.sweep(case when (_m065s.r()).phase = 'stopped' then 'stopped' else 'started' end, i * 60) = 'start' then
      k := k + 1;
      perform _m065s.post('loading', i * 60 + 9, 'e0000' || (1000 + i));
      perform _m065s.post('parked', i * 60 + 20, 'e0000' || (1000 + i));
      perform _m065s.post('finishing', i * 60 + 50, 'e0000' || (1000 + i), 'suspend_failed');
      perform _m065s.sweep('stopped', i * 60 + 110);
      if (_m065s.r()).phase <> 'stopped' then raise exception 'm065_server FAIL S10 gave up, but the row says %', (_m065s.r()).phase; end if;
    end if;
  end loop;
  perform _m065s.ok('S10 twelve hours of a machine that cannot sleep: four starts', k = 4 and (_m065s.r()).alarm = 'phone_inbound_server_gave_up', k::text);
  perform _m065s.ok('S10 the next morning it gets its chance', _m065s.sweep('stopped', 78300) = 'start');
  perform _m065s.post('loading', 78310, 'f0000001');
  perform _m065s.post('parked', 78320, 'f0000001');
  perform _m065s.post('ask_sleep', 78335, 'f0000001');
  perform screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(78340));
  perform _m065s.ok('S10 it slept: all is forgotten', (_m065s.r()).start_tries = 0 and _m065s.take('a', 78400));
  -- Seen from the health block: the parent gave up.
  perform _m065s.parked();
  perform _m065s.post('finishing', 60, 'b0000001', 'suspend_failed');
  perform _m065s.sweep('stopped', 100);
  perform _m065s.ok('S10 health says it gave up', (_m065s.r()).alarm = 'phone_inbound_server_gave_up' and (_m065s.r()).last_leave_code = 'suspend_failed'
                    and (screening_v2.phone_inbound_server_health(_m065s.at(101)))->'servers'->0->>'alarm' = 'phone_inbound_server_gave_up');

  -- ── S11 awake for 45 minutes: told, never cut ──────────────────────
  perform _m065s.parked();
  for i in 1..30 loop
    -- A call each time: awake for long, but not for nobody.
    perform _m065s.take('w' || i, i * 100 - 20);
    perform _m065s.post('registered', i * 100 - 18, case when i = 1 then 'b0000001' else 'b00000' || (9 + i) end);
    perform _m065s.post('finishing', i * 100, case when i = 1 then 'b0000001' else 'b00000' || (9 + i) end);
    perform _m065s.post('loading', i * 100 + 5, 'b00000' || (10 + i));
    perform _m065s.post('parked', i * 100 + 30, 'b00000' || (10 + i));
    exit when i = 26;
  end loop;
  perform _m065s.ok('S11 not yet', _m065s.sweep('started', 2650) = '-' and (_m065s.r()).alarm is null);
  perform _m065s.ok('S11 alarm only', _m065s.sweep('started', 2700) = '-' and (_m065s.r()).alarm = 'phone_inbound_server_awake'
                    and (_m065s.r()).phase = 'parked');

  -- ── S12 the daily check: at(-8100) is 08:45 IST ────────────────────
  perform _m065s.fresh();
  update screening_v2.phone_inbound_server set phase_at = _m065s.at(-20000), updated_at = _m065s.at(-20000) where machine_id is not null;
  perform _m065s.ok('S12 not before 08:45', _m065s.sweep('suspended', -8101) = '-');
  perform _m065s.ok('S12 08:45', _m065s.sweep('suspended', -8100) = 'start');
  v := _m065s.r();
  perform _m065s.ok('S12 held by a check', v.claim_kind = 'check' and v.phase = 'claimed' and not _m065s.take('a', -8099));
  update screening_v2.phone_inbound_server set boot_id = 'b0000001' where machine_id is not null;
  j := _m065s.post('poll', -8098);
  perform _m065s.ok('S12 the worker sees it', j->'claim'->>'kind' = 'check', j::text);
  perform _m065s.post('check_done', -8097, 'b0000001', 'ok', true);
  v := _m065s.r();
  perform _m065s.ok('S12 passed', v.last_check_ok and v.last_check_code = 'ok' and v.phase = 'parked' and v.claim_kind is null);
  perform _m065s.ok('S12 once a day', _m065s.sweep('started', -8000) = '-');
  perform _m065s.ok('S12 tomorrow again', _m065s.post('ask_sleep', -7990)->>'sleep' = 'true'
                    and screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(-7985))
                    and _m065s.sweep('suspended', 78301) = 'start');
  perform _m065s.sweep('suspended', 78361);
  v := _m065s.r();
  perform _m065s.ok('S12 no answer', not v.last_check_ok and v.last_check_code = 'no_answer' and v.alarm = 'phone_inbound_check_failed'
                    and v.phase = 'suspended', to_jsonb(v)::text);
  perform _m065s.fresh();
  update screening_v2.phone_inbound_server set phase_at = _m065s.at(-20000), updated_at = _m065s.at(-20000) where machine_id is not null;
  perform _m065s.sweep('suspended', -8100);
  perform _m065s.post('loading', -8098, 'b0000009');
  perform _m065s.post('parked', -8069, 'b0000009');
  v := _m065s.r();
  perform _m065s.ok('S12 a lost snapshot is found and mended', v.last_check_ok and v.last_check_code = 'cold_boot' and v.phase = 'parked');
  perform _m065s.fresh();
  update screening_v2.phone_inbound_server set phase_at = _m065s.at(-20000), updated_at = _m065s.at(-20000), boot_id = 'b0000001' where machine_id is not null;
  perform _m065s.sweep('suspended', -8100);
  perform _m065s.post('clock_bad', -8095);
  v := _m065s.r();
  perform _m065s.ok('S12 a bad clock', not v.last_check_ok and v.last_check_code = 'clock_bad' and v.phase = 'finishing'
                    and v.last_leave_code = 'clock_bad');
  perform _m065s.fresh();
  update screening_v2.phone_inbound_server set phase_at = _m065s.at(-20000), updated_at = _m065s.at(-20000) where machine_id is not null;
  perform _m065s.ok('S12 not from 09:00 on', _m065s.sweep('suspended', -7200) = '-');

  -- ── S13 the worker's messages ──────────────────────────────────────
  j := screening_v2.phone_inbound_server_post('bbbbbb2', 'b0000001', 'loading', null, null, _m065s.at(0));
  perform _m065s.ok('S13 no row for a machine Fly did not list', j->>'status' = 'unknown'
                    and (select count(*) from screening_v2.phone_inbound_server) = 1);
  perform _m065s.ok('S13 a wrong event', _m065s.post('drop table', 0)->>'status' = 'invalid');
  perform _m065s.parked();
  perform _m065s.post('loading', 5, 'b0000002');
  perform _m065s.ok('S13 the old process is ignored', _m065s.post('finishing', 6, 'b0000001')->>'status' = 'stale'
                    and (_m065s.r()).phase = 'loading');
  perform _m065s.parked();
  perform _m065s.take('a', 10);
  perform _m065s.post('poll', 11.2);
  j := _m065s.post('registered', 12.5);
  v := _m065s.r();
  perform _m065s.ok('S13 registered', v.phase = 'registered' and v.claim_seen_ms = 1200 and v.last_wake_ms = 2500
                    and screening_v2.phone_inbound_server_claim(_m065s.cu('a'))->>'phase' = 'registered', j::text);
  perform _m065s.ok('S13 not taken again', not _m065s.take('b', 60));
  perform _m065s.post('finishing', 400);
  perform _m065s.ok('S13 finishing lets go', (_m065s.r()).phase = 'finishing' and (_m065s.r()).claim_call_uuid is null
                    and (_m065s.r()).last_leave_code = 'job_done');
  perform _m065s.parked();
  perform _m065s.take('a', 10);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  j := _m065s.post('registered', 12);
  perform _m065s.ok('S13 connected for a call that is gone: leaves, and nobody gets it', j->>'phase' = 'finishing'
                    and not _m065s.take('b', 12.1), j::text);
  perform _m065s.fresh();
  update screening_v2.phone_inbound_server set boot_id = 'b0000001' where machine_id is not null;
  j := _m065s.post('poll', 9);
  perform _m065s.ok('S13 a question from a sleeper: it is awake', j->>'phase' = 'parked' and (_m065s.r()).awake_since = _m065s.at(9));

  -- A `loading` that arrives late, from the process that has parked since: it is not a new process.
  perform _m065s.parked();
  perform _m065s.take('a', 10);
  j := _m065s.post('loading', 11);
  v := _m065s.r();
  perform _m065s.ok('S13 a late loading of the same process takes no claim', j->>'status' = 'ok' and v.phase = 'claimed'
                    and v.claim_call_uuid = _m065s.cu('a'), to_jsonb(v)::text);

  -- ── S14 released after `registered` ────────────────────────────────
  perform _m065s.parked();
  perform _m065s.take('a', 1); perform _m065s.post('registered', 3);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  v := _m065s.r();
  perform _m065s.ok('S14 the call no longer has it, nobody else does', v.phase = 'registered' and v.claim_call_uuid is null
                    and screening_v2.phone_inbound_server_claim(_m065s.cu('a')) is null and not _m065s.take('b', 30));

  -- ── S08 a long call, no call at all (no attempt rows in this part) ─
  perform _m065s.parked();
  perform _m065s.take('a', 1); perform _m065s.post('registered', 3);
  perform _m065s.ok('S08 registered, nothing live, below ten minutes', _m065s.sweep('started', 600) = '-');
  perform _m065s.ok('S08 registered, nothing live', _m065s.sweep('started', 604) = 'stop' and (_m065s.r()).claim_call_uuid is null);

  -- ── S15 a server that stays awake ──────────────────────────────────
  perform _m065s.parked();
  perform _m065s.post('poll', 7200);
  perform _m065s.ok('S15 parked for hours is right', _m065s.sweep('started', 7300, 'running') = '-' and (_m065s.r()).alarm is null
                    and _m065s.take('a', 7301));
  perform screening_v2.phone_inbound_server_release(_m065s.cu('a'));
  perform _m065s.ok('S15 silent for ten minutes is not', _m065s.sweep('started', 7800, 'running') = 'stop');

  -- ── S16 a machine Fly no longer has ────────────────────────────────
  perform _m065s.fresh();
  perform screening_v2.phone_inbound_server_sweep('[{"id":"cccccc3","state":"suspended"}]', 'suspend', _m065s.at(10), _m065s.at(10));
  perform _m065s.ok('S16 replaced', (select string_agg(machine_id, ',') from screening_v2.phone_inbound_server) = 'cccccc3');
  perform screening_v2.phone_inbound_server_sweep('[{"id":"cccccc3","state":"destroyed"}]', 'suspend', _m065s.at(20), _m065s.at(20));
  perform _m065s.ok('S16 none left, nobody gets one', not _m065s.take('a', 21));
  perform _m065s.ok('S16 rubbish', screening_v2.phone_inbound_server_sweep('{}', 'suspend', _m065s.at(0), _m065s.at(0)) = '[]'
                    and screening_v2.phone_inbound_server_sweep(null, null, null, null) = '[]'
                    and screening_v2.phone_inbound_server_sweep('[{"id":"../x","state":1}]', 'suspend', _m065s.at(0), _m065s.at(0)) = '[]');
  -- Fly answers with an empty list by mistake: a claim that counts is kept, one that is void is not.
  perform _m065s.fresh();
  perform _m065s.take('a', 1);
  perform screening_v2.phone_inbound_server_sweep('[]', 'suspend', _m065s.at(5), _m065s.at(5));
  perform _m065s.ok('S16 an empty list takes no claim', screening_v2.phone_inbound_server_claim(_m065s.cu('a')) is not null);
  perform screening_v2.phone_inbound_server_sweep('[]', 'suspend', _m065s.at(22), _m065s.at(22));
  perform _m065s.ok('S16 a void claim does not keep a machine that is gone', (select count(*) from screening_v2.phone_inbound_server) = 0
                    and not _m065s.take('b', 23));
  perform _m065s.parked();
  perform _m065s.take('a', 1); perform _m065s.post('registered', 3);
  perform screening_v2.phone_inbound_server_sweep('[]', 'suspend', _m065s.at(300), _m065s.at(300));
  perform _m065s.ok('S16 nor the claim of a call', (_m065s.r()).phase = 'registered');
  perform screening_v2.phone_inbound_server_sweep('[]', 'suspend', _m065s.at(700), _m065s.at(700));
  perform _m065s.ok('S16 but not for ever', (select count(*) from screening_v2.phone_inbound_server) = 0);
  delete from screening_v2.phone_inbound_server where machine_id is not null;
  -- Two machines: two calls at once, and each call one machine.
  perform screening_v2.phone_inbound_server_sweep('[{"id":"aaaaaa1","state":"suspended"},{"id":"bbbbbb2","state":"suspended"}]', 'suspend', _m065s.at(0), _m065s.at(0));
  perform _m065s.ok('S16 two machines', _m065s.take('a', 1) and _m065s.take('b', 1) and _m065s.take('a', 2) and not _m065s.take('c', 2));
  perform _m065s.ok('S16 one call each', (select count(distinct claim_call_uuid) from screening_v2.phone_inbound_server) = 2);
end;
$$;

-- ── S08 with a real attempt, S17 the pilot list, S18 the early claim, S19 health ─────────────────
do $$
declare
  v_owner uuid := md5('m065s:owner')::uuid;
  v_role  uuid := md5('m065s:role')::uuid;
  v_att   uuid;
  v_eng   uuid := md5('m065s:eng')::uuid;
  v_ids   uuid[] := '{}';
  r       jsonb;
  s       text;
begin
  insert into auth.users (id, email) values (v_owner, 'm065s-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id) values (v_role, 'M065 server fixture', 'fixture', v_owner);
  for i in 1..7 loop
    insert into screening_v2.candidates (id, role_id, name, email, owner_id, status, phone_e164, phone_valid)
    values (md5('m065s:cand:' || i)::uuid, v_role, 'M065 server ' || i, 'm065s-' || i || '@example.invalid', v_owner,
            'screened', case when i < 7 then _m065s.num(i) end, i < 7);
    v_ids := v_ids || md5('m065s:cand:' || i)::uuid;
  end loop;
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode)
  values (md5('m065s:map')::uuid, 'm065s-job', v_role, v_owner, 'm065s-ai', 'm065s-ta', 'enabled', 'manual', 'phone_primary');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, external_resume_file_handle, submitted_at)
  values (md5('m065s:link')::uuid, 'm065s-app', 'm065s-job', 'm065s-ai', md5('m065s:map')::uuid, v_ids[1], repeat('h', 64), _m065s.at(-90000));
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, created_at, updated_at)
  values (v_eng, md5('m065s:link')::uuid, v_ids[1], v_role, 'eligible', _m065s.at(-90000), _m065s.at(-90000));

  -- S08
  insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state, admitted_at, lease_owner, lease_token, lease_expires_at)
  values (v_eng, 1, 1, 'inbound', 'human', '2027-03-01', 'eligible', _m065s.at(1), 'm065s', md5('m065s:lease')::uuid, _m065s.at(9000))
  returning id into v_att;
  perform _m065s.parked();
  perform _m065s.take('a', 1); perform _m065s.post('registered', 3);
  perform _m065s.ok('S08 a call of 25 minutes', _m065s.sweep('started', 1500) = '-' and (_m065s.r()).alarm is null);
  perform _m065s.ok('S08 a call of 46 minutes: told, not cut', _m065s.sweep('started', 2800) = '-' and (_m065s.r()).alarm = 'phone_inbound_server_awake'
                    and (_m065s.r()).phase = 'registered');
  -- The row can be wrong about the call (a worker that said it was leaving and then got a job): still not cut.
  perform _m065s.post('finishing', 2801);
  perform _m065s.ok('S08 a live call under `finishing` is not cut', _m065s.sweep('started', 2890) = '-' and _m065s.sweep('started', 3150) = '-');
  -- Whatever the row says, also `stopped`: while an inbound call is live nothing is stopped, dropped or put to sleep.
  foreach s in array array['loading','parked','suspending','suspended','registered','finishing','stopped'] loop
    perform _m065s.parked();
    update screening_v2.phone_inbound_server set phase = s, phase_at = _m065s.at(0), last_post_at = _m065s.at(0) where machine_id is not null;
    perform _m065s.ok('S08 a live call is not cut under ' || s, _m065s.sweep('started', 1200) = '-', s);
    perform screening_v2.phone_inbound_server_sweep('[]', 'suspend', _m065s.at(1210), _m065s.at(1210));
    perform _m065s.ok('S08 nor its row dropped under ' || s, (_m065s.r()).machine_id is not null, s);
  end loop;
  perform _m065s.parked();
  perform _m065s.ok('S08 no sleep while a call is live', _m065s.post('ask_sleep', 20)->>'sleep' = 'false' and (_m065s.r()).phase = 'parked');
  update screening_v2.phone_call_attempts set lease_expires_at = _m065s.at(15) where id = v_att;
  perform _m065s.ok('S08 a call whose lease has ended keeps nothing awake', _m065s.post('ask_sleep', 21)->>'sleep' = 'true');
  update screening_v2.phone_call_attempts set lease_expires_at = _m065s.at(9000) where id = v_att;
  perform _m065s.parked();
  perform _m065s.take('a', 1); perform _m065s.post('registered', 3); perform _m065s.post('finishing', 2801);
  update screening_v2.phone_call_attempts
     set state = 'ended', outcome_class = 'completed', ended_at = _m065s.at(3200) where id = v_att;
  perform _m065s.ok('S08 ended 4 minutes ago: the upload may still run', _m065s.sweep('started', 3440) = '-');
  perform _m065s.ok('S08 ended 5 minutes ago', _m065s.sweep('started', 3501) = 'stop');

  -- S17
  r := screening_v2.phone_inbound_pilot_add(v_ids[1], _m065s.at(0));
  perform _m065s.ok('S17 added', r = '{"added":true,"rows":1,"reason":null}'::jsonb, r::text);
  perform _m065s.ok('S17 the digest of the number', screening_v2.phone_inbound_pilot_digests(_m065s.at(1)) = array[screening_v2.sha256_hex(_m065s.num(1))]
                    and screening_v2.sha256_hex(_m065s.num(1)) = encode(sha256(convert_to(_m065s.num(1), 'UTF8')), 'hex'));
  perform _m065s.ok('S17 no number', screening_v2.phone_inbound_pilot_add(v_ids[7], _m065s.at(0)) = '{"added":false,"rows":1,"reason":"no_number"}'::jsonb);
  perform _m065s.ok('S17 no candidate', screening_v2.phone_inbound_pilot_add(gen_random_uuid(), _m065s.at(0))->>'reason' = 'no_candidate');
  for i in 2..5 loop perform screening_v2.phone_inbound_pilot_add(v_ids[i], _m065s.at(i)); end loop;
  perform _m065s.ok('S17 five is the most', screening_v2.phone_inbound_pilot_add(v_ids[6], _m065s.at(9)) = '{"added":false,"rows":5,"reason":"full"}'::jsonb);
  perform _m065s.ok('S17 a listed one is renewed', (screening_v2.phone_inbound_pilot_add(v_ids[2], _m065s.at(500))->>'added')::boolean);
  perform _m065s.ok('S17 for 14 days more', (select max(expires_at) from screening_v2.phone_inbound_pilot) = _m065s.at(500) + interval '14 days');
  perform _m065s.ok('S17 ends after 14 days', cardinality(screening_v2.phone_inbound_pilot_digests(_m065s.at(0) + interval '14 days')) = 4
                    and (screening_v2.phone_inbound_pilot_add(v_ids[6], _m065s.at(1) + interval '14 days')->>'added')::boolean);
  r := screening_v2.phone_inbound_server_health(_m065s.at(500));
  perform _m065s.ok('S19 pilot in health', (r->'pilot'->>'rows')::integer = 5 and r->'pilot'->>'nearest_end' is not null, r::text);
  perform _m065s.fresh();
  perform _m065s.sweep('suspended', 14 * 86400 + 60);
  perform _m065s.ok('S17 the sweep takes away what has ended', (select count(*) from screening_v2.phone_inbound_pilot) = 2,
                    (select count(*)::text from screening_v2.phone_inbound_pilot));
  perform _m065s.sweep('suspended', 30 * 86400);
  perform _m065s.ok('S17 all of it in the end', (select count(*) from screening_v2.phone_inbound_pilot) = 0);
  for i in 1..5 loop perform screening_v2.phone_inbound_pilot_add(v_ids[i], _m065s.at(0)); end loop;
  perform _m065s.ok('S17 cleared', screening_v2.phone_inbound_pilot_clear() = 5);
  perform _m065s.ok('S17 empty', screening_v2.phone_inbound_pilot_clear() = 0 and screening_v2.phone_inbound_pilot_digests(_m065s.at(0)) = '{}');

  -- S18
  perform _m065s.fresh();
  perform _m065s.ok('S18 unknown number', screening_v2.phone_inbound_wake(_m065s.cu('u'), _m065s.num(77), _m065s.at(1))->>'status' = 'refused'
                    and screening_v2.phone_inbound_wake(_m065s.cu('u'), null, _m065s.at(1))->>'status' = 'refused' and (_m065s.r()).phase = 'suspended');
  perform _m065s.ok('S18 at night', screening_v2.phone_inbound_wake(_m065s.cu('u'), _m065s.num(1), _m065s.at(-7201))->>'status' = 'refused'
                    and screening_v2.phone_inbound_wake(_m065s.cu('u'), _m065s.num(1), _m065s.at(36000))->>'status' = 'refused');
  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  perform _m065s.ok('S18 switched off', screening_v2.phone_inbound_wake(_m065s.cu('u'), _m065s.num(1), _m065s.at(1))->>'status' = 'refused');
  update screening_v2.phone_dial_rules set inbound_bot_on = true where id;
  perform _m065s.ok('S18 claimed', screening_v2.phone_inbound_wake(_m065s.cu('w'), _m065s.num(1), _m065s.at(1))->>'status' = 'claimed');
  perform _m065s.ok('S18 busy', screening_v2.phone_inbound_wake(_m065s.cu('x'), _m065s.num(2), _m065s.at(1))->>'status' = 'busy');
  perform _m065s.ok('S18 invalid', screening_v2.phone_inbound_wake('nope', _m065s.num(2), _m065s.at(1))->>'status' = 'invalid');
  -- The answer beside it finds the claim of the same call; another caller is told the server is taken.
  r := screening_v2.phone_inbound_answer(_m065s.cu('x'), _m065s.num(1), _m065s.num(999999), _m065s.at(2), 'm065s', false, 'all', null, false, false);
  perform _m065s.ok('S18 the answer for a second caller', r->>'route' = 'recorded', r::text);
  s := r->>'bot_fallback';
  perform _m065s.ok('S18 says why', s = 'server', r::text);
  perform _m065s.ok('S18 and the first keeps it', screening_v2.phone_inbound_server_claim(_m065s.cu('w')) is not null);

  -- The two limits, counted on the rows the answer itself writes. One call of this number is there (from above).
  for i in 1..4 loop
    perform screening_v2.phone_inbound_answer(_m065s.cu('d' || i), _m065s.num(1), _m065s.num(999999), _m065s.at(2 + i), 'm065s', false, 'all', null, false, false);
  end loop;
  perform _m065s.ok('S18 the answer keeps the digest', (select count(*) from screening_v2.phone_inbound_calls
                       where caller_sha256 = screening_v2.sha256_hex(_m065s.num(1))) = 5);
  perform _m065s.fresh();
  perform _m065s.ok('S18 the sixth call of a day', screening_v2.phone_inbound_wake(_m065s.cu('d6'), _m065s.num(1), _m065s.at(9))->>'status' = 'claimed');
  perform screening_v2.phone_inbound_answer(_m065s.cu('d5'), _m065s.num(1), _m065s.num(999999), _m065s.at(8), 'm065s', false, 'all', null, false, false);
  perform _m065s.fresh();
  perform _m065s.ok('S18 the seventh call of a day', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(1), _m065s.at(10))->>'status' = 'refused'
                    and (_m065s.r()).phase = 'suspended' and (_m065s.r()).last_start_at is null);
  perform _m065s.ok('S18 its own row is not counted', screening_v2.phone_inbound_wake(_m065s.cu('d5'), _m065s.num(1), _m065s.at(10))->>'status' = 'claimed');
  perform _m065s.fresh();
  perform _m065s.ok('S18 another caller is not held', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(2), _m065s.at(10))->>'status' = 'claimed');
  perform _m065s.fresh();
  perform _m065s.ok('S18 a day later', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(1), _m065s.at(86409))->>'status' = 'claimed');
  perform _m065s.fresh();
  perform screening_v2.phone_inbound_pilot_add(v_ids[1], _m065s.at(0));
  perform _m065s.ok('S18 a listed phone is ours', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(1), _m065s.at(10))->>'status' = 'claimed');
  perform _m065s.fresh();
  update screening_v2.phone_inbound_pilot set expires_at = _m065s.at(10) where caller_sha256 is not null;
  perform _m065s.ok('S18 an ended entry is no entry', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(1), _m065s.at(10))->>'status' = 'refused');
  perform screening_v2.phone_inbound_pilot_add(v_ids[1], _m065s.at(0));
  -- One number we know that rings 130 times counts as six (phone_inbound_hour_full, 0256).
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, matched_engagement_id, created_at, updated_at)
  select md5('m065s:one:' || i)::uuid::text, 'open', screening_v2.sha256_hex('m065s:one'), v_eng, _m065s.at(3), _m065s.at(3)
    from generate_series(1, 130) i;
  perform _m065s.fresh();
  perform _m065s.ok('S18 130 calls of one number we know hold nobody else', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(2), _m065s.at(10))->>'status' = 'claimed');
  delete from screening_v2.phone_inbound_calls where caller_sha256 = screening_v2.sha256_hex('m065s:one');
  -- A stranger who rings 120 times holds nobody up: only calls of numbers we know are counted.
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, created_at, updated_at)
  select md5('m065s:stranger:' || i)::uuid::text, 'open', _m065s.at(3), _m065s.at(3) from generate_series(1, 130) i;
  perform _m065s.fresh();
  perform _m065s.ok('S18 130 calls of strangers hold nobody', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(2), _m065s.at(10))->>'status' = 'claimed');
  perform _m065s.fresh();
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, matched_engagement_id, created_at, updated_at)
  select md5('m065s:hour:' || i)::uuid::text, 'open', screening_v2.sha256_hex('m065s:' || i), v_eng, _m065s.at(3), _m065s.at(3)
    from generate_series(1, 120 - (select count(*)::integer from screening_v2.phone_inbound_calls
                                    where caller_sha256 is not null and created_at > _m065s.at(10) - interval '1 hour')) i;
  perform _m065s.ok('S18 120 calls in an hour hold everybody', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(1), _m065s.at(10))->>'status' = 'refused'
                    and screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(2), _m065s.at(10))->>'status' = 'refused');
  perform _m065s.ok('S18 an hour later', screening_v2.phone_inbound_wake(_m065s.cu('d7'), _m065s.num(2), _m065s.at(3610))->>'status' = 'claimed');
  perform screening_v2.phone_inbound_pilot_clear();

  -- S19
  r := screening_v2.phone_inbound_server_health(_m065s.at(100));
  perform _m065s.ok('S19 callers turned away', (r->>'turned_away_today')::integer = (select count(*) from screening_v2.phone_inbound_calls
                       where bot_fallback = 'server' and created_at between _m065s.at(-39600) and _m065s.at(100)), r::text);
  perform _m065s.ok('S19 no id in it', r::text !~ 'aaaaaa1|[0-9a-f]{8}-[0-9a-f]{4}|[0-9a-f]{64}|\+91', r::text);
  perform _m065s.parked();
  perform _m065s.post('ask_sleep', 60); perform screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(65));
  r := screening_v2.phone_inbound_server_health(_m065s.at(200))->'servers'->0;
  perform _m065s.ok('S19 awake and not claimable', (r->>'awake_seconds_today')::integer = 95 and (r->>'longest_not_claimable_seconds_today')::integer = 30
                    and r->>'phase' = 'suspended' and (r->>'phase_seconds')::integer = 135, r::text);
  r := screening_v2.phone_inbound_server_health(_m065s.at(86400))->'servers'->0;
  perform _m065s.ok('S19 a new day starts at zero', (r->>'awake_seconds_today')::integer = 0 and (r->>'longest_not_claimable_seconds_today')::integer = 0, r::text);
  perform _m065s.parked();
  perform _m065s.post('finishing', 100);
  r := screening_v2.phone_inbound_server_health(_m065s.at(400))->'servers'->0;
  perform _m065s.ok('S19 a stretch still running counts', (r->>'longest_not_claimable_seconds_today')::integer = 300
                    and (r->>'awake_seconds_today')::integer = 430, r::text);
  perform _m065s.ok('S19 only calling hours count', screening_v2.phone_inbound_calling_seconds(_m065s.at(-9000), _m065s.at(-7100)) = 100
                    and screening_v2.phone_inbound_calling_seconds(_m065s.at(-9000), _m065s.at(-8000)) = 0
                    and screening_v2.phone_inbound_calling_seconds(_m065s.at(35900), _m065s.at(40000)) = 100);
  perform screening_v2.phone_inbound_server_fly_auth(true, _m065s.at(401));
  perform screening_v2.phone_inbound_server_fly_auth(true, _m065s.at(500));
  r := screening_v2.phone_inbound_server_health(_m065s.at(501))->'servers'->0;
  perform _m065s.ok('S19 a refused key since', (r->>'fly_auth_failed_at')::timestamptz = _m065s.at(401), r::text);
  perform screening_v2.phone_inbound_server_fly_auth(false, _m065s.at(600));
  perform _m065s.ok('S19 accepted again', (_m065s.r()).fly_auth_failed_at is null);
end;
$$;

-- ── S21 a start that Fly refuses ─────────────────────────────────────
create function _m065s.refused(p_s numeric, p_status integer default 412) returns boolean language sql as $$
  select screening_v2.phone_inbound_server_start_refused('aaaaaa1', p_status, _m065s.at(p_s)); $$;
create function _m065s.again(p text, p_s numeric) returns boolean language sql as $$
  select screening_v2.phone_inbound_server_start_again('aaaaaa1', _m065s.cu(p), _m065s.at(p_s)); $$;
do $$
declare
  v screening_v2.phone_inbound_server;
  r jsonb;
begin
  -- Refused once, then accepted: the worker speaks, and nothing of the refusal is left but the count.
  perform _m065s.fresh();
  perform _m065s.ok('S21 take', _m065s.take('r1', 100));
  perform _m065s.ok('S21 noted', _m065s.refused(100.1));
  v := _m065s.r();
  perform _m065s.ok('S21 one', v.refused_since = _m065s.at(100.1) and v.refused_tries = 1 and v.last_refused_status = 412
                    and v.phase = 'claimed', to_jsonb(v)::text);
  r := screening_v2.phone_inbound_server_health(_m065s.at(101))->'servers'->0;
  perform _m065s.ok('S21 health at once', (r->>'last_start_refused_at')::timestamptz = _m065s.at(100.1)
                    and (r->>'last_start_refused_status')::integer = 412 and (r->>'starts_refused_24h')::integer = 1, r::text);
  perform _m065s.post('parked', 101); v := _m065s.r();
  perform _m065s.ok('S21 a word of the worker ends it', v.refused_since is null and v.refused_tries = 0, to_jsonb(v)::text);
  perform _m065s.ok('S21 no more tries then', not _m065s.again('r1', 105));

  -- Who may try again: the call that was refused, or nobody's call; never beside a call that holds the machine.
  perform _m065s.fresh(); perform _m065s.take('r2', 100); perform _m065s.refused(100.1); perform _m065s.refused(100.7);
  perform _m065s.ok('S21 again with its own claim', _m065s.again('r2', 105));
  perform screening_v2.phone_inbound_server_release(_m065s.cu('r2'));
  v := _m065s.r();
  perform _m065s.ok('S21 the next caller may come at once', v.phase = 'suspended' and v.claim_call_uuid is null, to_jsonb(v)::text);
  perform _m065s.ok('S21 again without a claim', _m065s.again('r2', 106) and (_m065s.r()).last_start_at = _m065s.at(106));
  perform _m065s.ok('S21 taken by the next', _m065s.take('r3', 107));
  perform _m065s.ok('S21 not beside another call', not _m065s.again('r2', 120));
  perform _m065s.ok('S21 but after its claim is void', _m065s.again('r2', 127.5));

  -- Refused every time: stopped, and started cold as soon as Fly says stopped.
  perform _m065s.fresh(); perform _m065s.take('r4', 100);
  perform _m065s.refused(100.1); perform _m065s.refused(100.7); perform _m065s.refused(105);
  perform _m065s.ok('S21 not while a caller holds it', _m065s.sweep('suspended', 106) = '-');
  perform screening_v2.phone_inbound_server_release(_m065s.cu('r4'));
  perform _m065s.ok('S21 not after three', _m065s.sweep('suspended', 107) = '-' and (_m065s.r()).phase = 'suspended');
  perform _m065s.refused(120);
  perform _m065s.ok('S21 after four', _m065s.sweep('suspended', 120.5) = 'stop');
  v := _m065s.r();
  perform _m065s.ok('S21 nobody can take it now', v.phase = 'stopped' and v.want_start and v.refused_since is null
                    and v.alarm = 'phone_inbound_start_refused' and not _m065s.take('r5', 121), to_jsonb(v)::text);
  perform _m065s.ok('S21 cold at once', _m065s.sweep('stopped', 124) = 'start');
  perform _m065s.post('loading', 126, 'b0000002'); perform _m065s.post('parked', 137, 'b0000002');
  perform _m065s.ok('S21 it sleeps again', (_m065s.post('ask_sleep', 142, 'b0000002')->>'sleep')::boolean
                    and screening_v2.phone_inbound_server_suspended('aaaaaa1', _m065s.at(146)));
  perform _m065s.ok('S21 the next caller gets it', _m065s.take('r6', 150));
  r := screening_v2.phone_inbound_server_health(_m065s.at(151))->'servers'->0;
  perform _m065s.ok('S21 all four counted', (r->>'starts_refused_24h')::integer = 4, r::text);
  r := screening_v2.phone_inbound_server_health(_m065s.at(86400 + 110))->'servers'->0;
  perform _m065s.ok('S21 a day later only the last', (r->>'starts_refused_24h')::integer = 1, r::text);

  -- The API died after one refusal: the sweep alone does it, a minute later.
  perform _m065s.fresh(); perform _m065s.take('r7', 100); perform _m065s.refused(100.1);
  perform _m065s.ok('S21 alone, not yet', _m065s.sweep('suspended', 155) = '-');
  perform _m065s.ok('S21 alone', _m065s.sweep('suspended', 161) = 'stop');
  -- Fly refuses the stop too: asked again every minute, and nobody waits for this machine meanwhile.
  perform _m065s.ok('S21 the stop again, not at once', _m065s.sweep('suspended', 190) = '-');
  perform _m065s.ok('S21 the stop again', _m065s.sweep('suspended', 222) = 'stop' and _m065s.sweep('suspended', 283) = 'stop');
  perform _m065s.ok('S21 then cold', _m065s.sweep('stopped', 290) = 'start');
  -- The cold start is refused as well: the usual growing pauses, the machine stays stopped.
  perform _m065s.refused(290.2);
  perform _m065s.ok('S21 refused cold', _m065s.sweep('stopped', 300) = '-' and _m065s.sweep('stopped', 415) = 'start');

  -- Fly's list is older than the start of a caller who hung up at once: the machine may just be waking.
  perform _m065s.fresh(); perform _m065s.take('ra', 100); perform _m065s.refused(100.1);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('ra'));
  perform _m065s.ok('S21 the next one gets through', _m065s.take('rb', 170));
  perform screening_v2.phone_inbound_server_release(_m065s.cu('rb'));
  perform _m065s.ok('S21 not on an old list', _m065s.sweep('suspended', 170.4) = '-' and (_m065s.r()).phase = 'suspended');
  perform _m065s.ok('S21 on a new one', _m065s.sweep('suspended', 230) = 'stop');

  -- A refusal that is written late says nothing about now, but it counts.
  perform _m065s.fresh(); perform _m065s.take('rc', 100); perform _m065s.post('parked', 100.9);
  perform _m065s.ok('S21 written late', _m065s.refused(100.1)); v := _m065s.r();
  perform _m065s.ok('S21 a late one does not start the healing', v.refused_since is null and v.refused_tries = 0
                    and v.last_refused_status = 412 and cardinality(v.refused_times) = 1, to_jsonb(v)::text);
  perform _m065s.ok('S21 a new one does', _m065s.refused(200) and (_m065s.r()).refused_since = _m065s.at(200));

  -- Never on a machine Fly calls started, and a call that was refused is not a call that is on.
  perform _m065s.fresh(); perform _m065s.take('r8', 100); perform _m065s.refused(100.1);
  perform screening_v2.phone_inbound_server_release(_m065s.cu('r8'));
  -- (S08 left a call on record. It protects a machine that runs, and did not hold back the ones asleep above.)
  perform _m065s.ok('S21 a call is on record', exists (select 1 from screening_v2.phone_call_attempts a
                    where a.kind = 'inbound' and (a.ended_at is null or a.ended_at > _m065s.at(-139))));
  perform _m065s.ok('S21 not when it runs', _m065s.sweep('started', 161) = '-' and (_m065s.r()).phase = 'suspended'
                    and (_m065s.r()).refused_tries = 1);
  perform _m065s.ok('S21 an unknown machine', not screening_v2.phone_inbound_server_start_refused('zzzzzz9', 412, _m065s.at(1)));
  perform _m065s.ok('S21 no status', _m065s.refused(170, null) and (_m065s.r()).last_refused_status is null);
end;
$$;

-- ── S20 catalog ──────────────────────────────────────────────────────
do $$
declare f record; n integer := 0;
begin
  for f in
    select p.oid, p.proname, p.prosecdef, p.prosrc, p.proconfig
      from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace
       and (p.proname like 'phone\_inbound\_server%' or p.proname like 'phone\_inbound\_pilot%'
            or p.proname in ('phone_inbound_wake','phone_inbound_claim_ttl','phone_inbound_suspend_ttl','phone_inbound_calling_seconds'))
  loop
    n := n + 1;
    perform _m065s.ok('S20 definer ' || f.proname, f.prosecdef);
    perform _m065s.ok('S20 closed ' || f.proname, not has_function_privilege('anon', f.oid, 'execute')
                      and not has_function_privilege('authenticated', f.oid, 'execute'));
    perform _m065s.ok('S20 path ' || f.proname, 'search_path=pg_catalog, screening_v2' = any (f.proconfig));
    perform _m065s.ok('S20 no clock ' || f.proname,
                      f.prosrc !~* '\m(now\(\)|clock_timestamp|current_timestamp|localtimestamp|statement_timestamp)');
    perform _m065s.ok('S20 no catch-all ' || f.proname, f.prosrc !~* 'when\s+others');
  end loop;
  perform _m065s.ok('S20 all found', n = 18, n::text);
  perform _m065s.ok('S20 lock limit is the function''s own', (select 'lock_timeout=300ms' = any (proconfig) from pg_proc
                    where oid = 'screening_v2.phone_inbound_server_take(text,timestamptz)'::regprocedure));
  perform _m065s.ok('S20 tables closed', (select bool_and(c.relrowsecurity) and count(*) = 2 from pg_class c
      where c.oid in ('screening_v2.phone_inbound_server'::regclass, 'screening_v2.phone_inbound_pilot'::regclass))
    and not has_table_privilege('anon', 'screening_v2.phone_inbound_server', 'select')
    and not has_table_privilege('authenticated', 'screening_v2.phone_inbound_pilot', 'select'));
end;
$$;

do $$ begin raise notice 'REPORT >> m065_server: % checks passed', (select count(*) from _m065s.done); end $$;
rollback;
