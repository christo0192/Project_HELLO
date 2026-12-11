-- 0188 (M045 S9, dark): the Candidates list read model. One narrow stored row of derived facts per
-- candidate, kept current by dirty marks and an API refresher, with incremental counts and an hourly
-- drift check. Nothing reads it while CANDIDATE_LIST_MODE is `legacy` (the default): the list, its
-- filters and its counts are exactly as they were. The search indexes the server-side list needs are
-- in 0189, apart, so this file touches the hot tables only for its triggers and the facts key.
--
-- WHY. The Candidates page loads every candidate with its assessments, links, phone progress and
-- review marks, then filters, counts and pages in the browser (design 3.0). At lakhs of candidates
-- that cannot stay fast. The list's filters and counts depend on values that exist only after the
-- API's enrichment runs (latest recommendation and score, resume review, intake type, phone state and
-- dial count, review state, the display status key), so the database must store them, indexed, and
-- keep them current (design 3a, hardened by 3m).
--
-- WHAT.
--   §1 candidate_list_facts: one row per candidate. Ids, codes, numbers and times only: no name,
--      email, phone number or free text (the phone reason is the API's closed allowlist, the status
--      columns are vocabulary codes). The facts are computed by the API with the SAME code the legacy
--      list runs (lib/candidate-list-enrichment.ts); SQL never re-derives them. `source_stamp` is an
--      md5 over the source columns the list reads, taken when the row was claimed for refresh, so the
--      drift check (§6) can tell a stored row from a changed source without re-deriving anything.
--      Ashby job state and role state are NOT stored: a reader joins ashby_job_mappings / roles (both
--      small). Nothing here depends on the clock: `waiting_since` is a timestamp, never a duration.
--   §2 candidate_list_dirty: candidates whose facts may be stale. APPEND-ONLY marks with no unique
--      key on the candidate, so a trigger's insert never waits on another transaction's mark. A mark
--      is skipped when the candidate already holds an unclaimed one, and that existing mark is then
--      held FOR KEY SHARE until the writing transaction ends: the refresher's claim (FOR UPDATE SKIP
--      LOCKED) passes over a held mark, so it can never consume the mark a write relies on and read
--      the source before that write commits. A failed refresh releases its marks with a growing
--      back-off (`retry_at`, `failures`), so one bad batch cannot hold the head of the queue.
--   §3 candidate_list_cube: count DELTAS per combination of the list's facet dimensions, written by a
--      row trigger on the facts table (an insert of a +1 and/or a -1 row, never an update, so two
--      writers can never deadlock on it), read through the view candidate_list_cube_totals, and
--      compacted and re-derived hourly by candidate_list_cube_rebuild (§7).
--   §4 dirty triggers on every table the list enrichment reads except the review marks (pinned by
--      candidate-facts-trigger-coverage.test.ts against the code): candidates, assessments,
--      call_sessions (the R1 exclusion), ashby_application_links, ashby_resume_ingestions,
--      phone_engagements, phone_call_attempts. ashby_job_mappings is read at query time and carries
--      none. phone_review_marks carries NONE on purpose (0171's guarantee: no trigger stands in the way
--      of writing or erasing a mark); its only writer, routes/review-marks.ts, marks the candidate
--      dirty itself, and the drift check (whose stamp covers the marks) is the backstop.
--      Each is a ROW trigger whose UPDATE fires only when a value the list derives from changes (the
--      WHEN clause is evaluated without calling the function), so a heartbeat, a lease renewal or a
--      call-state step that cannot change a dial fact costs nothing. The extra write per source write
--      is AT MOST one dirty mark per candidate touched, and none when that candidate already holds an
--      unclaimed mark (then one row lock on that mark, FOR KEY SHARE); the attempts and ingestions
--      triggers add one primary-key read to find the candidate. The trigger body catches its own
--      error, so a source write can never fail because of the read model; the failure is visible as
--      the Postgres log warning `candidate_list_dirty_failed` and is repaired by the drift check.
--   §5 refresher RPCs: claim (with the claim-time stamp and the stored stamp, so an unchanged
--      candidate is not recomputed), apply (writes only what changed, only for candidates whose marks
--      this claim still holds, and never lets an older claim overwrite a newer one), release (with
--      back-off, for the whole claim or named candidates), dirty counts.
--   §6 drift check: re-stamps a range of candidates and marks every row whose stamp differs, whose
--      facts row is missing or whose facts_version is not the API's. Bounded by the range.
--   §7 cube rebuild and health counts (counts only, no ids).
--   §8 LAST, the locks on the shared tables (see LOCKS): the dirty triggers, the facts key and the
--      backfill (every existing candidate is marked dirty; the refresher fills the facts once the
--      switch is on, and until then the marks just wait, bounded by the candidate count).
--
-- LOCKS (this applies to a live system). Everything that creates only NEW objects comes first and
-- takes no lock any live write waits for. The shared tables are locked once, at the end, by ONE
-- statement that tries them all with NOWAIT and retries for at most ~3 s: it never queues behind a
-- live transaction while holding another table, so it cannot be part of a deadlock and never makes a
-- live write queue behind it for longer than one try. The list in that statement follows the
-- application's own write order (the RPCs write the Ashby link, then the engagement, then its
-- attempts and the session, then the assessment, and `candidates` LAST: ensure_ashby_phone_engagement
-- 0130, relabel_zero_answer_phone_engagement 0156), and `candidates` is last. If the tables stay busy
-- the migration fails with `candidate_list_lock_busy` and is simply re-run. lock_timeout is 3 s for
-- every other statement for the same reason.
--
-- KNOWN LIMITS (design 3m; not fixed here).
--   * Row triggers start a subtransaction per marking row (the exception block). A single
--     transaction that changes more than 64 watched rows overflows the subtransaction cache while it
--     runs: correct, slower for other sessions. Statement-level triggers with transition tables would
--     avoid it; not done in this slice.
--   * The drift pass over 300,000 candidates is ASSUMED 1 to 3 s per 100,000; not measured here
--     (app/supabase/tests/candidate_list_facts_scale.sql measures it on a throwaway database).
--
-- ACCESS. Row level security on, no policy; every privilege revoked from public, anon and
-- authenticated. service_role may SELECT the three tables and the totals view and execute the RPCs;
-- it cannot write the tables directly (every write goes through the SECURITY DEFINER functions here).
--
-- ADDITIVE ONLY. No existing row is written or deleted; the only change to existing tables is the
-- added triggers. Rollback: CANDIDATE_LIST_MODE=legacy stops every reader and the refresher; the
-- triggers then only add marks (bounded, see §2). Forward-only, like every migration here. See
-- candidate-facts-trigger-coverage.test.ts, app/supabase/tests/candidate_list_facts_assert.sql and
-- scripts/test-candidate-list-facts.sh (two sessions: a mark is never lost to a racing claim).
set local lock_timeout = '3s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 candidate_list_facts (its key to candidates is added in §8, with the other shared-table locks)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_facts (
  candidate_id          uuid primary key,
  role_id               uuid null,
  owner_id              uuid null,
  created_at            timestamptz not null,
  status                text not null,
  status_key            text not null,
  status_key_viewer     text not null,
  decision_blocked      boolean not null,
  latest_session_id     uuid null,
  latest_recommendation text null,
  latest_score          numeric null,
  resume_review         text null,
  intake_type           text null,
  ashby_job_mapping_id  uuid null,
  dial_count            integer null,
  phone_state           text null,
  phone_state_reason    text null,
  last_dialed_at        timestamptz null,
  review_state          text null,
  reviewed_at           timestamptz null,
  reviewed_by           uuid null,
  in_flight_shell       boolean not null,
  waiting_since         timestamptz null,
  facts_version         smallint not null,
  source_stamp          text not null,
  source_claimed_at     timestamptz not null,
  refreshed_at          timestamptz not null default now(),
  constraint chk_candidate_list_facts_codes check (
    status ~ '^[a-z0-9_]{0,64}$'
    and status_key ~ '^[a-z0-9_]{1,64}$'
    and status_key_viewer ~ '^[a-z0-9_]{1,64}$'
    and (phone_state is null or phone_state ~ '^[a-z0-9_]{1,64}$')
    and (phone_state_reason is null or phone_state_reason ~ '^[a-z0-9_]{1,64}$')),
  constraint chk_candidate_list_facts_recommendation check (
    latest_recommendation is null or latest_recommendation in ('advance', 'hold', 'reject')),
  constraint chk_candidate_list_facts_resume_review check (
    resume_review is null or resume_review in ('ready', 'processing', 'needs_review', 'cancelled')),
  constraint chk_candidate_list_facts_intake check (
    intake_type is null or intake_type in ('resume_parsing', 'phone_parsing')),
  constraint chk_candidate_list_facts_review check (
    review_state is null or review_state in ('reviewed', 'not_reviewed')),
  constraint chk_candidate_list_facts_dials check (dial_count is null or dial_count >= 0),
  constraint chk_candidate_list_facts_stamp check (source_stamp ~ '^[0-9a-f]{32}$')
);

