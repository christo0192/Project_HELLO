-- 0190 (M045 S12): the Business impact read model, MEASURED at a chosen size, never on production.
-- Answers the design's open question Q10 with the planner's own words, shows whether the two
-- indexes impact_facts_arm creates are used, and times a page view's paths so the owner can decide
-- whether arming pays at a given size.
--
-- NOT part of the CI chain. Run it by hand on a throwaway database with every migration applied
-- (the local stack of scripts/supabase-test.sh, or the PGlite harness):
--
--   psql "$THROWAWAY_DB_URL" -v ON_ERROR_STOP=1 -v n=5000 -f app/supabase/tests/impact_application_facts_scale.sql
--
-- (n defaults to 5,000 where psql variables are not available; set impf.n to change it.)
--
-- ONE transaction, rolled back. Seeds n applications on one mapping, each with a candidate, two stage
-- intervals, a progress row, an engagement with its session and one attempt, and an assessment, then
-- prints:
--   Q10    the plan of `select * from v_ashby_application_impact where application_link_id = any(200 ids)`
--          and whether the id filter reached the links scan inside the view (it does not);
--   INDEX  the plan of impact_application_compute's body for the same 200 ids, unarmed (no refresh
--          indexes) and armed (with them);
--   timings (ms): the whole view; impact_summary over the view; arm; the first drain; one idle claim
--          (what an armed page view pays before reading when nothing changed); one claim + apply of 20
--          changed applications; impact_summary_v2 over the facts.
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

-- The plan's text; with p_grep, only the lines that match (plus the label).
create function pg_temp.plan(p_label text, p_sql text, p_grep text default null) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (analyze, costs off, timing off, summary off) ' || p_sql loop
    if p_grep is null or r."QUERY PLAN" ~ p_grep then v := v || r."QUERY PLAN" || E'\n'; end if;
  end loop;
  raise notice 'PLAN %:%', p_label, E'\n' || v;
  return v;
end;
$$;

do $$
declare
  n integer := coalesce(nullif(current_setting('impf.n', true), '')::integer, 5000);
  admin uuid := md5('impf-scale:admin')::uuid;
  role_s uuid := md5('impf-scale:role')::uuid;
  map_s uuid := md5('impf-scale:map')::uuid;
  ids uuid[];
  v_plan text;
  v_src text;
  r jsonb;
  t0 timestamptz;
