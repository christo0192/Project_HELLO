-- 0188 and 0189 (M045 S9): the Candidates list read model at 300,000 candidates (design 3k), MEASURED, never
-- on production.
--
-- NOT part of the CI chain (it seeds 300,000 candidates and about 1 M source rows and takes
-- minutes). Run it by hand on a throwaway database with every migration applied, for example the
-- local Supabase stack of scripts/supabase-test.sh or a seeded copy:
--
--   psql "$THROWAWAY_DB_URL" -v ON_ERROR_STOP=1 -f app/supabase/tests/candidate_list_facts_scale.sql
--
-- Everything runs in ONE transaction that is rolled back. It prints one NOTICE per measurement
-- (milliseconds) and asserts the budgets design 3k and 3m set; a budget miss raises, so the run
-- fails loudly rather than reporting a slow number as a pass:
--   * one drift range of 2,000 candidates          (budget  1,000 ms; the hourly pass is 150 of them)
--   * the whole drift pass over 300,000            (reported; ASSUMED 1 to 3 s per 100,000 in 3m)
--   * the cube rebuild over 300,000 facts          (budget  3,000 ms)
--   * a facets read from the cube, no search       (budget     30 ms)
--   * a claim of 200 marks with stamps              (budget    500 ms)
--   * an apply of 200 rows                          (budget    500 ms)
--   * page 1 and page 200 of the default order      (budgets 20 ms and 100 ms)
-- Synthetic data only: no names beyond "scale <n>", no emails, no numbers.

begin;

set local statement_timeout = '30min';

create temporary table _scale_t (label text primary key, ms numeric) on commit drop;

create function pg_temp.measure(p_label text, p_sql text, p_budget_ms numeric default null)
returns numeric language plpgsql as $$
declare
  t0 timestamptz := clock_timestamp();
  ms numeric;
begin
  execute p_sql;
  ms := round(extract(epoch from clock_timestamp() - t0) * 1000, 1);
  insert into _scale_t values (p_label, ms);
  raise notice 'SCALE %: % ms%', p_label, ms, case when p_budget_ms is null then '' else ' (budget ' || p_budget_ms || ')' end;
  if p_budget_ms is not null and ms > p_budget_ms then
    raise exception 'SCALE BUDGET MISSED: % took % ms, budget % ms', p_label, ms, p_budget_ms;
  end if;
  return ms;
end;
$$;

-- Seed without the dirty triggers (the backfill is measured separately below).
alter table screening_v2.candidates disable trigger trg_candidate_list_dirty_ins;
alter table screening_v2.ashby_application_links disable trigger trg_candidate_list_dirty_ins;
alter table screening_v2.phone_engagements disable trigger trg_candidate_list_dirty_ins;
alter table screening_v2.phone_call_attempts disable trigger trg_candidate_list_dirty_ins;
alter table screening_v2.phone_engagements disable trigger trg_phone_engagement_transition;

insert into screening_v2.candidates (id, name, status, created_at)
select ('5c000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'scale ' || n,
       (array['new', 'queued', 'screening', 'screened', 'advanced', 'rejected'])[1 + n % 6],
       timestamptz '2026-01-01' + make_interval(secs => n * 60)
  from generate_series(1, 300000) n;

insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id)
select ('5d000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'scale-app-' || n,
       ('5c000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
  from generate_series(1, 300000) n;

insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state)
select ('5e000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       ('5d000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       ('5c000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       (array['eligible', 'awaiting_retry', 'completed'])[1 + n % 3]
  from generate_series(1, 300000) n where n % 3 <> 0;

insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, ist_date, prior_engagement_state)
select ('5e000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, k, 0, 'initial', date '2026-01-01' + k, 'eligible'
  from generate_series(1, 300000) n, generate_series(1, 3) k where n % 3 <> 0;

analyze screening_v2.candidates;
analyze screening_v2.ashby_application_links;
analyze screening_v2.phone_engagements;
analyze screening_v2.phone_call_attempts;

-- The backfill (the migration's last data step).
select pg_temp.measure('backfill marks 300,000', 'select screening_v2.candidate_list_mark_all_dirty()');

-- Fill the facts as the refresher would (plain values; the stamps are the real ones).
create temporary table _scale_claim (v jsonb) on commit drop;
select pg_temp.measure('claim 200 marks with stamps',
  'insert into _scale_claim select screening_v2.candidate_list_claim_dirty(200, 600, null)', 500);
select pg_temp.measure('apply 200 rows', $m$
  select screening_v2.candidate_list_apply((v->>'token')::uuid, (v->>'claimed_at')::timestamptz, 1::smallint,
    (select jsonb_agg(jsonb_build_object(
       'candidate_id', c->>'candidate_id', 'created_at', '2026-01-01T00:00:00Z', 'status', 'queued',
       'status_key', 'queued', 'status_key_viewer', 'queued', 'decision_blocked', false, 'in_flight_shell', false,
       'dial_count', 0, 'source_stamp', c->>'source_stamp'))
       from jsonb_array_elements(v->'candidates') c), '{}')
    from _scale_claim
$m$, 500);

-- The rest in bulk (the apply path above is the one measured).
delete from screening_v2.candidate_list_dirty;
insert into screening_v2.candidate_list_facts (candidate_id, role_id, owner_id, created_at, status, status_key,
  status_key_viewer, decision_blocked, latest_score, latest_recommendation, dial_count, in_flight_shell, waiting_since,
  facts_version, source_stamp, source_claimed_at)
select c.id, null, null, c.created_at, c.status, c.status, c.status, false,
       case when n % 4 = 0 then (n % 100) end, case when n % 4 = 0 then 'hold' end, n % 4, false,
       case when c.status in ('new', 'queued', 'screening', 'screened') then c.created_at end,
       1, s.source_stamp, now()
  from (select c.*, row_number() over (order by c.id) as n from screening_v2.candidates c
         where c.id::text like '5c000000-%') c
  join screening_v2.candidate_list_source_stamps(array(select id from screening_v2.candidates where id::text like '5c000000-%')) s
    on s.candidate_id = c.id
on conflict (candidate_id) do nothing;
analyze screening_v2.candidate_list_facts;

select pg_temp.measure('one drift range of 2,000', 'select screening_v2.candidate_list_drift(null, 2000, 1::smallint)', 1000);

do $$
declare
  r jsonb;
  cur uuid := null;
  t0 timestamptz := clock_timestamp();
  checked integer := 0;
begin
  loop
    r := screening_v2.candidate_list_drift(cur, 2000, 1::smallint);
    checked := checked + (r->>'checked')::int;
    cur := (r->>'next_after')::uuid;
    exit when cur is null;
  end loop;
  raise notice 'SCALE whole drift pass over % candidates: % ms', checked,
    round(extract(epoch from clock_timestamp() - t0) * 1000, 1);
end;
$$;

select pg_temp.measure('cube rebuild over 300,000 facts', 'select screening_v2.candidate_list_cube_rebuild()', 3000);
select pg_temp.measure('facets from the cube (status counts)',
  'select status_key, sum(n) from screening_v2.candidate_list_cube_totals group by status_key', 30);
select pg_temp.measure('page 1, default order',
  'select candidate_id from screening_v2.candidate_list_facts order by in_flight_shell, created_at desc, candidate_id limit 10', 20);
select pg_temp.measure('page 200, default order',
  'select candidate_id from screening_v2.candidate_list_facts order by in_flight_shell, created_at desc, candidate_id offset 1990 limit 10', 100);

do $$
begin
  raise notice 'SCALE: % measurements, all within budget', (select count(*) from _scale_t);
end;
$$;

rollback;