-- The list's default order is created_at DESC, id ASC (routes/candidates.ts); arrivals go last
-- unless asked for (orderCandidates). Each index ends in candidate_id ASC for that tie-break.
create index if not exists idx_candidate_list_facts_created
  on screening_v2.candidate_list_facts (created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_arrivals_created
  on screening_v2.candidate_list_facts (in_flight_shell, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_role_created
  on screening_v2.candidate_list_facts (role_id, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_owner_created
  on screening_v2.candidate_list_facts (owner_id, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_score
  on screening_v2.candidate_list_facts (latest_score desc nulls last, candidate_id);
create index if not exists idx_candidate_list_facts_waiting
  on screening_v2.candidate_list_facts (waiting_since, candidate_id) where waiting_since is not null;
create index if not exists idx_candidate_list_facts_job_mapping
  on screening_v2.candidate_list_facts (ashby_job_mapping_id);
create index if not exists idx_candidate_list_facts_review
  on screening_v2.candidate_list_facts (review_state) where review_state is not null;
create index if not exists idx_candidate_list_facts_version
  on screening_v2.candidate_list_facts (facts_version);

-- ═══════════════════════════════════════════════════════════════════════
-- §2 candidate_list_dirty
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_dirty (
  mark_id        bigint generated always as identity primary key,
  -- No foreign key, on purpose: a mark written while its candidate is being deleted (a cascade
  -- through a trigger table) must not be able to fail that delete. The refresher drops a mark whose
  -- candidate is gone.
  candidate_id   uuid not null,
  marked_at      timestamptz not null default now(),
  claim_token    uuid null,
  claimed_until  timestamptz null,
  -- Back-off after a failed refresh: claimable again from retry_at; failures counts the releases.
  failures       smallint not null default 0,
  retry_at       timestamptz null,
  constraint chk_candidate_list_dirty_claim check ((claim_token is null) = (claimed_until is null)),
  constraint chk_candidate_list_dirty_failures check (failures between 0 and 1000)
);

create index if not exists idx_candidate_list_dirty_candidate
  on screening_v2.candidate_list_dirty (candidate_id);
create index if not exists idx_candidate_list_dirty_token
  on screening_v2.candidate_list_dirty (claim_token) where claim_token is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- §3 candidate_list_cube (deltas) and its totals view
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_cube (
  delta_id              bigint generated always as identity primary key,
  owner_id              uuid null,
  role_id               uuid null,
  ashby_job_mapping_id  uuid null,
  status_key            text not null,
  status_key_viewer     text not null,
  latest_recommendation text null,
  resume_review         text null,
  intake_type           text null,
  review_state          text null,
  assessed              boolean not null,
  in_flight_shell       boolean not null,
  decision_blocked      boolean not null,
  n                     bigint not null,
  score_sum             numeric not null default 0,
  constraint chk_candidate_list_cube_n check (n <> 0)
);

-- What a reader counts: the deltas summed per combination. security_invoker, so a reader needs its
-- own SELECT on the cube (only service_role has it).
create or replace view screening_v2.candidate_list_cube_totals
with (security_invoker = true) as
select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
       resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked,
       sum(n)::bigint as n, sum(score_sum) as score_sum
  from screening_v2.candidate_list_cube
 group by owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
          resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked
having sum(n) <> 0;

-- ═══════════════════════════════════════════════════════════════════════
-- Access: service role reads; nobody writes except the functions below.
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.candidate_list_facts enable row level security;
alter table screening_v2.candidate_list_dirty enable row level security;
alter table screening_v2.candidate_list_cube enable row level security;
revoke all on screening_v2.candidate_list_facts from public, anon, authenticated, service_role;
revoke all on screening_v2.candidate_list_dirty from public, anon, authenticated, service_role;
revoke all on screening_v2.candidate_list_cube from public, anon, authenticated, service_role;
revoke all on screening_v2.candidate_list_cube_totals from public, anon, authenticated, service_role;
grant select on screening_v2.candidate_list_facts to service_role;
grant select on screening_v2.candidate_list_dirty to service_role;
grant select on screening_v2.candidate_list_cube to service_role;
grant select on screening_v2.candidate_list_cube_totals to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 marks and the dirty trigger function (the triggers themselves are created in §8)
-- ═══════════════════════════════════════════════════════════════════════

-- Marks the given candidates dirty: one mark each, skipped for a candidate that already holds an
-- unclaimed mark. Two racing writers may both insert, which is harmless. It never waits on another
-- writer's mark (no unique key to conflict on; FOR KEY SHARE is compatible with FOR KEY SHARE).
--
-- THE KEY SHARE. A writer that finds an unclaimed mark relies on it: its change must be refreshed by
-- whoever consumes that mark, AFTER the change commits. So the mark is held FOR KEY SHARE until this
-- transaction ends; the claim takes marks FOR UPDATE SKIP LOCKED and passes over it until then.
-- Cost per call when an unclaimed mark exists: one index lookup and one tuple lock (a small WAL
-- record), in place of nothing before.
create or replace function screening_v2.candidate_list_mark_dirty(p_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_count integer;
begin
  if p_ids is null or cardinality(p_ids) = 0 then
    return 0;
  end if;
  perform 1
     from screening_v2.candidate_list_dirty d
    where d.candidate_id = any(p_ids) and d.claim_token is null
    order by d.mark_id
      for key share of d;
  insert into screening_v2.candidate_list_dirty (candidate_id)
  select x.id
    from (select distinct u.id from unnest(p_ids) as u(id) where u.id is not null) x
   where not exists (
     select 1 from screening_v2.candidate_list_dirty d
      where d.candidate_id = x.id and d.claim_token is null)
   order by x.id;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- One trigger function for every source table: it maps the changed row to candidate ids and marks
-- them. Its error is caught here, so the source write it belongs to always goes on; the warning names
-- the table and the SQLSTATE only (no value).
create or replace function screening_v2.candidate_list_dirty_trigger()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids uuid[];
begin
  begin
    if tg_table_name = 'candidates' then
      v_ids := array[new.id];
    elsif tg_table_name in ('assessments', 'ashby_application_links', 'phone_engagements', 'call_sessions') then
      v_ids := case tg_op
        when 'INSERT' then array[new.candidate_id]
        when 'DELETE' then array[old.candidate_id]
        else array[old.candidate_id, new.candidate_id] end;
    elsif tg_table_name = 'ashby_resume_ingestions' then
      v_ids := array(select l.candidate_id from screening_v2.ashby_application_links l
                      where l.id in (case when tg_op <> 'INSERT' then old.application_link_id end,
                                     case when tg_op <> 'DELETE' then new.application_link_id end));
    elsif tg_table_name = 'phone_call_attempts' then
      v_ids := array(select e.candidate_id from screening_v2.phone_engagements e
                      where e.id in (case when tg_op <> 'INSERT' then old.engagement_id end,
                                     case when tg_op <> 'DELETE' then new.engagement_id end));
    end if;
    perform screening_v2.candidate_list_mark_dirty(v_ids);
  exception when others then
    raise warning 'candidate_list_dirty_failed table=% sqlstate=%', tg_table_name, sqlstate;
  end;
  return null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §5 stamps and the refresher RPCs
-- ═══════════════════════════════════════════════════════════════════════

-- The source stamp of each candidate: an md5 over exactly the source values the list enrichment
-- derives its facts from (the same values the triggers watch, and the review marks), each source row
-- as a composite text (NULL and '' differ), ordered by id. timezone and datestyle are pinned so a
-- timestamp prints the same in every session. Of the name only whether it holds a non-space
-- character is used, and of an attempt only what can change a dial fact (lib/candidate-phone-progress
-- isReachedDial and the last dial): no hash of a name, email or number is made.
create or replace function screening_v2.candidate_list_source_stamps(p_ids uuid[])
returns table (candidate_id uuid, source_stamp text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
set datestyle = 'ISO, YMD'
as $$
  select c.id,
         md5(concat_ws('#',
           row(c.status, c.role_id, c.owner_id, c.created_at, c.decision_use_blocked_at, c.resume_id,
               c.name ~ '[^[:space:]]')::text,
           (select string_agg(row(a.id, a.session_id, a.overall_score, a.recommendation, a.created_at,
                                  s.interview_round_id is not null)::text, ';' order by a.id)
              from screening_v2.assessments a
              left join screening_v2.call_sessions s on s.id = a.session_id
             where a.candidate_id = c.id),
           (select string_agg(row(l.id, l.provider, l.updated_at, l.job_mapping_id, l.intake_type, i.state)::text,
                              ';' order by l.id)
              from screening_v2.ashby_application_links l
              left join screening_v2.ashby_resume_ingestions i on i.application_link_id = l.id
             where l.candidate_id = c.id),
           (select string_agg(row(e.id, e.cycle_number, e.created_at, e.state, e.state_reason,
                                  (select string_agg(row(t.id, t.state = 'abandoned', t.abandon_reason,
                                                         t.outcome_class, t.answered_at is not null,
                                                         t.admitted_at)::text, '/' order by t.id)
                                     from screening_v2.phone_call_attempts t
                                    where t.engagement_id = e.id))::text, ';' order by e.id)
              from screening_v2.phone_engagements e
             where e.candidate_id = c.id),
           (select string_agg(row(m.session_id, m.reviewed_at, m.reviewed_by)::text, ';' order by m.session_id)
              from screening_v2.phone_review_marks m
             where m.candidate_id = c.id)))
    from screening_v2.candidates c
   where c.id = any(p_ids);
$$;

-- Claims up to p_limit marks (oldest first) that are claimable now: unclaimed and past any back-off,
-- or claimed under a lease that ran out. A candidate already under another live claim is skipped, so
-- two refreshers do not work on one candidate at once. A mark a writer holds FOR KEY SHARE is passed
-- over until that writer ends (SKIP LOCKED). Answers the token, the claim time and, per distinct
-- candidate, its stamp AT CLAIM TIME (before the refresher reads anything) and the stored stamp and
-- version, so an unchanged candidate is not recomputed. p_owner_id scopes a read repair to an
-- interviewer's own candidates. A candidate that no longer exists is answered with a null stamp.
create or replace function screening_v2.candidate_list_claim_dirty(
  p_limit integer,
  p_lease_seconds integer,
  p_owner_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_token uuid := gen_random_uuid();
  v_now timestamptz := clock_timestamp();
  v_ids uuid[];
begin
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'candidate_list_claim_limit' using errcode = '22023';
  end if;
  if p_lease_seconds is null or p_lease_seconds < 5 or p_lease_seconds > 3600 then
    raise exception 'candidate_list_claim_lease' using errcode = '22023';
  end if;
  with picked as (
    select d.mark_id
      from screening_v2.candidate_list_dirty d
     where ((d.claim_token is null and (d.retry_at is null or d.retry_at <= v_now))
            or d.claimed_until < v_now)
       and not exists (
             select 1 from screening_v2.candidate_list_dirty o
              where o.candidate_id = d.candidate_id and o.mark_id <> d.mark_id
                and o.claim_token is not null and o.claimed_until >= v_now)
       and (p_owner_id is null or exists (
             select 1 from screening_v2.candidates c where c.id = d.candidate_id and c.owner_id = p_owner_id))
     order by d.mark_id
     limit p_limit
       for update of d skip locked
  ), claimed as (
    update screening_v2.candidate_list_dirty d
       set claim_token = v_token, claimed_until = v_now + make_interval(secs => p_lease_seconds), retry_at = null
      from picked
     where d.mark_id = picked.mark_id
    returning d.candidate_id
  )
  select coalesce(array_agg(distinct candidate_id), '{}') into v_ids from claimed;

  return jsonb_build_object(
    'token', case when cardinality(v_ids) > 0 then v_token end,
    'claimed_at', v_now,
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object(
               'candidate_id', i.id, 'source_stamp', s.source_stamp,
               'stored_stamp', f.source_stamp, 'stored_version', f.facts_version) order by i.id)
        from unnest(v_ids) as i(id)
        left join screening_v2.candidate_list_source_stamps(v_ids) s on s.candidate_id = i.id
        left join screening_v2.candidate_list_facts f on f.candidate_id = i.id), '[]'::jsonb));
end;
$$;

-- Applies one refreshed batch (or part of one). For each row: written only while this claim still
-- holds a mark of that candidate, only for a candidate that still exists, never over a row a newer
-- claim wrote (source_claimed_at), and only when a fact, the stamp or the version differs (an
-- unchanged candidate costs no write). p_missing are claimed candidates the refresher found gone: any
-- facts row of theirs is removed. p_unchanged are claimed candidates whose stamp had not moved and
-- were not recomputed. Then exactly those candidates' marks of this claim are deleted (rows, missing,
-- unchanged); a mark added while the batch ran (a newer change) is not this claim's and stays.
create or replace function screening_v2.candidate_list_apply(
  p_token uuid,
  p_claimed_at timestamptz,
  p_version smallint,
  p_rows jsonb,
  p_missing uuid[] default '{}',
  p_unchanged uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_written integer := 0;
  v_removed integer := 0;
  v_cleared integer := 0;
  v_done uuid[];
begin
  if p_token is null or p_claimed_at is null or p_version is null then
    raise exception 'candidate_list_apply_arguments' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_rows, '[]'::jsonb)) <> 'array' then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

  -- Hold this claim's marks: a claim after a lease ran out cannot take them while this applies.
  perform 1 from screening_v2.candidate_list_dirty d where d.claim_token = p_token order by d.mark_id for update of d;

  insert into screening_v2.candidate_list_facts as f (
    candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
    latest_session_id, latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id,
    dial_count, phone_state, phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by,
    in_flight_shell, waiting_since, facts_version, source_stamp, source_claimed_at, refreshed_at)
  select r.candidate_id, r.role_id, r.owner_id, r.created_at, r.status, r.status_key, r.status_key_viewer,
         r.decision_blocked, r.latest_session_id, r.latest_recommendation, r.latest_score, r.resume_review,
         r.intake_type, r.ashby_job_mapping_id, r.dial_count, r.phone_state, r.phone_state_reason,
         r.last_dialed_at, r.review_state, r.reviewed_at, r.reviewed_by, r.in_flight_shell, r.waiting_since,
         p_version, r.source_stamp, p_claimed_at, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
           candidate_id uuid, role_id uuid, owner_id uuid, created_at timestamptz, status text, status_key text,
           status_key_viewer text, decision_blocked boolean, latest_session_id uuid, latest_recommendation text,
           latest_score numeric, resume_review text, intake_type text, ashby_job_mapping_id uuid, dial_count integer,
           phone_state text, phone_state_reason text, last_dialed_at timestamptz, review_state text,
           reviewed_at timestamptz, reviewed_by uuid, in_flight_shell boolean, waiting_since timestamptz,
           source_stamp text)
    join screening_v2.candidates c on c.id = r.candidate_id
   where exists (select 1 from screening_v2.candidate_list_dirty d
                  where d.claim_token = p_token and d.candidate_id = r.candidate_id)
   order by r.candidate_id
  on conflict (candidate_id) do update
     set role_id = excluded.role_id, owner_id = excluded.owner_id, created_at = excluded.created_at,
         status = excluded.status, status_key = excluded.status_key, status_key_viewer = excluded.status_key_viewer,
         decision_blocked = excluded.decision_blocked, latest_session_id = excluded.latest_session_id,
         latest_recommendation = excluded.latest_recommendation, latest_score = excluded.latest_score,
         resume_review = excluded.resume_review, intake_type = excluded.intake_type,
         ashby_job_mapping_id = excluded.ashby_job_mapping_id, dial_count = excluded.dial_count,
         phone_state = excluded.phone_state, phone_state_reason = excluded.phone_state_reason,
         last_dialed_at = excluded.last_dialed_at, review_state = excluded.review_state,
         reviewed_at = excluded.reviewed_at, reviewed_by = excluded.reviewed_by,
         in_flight_shell = excluded.in_flight_shell, waiting_since = excluded.waiting_since,
         facts_version = excluded.facts_version, source_stamp = excluded.source_stamp,
         source_claimed_at = excluded.source_claimed_at, refreshed_at = excluded.refreshed_at
   where f.source_claimed_at <= excluded.source_claimed_at
     and (f.role_id, f.owner_id, f.created_at, f.status, f.status_key, f.status_key_viewer, f.decision_blocked,
          f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
          f.ashby_job_mapping_id, f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at,
          f.review_state, f.reviewed_at, f.reviewed_by, f.in_flight_shell, f.waiting_since,
          f.facts_version, f.source_stamp)
         is distinct from
         (excluded.role_id, excluded.owner_id, excluded.created_at, excluded.status, excluded.status_key,
          excluded.status_key_viewer, excluded.decision_blocked, excluded.latest_session_id,
          excluded.latest_recommendation, excluded.latest_score, excluded.resume_review, excluded.intake_type,
          excluded.ashby_job_mapping_id, excluded.dial_count, excluded.phone_state, excluded.phone_state_reason,
          excluded.last_dialed_at, excluded.review_state, excluded.reviewed_at, excluded.reviewed_by,
          excluded.in_flight_shell, excluded.waiting_since, excluded.facts_version, excluded.source_stamp);
  get diagnostics v_written = row_count;

  if p_missing is not null and cardinality(p_missing) > 0 then
    delete from screening_v2.candidate_list_facts f
     where f.candidate_id = any(p_missing)
       and not exists (select 1 from screening_v2.candidates c where c.id = f.candidate_id);
    get diagnostics v_removed = row_count;
  end if;

  v_done := array(select (x->>'candidate_id')::uuid from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x)
            || coalesce(p_missing, '{}') || coalesce(p_unchanged, '{}');
  delete from screening_v2.candidate_list_dirty d where d.claim_token = p_token and d.candidate_id = any(v_done);
  get diagnostics v_cleared = row_count;

  return jsonb_build_object('written', v_written, 'removed', v_removed, 'marks_cleared', v_cleared);
end;
$$;

-- A failed refresh: the claim's marks (all of them, or only the named candidates') become claimable
-- again after a back-off that doubles with each failure, from 5 s up to 10 minutes, so a batch that
-- always fails cannot hold the head of the queue and newer marks go first. Answers the marks released.
create or replace function screening_v2.candidate_list_release(p_token uuid, p_candidates uuid[] default null)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_count integer;
begin
  update screening_v2.candidate_list_dirty d
     set claim_token = null, claimed_until = null,
         failures = least(d.failures + 1, 1000),
         retry_at = clock_timestamp() + make_interval(secs => least(600, 5 * power(2, least(d.failures, 7))::integer))
   where d.claim_token = p_token
     and (p_candidates is null or d.candidate_id = any(p_candidates));
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- How many candidates hold a mark (claimed or not), optionally only one owner's: the `pending_refresh`
-- a read answers with. A count, never an id.
create or replace function screening_v2.candidate_list_dirty_count(p_owner_id uuid default null)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select count(distinct d.candidate_id)::integer
    from screening_v2.candidate_list_dirty d
   where p_owner_id is null
      or exists (select 1 from screening_v2.candidates c where c.id = d.candidate_id and c.owner_id = p_owner_id);
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §3 (cont.) the cube trigger on the facts table: deltas, inserts only
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_list_cube_apply()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    insert into screening_v2.candidate_list_cube (
      owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
      resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum)
    values (old.owner_id, old.role_id, old.ashby_job_mapping_id, old.status_key, old.status_key_viewer,
            old.latest_recommendation, old.resume_review, old.intake_type, old.review_state,
            old.latest_score is not null, old.in_flight_shell, old.decision_blocked, -1, -coalesce(old.latest_score, 0));
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    insert into screening_v2.candidate_list_cube (
      owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
      resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum)
    values (new.owner_id, new.role_id, new.ashby_job_mapping_id, new.status_key, new.status_key_viewer,
            new.latest_recommendation, new.resume_review, new.intake_type, new.review_state,
            new.latest_score is not null, new.in_flight_shell, new.decision_blocked, 1, coalesce(new.latest_score, 0));
  end if;
  return null;
