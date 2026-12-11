-- 0190 (M045 S12, dark): the Business impact read model. One stored row per imported Ashby
-- application with EXACTLY the columns of v_ashby_application_impact, kept current by dirty marks
-- that statement-level triggers write on every table the view reads, and refreshed in SQL from the
-- view's own definition. Nothing reads it while IMPACT_SOURCE is `view` (the default): the page's
-- answers, its audit rows and every function it calls are exactly what they were.
--
-- WHY. impact_summary and impact_candidates evaluate v_ashby_application_impact over EVERY
-- application, attempt and stage interval before the date filter, on every page view (design 3h).
-- At today's size planning dominates (67.8 ms to plan, 3.8 ms to run); at lakhs of applications the
-- whole-table aggregation is the cost. Storing the view's rows lets the page read only its window.
--
-- WHAT.
--   §1 impact_application_facts: the view's 53 columns, same names, order and types (pinned by
--      app/supabase/tests/impact_application_facts_assert.sql), primary key application_link_id.
--      Ids, codes, flags, times, stage titles and the archive reason text: nothing the view does not
--      already hold, no name, email or number.
--   §2 impact_application_dirty: APPEND-ONLY marks of what changed, by KIND of key (an application
--      link, a candidate, an engagement, a session, a job mapping, a stage, an archive reason), so a
--      trigger only copies a key out of the changed rows and never looks anything up. The refresher
--      resolves the keys to application links. A mark is skipped when the same key already holds a
--      free mark this writer can share-lock (FOR KEY SHARE SKIP LOCKED): the writer then holds that
--      mark until it commits, so a refresh cannot consume it before the change is visible. A mark a
--      refresh is working on is locked FOR UPDATE, the writer's SKIP LOCKED passes over it and it
--      inserts its own mark instead: no writer ever waits on the read model. A failed refresh backs
--      its marks off (5 s doubling to 10 minutes).
--   §3 access: row level security on, no policy, service_role may SELECT only.
--   §4 the marks, impact_facts_sources() (the one list of watched tables, keys and columns, also read
--      by the coverage test) and one generated trigger function per table.
--   §5 the refresh, in SQL: impact_application_compute(ids) is the view's definition with the ids
--      written into its CTEs (Q10: Postgres does not push an outer filter into the view's
--      multiply-referenced CTEs, which it materialises; see the assert file), and
--      impact_facts_refresh(limit) claims, resolves, recomputes, upserts only what differs, deletes
--      what left the view and clears its marks, single-flight (one advisory lock, never waited for),
--      in one transaction (a crash rolls everything back; no lease to expire). Operator functions:
--      health, compare (counts only), mark_drift, mark_all.
--   §6 impact_application_rows_v2 / impact_summary_v2 / impact_candidates_v2: the 0140 functions
--      lifted byte for byte with the view replaced by the facts table (pinned by
--      impact-facts-migration.test.ts).
--   §7 grants.
--   §8 LAST, the shared tables (see LOCKS): two indexes the refresh needs, the 48 triggers, and the
--      backfill (every link without a facts row is marked; a re-run marks nothing new).
--
-- WRITES ADDED PER SOURCE WRITE. One statement trigger call per INSERT / UPDATE / DELETE statement
-- on a watched table. An UPDATE whose watched columns did not change (a heartbeat, a lease, a
-- last_seen_at, an updated_at) marks nothing. Otherwise AT MOST one mark row per distinct key per
-- statement, and none when that key already holds a free mark (then one tuple lock on it). Nothing
-- when no source row is written: idle is silent. Triggers catch their own error (Postgres log line
-- `impact_facts_dirty_failed`, table and SQLSTATE only), so a source write never fails because of the
-- read model; impact_facts_compare() / mark_drift() find and repair what a failed mark missed.
--
-- WHILE IMPACT_SOURCE IS `view` nothing drains the marks: they are bounded by the number of distinct
-- keys touched (one free mark per key at most) and a drain (scripts/impact-facts-warm.ts) empties
-- them. Marks are always written, from this migration on, so the facts can never be stale at
-- switch-on: the API serves the facts only when no mark is pending after its read repair, and the
-- view otherwise.
--
-- LOCKS (a live system). Everything that creates only NEW objects comes first and takes no lock any
-- live write waits for. The shared tables are locked once, at the end, by ONE statement that tries
-- them all with NOWAIT and retries for at most ~3 s (0188's pattern): it never queues behind a live
-- transaction while holding another table, so it cannot deadlock and never makes a live write wait
-- longer than one try. If the tables stay busy the migration fails with `impact_facts_lock_busy` and
-- is simply re-run. lock_timeout is 3 s for every other statement.
--
-- ACCESS. RLS on, no policy; every privilege revoked from public, anon and authenticated.
-- service_role may SELECT the two tables and execute the refresh, health, compare, mark and v2
-- functions; it cannot write the tables directly.
--
-- ADDITIVE ONLY. No existing row is written or deleted. The only changes to existing tables are the
-- statement triggers and two indexes (phone_engagements.session_id where set, assessments.session_id).
-- phone_review_marks is not read by the view and carries nothing. Rollback: IMPACT_SOURCE=view.
set local lock_timeout = '3s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 impact_application_facts
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.impact_application_facts (
  application_link_id  uuid not null,
  job_mapping_id       uuid,
  candidate_id         uuid,
  in_impact            boolean,
  screening_mode       text,
  christy_stage_id     text,
  came_in_at           timestamp with time zone,
  came_in_from_history boolean,
  cohort_day           date,
  called               boolean,
  called_at            timestamp with time zone,
  answered             boolean,
  answered_at          timestamp with time zone,
  connected            boolean,
  connected_at         timestamp with time zone,
  has_assessment       boolean,
  verdict              text,
  provisional          boolean,
  verdict_at           timestamp with time zone,
  score                numeric,
  decision_blocked     boolean,
  ashby_known          boolean,
  last_checked_at      timestamp with time zone,
  next_check_at        timestamp with time zone,
  check_error_code     text,
  status               text,
  current_stage_id     text,
  current_stage_title  text,
  current_milestone    text,
  still_christy        boolean,
  moved_forward        boolean,
  moved_forward_at     timestamp with time zone,
  reached_r1           boolean,
  r1_at                timestamp with time zone,
  reached_r2           boolean,
  r2_at                timestamp with time zone,
  reached_offer        boolean,
  offer_at             timestamp with time zone,
  reached_hired        boolean,
  hired_at             timestamp with time zone,
  decided              boolean,
  decided_at           timestamp with time zone,
  archived             boolean,
  archived_at          timestamp with time zone,
  leave_stage_id       text,
  leave_stage_title    text,
  leave_milestone      text,
  leave_order          integer,
  archived_christy     boolean,
  archive_reason_type  text,
  archive_reason_text  text,
  last_move_at         timestamp with time zone,
  transferred_out      boolean,
  constraint impact_application_facts_pkey primary key (application_link_id)
);

-- impact_application_rows_v2 reads `in_impact and cohort_day between .. and (job is null or ..)`.
create index if not exists idx_impact_application_facts_window
  on screening_v2.impact_application_facts (cohort_day, job_mapping_id) where in_impact;

-- ═══════════════════════════════════════════════════════════════════════
-- §2 impact_application_dirty
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.impact_application_dirty (
  mark_id    bigint generated always as identity primary key,
  -- What changed: a uuid key (link, candidate, engagement, session, mapping) or a text key (an Ashby
  -- stage or archive reason id). No foreign key on purpose: a mark written during a cascade delete
  -- must not be able to fail it, and a key that no longer resolves just refreshes nothing.
  kind       text not null,
  ref_id     uuid null,
  ref_key    text null,
  marked_at  timestamptz not null default now(),
  -- Back-off after a failed refresh: claimable again from retry_at; failures counts the failures.
  failures   smallint not null default 0,
  retry_at   timestamptz null,
  constraint chk_impact_application_dirty_kind check (
    kind in ('link', 'candidate', 'engagement', 'session', 'mapping', 'stage', 'reason')),
  constraint chk_impact_application_dirty_ref check (
    case when kind in ('stage', 'reason') then ref_key is not null and ref_id is null
         else ref_id is not null and ref_key is null end),
  constraint chk_impact_application_dirty_failures check (failures between 0 and 1000)
);

create index if not exists idx_impact_application_dirty_ref_id
  on screening_v2.impact_application_dirty (kind, ref_id) where ref_id is not null;
create index if not exists idx_impact_application_dirty_ref_key
  on screening_v2.impact_application_dirty (kind, ref_key) where ref_key is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- §3 access: service role reads; nobody writes except the functions below.
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.impact_application_facts enable row level security;
alter table screening_v2.impact_application_dirty enable row level security;
revoke all on screening_v2.impact_application_facts from public, anon, authenticated, service_role;
revoke all on screening_v2.impact_application_dirty from public, anon, authenticated, service_role;
grant select on screening_v2.impact_application_facts to service_role;
grant select on screening_v2.impact_application_dirty to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 marks, the watched tables, and their trigger functions
-- ═══════════════════════════════════════════════════════════════════════

-- Marks uuid keys of one kind: one mark per key, skipped for a key that already holds a free mark
-- this transaction can share-lock. THE KEY SHARE: a writer that finds a free mark relies on it (its
-- change must be refreshed by whoever consumes that mark, AFTER the change commits), so the mark is
-- held FOR KEY SHARE until this transaction ends; the refresh claims FOR UPDATE SKIP LOCKED and
-- passes over it until then. A mark the refresh has already locked cannot be share-locked (SKIP
-- LOCKED, so no wait): this writer inserts its own mark, invisible to that refresh until it commits.
-- Never waits on anything (no unique key; KEY SHARE is compatible with KEY SHARE; SKIP LOCKED).
create or replace function screening_v2.impact_facts_mark_ids(p_kind text, p_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_held uuid[];
  v_count integer;
begin
  if p_ids is null or cardinality(p_ids) = 0 then
    return 0;
  end if;
  v_held := array(
    select d.ref_id
      from screening_v2.impact_application_dirty d
     where d.kind = p_kind and d.ref_id = any(p_ids)
     order by d.mark_id
       for key share of d skip locked);
  insert into screening_v2.impact_application_dirty (kind, ref_id)
  select p_kind, x.id
    from (select distinct u.id from unnest(p_ids) as u(id) where u.id is not null) x
   where not (x.id = any(v_held))
   order by x.id;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- The same for text keys (stage and archive reason ids).
create or replace function screening_v2.impact_facts_mark_keys(p_kind text, p_keys text[])
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_held text[];
  v_count integer;
begin
  if p_keys is null or cardinality(p_keys) = 0 then
    return 0;
  end if;
  v_held := array(
    select d.ref_key
      from screening_v2.impact_application_dirty d
     where d.kind = p_kind and d.ref_key = any(p_keys)
     order by d.mark_id
       for key share of d skip locked);
  insert into screening_v2.impact_application_dirty (kind, ref_key)
  select p_kind, x.k
    from (select distinct u.k from unnest(p_keys) as u(k) where u.k is not null) x
   where not (x.k = any(v_held))
   order by x.k;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- THE list of tables v_ashby_application_impact reads: for each, the kind of key its rows mark, the
-- key column, and every column the view reads from it (an UPDATE that changes none of them marks
-- nothing). The trigger functions below are generated from it, and the coverage assert checks it
-- against the view's own dependencies (pg_depend), so a view change that reads a new table or column
-- fails the tests until this list follows.
create or replace function screening_v2.impact_facts_sources()
returns table (table_name text, kind text, key_column text, watched text[])
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  values
    ('ashby_application_links', 'link', 'id',
       array['id', 'provider', 'job_mapping_id', 'candidate_id', 'session_id', 'external_job_id', 'created_at',
             'external_stage_id', 'terminal_reason', 'intake_type']),
    ('ashby_job_mappings', 'mapping', 'id',
       array['id', 'ai_screening_stage_id', 'screening_mode', 'archived_at']),
    ('ashby_impact_exclusions', 'mapping', 'job_mapping_id',
       array['job_mapping_id', 'excluded']),
    ('ashby_erased_application_links', 'link', 'application_link_id',
       array['application_link_id']),
    ('data_subject_requests', 'candidate', 'candidate_id',
       array['id', 'candidate_id', 'request_type', 'request_status']),
    ('ashby_stage_catalog', 'stage', 'stage_id',
       array['stage_id', 'interview_plan_id', 'title', 'stage_type', 'order_in_plan', 'milestone']),
    ('ashby_application_stage_intervals', 'link', 'application_link_id',
       array['id', 'application_link_id', 'stage_id', 'stage_title_seen', 'entered_at', 'left_at', 'gone_at']),
    ('phone_engagements', 'link', 'application_link_id',
       array['id', 'application_link_id', 'session_id']),
    ('phone_call_attempts', 'engagement', 'engagement_id',
       array['id', 'engagement_id', 'admitted_at', 'answered_at']),
    ('phone_session_plans', 'engagement', 'engagement_id',
       array['session_id', 'engagement_id', 'created_at']),
    ('call_sessions', 'session', 'id',
       array['id', 'status', 'waiting_at', 'started_at', 'interview_round_id']),
    ('consent_records', 'candidate', 'candidate_id',
       array['id', 'candidate_id', 'proof', 'status', 'consents', 'created_at']),
    ('assessments', 'session', 'session_id',
       array['id', 'session_id', 'recommendation', 'scoring_status', 'evidence_grade', 'overall_score', 'created_at']),
    ('candidates', 'candidate', 'id',
       array['id', 'decision_use_blocked_at']),
    ('ashby_application_progress', 'link', 'application_link_id',
       array['id', 'application_link_id', 'last_checked_at', 'next_check_at', 'check_error_code', 'status',
             'current_job_id', 'archive_reason_id', 'archive_reason_type', 'archived_at', 'current_stage_id']),
    ('ashby_archive_reasons', 'reason', 'reason_id',
       array['reason_id', 'reason_type', 'text'])
$$;

-- One trigger function per watched table, generated from the list above (impact_facts_dirty_<table>).
-- Each is used by three STATEMENT-level triggers (§8) whose transition tables are `impact_new` and
-- `impact_old`. INSERT marks the new rows' keys, DELETE the old rows' keys, UPDATE the keys of rows
-- whose watched columns changed: the multiset difference of (key, watched columns) between old and
-- new, both ways (a key that moved marks the old and the new). No lookup in any other table. The
-- error is caught here, so the source statement always goes on; the warning names the table and the
-- SQLSTATE only.
do $gen$
declare
  s record;
  v_cols text;
  v_mark text;
  v_type text;
begin
  for s in select * from screening_v2.impact_facts_sources() loop
    select format_type(a.atttypid, a.atttypmod) into v_type
      from pg_attribute a
     where a.attrelid = ('screening_v2.' || s.table_name)::regclass and a.attname = s.key_column and not a.attisdropped;
    v_mark := case v_type when 'uuid' then 'impact_facts_mark_ids' when 'text' then 'impact_facts_mark_keys' end;
    if v_mark is null then
      raise exception 'impact_facts_sources: %.% is %, expected uuid or text', s.table_name, s.key_column, v_type;
    end if;
    select string_agg(format('%I', c), ', ' order by o) into v_cols from unnest(s.watched) with ordinality as w(c, o);
    execute format($fn$
create or replace function screening_v2.%1$I()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $body$
begin
  begin
    if tg_op = 'INSERT' then
      perform screening_v2.%2$I(%3$L, array(select distinct %4$I from impact_new where %4$I is not null));
    elsif tg_op = 'DELETE' then
      perform screening_v2.%2$I(%3$L, array(select distinct %4$I from impact_old where %4$I is not null));
    else
      perform screening_v2.%2$I(%3$L, array(
        select distinct x.k
          from ((select %4$I as k, %5$s from impact_new except all select %4$I, %5$s from impact_old)
                union all
                (select %4$I as k, %5$s from impact_old except all select %4$I, %5$s from impact_new)) x
         where x.k is not null));
    end if;
  exception when others then
    raise warning 'impact_facts_dirty_failed table=%% sqlstate=%%', tg_table_name, sqlstate;
  end;
  return null;
end;
$body$
$fn$, 'impact_facts_dirty_' || s.table_name, v_mark, s.kind, s.key_column, v_cols);
    execute format('revoke all on function screening_v2.%I() from public, anon, authenticated, service_role',
                   'impact_facts_dirty_' || s.table_name);
  end loop;
end;
$gen$;

-- ═══════════════════════════════════════════════════════════════════════
-- §5 the refresh
-- ═══════════════════════════════════════════════════════════════════════

-- Q10, answered: an outer `where application_link_id = any(ids)` on v_ashby_application_impact is
-- NOT pushed into the view's CTEs (lk, iv and the others are referenced more than once, so Postgres
-- materialises them over every application before filtering). So the refresh does not read the view:
-- it runs the view's definition, lifted from 0144 §5 (its latest declaration) byte for byte except
-- the three marked hunks (M045-S12-a/b/c) that confine lk, att and pcons to the given links; every
-- other CTE reads lk, so the whole computation is confined. Same columns, order and types as the
-- view and the facts table. Pinned against the view's latest text by impact-facts-migration.test.ts
-- and against the view's rows by the assert file.
create or replace function screening_v2.impact_application_compute(p_ids uuid[])
returns setof screening_v2.impact_application_facts
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $compute$
with
mrank (milestone, milestone_rank) as (
  values ('christy', 0), ('r1', 1), ('r2', 2), ('r3', 3), ('r4', 4), ('r5', 5),
         ('reference', 6), ('offer', 7), ('hired', 8)
),
cat as (
  select c.stage_id, c.interview_plan_id, c.title, c.stage_type, c.order_in_plan, c.milestone,
         mr.milestone_rank,
         (coalesce(c.stage_type, '') in ('Archived', 'Lead') or c.milestone is not distinct from 'archived') as never_reached
    from screening_v2.ashby_stage_catalog c
    left join mrank mr on mr.milestone = c.milestone
),
lk as (
  select l.id as application_link_id, l.job_mapping_id, l.candidate_id, l.session_id as link_session_id,
         l.external_job_id, l.created_at as imported_at,
         coalesce(l.external_stage_id, m.ai_screening_stage_id) as christy_stage_id,
         m.screening_mode,
         not coalesce(x.excluded, m.archived_at is not null) as in_impact
    from screening_v2.ashby_application_links l
    join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
    left join screening_v2.ashby_impact_exclusions x on x.job_mapping_id = m.id
   where l.provider = 'ashby'
     and not exists (
       select 1 from screening_v2.ashby_erased_application_links e
        where e.application_link_id = l.id)
     and l.terminal_reason is distinct from 'subject_erasure'
     -- ▼ 0144 M035-S12-b a public booking import is not an application Christy screens
     and l.intake_type <> 'r1_public_booking'
     -- ▲ 0144 M035-S12-b a public booking import is not an application Christy screens
     -- ▼ 0190 M045-S12-a only the links being refreshed
     and l.id = any(p_ids)
     -- ▲ 0190 M045-S12-a only the links being refreshed
     and not exists (
       select 1 from screening_v2.data_subject_requests d
        where d.candidate_id = l.candidate_id
          and d.request_type in ('restrict', 'delete')
          and d.request_status in ('pending', 'in_progress', 'fulfilled'))
),
-- Every history row Ashby still returns, with its stage's catalogue facts.
iv as (
  select i.application_link_id, i.stage_id, i.entered_at, i.left_at,
         coalesce(c.title, i.stage_title_seen) as title,
         c.interview_plan_id, c.order_in_plan, c.milestone, c.milestone_rank, c.stage_type,
         coalesce(c.never_reached, false) as never_reached,
         (i.stage_id = lk.christy_stage_id or c.milestone is not distinct from 'christy') as is_christy,
         cp.interview_plan_id as christy_plan_id, cp.order_in_plan as christy_order,
         lk.imported_at
    from screening_v2.ashby_application_stage_intervals i
    join lk on lk.application_link_id = i.application_link_id
    left join cat c on c.stage_id = i.stage_id
    left join cat cp on cp.stage_id = lk.christy_stage_id
   where i.gone_at is null
),
centry as (
  select application_link_id, min(entered_at) as christy_entered_at
    from iv
   where is_christy and entered_at is not null
   group by application_link_id
),
-- What each row counts as, and only from the time the application came in.
ivf as (
  select iv.application_link_id, iv.entered_at, iv.left_at, iv.is_christy,
         ce.christy_entered_at,
         coalesce(ce.christy_entered_at, iv.imported_at) as anchor_at,
         (not iv.never_reached and not iv.is_christy
          and (coalesce(iv.milestone_rank, 0) >= 1
               or (iv.interview_plan_id = iv.christy_plan_id and iv.order_in_plan > iv.christy_order))) is true as fwd,
         (not iv.never_reached and coalesce(iv.milestone_rank, 0) >= 1) as r1,
         (not iv.never_reached and coalesce(iv.milestone_rank, 0) >= 2) as r2,
         (not iv.never_reached and coalesce(iv.milestone_rank, 0) >= 7) as offer,
         (not iv.never_reached and coalesce(iv.milestone_rank, 0) >= 8) as hired
    from iv
    left join centry ce on ce.application_link_id = iv.application_link_id
),
reach as (
  select application_link_id,
         min(christy_entered_at) as christy_entered_at,
         min(left_at) filter (where is_christy) as christy_left_at,
         bool_or(fwd) as fwd,     min(entered_at) filter (where fwd) as fwd_at,
         bool_or(r1) as r1,       min(entered_at) filter (where r1) as r1_at,
         bool_or(r2) as r2,       min(entered_at) filter (where r2) as r2_at,
         bool_or(offer) as offer, min(entered_at) filter (where offer) as offer_at,
         bool_or(hired) as hired, min(entered_at) filter (where hired) as hired_at,
         max(entered_at) filter (where entered_at > anchor_at) as last_move_at
    from ivf
   where entered_at is null or entered_at >= anchor_at
   group by application_link_id
),
newest as (
  select distinct on (application_link_id) application_link_id, stage_id, title
    from iv
   order by application_link_id, entered_at desc nulls last, stage_id
),
-- The last stage an application stood in that is not an Archived one.
leave as (
  select distinct on (application_link_id) application_link_id, stage_id, title
    from iv
   where coalesce(stage_type, '') <> 'Archived' and milestone is distinct from 'archived'
   order by application_link_id, entered_at desc nulls last, stage_id
),
att as (
  select e.application_link_id, min(a.admitted_at) as first_call_at, min(a.answered_at) as first_answer_at
    from screening_v2.phone_engagements e
    join screening_v2.phone_call_attempts a on a.engagement_id = e.id
   -- ▼ 0190 M045-S12-b only the links being refreshed
   where e.application_link_id = any(p_ids)
   -- ▲ 0190 M045-S12-b only the links being refreshed
   group by e.application_link_id
),
pcons as (
  select e.application_link_id, min(pl.created_at) as consent_at
    from screening_v2.phone_engagements e
    join screening_v2.phone_session_plans pl on pl.engagement_id = e.id
   -- ▼ 0190 M045-S12-c only the links being refreshed
   where e.application_link_id = any(p_ids)
   -- ▲ 0190 M045-S12-c only the links being refreshed
   group by e.application_link_id
),
bsess as (
  select lk.application_link_id,
         case when s.waiting_at is not null or s.status in ('in_progress', 'completed')
              then coalesce(s.waiting_at, s.started_at) end as joined_at
    from lk
    join screening_v2.call_sessions s on s.id = lk.link_session_id
   where lk.screening_mode = 'browser_primary' and s.interview_round_id is null
),
-- Browser consent is bound to the session it was given for (the candidate
-- portal stores proof.session_id), so another application's consent never
-- counts here.
bcons as (
  select lk.application_link_id, min(cr.created_at) as consent_at
    from lk
    join screening_v2.consent_records cr
      on cr.candidate_id = lk.candidate_id
     and cr.proof ->> 'session_id' = lk.link_session_id::text
   where lk.screening_mode = 'browser_primary'
     and cr.status = 'granted'
     and 'ai_interview'::screening_v2.consent_type = any (cr.consents)
   group by lk.application_link_id
),
-- THIS application's sessions: the link's own and every engagement's (one per
-- re-screen cycle). Never another application of the same person.
sess as (
  select lk.application_link_id, lk.link_session_id as session_id
    from lk where lk.link_session_id is not null
  union
  select e.application_link_id, e.session_id
    from screening_v2.phone_engagements e
    join lk on lk.application_link_id = e.application_link_id
   where e.session_id is not null
),
asmt as (
  select distinct on (s.application_link_id)
         s.application_link_id, a.recommendation, a.scoring_status, a.evidence_grade, a.overall_score, a.created_at
    from sess s
    join screening_v2.assessments a on a.session_id = s.session_id
   where not exists (
     select 1 from screening_v2.call_sessions rs
      where rs.id = a.session_id and rs.interview_round_id is not null)
   order by s.application_link_id, a.created_at desc, a.id desc
),
base as (
  select lk.application_link_id, lk.job_mapping_id, lk.candidate_id, lk.in_impact, lk.external_job_id,
         lk.screening_mode, lk.christy_stage_id, lk.imported_at,
         -- The block flag only: no other candidate column is read here.
         (cand.decision_use_blocked_at is not null) as decision_blocked,
         r.christy_entered_at, r.christy_left_at,
         coalesce(r.fwd, false) as h_fwd, r.fwd_at,
         coalesce(r.r1, false) as h_r1, r.r1_at,
         coalesce(r.r2, false) as h_r2, r.r2_at,
         coalesce(r.offer, false) as h_offer, r.offer_at,
         coalesce(r.hired, false) as h_hired, r.hired_at,
         r.last_move_at as history_last_move_at,
         case when lk.screening_mode = 'browser_primary' then b.joined_at else att.first_call_at end as called_at,
         case when lk.screening_mode = 'browser_primary' then b.joined_at else att.first_answer_at end as answered_at,
         case when lk.screening_mode = 'browser_primary'
              then case when b.joined_at is not null and bc.consent_at is not null
                        then greatest(b.joined_at, bc.consent_at) end
              else pc.consent_at end as connected_at,
         a.application_link_id is not null as has_assessment,
         a.recommendation, a.scoring_status, a.evidence_grade, a.overall_score, a.created_at as assessed_at,
         p.last_checked_at, p.next_check_at, p.check_error_code, p.status, p.current_job_id,
         p.archive_reason_id, p.archive_reason_type, p.archived_at,
         coalesce(p.current_stage_id, nw.stage_id) as current_stage_id,
         case when p.current_stage_id is null or p.current_stage_id = nw.stage_id then nw.title end as newest_title,
         coalesce(lv.stage_id, p.current_stage_id) as leave_candidate_id,
         lv.title as leave_title_seen
    from lk
    left join screening_v2.candidates cand on cand.id = lk.candidate_id
    left join reach r   on r.application_link_id = lk.application_link_id
    left join att       on att.application_link_id = lk.application_link_id
    left join pcons pc  on pc.application_link_id = lk.application_link_id
    left join bsess b   on b.application_link_id = lk.application_link_id
    left join bcons bc  on bc.application_link_id = lk.application_link_id
    left join asmt a    on a.application_link_id = lk.application_link_id
    left join screening_v2.ashby_application_progress p on p.application_link_id = lk.application_link_id
    left join newest nw on nw.application_link_id = lk.application_link_id
    left join leave lv  on lv.application_link_id = lk.application_link_id
),
facts as (
  select base.*,
         coalesce(base.christy_entered_at, base.imported_at) as came_in_at,
         base.last_checked_at is not null as ashby_known,
         coalesce(base.status, 'Active') not in ('Archived', 'Hired')
           and (base.current_stage_id is null or base.current_stage_id = base.christy_stage_id
                or cc.milestone is not distinct from 'christy') as in_christy_now,
         cc.title as current_title_cat, cc.milestone as current_milestone,
         case when coalesce(lc.stage_type, '') = 'Archived' or lc.milestone is not distinct from 'archived'
              then null else base.leave_candidate_id end as leave_stage_id,
         lc.title as leave_title_cat, lc.milestone as leave_milestone, lc.order_in_plan as leave_order,
         coalesce(base.archive_reason_type, ar.reason_type) as reason_type,
         ar.text as archive_reason_text
    from base
    left join cat cc on cc.stage_id = base.current_stage_id
    left join cat lc on lc.stage_id = base.leave_candidate_id
    left join screening_v2.ashby_archive_reasons ar on ar.reason_id = base.archive_reason_id
)
select
  f.application_link_id,
  f.job_mapping_id,
  f.candidate_id,
  f.in_impact,
  f.screening_mode,
  f.christy_stage_id,
  -- Came in: the first Christy entry Ashby recorded, else the import time.
  f.came_in_at,
  (f.christy_entered_at is not null) as came_in_from_history,
  (f.came_in_at at time zone 'Asia/Kolkata')::date as cohort_day,
  -- Christy's steps on this application.
  (f.called_at is not null) as called,
  f.called_at,
  (f.answered_at is not null) as answered,
  f.answered_at,
  (f.connected_at is not null) as connected,
  f.connected_at,
  f.has_assessment,
  case
    when not f.has_assessment then 'none'
    when f.evidence_grade = 'insufficient' then 'held'
    when f.recommendation = 'advance' then 'select'
    when f.recommendation = 'hold' then 'borderline'
    when f.recommendation = 'reject' then 'reject'
    else 'none'
  end as verdict,
  (f.has_assessment and f.scoring_status = 'incomplete_evidence'
   and f.recommendation in ('advance', 'hold', 'reject')
   and f.evidence_grade is distinct from 'insufficient') as provisional,
  f.assessed_at as verdict_at,
  f.overall_score as score,
  -- An appeal blocks decision use: the verdict is suppressed everywhere it could be read.
  f.decision_blocked,
  -- Ashby: known only once the progress worker has read the application.
  f.ashby_known,
  f.last_checked_at,
  f.next_check_at,
  f.check_error_code,
  case when f.ashby_known then f.status end as status,
  case when f.ashby_known then f.current_stage_id end as current_stage_id,
  case when f.ashby_known then coalesce(f.current_title_cat, f.newest_title) end as current_stage_title,
  case when f.ashby_known then f.current_milestone end as current_milestone,
  (f.ashby_known and f.in_christy_now) as still_christy,
  (f.ashby_known and (f.h_fwd or f.status is not distinct from 'Hired')) as moved_forward,
  case when f.ashby_known then f.fwd_at end as moved_forward_at,
  (f.ashby_known and (f.h_r1 or f.status is not distinct from 'Hired')) as reached_r1,
  case when f.ashby_known then f.r1_at end as r1_at,
  (f.ashby_known and (f.h_r2 or f.status is not distinct from 'Hired')) as reached_r2,
  case when f.ashby_known then f.r2_at end as r2_at,
  (f.ashby_known and (f.h_offer or f.status is not distinct from 'Hired')) as reached_offer,
  case when f.ashby_known then f.offer_at end as offer_at,
  (f.ashby_known and (f.h_hired or f.status is not distinct from 'Hired')) as reached_hired,
  case when f.ashby_known then f.hired_at end as hired_at,
  (f.ashby_known and (f.h_fwd or f.status is not distinct from 'Hired' or not f.in_christy_now)) as decided,
  case when f.ashby_known then
    least(f.christy_left_at, f.fwd_at, case when f.status = 'Archived' then f.archived_at end) end as decided_at,
  (f.ashby_known and f.status is not distinct from 'Archived') as archived,
  case when f.ashby_known and f.status = 'Archived' then f.archived_at end as archived_at,
  case when f.ashby_known and f.status = 'Archived' then f.leave_stage_id end as leave_stage_id,
  case when f.ashby_known and f.status = 'Archived' and f.leave_stage_id is not null
       then coalesce(f.leave_title_cat, f.leave_title_seen) end as leave_stage_title,
  case when f.ashby_known and f.status = 'Archived' and f.leave_stage_id is not null then f.leave_milestone end as leave_milestone,
  case when f.ashby_known and f.status = 'Archived' and f.leave_stage_id is not null then f.leave_order end as leave_order,
  (f.ashby_known and f.status is not distinct from 'Archived' and f.leave_stage_id is not null
   and (f.leave_stage_id = f.christy_stage_id or f.leave_milestone is not distinct from 'christy')) as archived_christy,
  case when f.ashby_known and f.status = 'Archived' then
    case
      when f.reason_type = 'RejectedByOrg' then 'rejected_by_org'
      when f.reason_type = 'RejectedByCandidate' then 'rejected_by_candidate'
      when f.reason_type is null then 'none'
      else 'other'
    end end as archive_reason_type,
  case when f.ashby_known and f.status = 'Archived' then f.archive_reason_text end as archive_reason_text,
  case when f.ashby_known then
    greatest(f.history_last_move_at, case when f.status = 'Archived' then f.archived_at end) end as last_move_at,
  (f.ashby_known and f.current_job_id is not null and f.external_job_id is not null
   and f.current_job_id <> f.external_job_id) as transferred_out
