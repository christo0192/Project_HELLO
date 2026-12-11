-- 0181 (M045 S2): the two partial indexes, proven on real Postgres.
--
-- Executed by scripts/test-m045-indexes.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Everything runs in
-- ONE transaction that is rolled back at the end, so the fixture rows and the writes of the
-- functions never outlive the run. (ANALYZE's table size estimate in pg_class and the activity
-- counters are not transactional and do stay until the next ANALYZE or vacuum; nothing after this
-- suite depends on them.) Any failed assertion raises and stops psql.
--
-- What it proves, for each index:
--   1. it exists with exactly the function's predicate;
--   2. on a fixture shaped like production (job_queue: 6,000 rows, 40 completed jobs past the
--      retention cutoff; ashby_progress_runs: 4,600 sweep passes and 5 finished backfills, then
--      one open backfill), after ANALYZE, `explain` of the statement the function runs names the
--      index and shows no sequential scan of the table. No planner switch is turned off: the
--      planner chooses the index on its own;
--   3. the real function, called once with the index dropped and once with it in place, from the
--      same state (each call inside a subtransaction that is rolled back), returns the same
--      result and leaves the same rows; with the index it makes no sequential scan of the table
--      (pg_stat_get_xact_numscans, this transaction's own counters) and scans the index.
--
-- The clock is pinned: p_now = 2031-03-10 06:00 UTC. Rows are made up ("m045.fixture" jobs and
-- counts-only progress runs). Nothing here reads or writes a candidate.

begin;

create schema _m045_tests;
create table _m045_tests.passed (label text primary key);

create function _m045_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'm045 indexes FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _m045_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

-- The plan of one statement, as text. The statement is never executed (EXPLAIN without ANALYZE).
create function _m045_tests.plan(p_sql text, p_generic boolean default false)
returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (costs off' || case when p_generic then ', generic_plan' else '' end || ') ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

-- Call one function from the current state, optionally with one index dropped, and roll the call
-- back: returns its result, the state it leaves (p_state), the sequential scans of p_table it made
-- and, when the index is in place, the scans of that index. Both runs of a pair therefore start
-- from the same rows. PL/pgSQL variables survive the subtransaction's rollback; nothing else does.
create function _m045_tests.run(p_index text, p_drop boolean, p_table regclass, p_call text, p_state text)
returns jsonb language plpgsql as $$
declare
  v_index regclass := to_regclass('screening_v2.' || p_index);
  v_seq0 bigint;
  v_idx0 bigint;
  v_out jsonb;
  v_state jsonb;
  v_res jsonb;
begin
  if v_index is null then
    raise exception 'm045 indexes FAIL: index screening_v2.% is missing', p_index;
  end if;
  begin
    if p_drop then
      execute format('drop index screening_v2.%I', p_index);
    end if;
    v_seq0 := pg_stat_get_xact_numscans(p_table);
    v_idx0 := case when p_drop then 0 else pg_stat_get_xact_numscans(v_index) end;
    execute p_call into v_out;
    v_res := jsonb_build_object(
      'result', v_out,
      'seq_scans', pg_stat_get_xact_numscans(p_table) - v_seq0,
      'index_scans', case when p_drop then null else pg_stat_get_xact_numscans(v_index) - v_idx0 end);
    execute p_state into v_state;
    v_res := v_res || jsonb_build_object('state', v_state);
    raise exception using errcode = 'P0001', message = 'm045_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'm045_rollback' then
      raise;
    end if;
  end;
  return v_res;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. The indexes exist, partial on exactly the functions' predicates
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  d text;
begin
  select indexdef into d from pg_indexes
   where schemaname = 'screening_v2' and tablename = 'job_queue' and indexname = 'idx_job_queue_completed_at';
  perform _m045_tests.ok('job_queue: idx_job_queue_completed_at is a btree on completed_at, partial on the reap''s WHERE',
    d ilike 'create index idx_job_queue_completed_at on screening_v2.job_queue using btree (completed_at) where %'
    and d ilike '%status = ''completed''::text%' and d ilike '%completed_at is not null%'
    and d not ilike '%unique%', coalesce(d, 'missing'));

  select indexdef into d from pg_indexes
   where schemaname = 'screening_v2' and tablename = 'ashby_progress_runs' and indexname = 'idx_ashby_progress_runs_open_backfill';
  perform _m045_tests.ok('ashby_progress_runs: idx_ashby_progress_runs_open_backfill is a btree on started_at desc, partial on the open-backfill WHERE',
    d ilike 'create index idx_ashby_progress_runs_open_backfill on screening_v2.ashby_progress_runs using btree (started_at desc) where %'
    and d ilike '%mode = ''backfill''::text%' and d ilike '%finished_at is null%'
    and d not ilike '%unique%', coalesce(d, 'missing'));

  -- Additive: the indexes that were there are all still there.
  perform _m045_tests.ok('job_queue: the seven earlier indexes are all still there',
    (select count(*) from pg_indexes where schemaname = 'screening_v2' and tablename = 'job_queue'
        and indexname in ('job_queue_pkey', 'uq_job_queue_dedup_active', 'idx_job_queue_dequeue',
                          'idx_job_queue_priority_scheduled', 'idx_job_queue_status_name',
                          'idx_job_queue_active_lease', 'idx_job_queue_deferred')) = 7,
    (select string_agg(indexname, ', ' order by indexname) from pg_indexes where schemaname = 'screening_v2' and tablename = 'job_queue'));
  perform _m045_tests.ok('ashby_progress_runs: the primary key and the 0138 started_at index are still there',
    (select count(*) from pg_indexes where schemaname = 'screening_v2' and tablename = 'ashby_progress_runs'
        and indexname in ('ashby_progress_runs_pkey', 'idx_ashby_progress_runs_started')) = 2,
    (select string_agg(indexname, ', ' order by indexname) from pg_indexes where schemaname = 'screening_v2' and tablename = 'ashby_progress_runs'));
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. job_queue and the reap (reap_completed_jobs, 0038 section 7)
-- ═══════════════════════════════════════════════════════════════════════
-- Production holds about 7,100 rows, nearly all completed within the 7-day retention window (the
-- reaper keeps up), a few past it, and the live and failed jobs. The fixture has that shape.
delete from screening_v2.job_queue;

insert into screening_v2.job_queue (name, status, attempts, scheduled_at, started_at, completed_at, created_at)
select 'm045.fixture', 'completed', 1, c.t - make_interval(mins => 2 * i + 2), c.t - make_interval(mins => 2 * i + 1),
       c.t - make_interval(mins => 2 * i), c.t - make_interval(mins => 2 * i + 2)
  from generate_series(1, 4800) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

-- 40 completed jobs past the cutoff (p_now - 7 days), each at its own minute: the reap's victims.
insert into screening_v2.job_queue (name, status, attempts, scheduled_at, started_at, completed_at, created_at)
select 'm045.fixture', 'completed', 1, c.t - interval '7 days' - make_interval(mins => i + 2),
       c.t - interval '7 days' - make_interval(mins => i + 1), c.t - interval '7 days' - make_interval(mins => i),
       c.t - interval '7 days' - make_interval(mins => i + 2)
  from generate_series(1, 40) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

insert into screening_v2.job_queue (name, status, attempts, max_attempts, scheduled_at, failed_at, error_message, created_at)
select 'm045.fixture', 'failed', 3, 3, c.t - make_interval(mins => 30 * i), c.t - make_interval(mins => 30 * i - 1),
       'm045_fixture_failure', c.t - make_interval(mins => 30 * i)
  from generate_series(1, 700) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

insert into screening_v2.job_queue (name, status, scheduled_at, created_at)
select 'm045.fixture', 'pending', c.t + make_interval(mins => i), c.t
  from generate_series(1, 300) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

insert into screening_v2.job_queue (name, status, attempts, scheduled_at, created_at)
select 'm045.fixture', 'delayed', 1, c.t + make_interval(mins => i), c.t
  from generate_series(1, 100) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

insert into screening_v2.job_queue (name, status, attempts, scheduled_at, started_at, lease_owner, lease_expires_at, created_at)
select 'm045.fixture', 'active', 1, c.t - interval '1 minute', c.t - interval '1 minute', 'm045-fixture',
       c.t + interval '3 minutes', c.t - interval '1 minute'
  from generate_series(1, 60) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

analyze screening_v2.job_queue;

do $$
declare
  p text;
begin
  perform _m045_tests.ok('job_queue fixture: 6,000 rows, 40 of them completed past the cutoff',
    (select count(*) from screening_v2.job_queue) = 6000
    and (select count(*) from screening_v2.job_queue
          where status = 'completed' and completed_at < '2031-03-10 06:00:00+00'::timestamptz - interval '7 days') = 40);

  -- The statement reap_completed_jobs runs, with its parameters as the function binds them for a
  -- call with the shipped defaults (p_older_than_seconds 604800, p_limit 500): a custom plan, the
  -- plan PL/pgSQL uses for its first calls in a session.
  p := _m045_tests.plan($q$
    with victims as (
      select id
        from screening_v2.job_queue
       where status = 'completed'
         and completed_at is not null
         and completed_at < '2031-03-10 06:00:00+00'::timestamptz - make_interval(secs => 604800)
       order by completed_at asc
       limit 500
       for update skip locked
    )
    delete from screening_v2.job_queue q
     using victims v
     where q.id = v.id
  $q$);
  raise notice 'm045 reap, custom plan:%', E'\n' || p;
  perform _m045_tests.ok('reap (custom plan): the victims are read through idx_job_queue_completed_at',
    p like '%using idx_job_queue_completed_at on job_queue%', p);
  perform _m045_tests.ok('reap (custom plan): no sequential scan of job_queue anywhere in the statement',
    p not like '%Seq Scan on job_queue%', p);

  -- The same statement with its parameters left open: the generic plan a session's plan cache
  -- may switch to after five calls.
  p := _m045_tests.plan($q$
    with victims as (
      select id
        from screening_v2.job_queue
       where status = 'completed'
         and completed_at is not null
         and completed_at < $1::timestamptz - make_interval(secs => $2::integer)
       order by completed_at asc
       limit $3::integer
       for update skip locked
    )
    delete from screening_v2.job_queue q
     using victims v
     where q.id = v.id
  $q$, true);
  raise notice 'm045 reap, generic plan:%', E'\n' || p;
  perform _m045_tests.ok('reap (generic plan): the victims are read through idx_job_queue_completed_at',
    p like '%using idx_job_queue_completed_at on job_queue%', p);
end $$;

do $$
declare
  v_call   text := $q$select screening_v2.reap_completed_jobs(604800, 500, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  v_call10 text := $q$select screening_v2.reap_completed_jobs(604800, 10, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  v_state  text := $q$
    select jsonb_build_object(
      'rows', count(*),
      'ids', md5(string_agg(id::text, ',' order by id)),
      'by_status', (select jsonb_object_agg(s.status, s.n) from (select status, count(*) as n from screening_v2.job_queue group by status) s),
      'past_cutoff', count(*) filter (where status = 'completed' and completed_at < '2031-03-10 06:00:00+00'::timestamptz - interval '7 days'),
      'oldest_completed', min(completed_at) filter (where status = 'completed'))
      from screening_v2.job_queue
  $q$;
  wo jsonb;
  w  jsonb;
begin
  wo := _m045_tests.run('idx_job_queue_completed_at', true,  'screening_v2.job_queue'::regclass, v_call, v_state);
  w  := _m045_tests.run('idx_job_queue_completed_at', false, 'screening_v2.job_queue'::regclass, v_call, v_state);
  raise notice 'm045 reap(604800, 500): without the index %, with it %', wo - 'state', w - 'state';

  perform _m045_tests.ok('reap(604800, 500): the same result with and without the index',
    w -> 'result' = wo -> 'result', format('with %s, without %s', w -> 'result', wo -> 'result'));
  perform _m045_tests.ok('reap(604800, 500): the same rows left with and without the index',
    w -> 'state' = wo -> 'state', format('with %s, without %s', w -> 'state', wo -> 'state'));
  perform _m045_tests.ok('reap(604800, 500): deletes the 40 completed jobs past the cutoff and reports it',
    w -> 'result' = '{"status": "ok", "deleted": 40, "limit": 500, "older_than_seconds": 604800, "truncated": false}'::jsonb,
    w ->> 'result');
  perform _m045_tests.ok('reap(604800, 500): leaves every other row (no completed job past the cutoff; failed, pending, delayed and active untouched)',
    (w #>> '{state,rows}')::int = 5960 and (w #>> '{state,past_cutoff}')::int = 0
    and w #> '{state,by_status}' = '{"completed": 4800, "failed": 700, "pending": 300, "delayed": 100, "active": 60}'::jsonb,
    w ->> 'state');
  perform _m045_tests.ok('reap(604800, 500): without the index it reads job_queue sequentially (the production pattern)',
    (wo ->> 'seq_scans')::int >= 1, wo::text);
  perform _m045_tests.ok('reap(604800, 500): with the index it makes no sequential scan of job_queue and scans the index',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);

  -- A pass that fills its budget: the oldest 10 go, in completed_at order, and it says truncated.
  wo := _m045_tests.run('idx_job_queue_completed_at', true,  'screening_v2.job_queue'::regclass, v_call10, v_state);
  w  := _m045_tests.run('idx_job_queue_completed_at', false, 'screening_v2.job_queue'::regclass, v_call10, v_state);
  perform _m045_tests.ok('reap(604800, 10): the same result and the same rows left with and without the index',
    w -> 'result' = wo -> 'result' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('reap(604800, 10): deletes the 10 oldest and reports truncated',
    w -> 'result' = '{"status": "ok", "deleted": 10, "limit": 10, "older_than_seconds": 604800, "truncated": true}'::jsonb
    and (w #>> '{state,past_cutoff}')::int = 30
    and (w #>> '{state,oldest_completed}')::timestamptz = '2031-03-10 06:00:00+00'::timestamptz - interval '7 days' - interval '30 minutes',
    w::text);
  perform _m045_tests.ok('reap(604800, 10): with the index it makes no sequential scan of job_queue',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. ashby_progress_runs and the open-backfill checks (0139)
-- ═══════════════════════════════════════════════════════════════════════
-- Production holds about 4,600 rows: one sweep row per worker pass and a few backfills, all
-- finished except while an admin's backfill runs.
delete from screening_v2.ashby_progress_runs;

insert into screening_v2.ashby_progress_runs (started_at, finished_at, checked, changed, errors_by_code, mode)
select c.t - make_interval(mins => 30 * i), c.t - make_interval(mins => 30 * i) + interval '20 seconds',
       i % 7, i % 3 * (i % 7 > 2)::int, case when i % 50 = 0 then '{"rate_limited": 1}'::jsonb else '{}'::jsonb end, 'sweep'
  from generate_series(1, 4600) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

insert into screening_v2.ashby_progress_runs (started_at, finished_at, checked, changed, errors_by_code, mode)
select c.t - make_interval(days => 15 * i), c.t - make_interval(days => 15 * i) + interval '3 hours', 1200, 40, '{}'::jsonb, 'backfill'
  from generate_series(1, 5) i, (select '2031-03-10 06:00:00+00'::timestamptz as t) c;

analyze screening_v2.ashby_progress_runs;

-- The open-backfill statements, as the four functions write them.
create function _m045_tests.open_backfill_plans() returns void language plpgsql as $$
declare
  v_sql text;
  p text;
begin
  foreach v_sql in array array[
    -- claim_ashby_progress_due (0139:215-216)
    $q$select exists (select 1 from screening_v2.ashby_progress_runs r
                       where r.mode = 'backfill' and r.finished_at is null)$q$,
    -- claim_ashby_progress_due (0139:217-219)
    $q$select (select r.started_at from screening_v2.ashby_progress_runs r
                where r.mode = 'backfill' and r.finished_at is null
                order by r.started_at desc limit 1)$q$,
    -- record_ashby_progress_run (0139:565-570)
    $q$select * from screening_v2.ashby_progress_runs
        where mode = 'backfill' and finished_at is null
        order by started_at desc
        limit 1
          for update$q$,
    -- start_ashby_progress_backfill (0139:653-657)
    $q$select * from screening_v2.ashby_progress_runs
        where mode = 'backfill' and finished_at is null
        order by started_at desc
        limit 1$q$,
    -- ashby_progress_overview, its open_backfill CTE (0139:732-737)
    $q$select r.id, r.started_at
         from screening_v2.ashby_progress_runs r
        where r.mode = 'backfill' and r.finished_at is null
        order by r.started_at desc
        limit 1$q$
  ] loop
    p := _m045_tests.plan(v_sql);
    perform _m045_tests.ok(format('open-backfill check (%s open): the plan reads idx_ashby_progress_runs_open_backfill and no table row sequentially: %s',
        (select count(*) from screening_v2.ashby_progress_runs where mode = 'backfill' and finished_at is null), left(regexp_replace(v_sql, '\s+', ' ', 'g'), 90)),
      p like '%using idx_ashby_progress_runs_open_backfill on ashby_progress_runs%'
      and p not like '%Seq Scan on ashby_progress_runs%', p);
  end loop;
end;
$$;

-- What the progress functions leave behind, for the with/without comparison.
create function _m045_tests.ashby_state() returns jsonb language sql as $$
  select jsonb_build_object(
    'runs', (select count(*) from screening_v2.ashby_progress_runs),
    'backfills', (select jsonb_agg(jsonb_build_object('started_at', r.started_at, 'finished_at', r.finished_at,
                                                      'checked', r.checked, 'changed', r.changed, 'errors', r.errors_by_code)
                                   order by r.started_at)
                    from screening_v2.ashby_progress_runs r where r.mode = 'backfill'),
    'progress', (select md5(coalesce(string_agg(p::text, '|' order by p.id), ''))
                   from screening_v2.ashby_application_progress p))
$$;

-- 3a. No backfill open (the usual state).
do $$
declare
  v_state text := 'select _m045_tests.ashby_state()';
  v_claim text := $q$select screening_v2.claim_ashby_progress_due(50, 180, 0, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  v_rec   text := $q$select screening_v2.record_ashby_progress_run('2031-03-10 05:59:00+00'::timestamptz,
                     '2031-03-10 05:59:30+00'::timestamptz, 0, 0, '{}'::jsonb, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  wo jsonb;
  w  jsonb;
begin
  perform _m045_tests.open_backfill_plans();

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_claim, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_claim, v_state);
  raise notice 'm045 claim_ashby_progress_due, none open: without the index %, with it %', wo - 'state', w - 'state';
  perform _m045_tests.ok('claim (none open): the same result and the same rows with and without the index',
    w -> 'result' = wo -> 'result' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('claim (none open): answers no open backfill',
    (w #>> '{result,backfill_open}')::boolean = false and w #> '{result,backfill_started_at}' = 'null'::jsonb, w ->> 'result');
  perform _m045_tests.ok('claim (none open): without the index it reads ashby_progress_runs sequentially (the production pattern)',
    (wo ->> 'seq_scans')::int >= 1, (wo - 'state')::text);
  perform _m045_tests.ok('claim (none open): with the index, no sequential scan of ashby_progress_runs, and the index is scanned',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_rec, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_rec, v_state);
  raise notice 'm045 record_ashby_progress_run, none open: without the index %, with it %', wo - 'state', w - 'state';
  perform _m045_tests.ok('record (none open): the same result and the same rows with and without the index',
    w -> 'result' = wo -> 'result' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('record (none open, an empty pass): writes no row and closes nothing',
    w -> 'result' = '{"status": "ok", "run_id": null, "backfill_finished": false}'::jsonb
    and (w #>> '{state,runs}')::int = 4605, w::text);
  perform _m045_tests.ok('record (none open): with the index, no sequential scan of ashby_progress_runs, and the index is scanned',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);
end $$;

-- 3b. One backfill open (an admin's backfill is running).
insert into screening_v2.ashby_progress_runs (started_at, finished_at, checked, changed, errors_by_code, mode)
values ('2031-03-10 05:00:00+00', null, 0, 0, '{}'::jsonb, 'backfill');

analyze screening_v2.ashby_progress_runs;

do $$
declare
  v_open  uuid := (select id from screening_v2.ashby_progress_runs where mode = 'backfill' and finished_at is null);
  v_state text := 'select _m045_tests.ashby_state()';
  v_claim text := $q$select screening_v2.claim_ashby_progress_due(50, 180, 0, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  v_start text := $q$select screening_v2.start_ashby_progress_backfill('7f181000-0000-4000-8000-000000000001'::uuid,
                     '2031-03-10 06:00:00+00'::timestamptz)$q$;
  v_view  text := $q$select screening_v2.ashby_progress_overview('2031-03-10 06:00:00+00'::timestamptz, 86400)$q$;
  v_rec   text := $q$select screening_v2.record_ashby_progress_run('2031-03-10 05:59:00+00'::timestamptz,
                     '2031-03-10 05:59:30+00'::timestamptz, 3, 1, '{}'::jsonb, '2031-03-10 06:00:00+00'::timestamptz)$q$;
  -- The close rule of record_ashby_progress_run, read independently: the backfill closes when no
  -- covered link's progress row is older than its start.
  v_closes boolean := not exists (
    select 1 from screening_v2.ashby_application_progress p
      join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id
     where p.updated_at <= '2031-03-10 05:00:00+00'::timestamptz);
  wo jsonb;
  w  jsonb;
begin
  perform _m045_tests.open_backfill_plans();

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_claim, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_claim, v_state);
  raise notice 'm045 claim_ashby_progress_due, one open: without the index %, with it %', wo - 'state', w - 'state';
  perform _m045_tests.ok('claim (one open): the same result and the same rows with and without the index',
    w -> 'result' = wo -> 'result' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('claim (one open): answers the open backfill and when it began',
    (w #>> '{result,backfill_open}')::boolean = true
    and (w #>> '{result,backfill_started_at}')::timestamptz = '2031-03-10 05:00:00+00'::timestamptz, w ->> 'result');
  perform _m045_tests.ok('claim (one open): with the index, no sequential scan of ashby_progress_runs, and the index is scanned',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_start, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_start, v_state);
  perform _m045_tests.ok('start backfill (one open): the same result and the same rows with and without the index',
    w -> 'result' = wo -> 'result' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('start backfill (one open): answers already_running with the open run and changes nothing',
    w -> 'result' = jsonb_build_object('status', 'already_running', 'run_id', v_open, 'started_at', '2031-03-10 05:00:00+00'::timestamptz)
    and (w #>> '{state,runs}')::int = 4606, w::text);
  perform _m045_tests.ok('start backfill (one open): with the index, no sequential scan of ashby_progress_runs, and the index is scanned',
    (w ->> 'seq_scans')::int = 0 and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_view, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_view, v_state);
  raise notice 'm045 ashby_progress_overview, one open: without the index % scans, with it % (its other parts read the recent runs)',
    wo ->> 'seq_scans', w ->> 'seq_scans';
  perform _m045_tests.ok('overview (one open): the same answer with and without the index',
    w -> 'result' = wo -> 'result', format('with %s, without %s', w -> 'result', wo -> 'result'));
  perform _m045_tests.ok('overview (one open): reports the open backfill and when it began, and the open-backfill read uses the index',
    (w #>> '{result,open_backfill,started_at}')::timestamptz = '2031-03-10 05:00:00+00'::timestamptz
    and (w ->> 'index_scans')::int >= 1, (w - 'state')::text);

  wo := _m045_tests.run('idx_ashby_progress_runs_open_backfill', true,  'screening_v2.ashby_progress_runs'::regclass, v_rec, v_state);
  w  := _m045_tests.run('idx_ashby_progress_runs_open_backfill', false, 'screening_v2.ashby_progress_runs'::regclass, v_rec, v_state);
  raise notice 'm045 record_ashby_progress_run, one open: without the index %, with it %', wo - 'state', w - 'state';
  perform _m045_tests.ok('record (one open): the same result (but its new run id) and the same rows with and without the index',
    (w -> 'result') - 'run_id' = (wo -> 'result') - 'run_id' and w -> 'state' = wo -> 'state', format('with %s, without %s', w, wo));
  perform _m045_tests.ok('record (one open): records the pass and closes the backfill exactly when every covered link was read since it began',
    (w #>> '{result,status}') = 'ok' and (w #>> '{result,run_id}') is not null
    and (w #>> '{result,backfill_finished}')::boolean = v_closes
    and (w #>> '{state,runs}')::int = 4607, w::text);
end $$;

do $$
declare n integer;
begin
  select count(*) into n from _m045_tests.passed;
  raise notice 'm045 indexes: % assertions passed', n;
end $$;

rollback;
