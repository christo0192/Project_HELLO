-- 0184 (M045 S6): the funnel roll-up writes only what changed, and nothing when nothing changed.
--
-- WHY. Production statistics (read-only, 2026-12-11): refresh_funnel_rollup (0162 §4, its newest
-- declaration) has run 161,639 times, about once a minute (configured for 15 minutes; the loop
-- scheduler caps every delay at 60 s). Each pass deletes every row of the trailing window of
-- funnel_stage_daily and of funnel_stage_daily_job, inserts them again and rewrites the heartbeat
-- row funnel_rollup_runs, whether or not one figure moved: funnel_stage_daily holds 21 rows and has
-- had 1.15 million inserts and 1.15 million deletes; funnel_stage_daily_job 23 rows and 30,000 of
-- each since 2026-12-07; about 710 MB of write-ahead log. Every write inside a 2-minute window makes
-- the database seal a 16 MB log file, so a pass that changes nothing must write nothing.
--
-- WHAT. Two new functions; refresh_funnel_rollup, both tables, the heartbeat table and every grant
-- on them are untouched, so the API's default (FUNNEL_ROLLUP_MODE=rebuild) behaves exactly as today.
--   §1 screening_v2.diff_funnel_stage_daily_job(p_window_start date): the job table's counterpart of
--      rebuild_funnel_stage_daily_job (0162 §3). It computes the rows with that function's select,
--      copied unchanged, then writes only the difference: an insert ... on conflict ... do update
--      for the rows whose values differ (new grain keys are inserted, changed ones updated), and a
--      delete of the rows inside the window whose grain key no longer exists. Owner-only and
--      lock-free like the rebuild: its only caller is §2, under the advisory lock.
--   §2 screening_v2.refresh_funnel_rollup_diff(p_now, p_window_days): the role table the same way,
--      with refresh_funnel_rollup's select copied unchanged, then §1 for the same window, in ONE
--      transaction under the SAME advisory lock as refresh_funnel_rollup
--      (hashtext('screening_v2.funnel_rollup_refresh')), so a rebuild and a diff can never run
--      together; a caller that loses the lock gets {"status":"busy"} and nothing is done.
--
-- NO WRITE WHEN NOTHING CHANGED. Three rules make an idle pass a pure read:
--   * Unchanged rows are never offered to the insert. `insert ... on conflict do update ... where`
--     LOCKS a conflicting row even when its where clause is false (the PostgreSQL manual, INSERT,
--     "ON CONFLICT DO UPDATE"), and a row lock writes the tuple header, takes a transaction id and
--     so writes log. The candidate rows are therefore filtered against the table first (the
--     `changed` CTE); the on-conflict clause and its distinctness test stay as the guarantee that a
--     key present twice can never produce a duplicate grain row.
--   * The delete matches only rows whose grain key vanished, so an idle pass deletes nothing.
--   * The heartbeat funnel_rollup_runs is written only when a row changed, or once when it has no
--     row at all. FRESHNESS: `ran_at` then means "the figures last changed" (or the last rebuild).
--     The answer carries `checked_at` (now()), the moment this pass proved the stored figures
--     equal the live views; the API reports the later of `ran_at` and its own last successful
--     check as "Figures last recalculated", which is true: the figures WERE recalculated then and
--     found unchanged.
--   A row's own `refreshed_at` is stamped when that row is inserted or changed, and left alone
--   otherwise (the rebuild re-stamps every row in the window). Only the admin Funnel line reads it
--   ("Rollup last refreshed", the newest row in range); under the diff it reads "last changed".
--
-- PARITY. Value for value the diff leaves both tables as the rebuild does (the surrogate `id` and
-- `refreshed_at` excepted), proven on real Postgres by app/supabase/tests/m045_funnel_diff_assert.sql
-- (scripts/test-m045-funnel-diff.sh): rebuild then diff after source changes, against a rebuild
-- from the same state; and a second diff changes nothing, writes no row and leaves the heartbeat.
-- The selects are copied, not shared: refresh_funnel_rollup is not touched, so its byte-for-byte
-- behaviour cannot move. The parity test is what catches a later edit to one copy and not the other.
--
-- Rollback: stop calling it (FUNNEL_ROLLUP_MODE=rebuild, the default); the next rebuild re-stamps
-- every row. The functions can stay; dropping them is safe as nothing else calls them.
--
-- Forward-only and re-runnable: `create or replace` functions and re-stated grants only.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. diff_funnel_stage_daily_job, the job table's write-only-what-changed refresh
-- ---------------------------------------------------------------------------------------------
-- The `desired` CTE is rebuild_funnel_stage_daily_job's select (0162 §3) unchanged, given column
-- names and cast to the table's column types. The casts are the ones the rebuild's insert applies
-- by assignment (count bigint -> integer, sum numeric -> integer / bigint, percentile double ->
-- numeric), so a value compares equal exactly when the rebuild would have written the same value.
create or replace function screening_v2.diff_funnel_stage_daily_job(p_window_start date)
returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_rows     integer;
  v_upserted integer;
  v_deleted  integer;