from facts f
$compute$;

-- The application links behind a set of marks (a superset is harmless: an unchanged link writes
-- nothing). A stage reaches every link whose history, Christy stage, current or last stage may name
-- it; a session every link that holds it (the link's own session or one of its engagements').
create or replace function screening_v2.impact_facts_resolve(p_marks bigint[])
returns uuid[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with m as (
    select d.kind, d.ref_id, d.ref_key
      from screening_v2.impact_application_dirty d
     where d.mark_id = any(p_marks)
  ),
  ids as (
    select m.ref_id as id from m where m.kind = 'link'
    union
    select l.id from m join screening_v2.ashby_application_links l on l.candidate_id = m.ref_id
     where m.kind = 'candidate'
    union
    select e.application_link_id from m join screening_v2.phone_engagements e on e.id = m.ref_id
     where m.kind = 'engagement'
    union
    select l.id from m join screening_v2.ashby_application_links l on l.session_id = m.ref_id
     where m.kind = 'session'
    union
    select e.application_link_id from m join screening_v2.phone_engagements e on e.session_id = m.ref_id
     where m.kind = 'session'
    union
    select l.id from m join screening_v2.ashby_application_links l on l.job_mapping_id = m.ref_id
     where m.kind = 'mapping'
    union
    select l.id from m join screening_v2.ashby_application_links l on l.external_stage_id = m.ref_key
     where m.kind = 'stage'
    union
    select l.id from m
      join screening_v2.ashby_job_mappings jm on jm.ai_screening_stage_id = m.ref_key
      join screening_v2.ashby_application_links l on l.job_mapping_id = jm.id
     where m.kind = 'stage'
    union
    select i.application_link_id from m join screening_v2.ashby_application_stage_intervals i on i.stage_id = m.ref_key
     where m.kind = 'stage'
    union
    select p.application_link_id from m join screening_v2.ashby_application_progress p on p.current_stage_id = m.ref_key
     where m.kind = 'stage'
    union
    select p.application_link_id from m join screening_v2.ashby_application_progress p on p.archive_reason_id = m.ref_key
     where m.kind = 'reason'
  )
  select coalesce(array_agg(ids.id order by ids.id), '{}') from ids where ids.id is not null;
$$;

-- Recomputes the given links: upserts every row the view's definition answers for them, writing only
-- a row that differs, and deletes the facts of any of them the view no longer has (erased,
-- restricted, a public booking import, no longer an Ashby link, deleted). Answers the rows written
-- and removed.
create or replace function screening_v2.impact_facts_apply(p_links uuid[])
returns table (written integer, removed integer)
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  with c as materialized (
    select * from screening_v2.impact_application_compute(p_links)
  ),
  up as (
    insert into screening_v2.impact_application_facts as f
    select * from c
    order by c.application_link_id
    on conflict (application_link_id) do update
       set job_mapping_id = excluded.job_mapping_id, candidate_id = excluded.candidate_id,
           in_impact = excluded.in_impact, screening_mode = excluded.screening_mode,
           christy_stage_id = excluded.christy_stage_id, came_in_at = excluded.came_in_at,
           came_in_from_history = excluded.came_in_from_history, cohort_day = excluded.cohort_day,
           called = excluded.called, called_at = excluded.called_at, answered = excluded.answered,
           answered_at = excluded.answered_at, connected = excluded.connected,
           connected_at = excluded.connected_at, has_assessment = excluded.has_assessment,
           verdict = excluded.verdict, provisional = excluded.provisional, verdict_at = excluded.verdict_at,
           score = excluded.score, decision_blocked = excluded.decision_blocked,
           ashby_known = excluded.ashby_known, last_checked_at = excluded.last_checked_at,
           next_check_at = excluded.next_check_at, check_error_code = excluded.check_error_code,
           status = excluded.status, current_stage_id = excluded.current_stage_id,
           current_stage_title = excluded.current_stage_title, current_milestone = excluded.current_milestone,
           still_christy = excluded.still_christy, moved_forward = excluded.moved_forward,
           moved_forward_at = excluded.moved_forward_at, reached_r1 = excluded.reached_r1,
           r1_at = excluded.r1_at, reached_r2 = excluded.reached_r2, r2_at = excluded.r2_at,
           reached_offer = excluded.reached_offer, offer_at = excluded.offer_at,
           reached_hired = excluded.reached_hired, hired_at = excluded.hired_at, decided = excluded.decided,
           decided_at = excluded.decided_at, archived = excluded.archived, archived_at = excluded.archived_at,
           leave_stage_id = excluded.leave_stage_id, leave_stage_title = excluded.leave_stage_title,
           leave_milestone = excluded.leave_milestone, leave_order = excluded.leave_order,
           archived_christy = excluded.archived_christy, archive_reason_type = excluded.archive_reason_type,
           archive_reason_text = excluded.archive_reason_text, last_move_at = excluded.last_move_at,
           transferred_out = excluded.transferred_out
     where (f.job_mapping_id, f.candidate_id, f.in_impact, f.screening_mode, f.christy_stage_id, f.came_in_at,
            f.came_in_from_history, f.cohort_day, f.called, f.called_at, f.answered, f.answered_at,
            f.connected, f.connected_at, f.has_assessment, f.verdict, f.provisional, f.verdict_at, f.score,
            f.decision_blocked, f.ashby_known, f.last_checked_at, f.next_check_at, f.check_error_code,
            f.status, f.current_stage_id, f.current_stage_title, f.current_milestone, f.still_christy,
            f.moved_forward, f.moved_forward_at, f.reached_r1, f.r1_at, f.reached_r2, f.r2_at,
            f.reached_offer, f.offer_at, f.reached_hired, f.hired_at, f.decided, f.decided_at, f.archived,
            f.archived_at, f.leave_stage_id, f.leave_stage_title, f.leave_milestone, f.leave_order,
            f.archived_christy, f.archive_reason_type, f.archive_reason_text, f.last_move_at,
            f.transferred_out)
           is distinct from
           (excluded.job_mapping_id, excluded.candidate_id, excluded.in_impact, excluded.screening_mode,
            excluded.christy_stage_id, excluded.came_in_at, excluded.came_in_from_history,
            excluded.cohort_day, excluded.called, excluded.called_at, excluded.answered, excluded.answered_at,
            excluded.connected, excluded.connected_at, excluded.has_assessment, excluded.verdict,
            excluded.provisional, excluded.verdict_at, excluded.score, excluded.decision_blocked,
            excluded.ashby_known, excluded.last_checked_at, excluded.next_check_at, excluded.check_error_code,
            excluded.status, excluded.current_stage_id, excluded.current_stage_title,
            excluded.current_milestone, excluded.still_christy, excluded.moved_forward,
            excluded.moved_forward_at, excluded.reached_r1, excluded.r1_at, excluded.reached_r2,
            excluded.r2_at, excluded.reached_offer, excluded.offer_at, excluded.reached_hired,
            excluded.hired_at, excluded.decided, excluded.decided_at, excluded.archived, excluded.archived_at,
            excluded.leave_stage_id, excluded.leave_stage_title, excluded.leave_milestone,
            excluded.leave_order, excluded.archived_christy, excluded.archive_reason_type,
            excluded.archive_reason_text, excluded.last_move_at, excluded.transferred_out)
    returning 1
  ),
  del as (
    delete from screening_v2.impact_application_facts f
     where f.application_link_id = any(p_links)
       and not exists (select 1 from c where c.application_link_id = f.application_link_id)
    returning 1
  )
  select (select count(*) from up)::integer, (select count(*) from del)::integer;
$$;

-- One refresh pass: claims up to p_limit marks that are claimable now (oldest first; a mark a writer
-- still holds is passed over), resolves them to links, applies them and deletes exactly those marks,
-- all in this one transaction. SINGLE-FLIGHT: if another refresh holds the advisory lock this answers
-- `busy` at once and does nothing (it never waits), so two refreshes can never write one link from
-- two different snapshots. When the batch fails, each mark is retried alone (poison isolation, in its
-- own subtransaction) and a mark that still fails is backed off (5 s doubling to 10 minutes; newer
-- marks go first). Answers counts only: busy, claimed, links, written, removed, failed, pending (all
-- marks left, backed-off ones included).
create or replace function screening_v2.impact_facts_refresh(p_limit integer default 200)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_marks bigint[];
  v_links uuid[];
  v_one uuid[];
  v_mark bigint;
  v_w integer;
  v_r integer;
  v_nlinks integer := 0;
  v_written integer := 0;
  v_removed integer := 0;
  v_failed integer := 0;
begin
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'impact_facts_refresh_limit' using errcode = '22023';
  end if;
  if not pg_try_advisory_xact_lock(hashtext('screening_v2.impact_facts_refresh')) then
    return jsonb_build_object('busy', true, 'claimed', 0, 'links', 0, 'written', 0, 'removed', 0, 'failed', 0,
                              'pending', (select count(*) from screening_v2.impact_application_dirty));
  end if;

  v_marks := array(
    select d.mark_id
      from screening_v2.impact_application_dirty d
     where d.retry_at is null or d.retry_at <= v_now
     order by d.mark_id
     limit p_limit
       for update of d skip locked);

  if cardinality(v_marks) > 0 then
    begin
      v_links := screening_v2.impact_facts_resolve(v_marks);
      select a.written, a.removed into v_written, v_removed from screening_v2.impact_facts_apply(v_links) a;
      v_nlinks := cardinality(v_links);
      delete from screening_v2.impact_application_dirty d where d.mark_id = any(v_marks);
    exception when others then
      v_written := 0;
      v_removed := 0;
      v_nlinks := 0;
      foreach v_mark in array v_marks loop
        begin
          v_one := screening_v2.impact_facts_resolve(array[v_mark]);
          select a.written, a.removed into v_w, v_r from screening_v2.impact_facts_apply(v_one) a;
          v_written := v_written + v_w;
          v_removed := v_removed + v_r;
          v_nlinks := v_nlinks + cardinality(v_one);
          delete from screening_v2.impact_application_dirty d where d.mark_id = v_mark;
        exception when others then
          v_failed := v_failed + 1;
          update screening_v2.impact_application_dirty d
             set failures = least(d.failures + 1, 1000),
                 retry_at = clock_timestamp()
                            + make_interval(secs => least(600, 5 * power(2, least(d.failures, 7))::integer))
           where d.mark_id = v_mark;
        end;
      end loop;
    end;
  end if;

  return jsonb_build_object(
    'busy', false,
    'claimed', cardinality(v_marks),
    'links', v_nlinks,
    'written', v_written,
    'removed', v_removed,
    'failed', v_failed,
    'pending', (select count(*) from screening_v2.impact_application_dirty));
end;
$$;

-- Counts only (never an id): what an operator checks before and after switching.
create or replace function screening_v2.impact_facts_health()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'facts_rows', (select count(*) from screening_v2.impact_application_facts),
    'marks', (select count(*) from screening_v2.impact_application_dirty),
    'marks_claimable', (select count(*) from screening_v2.impact_application_dirty
                         where retry_at is null or retry_at <= now()),
    'marks_backed_off', (select count(*) from screening_v2.impact_application_dirty where retry_at > now()),
    'marks_failed_before', (select count(*) from screening_v2.impact_application_dirty where failures > 0),
    'oldest_mark_age_seconds', (select floor(extract(epoch from now() - min(marked_at)))::bigint
                                  from screening_v2.impact_application_dirty),
    'marks_by_kind', coalesce((select jsonb_object_agg(k.kind, k.n)
                                 from (select kind, count(*) as n from screening_v2.impact_application_dirty
                                        group by kind) k), '{}'::jsonb));
