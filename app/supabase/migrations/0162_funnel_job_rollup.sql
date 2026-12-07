-- 0162 (the Dashboard's Screening numbers filter by Ashby job; owner 2026-12-07: "change it this
-- dropdown from agents wise to the ashby job wise in all the dropdowns in the candidate, dashboard,
-- buisness impact, pages if they are there").
--
-- The Dashboard's "Screening" scoreboard reads the stored rollup funnel_stage_daily, whose grain is
-- (cohort_day, role_id) (0090; five more columns in 0098). There is no job anywhere in it, so two
-- Ashby jobs mapped to one HELLO role (an India job and a US job on one role) cannot be told apart.
-- This migration adds the job grain NEXT TO the role grain:
--
--   §1 screening_v2.funnel_stage_daily_job: a NEW table with exactly the counters of
--      funnel_stage_daily as it stands after 0098 (same types, defaults and non-negative checks),
--      keyed (cohort_day, job_mapping_id), unique NULLS NOT DISTINCT. job_mapping_id NULL is the
--      bucket of candidates and intake events with no Ashby job (a recruiter upload, a candidate
--      whose newest link has no mapping). No foreign key, like role_id on funnel_stage_daily (0090
--      §4 declares none): a mapping that goes never deletes or blocks recorded history.
--      Service-role only (RLS on, no policy), like the role table.
--   §2 screening_v2.v_funnel_candidate_job: the candidate-to-job rule, one row per candidate that
--      has an application link: the job_mapping_id of its NEWEST link (updated_at desc, then id
--      desc), NULL when that link has none. The Candidates page (GET /api/candidates, brief 4 J1)
--      attributes a candidate to the same newest link, so the two pages agree. A separate small
--      view (the 0098 v_funnel_hr_state precedent), so v_funnel_candidate is not restated.
--   §3 screening_v2.rebuild_funnel_stage_daily_job(p_window_start date): deletes and rebuilds the
--      job table from cohort_day p_window_start on (NULL = every day) from the same three views the
--      role rollup reads, each row attributed to a job:
--        * a 'candidate' intake row (v_funnel_intake) to that candidate's job (§2);
--        * an 'ashby_ingestion' intake row to its own application link's mapping;
--        * a 'recruiter_upload' intake failure to NULL (it has no link);
--        * a v_funnel_candidate / v_funnel_hr_state row to its candidate's job (§2).
--      Every event lands in exactly one job bucket of the day it lands on in the role table, so for
--      every day ONE REFRESH rebuilds, each counter summed over the job table equals the same
--      counter summed over the role table (the percentiles excepted; §5 says what holds for the
--      days only the history fill wrote). Callable by its owner only: it takes no lock itself,
--      so it runs inside refresh_funnel_rollup (under its lock) and once in this migration.
--   §4 screening_v2.refresh_funnel_rollup(p_now, p_window_days): lifted in full from 0098 §3 (its
--      newest declaration) by script, byte-identical except three marked hunks (0162-a/b/c): it
--      also rebuilds the job table for the SAME window in the SAME transaction under the SAME lock,
--      and its answer gains `job_rows`. `status`, `rows` and `window_start` are unchanged, and so
--      is every word of the role-table statement and the heartbeat (rows_written stays the role
--      table's count). Same signature, so the grants and every caller stay as they are.
--   §5 History: the job table is filled ONCE for every day from the live views. It is a new empty
--      table, so nothing recorded is overwritten; funnel_stage_daily is not touched. Guarded on the
--      table being empty, so a re-run of this file never rewrites what a refresh wrote since.
--
-- Rollback: drop the table, the view and the function, and re-run 0098 §3. Every existing reader
-- of funnel_stage_daily (the admin funnel, Pipeline by role, the role filter, the legacy-column
-- fallback in lib/funnel/summary.ts) is untouched by construction: nothing here alters that table.
--
-- Forward-only and re-runnable: `create table if not exists`, `create ... index if not exists`,
-- `create or replace` view and functions, re-stated grants, the guarded history fill.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. funnel_stage_daily_job, the stored daily rollup by Ashby job
-- ---------------------------------------------------------------------------------------------
-- Column for column funnel_stage_daily after 0098 (0090 §4 plus 0098 §2), in the same order, with
-- role_id replaced by job_mapping_id. The two CHECKs carry the same conditions as
-- chk_funnel_stage_daily_nonneg (0090) and chk_funnel_stage_daily_hr_nonneg (0098).
create table if not exists screening_v2.funnel_stage_daily_job (
  id                       uuid primary key default gen_random_uuid(),
  cohort_day               date not null,
  job_mapping_id           uuid,
  -- resume-parser intake
  entered_parse            integer not null default 0,
  parsed_ok                integer not null default 0,
  needs_review             integer not null default 0,
  parse_failed             integer not null default 0,
  -- candidate-cohort stages
  dialed                   integer not null default 0,
  connected                integer not null default 0,
  consent_passed           integer not null default 0,
  consent_dropped          integer not null default 0,
  answered_ge1             integer not null default 0,
  scored                   integer not null default 0,
  qualified                integer not null default 0,
  on_hold                  integer not null default 0,
  disqualified             integer not null default 0,
  human_review             integer not null default 0,
  reached_reference_check  integer not null default 0,
  -- call economics + timing
  attempts_total           integer not null default 0,
  connects_total           integer not null default 0,
  total_call_seconds       bigint  not null default 0,
  median_ttfc_sec          numeric,
  p95_ttfc_sec             numeric,
  refreshed_at             timestamptz not null default now(),
  -- HR disposition + the candidate denominator (0098 §2)
  hr_qualified             integer not null default 0,
  hr_disqualified          integer not null default 0,
  hr_awaiting              integer not null default 0,
  hr_unknown               integer not null default 0,
  candidates_total         integer not null default 0,
  constraint chk_funnel_stage_daily_job_nonneg check (
    entered_parse >= 0 and parsed_ok >= 0 and needs_review >= 0 and parse_failed >= 0
    and dialed >= 0 and connected >= 0 and consent_passed >= 0 and consent_dropped >= 0
    and answered_ge1 >= 0 and scored >= 0 and qualified >= 0 and on_hold >= 0
    and disqualified >= 0 and human_review >= 0 and reached_reference_check >= 0
    and attempts_total >= 0 and connects_total >= 0 and total_call_seconds >= 0),
  constraint chk_funnel_stage_daily_job_hr_nonneg check (
    hr_qualified >= 0 and hr_disqualified >= 0 and hr_awaiting >= 0
    and hr_unknown >= 0 and candidates_total >= 0)
);

-- At most one row per (cohort_day, job_mapping_id), the NULL bucket a single value, as
-- uq_funnel_stage_daily_grain is for the role table. It also serves the summary's paged read in
-- (cohort_day, job_mapping_id) order.
create unique index if not exists uq_funnel_stage_daily_job_grain
  on screening_v2.funnel_stage_daily_job (cohort_day, job_mapping_id) nulls not distinct;
create index if not exists idx_funnel_stage_daily_job_mapping
  on screening_v2.funnel_stage_daily_job (job_mapping_id);

comment on table screening_v2.funnel_stage_daily_job is
  'Stored daily funnel rollup, grain (cohort_day, job_mapping_id): the counters of '
  'funnel_stage_daily by Ashby job mapping instead of by role (0162). job_mapping_id NULL is the '
  'bucket with no Ashby job. A candidate counts under the mapping of its NEWEST application link '
  '(v_funnel_candidate_job). Recomputed by screening_v2.refresh_funnel_rollup over the same '
  'trailing window as funnel_stage_daily, in the same transaction, so for every day a refresh '
  'rebuilt, each counter summed over this table equals the same counter summed over '
  'funnel_stage_daily (percentiles excepted). Days older than the first refresh after 0162 were '
  'filled once from the live views and can be ahead of the role table, whose rows froze when '
  'each day left the window. No foreign key: a mapping that goes never deletes history. Counts + timings only; '
  'no PII. Read via the funnel summary API with job_id.';

alter table screening_v2.funnel_stage_daily_job enable row level security;
revoke all on screening_v2.funnel_stage_daily_job from anon, authenticated, public;
grant all privileges on screening_v2.funnel_stage_daily_job to service_role;

-- ---------------------------------------------------------------------------------------------
-- §2. v_funnel_candidate_job, the candidate-to-job rule
-- ---------------------------------------------------------------------------------------------
-- The NEWEST link decides, whatever its mapping: a link whose job_mapping_id is NULL (its mapping
-- deleted, FK ON DELETE SET NULL) does not fall through to an older link's mapping. That is the
-- Candidates page's rule (routes/candidates.ts jobMappingByCandidate), so a job shows the same
-- candidates on both pages. `id desc` makes a tie on updated_at deterministic. Every provider is
-- 'ashby' (chk_ashby_application_links_provider), so none is filtered. A candidate with no link
-- has no row here and counts under NULL. idx_ashby_application_links_candidate (0029) serves it.
create or replace view screening_v2.v_funnel_candidate_job
  with (security_invoker = true) as
  select distinct on (l.candidate_id)
         l.candidate_id,
         l.job_mapping_id
    from screening_v2.ashby_application_links l
   where l.candidate_id is not null
   order by l.candidate_id, l.updated_at desc, l.id desc;

comment on view screening_v2.v_funnel_candidate_job is
  'One row per candidate that has an Ashby application link: the job_mapping_id of its NEWEST '
  'link (updated_at desc, then id desc), NULL when that link has none. The candidate-to-job rule '
  'of funnel_stage_daily_job (0162), the same rule as the Candidates page. Ids only, no PII.';

revoke all on screening_v2.v_funnel_candidate_job from anon, authenticated, public;
grant select on screening_v2.v_funnel_candidate_job to service_role;

-- ---------------------------------------------------------------------------------------------
-- §3. rebuild_funnel_stage_daily_job, the job table's delete-then-insert
-- ---------------------------------------------------------------------------------------------
-- The three CTEs are 0098 §3's, each with its rows attributed to a job instead of grouped by
-- role_id, and the final select and its joins are 0098's with role_id read as job_mapping_id. The
-- window filter is 0098's `>= v_window_start`, with NULL meaning every day (§5).
--
-- Intake attribution reads v_funnel_intake by name, so the 0144 public-booking hunk (and any later
-- one) reaches it. entity_id is the text of the candidate's id or the ingestion's id, so the joins
-- compare text, each one gated on its entity_kind.
--
-- No lock here: the only callers are refresh_funnel_rollup, which holds the advisory lock, and §5,
-- which runs before any refresh can see the table. Owner-only (revoked from every role, including
-- service_role, which the 0001 default privileges would otherwise grant), so nothing can rebuild
-- the table outside that lock.
create or replace function screening_v2.rebuild_funnel_stage_daily_job(p_window_start date)
returns integer
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_rows integer;
begin
  delete from screening_v2.funnel_stage_daily_job
   where p_window_start is null or cohort_day >= p_window_start;

  insert into screening_v2.funnel_stage_daily_job (
    cohort_day, job_mapping_id,
    entered_parse, parsed_ok, needs_review, parse_failed,
    dialed, connected, consent_passed, consent_dropped, answered_ge1,
    scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
    attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
    hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
  )
  with intake as (
    select (fi.occurred_at)::date as day,
           -- A parsed candidate: its job. An Ashby ingestion awaiting review: its own link's
           -- mapping. A recruiter sync-upload failure: no link, so NULL.
           case fi.entity_kind
             when 'candidate'       then cj.job_mapping_id
             when 'ashby_ingestion' then il.job_mapping_id
           end                                                 as job_mapping_id,
           count(*)                                            as entered_parse,
           count(*) filter (where fi.outcome = 'parsed')       as parsed_ok,
           count(*) filter (where fi.outcome = 'needs_review') as needs_review,
           count(*) filter (where fi.outcome = 'failed')       as parse_failed
    from screening_v2.v_funnel_intake fi
    left join screening_v2.v_funnel_candidate_job cj
      on fi.entity_kind = 'candidate' and cj.candidate_id::text = fi.entity_id
    left join screening_v2.ashby_resume_ingestions ri
      on fi.entity_kind = 'ashby_ingestion' and ri.id::text = fi.entity_id
    left join screening_v2.ashby_application_links il
      on il.id = ri.application_link_id
    where p_window_start is null or (fi.occurred_at)::date >= p_window_start
    group by 1, 2
  ),
  cohort as (
    select v.cohort_day as day, cj.job_mapping_id,
           count(*)                                            as candidates_total,
           count(*) filter (where v.dialed)                    as dialed,
           count(*) filter (where v.connected)                 as connected,
           count(*) filter (where v.consent_passed)            as consent_passed,
           count(*) filter (where v.consent_dropped)           as consent_dropped,
           count(*) filter (where v.answered_ge1)              as answered_ge1,
           count(*) filter (where v.scored)                    as scored,
           count(*) filter (where v.qualified)                 as qualified,
           count(*) filter (where v.on_hold)                   as on_hold,
           count(*) filter (where v.disqualified)              as disqualified,
           count(*) filter (where v.human_review)              as human_review,
           count(*) filter (where v.reached_reference_check)   as reached_reference_check,
           coalesce(sum(v.attempts_total), 0)                  as attempts_total,
           coalesce(sum(v.connects_total), 0)                  as connects_total,
           coalesce(sum(v.total_call_seconds), 0)              as total_call_seconds,
           percentile_cont(0.5)  within group (order by v.time_to_first_connect_sec)  as median_ttfc_sec,
           percentile_cont(0.95) within group (order by v.time_to_first_connect_sec)  as p95_ttfc_sec
    from screening_v2.v_funnel_candidate v
    left join screening_v2.v_funnel_candidate_job cj on cj.candidate_id = v.candidate_id
    where p_window_start is null or v.cohort_day >= p_window_start
    group by 1, 2
  ),
  hr as (
    select h.cohort_day as day, cj.job_mapping_id,
           count(*) filter (where h.hr_state = 'qualified')    as hr_qualified,
           count(*) filter (where h.hr_state = 'disqualified') as hr_disqualified,
           count(*) filter (where h.hr_state = 'awaiting')     as hr_awaiting,
           count(*) filter (where h.hr_state = 'unknown')      as hr_unknown
    from screening_v2.v_funnel_hr_state h
    left join screening_v2.v_funnel_candidate_job cj on cj.candidate_id = h.candidate_id
    where p_window_start is null or h.cohort_day >= p_window_start
    group by 1, 2
  )
  select
    coalesce(i.day, ch.day),
    coalesce(i.job_mapping_id, ch.job_mapping_id),
    coalesce(i.entered_parse, 0), coalesce(i.parsed_ok, 0),
    coalesce(i.needs_review, 0), coalesce(i.parse_failed, 0),
    coalesce(ch.dialed, 0), coalesce(ch.connected, 0), coalesce(ch.consent_passed, 0),
    coalesce(ch.consent_dropped, 0), coalesce(ch.answered_ge1, 0),
    coalesce(ch.scored, 0), coalesce(ch.qualified, 0), coalesce(ch.on_hold, 0),
    coalesce(ch.disqualified, 0), coalesce(ch.human_review, 0),
    coalesce(ch.reached_reference_check, 0),
    coalesce(ch.attempts_total, 0), coalesce(ch.connects_total, 0),
    coalesce(ch.total_call_seconds, 0), ch.median_ttfc_sec, ch.p95_ttfc_sec,
    coalesce(hr.hr_qualified, 0), coalesce(hr.hr_disqualified, 0), coalesce(hr.hr_awaiting, 0),
    coalesce(hr.hr_unknown, 0), coalesce(ch.candidates_total, 0)
  from intake i
  full outer join cohort ch
    on i.day = ch.day and i.job_mapping_id is not distinct from ch.job_mapping_id
  -- LEFT, as in 0098: every HR row derives from `candidates`, exactly like `cohort`. The one kind
  -- of candidate v_funnel_hr_state has and v_funnel_candidate leaves out (a public booking import,
  -- 0144) has no non-R1 assessment, so its hr_state is NULL and it counts in no HR column.
  left join hr
    on hr.day = coalesce(i.day, ch.day)
   and hr.job_mapping_id is not distinct from coalesce(i.job_mapping_id, ch.job_mapping_id);

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

comment on function screening_v2.rebuild_funnel_stage_daily_job(date) is
  'Deletes and rebuilds screening_v2.funnel_stage_daily_job from cohort_day p_window_start on '
  '(NULL = every day) from v_funnel_intake, v_funnel_candidate and v_funnel_hr_state, each row '
  'attributed to a job (v_funnel_candidate_job; an Ashby ingestion by its own link; a recruiter '
  'upload failure to NULL). Returns the rows written. Takes no lock: owner-only, called by '
  'refresh_funnel_rollup under its advisory lock and once by migration 0162.';

revoke all on function screening_v2.rebuild_funnel_stage_daily_job(date)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- §4. refresh_funnel_rollup rebuilds both tables
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0098 §3 by script, byte-identical except three marked hunks:
--   0162-a declares v_job_rows;
--   0162-b rebuilds the job table for the same window, after the role table and before the
--          heartbeat, so a failure in either rolls both back and the heartbeat never claims a pass
--          that did not happen; the `busy` return above them still does no work at all;
--   0162-c adds `job_rows` to the answer. `status`, `rows` and `window_start` keep their values.
-- Callers of the answer: lib/funnel/runtime.ts (reads status and rows) and POST
-- /api/admin/funnel/refresh (reads status, passes the object through as `result`); neither reads a
-- key it does not know, so an added key changes nothing for them.
create or replace function screening_v2.refresh_funnel_rollup(
  p_now         timestamptz default now(),
  p_window_days integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_window_start date := (p_now - make_interval(days => greatest(1, least(p_window_days, 3650))))::date;
  v_rows integer;
  -- ▼ 0162-a the job table's row count
  v_job_rows integer;
  -- ▲ 0162-a
begin
  if not pg_try_advisory_xact_lock(hashtext('screening_v2.funnel_rollup_refresh')) then
    return jsonb_build_object('status', 'busy');
  end if;

  delete from screening_v2.funnel_stage_daily where cohort_day >= v_window_start;

  insert into screening_v2.funnel_stage_daily (
    cohort_day, role_id,
    entered_parse, parsed_ok, needs_review, parse_failed,
    dialed, connected, consent_passed, consent_dropped, answered_ge1,
    scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
    attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
    hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
  )
  with intake as (
    select (occurred_at)::date as day, role_id,
           count(*)                                          as entered_parse,
           count(*) filter (where outcome = 'parsed')        as parsed_ok,
           count(*) filter (where outcome = 'needs_review')  as needs_review,
           count(*) filter (where outcome = 'failed')        as parse_failed
    from screening_v2.v_funnel_intake
    where (occurred_at)::date >= v_window_start
    group by 1, 2
  ),
  cohort as (
    select cohort_day as day, role_id,
           count(*)                                          as candidates_total,
           count(*) filter (where dialed)                    as dialed,
           count(*) filter (where connected)                 as connected,
           count(*) filter (where consent_passed)            as consent_passed,
           count(*) filter (where consent_dropped)           as consent_dropped,
           count(*) filter (where answered_ge1)              as answered_ge1,
           count(*) filter (where scored)                    as scored,
           count(*) filter (where qualified)                 as qualified,
           count(*) filter (where on_hold)                   as on_hold,
           count(*) filter (where disqualified)              as disqualified,
           count(*) filter (where human_review)              as human_review,
           count(*) filter (where reached_reference_check)   as reached_reference_check,
           coalesce(sum(attempts_total), 0)                  as attempts_total,
           coalesce(sum(connects_total), 0)                  as connects_total,
           coalesce(sum(total_call_seconds), 0)              as total_call_seconds,
           percentile_cont(0.5)  within group (order by time_to_first_connect_sec)  as median_ttfc_sec,
           percentile_cont(0.95) within group (order by time_to_first_connect_sec)  as p95_ttfc_sec
    from screening_v2.v_funnel_candidate
    where cohort_day >= v_window_start
    group by 1, 2
  ),
  hr as (
    select cohort_day as day, role_id,
           count(*) filter (where hr_state = 'qualified')    as hr_qualified,
           count(*) filter (where hr_state = 'disqualified') as hr_disqualified,
           count(*) filter (where hr_state = 'awaiting')     as hr_awaiting,
           count(*) filter (where hr_state = 'unknown')      as hr_unknown
    from screening_v2.v_funnel_hr_state
    where cohort_day >= v_window_start
    group by 1, 2
  )
  select
    coalesce(i.day, ch.day),
    coalesce(i.role_id, ch.role_id),
    coalesce(i.entered_parse, 0), coalesce(i.parsed_ok, 0),
    coalesce(i.needs_review, 0), coalesce(i.parse_failed, 0),
    coalesce(ch.dialed, 0), coalesce(ch.connected, 0), coalesce(ch.consent_passed, 0),
    coalesce(ch.consent_dropped, 0), coalesce(ch.answered_ge1, 0),
    coalesce(ch.scored, 0), coalesce(ch.qualified, 0), coalesce(ch.on_hold, 0),
    coalesce(ch.disqualified, 0), coalesce(ch.human_review, 0),
    coalesce(ch.reached_reference_check, 0),
    coalesce(ch.attempts_total, 0), coalesce(ch.connects_total, 0),
    coalesce(ch.total_call_seconds, 0), ch.median_ttfc_sec, ch.p95_ttfc_sec,
    coalesce(hr.hr_qualified, 0), coalesce(hr.hr_disqualified, 0), coalesce(hr.hr_awaiting, 0),
    coalesce(hr.hr_unknown, 0), coalesce(ch.candidates_total, 0)
  from intake i
  full outer join cohort ch
    on i.day = ch.day and i.role_id is not distinct from ch.role_id
  -- LEFT, not FULL: every HR row derives from `candidates`, exactly like
  -- `cohort`, so its grain keys are a subset. A FULL join here could only ever
  -- introduce a row the cohort side already guarantees.
  left join hr
    on hr.day = coalesce(i.day, ch.day)
   and hr.role_id is not distinct from coalesce(i.role_id, ch.role_id);

  get diagnostics v_rows = row_count;
  -- ▼ 0162-b the job table, same window, same transaction, under the same lock
  v_job_rows := screening_v2.rebuild_funnel_stage_daily_job(v_window_start);
  -- ▲ 0162-b

  -- Stamped on EVERY successful pass, including one that wrote zero rows —
  -- that is the whole point. It is inside the same transaction as the rebuild,
  -- so it can never claim a run that was rolled back, and it is never reached
  -- on the `busy` path above, so it cannot claim a run that did not happen.
  -- `now()`, NOT `p_now`. The parameter is caller-supplied and only defines the
  -- WINDOW; stamping it as the run time lets any caller move the freshness the
  -- dashboard reports. The test harness calls with `now() + 400 days` to reach
  -- an empty window and would otherwise leave a freshness date next year.
  insert into screening_v2.funnel_rollup_runs (id, ran_at, window_start, rows_written)
  values (1, now(), v_window_start, v_rows)
  on conflict (id) do update
    set ran_at = excluded.ran_at,
        window_start = excluded.window_start,
        rows_written = excluded.rows_written;

  return jsonb_build_object(
    'status', 'ok',
    'rows', v_rows,
    -- ▼ 0162-c the job table's rows, an added key
    'job_rows', v_job_rows,
    -- ▲ 0162-c
    'window_start', v_window_start
  );
end;
$$;

revoke all on function screening_v2.refresh_funnel_rollup(timestamptz, integer) from public;
grant execute on function screening_v2.refresh_funnel_rollup(timestamptz, integer) to service_role;

comment on function screening_v2.refresh_funnel_rollup(timestamptz, integer) is
  'Recomputes screening_v2.funnel_stage_daily (by role) and, since 0162, '
  'screening_v2.funnel_stage_daily_job (by Ashby job) for one trailing window (delete+insert, '
  'same transaction), advisory-locked so concurrent replicas do not duplicate work (a losing '
  'caller returns status=busy). Idempotent. Reads the derived views only; writes counts/timings, '
  'never PII. Answers status, rows (the role table), window_start and job_rows.';

-- ---------------------------------------------------------------------------------------------
-- §5. History: every day, once
-- ---------------------------------------------------------------------------------------------
-- From the live views. No source row has been lost to retention (production, 2026-12-07:
-- candidates 628 = 628 and parse events 726 = 726 between the role rollup and the views), so every
-- day can be counted per job. It is NOT guaranteed to equal the role table on days older than the
-- 30-day refresh window: a role row freezes when its day leaves the window, and anything that
-- happened to that cohort afterwards (a later redial, a re-score) is in the live views and so in
-- this fill, but not in the frozen role row. Production, same day: 3 of 14 such days differ, on
-- call attempts / connects / seconds and one verdict; candidates, dialed, connected and scored
-- agree on every day. Per-job history is therefore the more current of the two, and a 90-day
-- "all jobs" total (the role table) can sit slightly under the sum of its jobs.
-- Only the NEW table is written. A plain select rather than a DO block or a
-- `with` statement: scripts/migrate-rollback.test.mjs classifies a statement by its first keyword
-- (0098 §4 explains the trap), and this one reads as the data statement it is. The WHERE is a
-- one-time filter: on a re-run of this file, with rows present, the function is not called.
select screening_v2.rebuild_funnel_stage_daily_job(null)
 where not exists (select 1 from screening_v2.funnel_stage_daily_job);

notify pgrst, 'reload schema';