end;
$$;

drop trigger if exists trg_candidate_list_cube_ins on screening_v2.candidate_list_facts;
create trigger trg_candidate_list_cube_ins
  after insert on screening_v2.candidate_list_facts
  for each row execute function screening_v2.candidate_list_cube_apply();
drop trigger if exists trg_candidate_list_cube_upd on screening_v2.candidate_list_facts;
create trigger trg_candidate_list_cube_upd
  after update on screening_v2.candidate_list_facts
  for each row
  when ((old.owner_id, old.role_id, old.ashby_job_mapping_id, old.status_key, old.status_key_viewer,
         old.latest_recommendation, old.resume_review, old.intake_type, old.review_state, old.latest_score,
         old.in_flight_shell, old.decision_blocked)
        is distinct from
        (new.owner_id, new.role_id, new.ashby_job_mapping_id, new.status_key, new.status_key_viewer,
         new.latest_recommendation, new.resume_review, new.intake_type, new.review_state, new.latest_score,
         new.in_flight_shell, new.decision_blocked))
  execute function screening_v2.candidate_list_cube_apply();
drop trigger if exists trg_candidate_list_cube_del on screening_v2.candidate_list_facts;
create trigger trg_candidate_list_cube_del
  after delete on screening_v2.candidate_list_facts
  for each row execute function screening_v2.candidate_list_cube_apply();