$$;

-- The complete comparison of the stored facts with the view, for an operator: how many applications
-- the view has and the facts miss, the facts have and the view does not, and differ, and per COLUMN
-- NAME how many differ. Counts and column names only, never an id or a value. One full evaluation of
-- the view (what one page view costs today). Read-only.
create or replace function screening_v2.impact_facts_compare()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with v as materialized (
    select x.application_link_id as id, to_jsonb(x) as j from screening_v2.v_ashby_application_impact x
  ),
  f as materialized (
    select y.application_link_id as id, to_jsonb(y) as j from screening_v2.impact_application_facts y
  ),
  pairs as (
    select v.id as v_id, f.id as f_id, v.j as vj, f.j as fj from v full join f on f.id = v.id
  ),
  diff as (
    select p.v_id, e.key
      from pairs p
      cross join lateral jsonb_each(p.vj) e
     where p.v_id is not null and p.f_id is not null
       and e.value is distinct from (p.fj -> e.key)
  )
  select jsonb_build_object(
    'view_rows', (select count(*) from v),
    'facts_rows', (select count(*) from f),
    'missing', (select count(*) from pairs where f_id is null),
    'extra', (select count(*) from pairs where v_id is null),
    'mismatched_rows', (select count(distinct v_id) from diff),
    'columns', coalesce((select jsonb_object_agg(d.key, d.n)
                           from (select key, count(*) as n from diff group by key) d), '{}'::jsonb),
    'pending_marks', (select count(*) from screening_v2.impact_application_dirty));