begin
  raise notice 'SCALE size: % applications', n;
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
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  select md5('impf-scale:sess:' || g)::uuid, md5('impf-scale:cand:' || g)::uuid, role_s, 'live', 'livekit',
         'impf-scale-call-' || g, 'created'
    from generate_series(1, n) g;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, cycle_number, terminal_at, session_id)
  select md5('impf-scale:eng:' || g)::uuid, md5('impf-scale:link:' || g)::uuid, md5('impf-scale:cand:' || g)::uuid,
         role_s, 'completed', 1, timestamptz '2026-11-01', md5('impf-scale:sess:' || g)::uuid
    from generate_series(1, n) g;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, prior_engagement_state, admitted_at, answered_at, ended_at)
  select md5('impf-scale:eng:' || g)::uuid, 1, 0, 'initial', 'ended', 'completed', date '2026-09-02', 'eligible',
         timestamptz '2026-09-02' + make_interval(mins => g), timestamptz '2026-09-02' + make_interval(mins => g, secs => 20),
         timestamptz '2026-09-02' + make_interval(mins => g + 5)
    from generate_series(1, n) g;
  insert into screening_v2.assessments
    (id, session_id, candidate_id, source, recommendation, scoring_status, overall_score, provenance, created_at)
  select md5('impf-scale:asmt:' || g)::uuid, md5('impf-scale:sess:' || g)::uuid, md5('impf-scale:cand:' || g)::uuid,
         'phone', (array['advance', 'hold', 'reject'])[1 + g % 3], 'complete', 60 + g % 30,
         '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"impf-scale","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
         timestamptz '2026-09-03' + make_interval(mins => g)
    from generate_series(1, n) g;
  analyze screening_v2.ashby_application_links, screening_v2.ashby_application_stage_intervals,
          screening_v2.ashby_application_progress, screening_v2.phone_engagements, screening_v2.phone_call_attempts,
          screening_v2.candidates, screening_v2.call_sessions, screening_v2.assessments;
  if exists (select 1 from screening_v2.impact_application_dirty) then
    raise exception 'SCALE: the unarmed seed wrote marks';
  end if;
  raise notice 'SCALE unarmed seed of % applications wrote 0 marks', n;

  ids := array(select md5('impf-scale:link:' || g)::uuid from generate_series(1, n, greatest(1, n / 200)) g limit 200);

  -- Q10: does the outer id filter reach the links scan inside the view?
  v_plan := pg_temp.plan('Q10 view filtered by 200 ids',
    format('select * from screening_v2.v_ashby_application_impact where application_link_id = any(%L::uuid[])', ids),
    'CTE lk|on ashby_application_links|on ashby_application_stage_intervals |on phone_call_attempts');
  if v_plan !~ 'CTE lk' then
    raise exception 'Q10 CHANGED: the view''s lk CTE is no longer materialised; read the plan';
  end if;

  select p.prosrc into v_src from pg_proc p where p.oid = 'screening_v2.impact_application_compute(uuid[])'::regprocedure;
  execute 'prepare _impf_compute(uuid[]) as ' || replace(v_src, 'p_ids', '$1');
  perform pg_temp.plan('INDEX compute for 200 ids, UNARMED', format('execute _impf_compute(%L::uuid[])', ids),
    'on assessments|on phone_engagements|on ashby_application_links l');

  perform pg_temp.ms('whole view', 'select count(*) from screening_v2.v_ashby_application_impact');
  perform pg_temp.ms('page view today: impact_summary (view), default window',
    $q$select screening_v2.impact_summary(null, null, null, true, timestamptz '2026-11-10 06:30:00+00')$q$);

  t0 := clock_timestamp();
  r := screening_v2.impact_facts_arm();
  raise notice 'SCALE arm: % ms %', round(extract(epoch from clock_timestamp() - t0) * 1000, 1), r;
  analyze screening_v2.phone_engagements, screening_v2.assessments;
  deallocate _impf_compute;
  execute 'prepare _impf_compute(uuid[]) as ' || replace(v_src, 'p_ids', '$1');
  perform pg_temp.plan('INDEX compute for 200 ids, ARMED', format('execute _impf_compute(%L::uuid[])', ids),
    'on assessments|on phone_engagements|on ashby_application_links l');
  deallocate _impf_compute;

  perform pg_temp.ms('first drain of every application', $q$
    do $d$ declare c jsonb; begin
      loop
        c := screening_v2.impact_facts_claim(200, 60, 200);
        exit when c->>'token' is null;
        perform screening_v2.impact_facts_apply((c->>'token')::uuid);
      end loop;
    end $d$ $q$);
  perform pg_temp.ms('armed page view, nothing changed: one idle claim', 'select screening_v2.impact_facts_claim(200, 60, 200)');
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '1 hour'
   where application_link_id = any(ids[1:20]);
  perform pg_temp.ms('armed page view after 20 changes: claim + apply', $q$
    do $d$ declare c jsonb; begin
      c := screening_v2.impact_facts_claim(200, 60, 200);
      perform screening_v2.impact_facts_apply((c->>'token')::uuid);
    end $d$ $q$);
  perform pg_temp.ms('armed page view read: impact_summary_v2 (facts), default window',
    $q$select screening_v2.impact_summary_v2(null, null, null, true, timestamptz '2026-11-10 06:30:00+00')$q$);
  r := screening_v2.impact_facts_compare();
  raise notice 'SCALE compare: %', r;
  if (r->>'mismatched_rows')::integer <> 0 or (r->>'missing')::integer <> 0 or (r->>'extra')::integer <> 0 then
    raise exception 'SCALE: the drained facts differ from the view: %', r;
  end if;
end;
$$;

rollback;