begin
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
  ),
  desired as (
    select
      (coalesce(i.day, ch.day))::date                                   as cohort_day,
      (coalesce(i.job_mapping_id, ch.job_mapping_id))::uuid             as job_mapping_id,
      (coalesce(i.entered_parse, 0))::integer                           as entered_parse,
      (coalesce(i.parsed_ok, 0))::integer                               as parsed_ok,
      (coalesce(i.needs_review, 0))::integer                            as needs_review,
      (coalesce(i.parse_failed, 0))::integer                            as parse_failed,
      (coalesce(ch.dialed, 0))::integer                                 as dialed,
      (coalesce(ch.connected, 0))::integer                              as connected,
      (coalesce(ch.consent_passed, 0))::integer                         as consent_passed,
      (coalesce(ch.consent_dropped, 0))::integer                        as consent_dropped,
      (coalesce(ch.answered_ge1, 0))::integer                           as answered_ge1,
      (coalesce(ch.scored, 0))::integer                                 as scored,
      (coalesce(ch.qualified, 0))::integer                              as qualified,
      (coalesce(ch.on_hold, 0))::integer                                as on_hold,
      (coalesce(ch.disqualified, 0))::integer                           as disqualified,
      (coalesce(ch.human_review, 0))::integer                           as human_review,
      (coalesce(ch.reached_reference_check, 0))::integer                as reached_reference_check,
      (coalesce(ch.attempts_total, 0))::integer                         as attempts_total,
      (coalesce(ch.connects_total, 0))::integer                         as connects_total,
      (coalesce(ch.total_call_seconds, 0))::bigint                      as total_call_seconds,
      (ch.median_ttfc_sec)::numeric                                     as median_ttfc_sec,
      (ch.p95_ttfc_sec)::numeric                                        as p95_ttfc_sec,
      (coalesce(hr.hr_qualified, 0))::integer                           as hr_qualified,
      (coalesce(hr.hr_disqualified, 0))::integer                        as hr_disqualified,
      (coalesce(hr.hr_awaiting, 0))::integer                            as hr_awaiting,
      (coalesce(hr.hr_unknown, 0))::integer                             as hr_unknown,
      (coalesce(ch.candidates_total, 0))::integer                       as candidates_total
    from intake i
    full outer join cohort ch
      on i.day = ch.day and i.job_mapping_id is not distinct from ch.job_mapping_id
    left join hr
      on hr.day = coalesce(i.day, ch.day)
     and hr.job_mapping_id is not distinct from coalesce(i.job_mapping_id, ch.job_mapping_id)
  ),
  -- Only rows that are new or differ are offered to the insert (header: an offered row that
  -- conflicts is locked even when nothing is updated, and a lock is a write).
  changed as (
    select d.*
      from desired d
     where not exists (
       select 1
         from screening_v2.funnel_stage_daily_job t
        where t.cohort_day = d.cohort_day
          and t.job_mapping_id is not distinct from d.job_mapping_id
          and (t.entered_parse, t.parsed_ok, t.needs_review, t.parse_failed,
               t.dialed, t.connected, t.consent_passed, t.consent_dropped, t.answered_ge1,
               t.scored, t.qualified, t.on_hold, t.disqualified, t.human_review,
               t.reached_reference_check, t.attempts_total, t.connects_total,
               t.total_call_seconds, t.median_ttfc_sec, t.p95_ttfc_sec,
               t.hr_qualified, t.hr_disqualified, t.hr_awaiting, t.hr_unknown, t.candidates_total)
              is not distinct from
              (d.entered_parse, d.parsed_ok, d.needs_review, d.parse_failed,
               d.dialed, d.connected, d.consent_passed, d.consent_dropped, d.answered_ge1,
               d.scored, d.qualified, d.on_hold, d.disqualified, d.human_review,
               d.reached_reference_check, d.attempts_total, d.connects_total,
               d.total_call_seconds, d.median_ttfc_sec, d.p95_ttfc_sec,
               d.hr_qualified, d.hr_disqualified, d.hr_awaiting, d.hr_unknown, d.candidates_total)
     )
  ),
  upserted as (
    insert into screening_v2.funnel_stage_daily_job as t (
      cohort_day, job_mapping_id,
      entered_parse, parsed_ok, needs_review, parse_failed,
      dialed, connected, consent_passed, consent_dropped, answered_ge1,
      scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
      attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
      hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
    )
    select cohort_day, job_mapping_id,
           entered_parse, parsed_ok, needs_review, parse_failed,
           dialed, connected, consent_passed, consent_dropped, answered_ge1,
           scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
           attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
           hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
      from changed
    on conflict (cohort_day, job_mapping_id) do update
      set entered_parse           = excluded.entered_parse,
          parsed_ok               = excluded.parsed_ok,
          needs_review            = excluded.needs_review,
          parse_failed            = excluded.parse_failed,
          dialed                  = excluded.dialed,
          connected               = excluded.connected,
          consent_passed          = excluded.consent_passed,
          consent_dropped         = excluded.consent_dropped,
          answered_ge1            = excluded.answered_ge1,
          scored                  = excluded.scored,
          qualified               = excluded.qualified,
          on_hold                 = excluded.on_hold,
          disqualified            = excluded.disqualified,
          human_review            = excluded.human_review,
          reached_reference_check = excluded.reached_reference_check,
          attempts_total          = excluded.attempts_total,
          connects_total          = excluded.connects_total,
          total_call_seconds      = excluded.total_call_seconds,
          median_ttfc_sec         = excluded.median_ttfc_sec,
          p95_ttfc_sec            = excluded.p95_ttfc_sec,
          hr_qualified            = excluded.hr_qualified,
          hr_disqualified         = excluded.hr_disqualified,
          hr_awaiting             = excluded.hr_awaiting,
          hr_unknown              = excluded.hr_unknown,
          candidates_total        = excluded.candidates_total,
          refreshed_at            = now()
      where (t.entered_parse, t.parsed_ok, t.needs_review, t.parse_failed,
             t.dialed, t.connected, t.consent_passed, t.consent_dropped, t.answered_ge1,
             t.scored, t.qualified, t.on_hold, t.disqualified, t.human_review,
             t.reached_reference_check, t.attempts_total, t.connects_total,
             t.total_call_seconds, t.median_ttfc_sec, t.p95_ttfc_sec,
             t.hr_qualified, t.hr_disqualified, t.hr_awaiting, t.hr_unknown, t.candidates_total)
            is distinct from
            (excluded.entered_parse, excluded.parsed_ok, excluded.needs_review, excluded.parse_failed,
             excluded.dialed, excluded.connected, excluded.consent_passed, excluded.consent_dropped,
             excluded.answered_ge1, excluded.scored, excluded.qualified, excluded.on_hold,
             excluded.disqualified, excluded.human_review, excluded.reached_reference_check,
             excluded.attempts_total, excluded.connects_total, excluded.total_call_seconds,
             excluded.median_ttfc_sec, excluded.p95_ttfc_sec, excluded.hr_qualified,
             excluded.hr_disqualified, excluded.hr_awaiting, excluded.hr_unknown,
             excluded.candidates_total)
    returning 1
  ),
  deleted as (
    delete from screening_v2.funnel_stage_daily_job t
     where (p_window_start is null or t.cohort_day >= p_window_start)
       and not exists (
         select 1 from desired d
          where d.cohort_day = t.cohort_day
            and d.job_mapping_id is not distinct from t.job_mapping_id
       )
    returning 1
  )
  select (select count(*) from desired),
         (select count(*) from upserted),
         (select count(*) from deleted)
    into v_rows, v_upserted, v_deleted;

  return jsonb_build_object('rows', v_rows, 'upserted', v_upserted, 'deleted', v_deleted);