$$;

-- Marks every link whose stored facts differ from the view (missing, extra or changed): the repair
-- after a failed mark or a hand edit. Writes only when there is drift. Answers the marks written.
create or replace function screening_v2.impact_facts_mark_drift()
returns integer
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  with v as materialized (
    select x.application_link_id as id, to_jsonb(x) as j from screening_v2.v_ashby_application_impact x
  ),
  f as materialized (
    select y.application_link_id as id, to_jsonb(y) as j from screening_v2.impact_application_facts y
  )
  select screening_v2.impact_facts_mark_ids('link', array(
    select coalesce(v.id, f.id) from v full join f on f.id = v.id
     where v.id is null or f.id is null or v.j is distinct from f.j
     order by 1));
$$;

-- Marks every Ashby application link (the operator's "rebuild everything"; free marks are not
-- duplicated). Answers the marks written.
create or replace function screening_v2.impact_facts_mark_all()
returns integer
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.impact_facts_mark_ids('link',
    array(select l.id from screening_v2.ashby_application_links l order by l.id));
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §6 the v2 functions: 0140 §3 to §5 lifted, reading the facts table
-- ═══════════════════════════════════════════════════════════════════════
-- Byte for byte the 0140 bodies (their only declaration) with exactly these substitutions, pinned by
-- impact-facts-migration.test.ts: the function names gain `_v2`, impact_application_rows( becomes
-- impact_application_rows_v2(, and screening_v2.v_ashby_application_impact becomes
-- screening_v2.impact_application_facts (three places: the rows, the maturity median and the
-- unlabelled-stage history). The facts table has the view's columns, so `select i.*` and every column
-- reference resolve to the same names and types; the output is the same.
create or replace function screening_v2.impact_application_rows_v2(
  p_from date,
  p_to date,
  p_job uuid,
  p_progress_enabled boolean,
  p_now timestamptz
)
returns table (
  application_link_id uuid,
  job_mapping_id      uuid,
  candidate_id        uuid,
  cohort_day          date,
  came_in_at          timestamptz,
  called_at           timestamptz,
  answered            boolean,
  verdict             text,
  provisional         boolean,
  has_assessment      boolean,
  decision_blocked    boolean,
  verdict_at          timestamptz,
  score               numeric,
  ashby_known         boolean,
  ashby_read          boolean,
  stale               boolean,
  status              text,
  current_stage_title text,
  current_milestone   text,
  still_christy       boolean,
  archived            boolean,
  archived_christy    boolean,
  is_active           boolean,
  leave_stage_id      text,
  leave_stage_title   text,
  leave_milestone     text,
  leave_order         integer,
  archive_reason_type text,
  archive_reason_text text,
  decided_at          timestamptz,
  r1_at               timestamptz,
  r2_at               timestamptz,
  offer_at            timestamptz,
  hired_at            timestamptz,
  last_move_at        timestamptz,
  n_called            boolean,
  n_connected         boolean,
  n_scored            boolean,
  n_decided           boolean,
  a_fwd               boolean,
  a_r1                boolean,
  a_r2                boolean,
  a_offer             boolean,
  a_hired             boolean,
  furthest            integer,
  is_still            boolean,
  is_dropped          boolean
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with v as (
    select i.*
      from screening_v2.impact_application_facts i
     where i.in_impact
       and i.cohort_day between p_from and p_to
       and (p_job is null or i.job_mapping_id = p_job)
  ),
  r as (
    select v.*,
           (coalesce(p_progress_enabled, false) and coalesce(bool_or(v.ashby_known) over (), false)) as rd
      from v
  ),
  g as (
    select r.*,
           r.called as x_called,
           (r.called and r.connected) as x_connected,
           (r.called and r.connected and r.verdict in ('select', 'borderline', 'reject')) as x_scored,
           (r.rd and r.decided) as x_decided,
           (r.rd and r.moved_forward) as x_fwd,
           (r.rd and r.moved_forward and r.reached_r1) as x_r1,
           (r.rd and r.moved_forward and r.reached_r1 and r.reached_r2) as x_r2,
           (r.rd and r.moved_forward and r.reached_r1 and r.reached_r2 and r.reached_offer) as x_offer,
           (r.rd and r.moved_forward and r.reached_r1 and r.reached_r2 and r.reached_offer and r.reached_hired) as x_hired
      from r
  )
  select
    g.application_link_id,
    g.job_mapping_id,
    g.candidate_id,
    g.cohort_day,
    g.came_in_at,
    g.called_at,
    (g.called and g.answered),
    g.verdict,
    g.provisional,
    g.has_assessment,
    g.decision_blocked,
    g.verdict_at,
    g.score,
    g.ashby_known,
    g.rd,
    (g.next_check_at is not null and g.next_check_at <> 'infinity'::timestamptz
     and g.next_check_at < coalesce(p_now, now()) - interval '1 day'),
    case when g.rd then g.status end,
    case when g.rd then g.current_stage_title end,
    case when g.rd then g.current_milestone end,
    (g.rd and g.still_christy),
    (g.rd and g.archived),
    (g.rd and g.archived_christy),
    (g.rd and g.status is not distinct from 'Active'),
    case when g.rd then g.leave_stage_id end,
    case when g.rd then g.leave_stage_title end,
    case when g.rd then g.leave_milestone end,
    case when g.rd then g.leave_order end,
    case when g.rd then g.archive_reason_type end,
    case when g.rd then g.archive_reason_text end,
    case when g.rd then g.decided_at end,
    case when g.rd then g.r1_at end,
    case when g.rd then g.r2_at end,
    case when g.rd then g.offer_at end,
    case when g.rd then g.hired_at end,
    case when g.rd then g.last_move_at end,
    g.x_called,
    g.x_connected,
    g.x_scored,
    (g.x_scored and g.x_decided),
    g.x_fwd,
    g.x_r1,
    g.x_r2,
    g.x_offer,
    g.x_hired,
    case
      when not g.x_called then 0
      when not g.x_connected then 1
      when not g.x_scored then 2
      when not g.x_decided then 3
      when not g.x_fwd then 4
      when not g.x_r1 then 5
      when not g.x_r2 then 6
      when not g.x_offer then 7
      when not g.x_hired then 8
      else 9
    end,
    (g.rd and g.status in ('Active', 'Lead')),
    (g.rd and g.status is not distinct from 'Archived')
  from g
$$;

create or replace function screening_v2.impact_summary_v2(
  p_from date default null,
  p_to date default null,
  p_job uuid default null,
  p_progress_enabled boolean default false,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now      timestamptz := coalesce(p_now, now());
  v_today    date := (coalesce(p_now, now()) at time zone 'Asia/Kolkata')::date;
  v_from     date;
  v_to       date;
  v_last     timestamptz;
  v_mature   integer;
  v_unlab    integer;
  v_unread   integer;
  v_mappings integer;
  v_out      jsonb;
begin
  v_from := coalesce(p_from, date_trunc('week', (v_today - 77)::timestamp)::date);
  v_to := coalesce(p_to, v_today);
  if v_from > v_to or v_to - v_from > 3660 then
    return jsonb_build_object('status', 'invalid_filter');
  end if;
  if p_job is not null and not exists (
    select 1 from screening_v2.ashby_job_mappings m
      left join screening_v2.ashby_impact_exclusions x on x.job_mapping_id = m.id
     where m.id = p_job and m.provider = 'ashby' and not coalesce(x.excluded, m.archived_at is not null)
  ) then
    return jsonb_build_object('status', 'unknown_job');
  end if;

  select max(finished_at) into v_last from screening_v2.ashby_progress_runs;

  -- A cohort is still maturing while it is younger than the usual time to
  -- hire (the median came in -> hired over every counted application, with
  -- at least 5 hires), and never under six weeks.
  v_mature := 42;
  if coalesce(p_progress_enabled, false) then
    select greatest(42, ceil(percentile_cont(0.5) within group (order by h.d))::integer)
      into v_mature
      from (select extract(epoch from (i.hired_at - i.came_in_at)) / 86400.0 as d
              from screening_v2.impact_application_facts i
             where i.in_impact and i.reached_hired and i.hired_at > i.came_in_at) h
    having count(*) >= 5;
    v_mature := coalesce(v_mature, 42);
  end if;

  -- Labels: the counted plans' stages after the Christy stage, and stages
  -- seen only in counted history after the application came in, that nobody
  -- has labelled. Stages before the Christy stage never matter.
  with live as (
    select m.id, m.ai_screening_stage_id
      from screening_v2.ashby_job_mappings m
      left join screening_v2.ashby_impact_exclusions x on x.job_mapping_id = m.id
     where m.provider = 'ashby' and not coalesce(x.excluded, m.archived_at is not null)
  ),
  anchors as (
    select distinct c.interview_plan_id, c.order_in_plan as christy_order
      from live join screening_v2.ashby_stage_catalog c on c.stage_id = live.ai_screening_stage_id
  ),
  plan_gaps as (
    select c.stage_id
      from screening_v2.ashby_stage_catalog c
      join anchors a on a.interview_plan_id = c.interview_plan_id
     where c.not_in_plan_since is null and c.milestone is null
       and coalesce(c.stage_type, '') not in ('Archived', 'Lead')
       and (c.order_in_plan is null or a.christy_order is null or c.order_in_plan > a.christy_order)
  ),
  history_gaps as (
    select distinct i.stage_id
      from screening_v2.ashby_application_stage_intervals i
      join screening_v2.impact_application_facts v on v.application_link_id = i.application_link_id
      left join screening_v2.ashby_stage_catalog c on c.stage_id = i.stage_id
     where v.in_impact and i.gone_at is null and c.milestone is null
       and coalesce(c.stage_type, '') not in ('Archived', 'Lead')
       and i.stage_id is distinct from v.christy_stage_id
       and (i.entered_at is null or i.entered_at >= v.came_in_at)
       and not exists (
         select 1 from anchors a
          where a.interview_plan_id = c.interview_plan_id
            and a.christy_order is not null and c.order_in_plan is not null
            and c.order_in_plan <= a.christy_order)
  )
  select (select count(*) from (select stage_id from plan_gaps union select stage_id from history_gaps) g),
         (select count(*) from live l
           where l.ai_screening_stage_id is null
              or not exists (select 1 from screening_v2.ashby_stage_catalog c where c.stage_id = l.ai_screening_stage_id)),
         (select count(*) from live)
    into v_unlab, v_unread, v_mappings;

  with
  f as materialized (
    select * from screening_v2.impact_application_rows_v2(v_from, v_to, p_job, p_progress_enabled, v_now)
  ),
  cov as (
    select count(*)::integer as total,
           count(*) filter (where f.ashby_known)::integer as checked,
           count(*) filter (where f.stale)::integer as stale,
           coalesce(bool_or(f.ashby_read), false) as rd
      from f
  ),
  steps (idx, step, label) as (
    values (0, 'came_in', 'Came in'), (1, 'called', 'Christy called'), (2, 'connected', 'Christy connected'),
           (3, 'scored', 'Scored'), (4, 'decided', 'A person decided in Ashby'),
           (5, 'moved_forward', 'Moved forward in Ashby'), (6, 'r1', 'R1 or later'), (7, 'r2', 'R2 or later'),
           (8, 'offer', 'Offer or later'), (9, 'hired', 'Hired')
  ),
  sc as (
    select s.idx, s.step, s.label,
           count(f.application_link_id) filter (where f.furthest >= s.idx) as reached,
           count(f.application_link_id) filter (where f.furthest = s.idx and f.is_still) as still,
           count(f.application_link_id) filter (where f.furthest = s.idx and f.is_dropped) as dropped
      from steps s left join f on true
     group by s.idx, s.step, s.label
  ),
  sc2 as (
    select sc.*, lag(sc.reached) over (order by sc.idx) as prev,
           first_value(sc.reached) over (order by sc.idx) as came
      from sc
  ),
  pipeline as (
    select jsonb_agg(
             jsonb_build_object(
               'step', sc2.step,
               'label', sc2.label,
               'reached', case when sc2.idx >= 4 and not cov.rd then null else sc2.reached end,
               'ofPrevious', case when sc2.idx = 0 or (sc2.idx >= 4 and not cov.rd) or sc2.prev = 0 then null
                                  else round(sc2.reached::numeric / sc2.prev, 3) end,
               'ofCameIn', case when (sc2.idx >= 4 and not cov.rd) or sc2.came = 0 then null
                                else round(sc2.reached::numeric / sc2.came, 3) end,
               'stillHere', case when not cov.rd or sc2.idx in (4, 9) then null else sc2.still end,
               'droppedHere', case when not cov.rd or sc2.idx = 9 then null else sc2.dropped end)
             || case when sc2.step = 'connected' then jsonb_build_object('sub', jsonb_build_object(
                  'label', 'Call answered',
                  'reached', (select count(*) from f where f.n_called and f.answered)))
                else '{}'::jsonb end
             order by sc2.idx) as j
      from sc2 cross join cov
  ),
  vrows (ord, verdict, label) as (
    values (1, 'select', 'Select'), (2, 'borderline', 'Borderline'), (3, 'reject', 'Reject'),
           (4, 'held', 'Held (thin evidence)'), (5, 'none', 'No verdict')
  ),
  vc as (
    select r.ord, r.verdict, r.label,
           count(f.application_link_id) as total,
           -- This row's own gate: Ashby has been read for one of ITS applications.
           coalesce(bool_or(f.ashby_read and f.ashby_known), false) as rd,
           count(f.application_link_id) filter (where f.still_christy) as still_christy,
           count(f.application_link_id) filter (where f.archived_christy) as archived_christy,
           count(f.application_link_id) filter (where f.a_fwd) as moved_forward,
           count(f.application_link_id) filter (where f.a_r1) as r1,
           count(f.application_link_id) filter (where f.a_r2) as r2,
           count(f.application_link_id) filter (where f.a_offer) as offer,
           count(f.application_link_id) filter (where f.a_hired) as hired,
           count(f.application_link_id) filter (where f.is_active) as active
      from vrows r
      left join f on f.n_connected and f.verdict = r.verdict and not f.decision_blocked
     group by r.ord, r.verdict, r.label
  ),
  verdicts as (
    select jsonb_build_object(
             'columns', jsonb_build_array(
               jsonb_build_object('key', 'still_christy', 'label', 'Still in the Christy stage'),
               jsonb_build_object('key', 'archived_christy', 'label', 'Archived from the Christy stage'),
               jsonb_build_object('key', 'moved_forward', 'label', 'Moved forward'),
               jsonb_build_object('key', 'r1', 'label', 'R1 or later'),
               jsonb_build_object('key', 'r2', 'label', 'R2 or later'),
               jsonb_build_object('key', 'offer', 'label', 'Offer or later'),
               jsonb_build_object('key', 'hired', 'label', 'Hired'),
               jsonb_build_object('key', 'active', 'label', 'Still active')),
             'rows', jsonb_agg(jsonb_build_object(
               'verdict', vc.verdict, 'label', vc.label, 'total', vc.total,
               -- An empty row has nothing unread: it follows the window, so its cells are 0 once Ashby is read.
               'cells', case when vc.rd or (vc.total = 0 and cov.rd) then jsonb_build_object(
                          'still_christy', vc.still_christy, 'archived_christy', vc.archived_christy,
                          'moved_forward', vc.moved_forward, 'r1', vc.r1, 'r2', vc.r2, 'offer', vc.offer,
                          'hired', vc.hired, 'active', vc.active)
                        else jsonb_build_object(
                          'still_christy', null, 'archived_christy', null, 'moved_forward', null,
                          'r1', null, 'r2', null, 'offer', null, 'hired', null, 'active', null) end)
               order by vc.ord)) as j
      from vc cross join cov
  ),
  lv as (
    select f.leave_stage_id, max(f.leave_stage_title) as title, max(f.leave_milestone) as milestone,
           min(f.leave_order) as ord, count(*) as archived,
           count(*) filter (where f.archive_reason_type = 'rejected_by_org') as by_org,
           count(*) filter (where f.archive_reason_type = 'rejected_by_candidate') as by_candidate,
           count(*) filter (where f.archive_reason_type = 'other') as by_other,
           count(*) filter (where f.archive_reason_type = 'none') as by_none
      from f
     where f.archived and f.leave_stage_id is not null
     group by f.leave_stage_id
  ),
  leaves as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'stageId', lv.leave_stage_id,
             'stageTitle', coalesce(lv.title, 'Untitled stage'),
             'milestone', lv.milestone,
             'archived', lv.archived,
             'byReasonType', jsonb_build_object('rejected_by_org', lv.by_org, 'rejected_by_candidate', lv.by_candidate,
                                                'other', lv.by_other, 'none', lv.by_none),
             'topReasons', coalesce((
               select jsonb_agg(jsonb_build_object('text', t.text, 'count', t.cnt) order by t.cnt desc, t.text)
                 from (select f2.archive_reason_text as text, count(*) as cnt
                         from f f2
                        where f2.archived and f2.leave_stage_id = lv.leave_stage_id
                          and f2.archive_reason_text is not null
                        group by f2.archive_reason_text
                        order by count(*) desc, f2.archive_reason_text
                        limit 5) t), '[]'::jsonb))
             order by lv.ord nulls last, lv.title, lv.leave_stage_id), '[]'::jsonb) as j
      from lv
  ),
  dur as (
    select 'entry_to_first_call' as key, extract(epoch from (f.called_at - f.came_in_at)) / 86400.0 as d
      from f where f.n_called and f.called_at >= f.came_in_at
    union all
    select 'entry_to_verdict', extract(epoch from (f.verdict_at - f.came_in_at)) / 86400.0
      from f where f.n_scored and f.verdict_at >= f.came_in_at
    union all
    select 'verdict_to_decision', extract(epoch from (f.decided_at - f.verdict_at)) / 86400.0
      from f where f.n_decided and f.decided_at >= f.verdict_at
    union all
    select 'christy_to_r1', extract(epoch from (f.r1_at - f.came_in_at)) / 86400.0
      from f where f.a_r1 and f.n_decided and f.r1_at > f.came_in_at
    union all
    select 'r1_to_r2', extract(epoch from (f.r2_at - f.r1_at)) / 86400.0
      from f where f.a_r2 and f.n_decided and f.r2_at > f.r1_at
    union all
    select 'r2_to_offer', extract(epoch from (f.offer_at - f.r2_at)) / 86400.0
      from f where f.a_offer and f.n_decided and f.offer_at > f.r2_at
    union all
    select 'offer_to_hired', extract(epoch from (f.hired_at - f.offer_at)) / 86400.0
      from f where f.a_hired and f.n_decided and f.hired_at > f.offer_at
  ),
  tkeys (ord, key, label) as (
    values (1, 'entry_to_first_call', 'Christy stage to first call'),
           (2, 'entry_to_verdict', 'Christy stage to verdict'),
           (3, 'verdict_to_decision', 'Verdict to a person deciding'),
           (4, 'christy_to_r1', 'Christy stage to R1'),
           (5, 'r1_to_r2', 'R1 to R2'),
           (6, 'r2_to_offer', 'R2 to Offer'),
           (7, 'offer_to_hired', 'Offer to Hired')
  ),
  tm as (
    select t.ord, t.key, t.label,
           count(d.d) as n,
           percentile_cont(0.5) within group (order by d.d) as med,
           percentile_cont(0.9) within group (order by d.d) as p90
      from tkeys t
      left join dur d on d.key = t.key
     group by t.ord, t.key, t.label
  ),
  timings as (
    select jsonb_agg(jsonb_build_object(
             'key', tm.key, 'label', tm.label,
             'medianDays', case when tm.n >= 5 then round(tm.med::numeric, 2) end,
             'p90Days', case when tm.n >= 5 then round(tm.p90::numeric, 2) end,
             'n', tm.n) order by tm.ord) as j
      from tm
  ),
  wk as (
    select date_trunc('week', f.cohort_day::timestamp)::date as week_start,
           count(*) as came,
           -- This week's own gate, so a week answers the same alone as in a longer view.
           coalesce(bool_or(f.ashby_read and f.ashby_known), false) as rd,
           count(*) filter (where f.n_connected) as c_connected,
           count(*) filter (where f.n_scored) as c_scored,
           count(*) filter (where f.n_decided and f.a_fwd) as c_fwd,
           count(*) filter (where f.n_decided and f.a_r1) as c_r1,
           count(*) filter (where f.n_decided and f.a_r2) as c_r2,
           count(*) filter (where f.n_decided and f.a_offer) as c_offer,
           count(*) filter (where f.n_decided and f.a_hired) as c_hired
      from f group by 1
  ),
  cohorts as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'weekStart', to_char(wk.week_start, 'YYYY-MM-DD'),
             'ageDays', v_today - wk.week_start,
             'maturing', (v_today - wk.week_start) < v_mature,
             'cameIn', wk.came,
             'shares', jsonb_build_object(
               'connected', round(wk.c_connected::numeric / wk.came, 3),
               'scored', round(wk.c_scored::numeric / wk.came, 3),
               'moved_forward', case when wk.rd then round(wk.c_fwd::numeric / wk.came, 3) end,
               'r1', case when wk.rd then round(wk.c_r1::numeric / wk.came, 3) end,
               'r2', case when wk.rd then round(wk.c_r2::numeric / wk.came, 3) end,
               'offer', case when wk.rd then round(wk.c_offer::numeric / wk.came, 3) end,
               'hired', case when wk.rd then round(wk.c_hired::numeric / wk.came, 3) end))
             order by wk.week_start), '[]'::jsonb) as j
      from wk
  ),
  jobs_all as (
    select m.id,
           r.title || case when nullif(btrim(m.label), '') is not null and lower(btrim(m.label)) <> lower(r.title)
                           then ' (' || btrim(m.label) || ')' else '' end as label
      from screening_v2.ashby_job_mappings m
      join screening_v2.roles r on r.id = m.role_id
      left join screening_v2.ashby_impact_exclusions x on x.job_mapping_id = m.id
     where m.provider = 'ashby' and not coalesce(x.excluded, m.archived_at is not null)
  ),
  bj as (
    select f.job_mapping_id, count(*) as came,
           -- This job's own gate, so a job answers the same alone as in the all-jobs view.
           coalesce(bool_or(f.ashby_read and f.ashby_known), false) as rd,
           count(*) filter (where f.n_connected) as c_connected,
           count(*) filter (where f.n_scored) as c_scored,
           count(*) filter (where f.n_decided and f.a_fwd) as c_fwd,
           count(*) filter (where f.n_decided and f.a_r1) as c_r1,
           count(*) filter (where f.n_decided and f.a_r2) as c_r2,
           count(*) filter (where f.n_decided and f.a_offer) as c_offer,
           count(*) filter (where f.n_decided and f.a_hired) as c_hired
      from f group by f.job_mapping_id
  ),
  by_job as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'jobId', bj.job_mapping_id,
             'label', coalesce(ja.label, 'Ashby job'),
             'cameIn', bj.came,
             'shares', jsonb_build_object(
               'connected', round(bj.c_connected::numeric / bj.came, 3),
               'scored', round(bj.c_scored::numeric / bj.came, 3),
               'moved_forward', case when bj.rd then round(bj.c_fwd::numeric / bj.came, 3) end,
               'r1', case when bj.rd then round(bj.c_r1::numeric / bj.came, 3) end,
               'r2', case when bj.rd then round(bj.c_r2::numeric / bj.came, 3) end,
               'offer', case when bj.rd then round(bj.c_offer::numeric / bj.came, 3) end,
               'hired', case when bj.rd then round(bj.c_hired::numeric / bj.came, 3) end))
             order by ja.label, bj.job_mapping_id), '[]'::jsonb) as j
      from bj
      left join jobs_all ja on ja.id = bj.job_mapping_id
  )
  select jsonb_build_object(
    'meta', jsonb_build_object(
      'generatedAt', v_now,
      'timezone', 'Asia/Kolkata',
      'progressEnabled', coalesce(p_progress_enabled, false),
      'lastPassAt', v_last,
      'coverage', jsonb_build_object('checked', cov.checked, 'total', cov.total),
      'staleRows', cov.stale,
      'labelsConfigured', v_mappings > 0 and v_unread = 0 and v_unlab = 0,
      'unlabelledStages', v_unlab,
      'minTimingN', 5),
    'filters', jsonb_build_object(
      'from', to_char(v_from, 'YYYY-MM-DD'),
      'to', to_char(v_to, 'YYYY-MM-DD'),
      'job', p_job,
      'jobs', coalesce((select jsonb_agg(jsonb_build_object('id', ja.id, 'label', ja.label) order by ja.label, ja.id)
                          from jobs_all ja), '[]'::jsonb)),
    'pipeline', (select j from pipeline),
    'verdictOutcomes', (select j from verdicts),
    'leaves', (select j from leaves),
    'timings', (select j from timings),
    'cohorts', (select j from cohorts),
    'byJob', (select j from by_job))
    into v_out
    from cov;

  return jsonb_build_object('status', 'ok', 'summary', v_out);
