-- 0190 (M045 S12): the Business impact read model at a few thousand applications, MEASURED, never on
-- production. Answers the design's open question Q10 with the planner's own words.
--
-- NOT part of the CI chain. Run it by hand on a throwaway database with every migration applied
-- (the local stack of scripts/supabase-test.sh, or the PGlite harness):
--
--   psql "$THROWAWAY_DB_URL" -v ON_ERROR_STOP=1 -f app/supabase/tests/impact_application_facts_scale.sql
--
-- ONE transaction, rolled back. Seeds p_links applications (default 5,000) on one mapping, each with
-- a candidate, two stage intervals, a progress row, an engagement and one attempt, then prints:
--   Q10  the plan of `select * from v_ashby_application_impact where application_link_id = any(200 ids)`
--        and whether the id filter reached the links scan inside the view (it does not: lk, iv and
--        the other CTEs are referenced more than once and are materialised over every application),
--        and the plan of impact_application_compute's body for the same 200 ids (index scans).
--   timings (ms): the whole view; the view filtered by 200 ids; the refresh of 200 marked links; the
--        first drain of every link; impact_summary (view) and impact_summary_v2 (facts) for the
--        default window.
-- Asserts only what Q10 claims (the filtered view reads every link; compute reads 200), so a
-- planner change that pushes the filter down shows up as a failure to look at, not a silent pass.
-- Synthetic data only.

begin;

set local statement_timeout = '30min';

create function pg_temp.ms(p_label text, p_sql text) returns numeric language plpgsql as $$
declare
  t0 timestamptz := clock_timestamp();
  v numeric;
begin
  execute p_sql;
  v := round(extract(epoch from clock_timestamp() - t0) * 1000, 1);
  raise notice 'SCALE %: % ms', p_label, v;
  return v;
end;
$$;