end;
$$;

comment on function screening_v2.diff_funnel_stage_daily_job(date) is
  '0184 (M045 S6): brings screening_v2.funnel_stage_daily_job from cohort_day p_window_start on '
  '(NULL = every day) to the rows rebuild_funnel_stage_daily_job would write, writing only the '
  'difference: changed or new grain keys upserted, vanished ones deleted, unchanged rows not '
  'touched (not even locked). Answers rows (the desired row count), upserted and deleted. Takes '
  'no lock: owner-only, called by refresh_funnel_rollup_diff under its advisory lock.';

revoke all on function screening_v2.diff_funnel_stage_daily_job(date)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- §2. refresh_funnel_rollup_diff, both tables, writing nothing when nothing changed
-- ---------------------------------------------------------------------------------------------
-- The role table's `desired` CTE is refresh_funnel_rollup's select (0162 §4, from 0098 §3)
-- unchanged, named and cast as in §1. The window, the lock and the `busy` answer are
-- refresh_funnel_rollup's, word for word.
create or replace function screening_v2.refresh_funnel_rollup_diff(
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
  v_rows         integer;
  v_upserted     integer;
  v_deleted      integer;
  v_job          jsonb;
  v_role_changed integer;
  v_job_changed  integer;
  v_stamp        boolean;
  v_ran_at       timestamptz;
begin
  if not pg_try_advisory_xact_lock(hashtext('screening_v2.funnel_rollup_refresh')) then
    return jsonb_build_object('status', 'busy');
  end if;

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
  ),
  desired as (
    select
      (coalesce(i.day, ch.day))::date                                   as cohort_day,
      (coalesce(i.role_id, ch.role_id))::uuid                           as role_id,
      (coalesce(i.entered_parse, 0))::integer                           as entered_parse,
      (coalesce(i.parsed_ok, 0))::integer                               as parsed_ok,
      (coalesce(i.needs_review, 0))::integer                            as needs_review,
      (coalesce(i.parse_failed, 0))::integer                            as parse_failed,
      (coalesce(ch.dialed, 0))::integer                                 as dialed,
      (coalesce(ch.connected, 0))::integer                              as connected,
      (coalesce(ch.consent_passed, 0))::integer                         as consent_passed,
      (coalesce(ch.consent_dropped, 0))::integer                        as consent_dropped,
      (coalesce(ch.answered_ge1, 0))::integer                           as answered_ge1,
      (coalesce(ch.scored, 0))::integer                                 as scored,
      (coalesce(ch.qualified, 0))::integer                              as qualified,
      (coalesce(ch.on_hold, 0))::integer                                as on_hold,
      (coalesce(ch.disqualified, 0))::integer                           as disqualified,
      (coalesce(ch.human_review, 0))::integer                           as human_review,
      (coalesce(ch.reached_reference_check, 0))::integer                as reached_reference_check,
      (coalesce(ch.attempts_total, 0))::integer                         as attempts_total,
      (coalesce(ch.connects_total, 0))::integer                         as connects_total,
      (coalesce(ch.total_call_seconds, 0))::bigint                      as total_call_seconds,
      (ch.median_ttfc_sec)::numeric                                     as median_ttfc_sec,
      (ch.p95_ttfc_sec)::numeric                                        as p95_ttfc_sec,
      (coalesce(hr.hr_qualified, 0))::integer                           as hr_qualified,
      (coalesce(hr.hr_disqualified, 0))::integer                        as hr_disqualified,
      (coalesce(hr.hr_awaiting, 0))::integer                            as hr_awaiting,
      (coalesce(hr.hr_unknown, 0))::integer                             as hr_unknown,
      (coalesce(ch.candidates_total, 0))::integer                       as candidates_total
    from intake i
    full outer join cohort ch
      on i.day = ch.day and i.role_id is not distinct from ch.role_id
    left join hr
      on hr.day = coalesce(i.day, ch.day)
     and hr.role_id is not distinct from coalesce(i.role_id, ch.role_id)
  ),
  changed as (
    select d.*
      from desired d
     where not exists (
       select 1
         from screening_v2.funnel_stage_daily t
        where t.cohort_day = d.cohort_day
          and t.role_id is not distinct from d.role_id
          and (t.entered_parse, t.parsed_ok, t.needs_review, t.parse_failed,
               t.dialed, t.connected, t.consent_passed, t.consent_dropped, t.answered_ge1,
               t.scored, t.qualified, t.on_hold, t.disqualified, t.human_review,
               t.reached_reference_check, t.attempts_total, t.connects_total,
               t.total_call_seconds, t.median_ttfc_sec, t.p95_ttfc_sec,
               t.hr_qualified, t.hr_disqualified, t.hr_awaiting, t.hr_unknown, t.candidates_total)
              is not distinct from
              (d.entered_parse, d.parsed_ok, d.needs_review, d.parse_failed,
               d.dialed, d.connected, d.consent_passed, d.consent_dropped, d.answered_ge1,
               d.scored, d.qualified, d.on_hold, d.disqualified, d.human_review,
               d.reached_reference_check, d.attempts_total, d.connects_total,
               d.total_call_seconds, d.median_ttfc_sec, d.p95_ttfc_sec,
               d.hr_qualified, d.hr_disqualified, d.hr_awaiting, d.hr_unknown, d.candidates_total)
     )
  ),
  upserted as (
    insert into screening_v2.funnel_stage_daily as t (
      cohort_day, role_id,
      entered_parse, parsed_ok, needs_review, parse_failed,
      dialed, connected, consent_passed, consent_dropped, answered_ge1,
      scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
      attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
      hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
    )
    select cohort_day, role_id,
           entered_parse, parsed_ok, needs_review, parse_failed,
           dialed, connected, consent_passed, consent_dropped, answered_ge1,
           scored, qualified, on_hold, disqualified, human_review, reached_reference_check,
           attempts_total, connects_total, total_call_seconds, median_ttfc_sec, p95_ttfc_sec,
           hr_qualified, hr_disqualified, hr_awaiting, hr_unknown, candidates_total
      from changed
    on conflict (cohort_day, role_id) do update
      set entered_parse           = excluded.entered_parse,
          parsed_ok               = excluded.parsed_ok,
          needs_review            = excluded.needs_review,
          parse_failed            = excluded.parse_failed,
          dialed                  = excluded.dialed,
          connected               = excluded.connected,
          consent_passed          = excluded.consent_passed,
          consent_dropped         = excluded.consent_dropped,
          answered_ge1            = excluded.answered_ge1,
          scored                  = excluded.scored,
          qualified               = excluded.qualified,
          on_hold                 = excluded.on_hold,
          disqualified            = excluded.disqualified,
          human_review            = excluded.human_review,
          reached_reference_check = excluded.reached_reference_check,
          attempts_total          = excluded.attempts_total,
          connects_total          = excluded.connects_total,
          total_call_seconds      = excluded.total_call_seconds,
          median_ttfc_sec         = excluded.median_ttfc_sec,
          p95_ttfc_sec            = excluded.p95_ttfc_sec,
          hr_qualified            = excluded.hr_qualified,
          hr_disqualified         = excluded.hr_disqualified,
          hr_awaiting             = excluded.hr_awaiting,
          hr_unknown              = excluded.hr_unknown,
          candidates_total        = excluded.candidates_total,
          refreshed_at            = now()
      where (t.entered_parse, t.parsed_ok, t.needs_review, t.parse_failed,
             t.dialed, t.connected, t.consent_passed, t.consent_dropped, t.answered_ge1,
             t.scored, t.qualified, t.on_hold, t.disqualified, t.human_review,
             t.reached_reference_check, t.attempts_total, t.connects_total,
             t.total_call_seconds, t.median_ttfc_sec, t.p95_ttfc_sec,
             t.hr_qualified, t.hr_disqualified, t.hr_awaiting, t.hr_unknown, t.candidates_total)
            is distinct from
            (excluded.entered_parse, excluded.parsed_ok, excluded.needs_review, excluded.parse_failed,
             excluded.dialed, excluded.connected, excluded.consent_passed, excluded.consent_dropped,
             excluded.answered_ge1, excluded.scored, excluded.qualified, excluded.on_hold,
             excluded.disqualified, excluded.human_review, excluded.reached_reference_check,
             excluded.attempts_total, excluded.connects_total, excluded.total_call_seconds,
             excluded.median_ttfc_sec, excluded.p95_ttfc_sec, excluded.hr_qualified,
             excluded.hr_disqualified, excluded.hr_awaiting, excluded.hr_unknown,
             excluded.candidates_total)
    returning 1
  ),
  deleted as (
    delete from screening_v2.funnel_stage_daily t
     where t.cohort_day >= v_window_start
       and not exists (
         select 1 from desired d
          where d.cohort_day = t.cohort_day
            and d.role_id is not distinct from t.role_id
       )
    returning 1
  )
  select (select count(*) from desired),
         (select count(*) from upserted),
         (select count(*) from deleted)
    into v_rows, v_upserted, v_deleted;

  -- The job table, same window, same transaction, under the same lock (0162-b's place).
  v_job := screening_v2.diff_funnel_stage_daily_job(v_window_start);

  v_role_changed := v_upserted + v_deleted;
  v_job_changed  := (v_job->>'upserted')::integer + (v_job->>'deleted')::integer;

  -- The heartbeat only when a row changed, or once when there is none at all (header: FRESHNESS).
  -- `now()`, not `p_now`, for the reason refresh_funnel_rollup gives: p_now only places the window.
  v_stamp := (v_role_changed + v_job_changed) > 0
             or not exists (select 1 from screening_v2.funnel_rollup_runs where id = 1);
  if v_stamp then
    insert into screening_v2.funnel_rollup_runs (id, ran_at, window_start, rows_written)
    values (1, now(), v_window_start, v_rows)
    on conflict (id) do update
      set ran_at = excluded.ran_at,
          window_start = excluded.window_start,
          rows_written = excluded.rows_written;
  end if;

  select r.ran_at into v_ran_at from screening_v2.funnel_rollup_runs r where r.id = 1;

  return jsonb_build_object(
    'status', 'ok',
    'rows', v_rows,
    'job_rows', (v_job->>'rows')::integer,
    'role_changed', v_role_changed,
    'job_changed', v_job_changed,
    'changed', v_role_changed + v_job_changed,
    'stamped', v_stamp,
    'ran_at', v_ran_at,
    'checked_at', now(),
    'window_start', v_window_start
  );
end;
$$;

revoke all on function screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.refresh_funnel_rollup_diff(timestamptz, integer) to service_role;

comment on function screening_v2.refresh_funnel_rollup_diff(timestamptz, integer) is
  '0184 (M045 S6): brings screening_v2.funnel_stage_daily and funnel_stage_daily_job for one '
  'trailing window to exactly what refresh_funnel_rollup would write (values; ids and row '
  'refreshed_at aside), writing only rows that changed and NOTHING when nothing changed: the '
  'heartbeat funnel_rollup_runs is stamped only when a row changed (or when it has no row). Same '
  'advisory lock as refresh_funnel_rollup, so the two never run together; a losing caller gets '
  'status=busy. Answers status, rows, job_rows, role_changed, job_changed, changed, stamped, '
  'ran_at (the heartbeat), checked_at (this pass) and window_start. Counts only, no PII. Called by '
  'the API when FUNNEL_ROLLUP_MODE=diff.';

notify pgrst, 'reload schema';