-- ═══════════════════════════════════════════════════════════════════════
-- §6 drift check
-- ═══════════════════════════════════════════════════════════════════════

-- Checks the next p_limit candidates by id after p_after (null: from the start): a candidate whose
-- facts row is missing, whose stored stamp differs from its source now, or whose facts_version is not
-- p_version is marked dirty. Answers counts and the cursor to continue from (null at the end). Writes
-- only when there is drift. `drifted_unmarked` counts the drift no pending mark explains: the signal
-- of a missed trigger, a missed write-site mark, a table the triggers do not cover, or a hand edit.
create or replace function screening_v2.candidate_list_drift(p_after uuid, p_limit integer, p_version smallint)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids uuid[];
  v_drifted uuid[];
  v_unmarked integer;
  v_marked integer;
begin
  if p_limit is null or p_limit < 1 or p_limit > 10000 or p_version is null then
    raise exception 'candidate_list_drift_arguments' using errcode = '22023';
  end if;
  select coalesce(array_agg(id order by id), '{}') into v_ids
    from (select c.id from screening_v2.candidates c
           where p_after is null or c.id > p_after
           order by c.id
           limit p_limit) x;

  select coalesce(array_agg(s.candidate_id), '{}') into v_drifted
    from screening_v2.candidate_list_source_stamps(v_ids) s
    left join screening_v2.candidate_list_facts f on f.candidate_id = s.candidate_id
   where f.candidate_id is null
      or f.source_stamp is distinct from s.source_stamp
      or f.facts_version <> p_version;

  select count(*)::integer into v_unmarked
    from unnest(v_drifted) as x(id)
   where not exists (select 1 from screening_v2.candidate_list_dirty d where d.candidate_id = x.id);

  v_marked := screening_v2.candidate_list_mark_dirty(v_drifted);

  return jsonb_build_object(
    'checked', cardinality(v_ids),
    'drifted', cardinality(v_drifted),
    'drifted_unmarked', v_unmarked,
    'marked', v_marked,
    'next_after', case when cardinality(v_ids) = p_limit then v_ids[cardinality(v_ids)] end);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §7 cube rebuild and health