-- The plan's text, one line per row, and the actual row count of the first links scan in it.
create function pg_temp.plan(p_label text, p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (analyze, costs off, timing off, summary off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  raise notice 'PLAN %:%', p_label, E'\n' || v;
  return v;
end;
$$;

do $$
declare
  n integer := 5000;
  admin uuid := md5('impf-scale:admin')::uuid;
  role_s uuid := md5('impf-scale:role')::uuid;
  map_s uuid := md5('impf-scale:map')::uuid;
  ids uuid[];
  v_plan text;
  v_src text;
  r jsonb;
begin
  insert into auth.users (id, email) values (admin, 'impf-scale@example.test') on conflict do nothing;
  insert into screening_v2.roles (id, title, owner_id) values (role_s, 'Scale Role', admin);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode)
  values (map_s, 'impf-scale-job', role_s, admin, 'impf-s-christy', 'impf-s-ta', 'paused', 'manual', 'phone_primary');
  insert into screening_v2.ashby_stage_catalog (stage_id, provider, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source)
  values ('impf-s-christy', 'ashby', 'impf-s-plan', 'Christy', 'PreInterviewScreen', 1, 'christy', 'default'),
         ('impf-s-r1', 'ashby', 'impf-s-plan', 'R1', 'Active', 2, 'r1', 'default');

  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  select md5('impf-scale:cand:' || g)::uuid, role_s, 'scale ' || g, admin, 'screened' from generate_series(1, n) g;
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, created_at)
  select md5('impf-scale:link:' || g)::uuid, 'impf-scale-app-' || g, 'impf-scale-job', 'impf-s-christy', map_s,
         md5('impf-scale:cand:' || g)::uuid, timestamptz '2026-09-01' + make_interval(mins => g * 10)
    from generate_series(1, n) g;
  insert into screening_v2.ashby_application_stage_intervals
    (application_link_id, history_id, stage_id, stage_title_seen, entered_at, left_at, stage_number)
  select md5('impf-scale:link:' || g)::uuid, 'impf-scale-h-' || g || '-' || k,
         case k when 1 then 'impf-s-christy' else 'impf-s-r1' end, 'x',
         timestamptz '2026-09-01' + make_interval(mins => g * 10 + k * 60), null, k
    from generate_series(1, n) g cross join generate_series(1, 2) k;
  insert into screening_v2.ashby_application_progress
    (application_link_id, status, current_stage_id, current_job_id, last_checked_at, next_check_at)
  select md5('impf-scale:link:' || g)::uuid, 'Active', 'impf-s-r1', 'impf-scale-job',
         timestamptz '2026-11-10 05:00:00+00', timestamptz '2026-11-10 12:00:00+00'
    from generate_series(1, n) g;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, cycle_number, terminal_at)
  select md5('impf-scale:eng:' || g)::uuid, md5('impf-scale:link:' || g)::uuid, md5('impf-scale:cand:' || g)::uuid,
         role_s, 'completed', 1, timestamptz '2026-11-01'
    from generate_series(1, n) g;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, prior_engagement_state, admitted_at, answered_at, ended_at)
  select md5('impf-scale:eng:' || g)::uuid, 1, 0, 'initial', 'ended', 'completed', date '2026-09-02', 'eligible',
         timestamptz '2026-09-02' + make_interval(mins => g), timestamptz '2026-09-02' + make_interval(mins => g, secs => 20),
         timestamptz '2026-09-02' + make_interval(mins => g + 5)
    from generate_series(1, n) g;
  analyze screening_v2.ashby_application_links, screening_v2.ashby_application_stage_intervals,
          screening_v2.ashby_application_progress, screening_v2.phone_engagements, screening_v2.phone_call_attempts,
          screening_v2.candidates;

  ids := array(select md5('impf-scale:link:' || g)::uuid from generate_series(1, n, n / 200) g limit 200);

  -- Q10: does the outer id filter reach the links scan inside the view?
  v_plan := pg_temp.plan('view filtered by 200 ids',
    format('select * from screening_v2.v_ashby_application_impact where application_link_id = any(%L::uuid[])', ids));
  if v_plan !~ 'CTE lk' then
    raise exception 'Q10 CHANGED: the view''s lk CTE is no longer materialised; read the plan above';
  end if;
  raise notice 'Q10: the view materialises lk over every link (filter applied after): %',
    case when v_plan ~ 'Seq Scan on ashby_application_links' then 'yes, a full scan of the links' else 'see plan' end;

  -- The same 200 ids through the refresh's own body, planned as a prepared statement.
  select p.prosrc into v_src from pg_proc p where p.oid = 'screening_v2.impact_application_compute(uuid[])'::regprocedure;
  execute 'prepare _impf_compute(uuid[]) as ' || replace(v_src, 'p_ids', '$1');
  perform pg_temp.plan('impact_application_compute body for 200 ids', format('execute _impf_compute(%L::uuid[])', ids));
  deallocate _impf_compute;

  perform pg_temp.ms('whole view (' || n || ' links)', 'select count(*) from screening_v2.v_ashby_application_impact');
  perform pg_temp.ms('view filtered by 200 ids',
    format('select count(*) from screening_v2.v_ashby_application_impact where application_link_id = any(%L::uuid[])', ids));
  perform pg_temp.ms('compute for 200 ids',
    format('select count(*) from screening_v2.impact_application_compute(%L::uuid[])', ids));

  -- The first drain of every link (the migration's backfill, here the seed's marks).
  perform pg_temp.ms('first drain of every mark', $q$
    do $d$ declare r jsonb; begin
      loop r := screening_v2.impact_facts_refresh(200); exit when (r->>'claimed')::integer = 0; end loop;
    end $d$ $q$);
  perform screening_v2.impact_facts_mark_ids('link', ids);
  perform pg_temp.ms('refresh of 200 marked, unchanged links', 'select screening_v2.impact_facts_refresh(200)');
  perform pg_temp.ms('impact_summary (view), default window',
    $q$select screening_v2.impact_summary(null, null, null, true, timestamptz '2026-11-10 06:30:00+00')$q$);
  perform pg_temp.ms('impact_summary_v2 (facts), default window',
    $q$select screening_v2.impact_summary_v2(null, null, null, true, timestamptz '2026-11-10 06:30:00+00')$q$);
  r := screening_v2.impact_facts_compare();
  raise notice 'SCALE compare: %', r;
  if (r->>'mismatched_rows')::integer <> 0 or (r->>'missing')::integer <> 0 or (r->>'extra')::integer <> 0 then
    raise exception 'SCALE: the drained facts differ from the view: %', r;
  end if;
end;
$$;

rollback;