end;
$$;

create or replace function screening_v2.impact_candidates_v2(
  p_from date,
  p_to date,
  p_job uuid,
  p_step text,
  p_verdict text,
  p_outcome text,
  p_leave_stage_id text,
  p_dropped boolean,
  p_scope text,
  p_owner_id uuid,
  p_page integer,
  p_page_size integer,
  p_progress_enabled boolean default false,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now     timestamptz := coalesce(p_now, now());
  v_today   date := (coalesce(p_now, now()) at time zone 'Asia/Kolkata')::date;
  v_from    date;
  v_to      date;
  v_idx     integer;
  v_size    integer;
  v_page    integer;
  v_total   integer;
  v_hidden  integer;
  v_rows    jsonb;
begin
  if p_scope is null or p_scope not in ('all', 'owner') or (p_scope = 'owner' and p_owner_id is null) then
    return jsonb_build_object('status', 'invalid_scope');
  end if;
  v_from := coalesce(p_from, date_trunc('week', (v_today - 77)::timestamp)::date);
  v_to := coalesce(p_to, v_today);
  if v_from > v_to or v_to - v_from > 3660 then
    return jsonb_build_object('status', 'invalid_filter');
  end if;
  if (p_step is not null)::int + (p_verdict is not null or p_outcome is not null)::int + (p_leave_stage_id is not null)::int <> 1
     or (p_verdict is null) <> (p_outcome is null)
     or (coalesce(p_dropped, false) and p_step is null) then
    return jsonb_build_object('status', 'invalid_filter');
  end if;
  v_idx := case p_step
    when 'came_in' then 0 when 'called' then 1 when 'connected' then 2 when 'scored' then 3 when 'decided' then 4
    when 'moved_forward' then 5 when 'r1' then 6 when 'r2' then 7 when 'offer' then 8 when 'hired' then 9 end;
  if (p_step is not null and v_idx is null)
     or (coalesce(p_dropped, false) and v_idx = 9)
     or (p_verdict is not null and p_verdict not in ('select', 'borderline', 'reject', 'held', 'none'))
     or (p_outcome is not null and p_outcome not in
           ('still_christy', 'archived_christy', 'moved_forward', 'r1', 'r2', 'offer', 'hired', 'active'))
     or (p_leave_stage_id is not null
         and not (p_leave_stage_id ~ '^[A-Za-z0-9_.:-]+$' and length(p_leave_stage_id) <= 256)) then
    return jsonb_build_object('status', 'invalid_filter');
  end if;
  if p_job is not null and not exists (
    select 1 from screening_v2.ashby_job_mappings m
      left join screening_v2.ashby_impact_exclusions x on x.job_mapping_id = m.id
     where m.id = p_job and m.provider = 'ashby' and not coalesce(x.excluded, m.archived_at is not null)
  ) then
    return jsonb_build_object('status', 'unknown_job');
  end if;
  v_size := least(100, greatest(1, coalesce(p_page_size, 50)));
  v_page := greatest(1, coalesce(p_page, 1));

  with
  f as (
    select * from screening_v2.impact_application_rows_v2(v_from, v_to, p_job, p_progress_enabled, v_now)
  ),
  m as (
    select f.*
      from f
     where case
             -- An Ashby-side step is not known while Ashby is not read: nothing is behind it.
             when p_step is not null and not coalesce(p_dropped, false) then
               f.furthest >= v_idx and (v_idx < 4 or f.ashby_read)
             when p_step is not null then
               f.furthest = v_idx and f.is_dropped
             when p_verdict is not null then
               f.ashby_read and f.n_connected and f.verdict = p_verdict and not f.decision_blocked and case p_outcome
                 when 'still_christy' then f.still_christy
                 when 'archived_christy' then f.archived_christy
                 when 'moved_forward' then f.a_fwd
                 when 'r1' then f.a_r1
                 when 'r2' then f.a_r2
                 when 'offer' then f.a_offer
                 when 'hired' then f.a_hired
                 when 'active' then f.is_active
               end
             else
               f.archived and f.leave_stage_id = p_leave_stage_id
           end
  ),
  s as (
    select m.*, c.id as cand_id, c.name as cand_name, ro.title as role_title,
           not (p_scope = 'owner' and (c.id is null or c.owner_id is distinct from p_owner_id)) as visible
      from m
      left join screening_v2.candidates c on c.id = m.candidate_id
      left join screening_v2.roles ro on ro.id = c.role_id
  ),
  counted as (
    select count(*) filter (where s.visible)::integer as total,
           count(*) filter (where not s.visible)::integer as hidden
      from s
  ),
  paged as (
    select s.*,
           row_number() over (order by s.last_move_at desc nulls last, s.came_in_at desc, s.application_link_id) as rn
      from s where s.visible
  )
  select c.total, c.hidden,
         coalesce((
           select jsonb_agg(jsonb_build_object(
                    'candidateId', p.cand_id,
                    'name', p.cand_name,
                    'roleTitle', p.role_title,
                    'verdict', case when p.decision_blocked then null else p.verdict end,
                    'score', case when not p.decision_blocked and p.has_assessment then p.score end,
                    'provisional', not p.decision_blocked and p.provisional,
                    'currentStageTitle', p.current_stage_title,
                    'currentMilestone', p.current_milestone,
                    'status', p.status,
                    'enteredChristyAt', p.came_in_at,
                    'lastMoveAt', p.last_move_at)
                  order by p.rn)
             from paged p
            where p.rn > (v_page - 1)::bigint * v_size and p.rn <= v_page::bigint * v_size),
           '[]'::jsonb)
    into v_total, v_hidden, v_rows
    from counted c;

  return jsonb_build_object('status', 'ok', 'total', v_total, 'hidden', v_hidden,
                            'page', v_page, 'pageSize', v_size, 'rows', v_rows);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §7 grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.impact_facts_mark_ids(text, uuid[]) from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_facts_mark_keys(text, text[]) from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_facts_sources() from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_application_compute(uuid[]) from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_facts_resolve(bigint[]) from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_facts_apply(uuid[]) from public, anon, authenticated, service_role;
revoke all on function screening_v2.impact_facts_refresh(integer) from public, anon, authenticated;
revoke all on function screening_v2.impact_facts_health() from public, anon, authenticated;
revoke all on function screening_v2.impact_facts_compare() from public, anon, authenticated;
revoke all on function screening_v2.impact_facts_mark_drift() from public, anon, authenticated;
revoke all on function screening_v2.impact_facts_mark_all() from public, anon, authenticated;
revoke all on function screening_v2.impact_application_rows_v2(date, date, uuid, boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.impact_summary_v2(date, date, uuid, boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.impact_candidates_v2(date, date, uuid, text, text, text, text, boolean, text, uuid, integer, integer, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.impact_facts_refresh(integer) to service_role;
grant execute on function screening_v2.impact_facts_health() to service_role;
grant execute on function screening_v2.impact_facts_compare() to service_role;
grant execute on function screening_v2.impact_facts_mark_drift() to service_role;
grant execute on function screening_v2.impact_facts_mark_all() to service_role;
grant execute on function screening_v2.impact_application_rows_v2(date, date, uuid, boolean, timestamptz) to service_role;
grant execute on function screening_v2.impact_summary_v2(date, date, uuid, boolean, timestamptz) to service_role;
grant execute on function screening_v2.impact_candidates_v2(date, date, uuid, text, text, text, text, boolean, text, uuid, integer, integer, boolean, timestamptz)
  to service_role;

comment on table screening_v2.impact_application_facts is
  'M045 S12: v_ashby_application_impact stored, one row per application link, the view''s columns '
  'exactly. Written only by impact_facts_refresh; read by the _v2 impact functions when IMPACT_SOURCE '
  'is facts.';
comment on table screening_v2.impact_application_dirty is
  'M045 S12: append-only marks (link, candidate, engagement, session, mapping, stage or reason key) of '
  'what may have changed the impact facts; written by statement triggers, drained by impact_facts_refresh.';

-- ═══════════════════════════════════════════════════════════════════════
-- §8 LAST: the shared tables. One try-all-or-none lock, then the indexes, the triggers, the backfill.
-- ═══════════════════════════════════════════════════════════════════════
-- Every table below is locked SHARE ROW EXCLUSIVE (what CREATE TRIGGER takes anyway, and enough for
-- CREATE INDEX) by ONE statement with NOWAIT, retried for about 3 s: a busy table makes that attempt
-- fail and release whatever it took, so this transaction never waits in a lock queue while holding a
-- shared table. Order: the Ashby configuration and history tables, then the application's own write
-- order (link, engagement, attempts, plans, session, assessment, consent), `candidates` last.
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      lock table screening_v2.ashby_stage_catalog, screening_v2.ashby_archive_reasons,
                 screening_v2.ashby_job_mappings, screening_v2.ashby_impact_exclusions,
                 screening_v2.ashby_application_links, screening_v2.ashby_erased_application_links,
                 screening_v2.ashby_application_stage_intervals, screening_v2.ashby_application_progress,
                 screening_v2.phone_engagements, screening_v2.phone_call_attempts,
                 screening_v2.phone_session_plans, screening_v2.call_sessions, screening_v2.assessments,
                 screening_v2.consent_records, screening_v2.data_subject_requests, screening_v2.candidates
        in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'impact_facts_lock_busy' using
          hint = 'live writes held one of the tables for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- The refresh resolves a session to the engagements that hold it, and joins assessments by session:
-- neither column had an index (each table is small today; both grow with every call).
create index if not exists idx_phone_engagements_session_id
  on screening_v2.phone_engagements (session_id) where session_id is not null;
create index if not exists idx_assessments_session_id
  on screening_v2.assessments (session_id);

-- ashby_application_links
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_application_links;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_application_links
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_links();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_application_links;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_application_links
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_links();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_application_links;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_application_links
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_links();

-- ashby_job_mappings
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_job_mappings;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_job_mappings
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_job_mappings();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_job_mappings;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_job_mappings
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_job_mappings();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_job_mappings;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_job_mappings
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_job_mappings();

-- ashby_impact_exclusions
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_impact_exclusions;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_impact_exclusions
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_impact_exclusions();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_impact_exclusions;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_impact_exclusions
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_impact_exclusions();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_impact_exclusions;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_impact_exclusions
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_impact_exclusions();

-- ashby_erased_application_links
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_erased_application_links;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_erased_application_links
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_erased_application_links();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_erased_application_links;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_erased_application_links
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_erased_application_links();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_erased_application_links;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_erased_application_links
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_erased_application_links();

-- data_subject_requests
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.data_subject_requests;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.data_subject_requests
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_data_subject_requests();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.data_subject_requests;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.data_subject_requests
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_data_subject_requests();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.data_subject_requests;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.data_subject_requests
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_data_subject_requests();

-- ashby_stage_catalog
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_stage_catalog;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_stage_catalog
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_stage_catalog();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_stage_catalog;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_stage_catalog
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_stage_catalog();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_stage_catalog;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_stage_catalog
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_stage_catalog();

-- ashby_application_stage_intervals
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_application_stage_intervals;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_application_stage_intervals
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_stage_intervals();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_application_stage_intervals;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_application_stage_intervals
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_stage_intervals();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_application_stage_intervals;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_application_stage_intervals
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_stage_intervals();

-- phone_engagements
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.phone_engagements;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.phone_engagements
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_engagements();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.phone_engagements;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.phone_engagements
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_engagements();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.phone_engagements;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.phone_engagements
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_phone_engagements();

-- phone_call_attempts
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.phone_call_attempts;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.phone_call_attempts
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_call_attempts();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.phone_call_attempts;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.phone_call_attempts
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_call_attempts();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.phone_call_attempts;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.phone_call_attempts
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_phone_call_attempts();

-- phone_session_plans
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.phone_session_plans;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.phone_session_plans
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_session_plans();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.phone_session_plans;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.phone_session_plans
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_phone_session_plans();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.phone_session_plans;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.phone_session_plans
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_phone_session_plans();

-- call_sessions
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.call_sessions;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.call_sessions
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_call_sessions();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.call_sessions;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.call_sessions
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_call_sessions();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.call_sessions;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.call_sessions
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_call_sessions();

-- consent_records
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.consent_records;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.consent_records
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_consent_records();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.consent_records;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.consent_records
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_consent_records();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.consent_records;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.consent_records
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_consent_records();

-- assessments
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.assessments;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.assessments
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_assessments();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.assessments;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.assessments
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_assessments();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.assessments;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.assessments
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_assessments();

-- candidates
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.candidates;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.candidates
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_candidates();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.candidates;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.candidates
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_candidates();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.candidates;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.candidates
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_candidates();

-- ashby_application_progress
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_application_progress;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_application_progress
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_progress();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_application_progress;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_application_progress
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_progress();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_application_progress;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_application_progress
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_application_progress();

-- ashby_archive_reasons
drop trigger if exists trg_impact_facts_dirty_ins on screening_v2.ashby_archive_reasons;
create trigger trg_impact_facts_dirty_ins after insert on screening_v2.ashby_archive_reasons
  referencing new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_archive_reasons();
drop trigger if exists trg_impact_facts_dirty_upd on screening_v2.ashby_archive_reasons;
create trigger trg_impact_facts_dirty_upd after update on screening_v2.ashby_archive_reasons
  referencing old table as impact_old new table as impact_new
  for each statement execute function screening_v2.impact_facts_dirty_ashby_archive_reasons();
drop trigger if exists trg_impact_facts_dirty_del on screening_v2.ashby_archive_reasons;
create trigger trg_impact_facts_dirty_del after delete on screening_v2.ashby_archive_reasons
  referencing old table as impact_old
  for each statement execute function screening_v2.impact_facts_dirty_ashby_archive_reasons();

-- The backfill, after every trigger exists (the lock above keeps every writer out until commit):
-- each link without a facts row is marked once. On a re-run every link already has its row or its
-- free mark, so nothing new is written.
select screening_v2.impact_facts_mark_ids('link', array(
  select l.id
    from screening_v2.ashby_application_links l
   where not exists (select 1 from screening_v2.impact_application_facts f where f.application_link_id = l.id)
   order by l.id));

notify pgrst, 'reload schema';