-- ═══════════════════════════════════════════════════════════════════════

-- Compacts the deltas and re-derives them from the facts with one GROUP BY: answers how many
-- combinations the deltas had wrong (0 on a consistent cube), then replaces the deltas with one row
-- per combination. The cube is locked against the facts trigger meanwhile (SHARE ROW EXCLUSIVE: the
-- trigger's insert waits, it never deadlocks, because this holds nothing the trigger's transaction
-- needs; reading the facts takes ACCESS SHARE only).
create or replace function screening_v2.candidate_list_cube_rebuild()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_wrong integer;
begin
  lock table screening_v2.candidate_list_cube in share row exclusive mode;

  with want as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, latest_score is not null as assessed, in_flight_shell,
           decision_blocked, count(*)::bigint as n, coalesce(sum(latest_score), 0) as score_sum
      from screening_v2.candidate_list_facts
     group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12),
  have as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum
      from screening_v2.candidate_list_cube_totals)
  select (select count(*) from (select * from want except select * from have) a)::integer
       + (select count(*) from (select * from have except select * from want) b)::integer
    into v_wrong;

  delete from screening_v2.candidate_list_cube;
  insert into screening_v2.candidate_list_cube (
    owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
    resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum)
  select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
         resume_review, intake_type, review_state, latest_score is not null, in_flight_shell, decision_blocked,
         count(*), coalesce(sum(latest_score), 0)
    from screening_v2.candidate_list_facts
   group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12;

  return v_wrong;
end;
$$;

-- Counts only (never an id): what an operator checks after each switch-on step.
create or replace function screening_v2.candidate_list_facts_health(p_version smallint default null)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'candidates', (select count(*) from screening_v2.candidates),
    'facts', (select count(*) from screening_v2.candidate_list_facts),
    'facts_other_version', case when p_version is null then null else
      (select count(*) from screening_v2.candidate_list_facts where facts_version <> p_version) end,
    'facts_without_candidate', (select count(*) from screening_v2.candidate_list_facts f
                                 where not exists (select 1 from screening_v2.candidates c where c.id = f.candidate_id)),
    'dirty_marks', (select count(*) from screening_v2.candidate_list_dirty),
    'dirty_candidates', (select count(distinct candidate_id) from screening_v2.candidate_list_dirty),
    'claimed_marks', (select count(*) from screening_v2.candidate_list_dirty where claim_token is not null),
    'backed_off_marks', (select count(*) from screening_v2.candidate_list_dirty where retry_at > now()),
    'oldest_mark_age_seconds', (select floor(extract(epoch from now() - min(marked_at)))::bigint
                                  from screening_v2.candidate_list_dirty),
    'cube_deltas', (select count(*) from screening_v2.candidate_list_cube),
    'cube_rows', (select count(*) from screening_v2.candidate_list_cube_totals),
    'cube_total', (select coalesce(sum(n), 0) from screening_v2.candidate_list_cube_totals));
$$;

-- Also the operator's "rebuild everything" (a facts_version bump does the same through the drift
-- check, range by range). Answers the marks written.
create or replace function screening_v2.candidate_list_mark_all_dirty()
returns integer
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.candidate_list_mark_dirty(array(select c.id from screening_v2.candidates c order by c.id));
$$;

revoke all on function screening_v2.candidate_list_mark_dirty(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_dirty_trigger() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_cube_apply() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_source_stamps(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_claim_dirty(integer, integer, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_apply(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_release(uuid, uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_dirty_count(uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_drift(uuid, integer, smallint) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_cube_rebuild() from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facts_health(smallint) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_mark_all_dirty() from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_mark_dirty(uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_source_stamps(uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_claim_dirty(integer, integer, uuid) to service_role;
grant execute on function screening_v2.candidate_list_apply(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_release(uuid, uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_dirty_count(uuid) to service_role;
grant execute on function screening_v2.candidate_list_drift(uuid, integer, smallint) to service_role;
grant execute on function screening_v2.candidate_list_cube_rebuild() to service_role;
grant execute on function screening_v2.candidate_list_facts_health(smallint) to service_role;
grant execute on function screening_v2.candidate_list_mark_all_dirty() to service_role;

comment on table screening_v2.candidate_list_facts is
  'M045 S9: one row of the Candidates list''s derived facts per candidate (ids, codes, numbers, times; '
  'no personal data). Written only by candidate_list_apply from the API refresher.';
comment on table screening_v2.candidate_list_dirty is
  'M045 S9: append-only marks of candidates whose list facts may be stale; claimed under a lease by the '
  'refresher, deleted when applied, released with a back-off when a refresh fails.';
comment on table screening_v2.candidate_list_cube is
  'M045 S9: count deltas per combination of the list''s facet dimensions, inserted by a trigger on '
  'candidate_list_facts; read candidate_list_cube_totals; compacted hourly by candidate_list_cube_rebuild.';

-- ═══════════════════════════════════════════════════════════════════════
-- §8 LAST: the shared tables. One try-all-or-none lock, then the triggers, the key and the backfill.
-- ═══════════════════════════════════════════════════════════════════════
-- Every table below is locked SHARE ROW EXCLUSIVE (what CREATE TRIGGER and the facts foreign key take
-- anyway) by ONE statement with NOWAIT, retried for about 3 s: a busy table makes that attempt fail
-- and release whatever it took (the subtransaction rolls back), so this transaction never waits in a
-- lock queue while holding a shared table (no deadlock with any live transaction, whatever order that
-- transaction writes in) and never queues a live write behind it. The order is the application's own
-- write order, `candidates` last.
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      lock table screening_v2.ashby_application_links, screening_v2.ashby_resume_ingestions,
                 screening_v2.phone_engagements, screening_v2.phone_call_attempts,
                 screening_v2.call_sessions, screening_v2.assessments, screening_v2.candidates
        in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'candidate_list_lock_busy' using
          hint = 'live writes held one of the tables for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- ashby_application_links: the newest link decides resume review, intake type and job mapping.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.ashby_application_links;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.ashby_application_links
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.ashby_application_links;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.ashby_application_links
  for each row
  when ((old.candidate_id, old.provider, old.updated_at, old.job_mapping_id, old.intake_type)
        is distinct from
        (new.candidate_id, new.provider, new.updated_at, new.job_mapping_id, new.intake_type))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.ashby_application_links;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.ashby_application_links
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- ashby_resume_ingestions: the newest link's ingestion state is the resume review.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.ashby_resume_ingestions;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.ashby_resume_ingestions
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.ashby_resume_ingestions;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.ashby_resume_ingestions
  for each row
  when ((old.application_link_id, old.state) is distinct from (new.application_link_id, new.state))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.ashby_resume_ingestions;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.ashby_resume_ingestions
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- phone_engagements: the latest cycle's state and reason.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.phone_engagements;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.phone_engagements
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.phone_engagements;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.phone_engagements
  for each row
  when ((old.candidate_id, old.cycle_number, old.created_at, old.state, old.state_reason)
        is distinct from
        (new.candidate_id, new.cycle_number, new.created_at, new.state, new.state_reason))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.phone_engagements;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.phone_engagements
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- phone_call_attempts: only what can change a dial fact (isReachedDial: abandoned with its reason,
-- the outcome, whether it was answered; the last dial: admitted_at). Every other step of a call
-- (ringing, answered_unclassified, human, machine, ended), a lease renewal and a heartbeat fire nothing.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.phone_call_attempts
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.phone_call_attempts
  for each row
  when ((old.engagement_id, old.state = 'abandoned', old.abandon_reason, old.outcome_class,
         old.answered_at is null, old.admitted_at)
        is distinct from
        (new.engagement_id, new.state = 'abandoned', new.abandon_reason, new.outcome_class,
         new.answered_at is null, new.admitted_at))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.phone_call_attempts
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- call_sessions: only the R1 exclusion reads it (an assessment whose session has an interview round
-- is not the list's latest). A session is written on every call, so its trigger fires only for a
-- change of the round. Deleting a session deletes its assessments (cascade), whose own trigger marks.
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.call_sessions;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.call_sessions
  for each row
  when (old.interview_round_id is distinct from new.interview_round_id
        or (old.candidate_id is distinct from new.candidate_id
            and (old.interview_round_id is not null or new.interview_round_id is not null)))
  execute function screening_v2.candidate_list_dirty_trigger();

-- assessments: the latest phone assessment (recommendation, score, session).
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.assessments;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.assessments
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.assessments;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.assessments
  for each row
  when ((old.candidate_id, old.session_id, old.overall_score, old.recommendation, old.created_at)
        is distinct from
        (new.candidate_id, new.session_id, new.overall_score, new.recommendation, new.created_at))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.assessments;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.assessments
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- candidates: a new candidate, or a change to a column the list reads. `name` only decides whether
-- the row is an arriving shell; any change to it marks the row (names change rarely). A deleted
-- candidate's facts row goes with it (the key below cascades); no delete trigger.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.candidates;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.candidates
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.candidates;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.candidates
  for each row
  when ((old.status, old.role_id, old.owner_id, old.created_at, old.decision_use_blocked_at, old.resume_id, old.name)
        is distinct from
        (new.status, new.role_id, new.owner_id, new.created_at, new.decision_use_blocked_at, new.resume_id, new.name))
  execute function screening_v2.candidate_list_dirty_trigger();

do $fk$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'fk_candidate_list_facts_candidate'
                    and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts
      add constraint fk_candidate_list_facts_candidate
      foreign key (candidate_id) references screening_v2.candidates(id) on delete cascade;
  end if;
end;
$fk$;

-- The backfill, after the candidates trigger exists: a candidate created after this statement's
-- snapshot waits for this transaction (the lock above) and is then marked by the trigger.
select screening_v2.candidate_list_mark_all_dirty();

notify pgrst, 'reload schema';
