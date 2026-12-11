-- 0188 (M045 S9, dark): the Candidates list read model. One narrow stored row of derived facts per
-- candidate, kept current by dirty marks and an API refresher, with incremental counts and an hourly
-- drift check. Nothing reads it while CANDIDATE_LIST_MODE is `legacy` (the default): the list, its
-- filters and its counts are exactly as they were.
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
--      small), so pausing a job changes every answer at once with no rewrite. Nothing here depends on
--      the clock: `waiting_since` is a timestamp (the candidate's created_at while its key is waiting),
--      never a duration.
--   §2 candidate_list_dirty: candidates whose facts may be stale. APPEND-ONLY marks with no unique
--      key on the candidate, so a trigger's insert can never wait on another transaction's mark (no
--      new lock between unrelated source writes, so no new deadlock). A mark is skipped when the
--      candidate already holds an unclaimed one, which bounds the table by the candidate count while
--      nothing drains it. The refresher claims marks under a lease (claim_token, claimed_until), and
--      deletes only the marks it claimed: a change committed while a refresh runs leaves a new mark.
--   §3 candidate_list_cube: incremental counts per combination of the list's facet dimensions, kept
--      by a row trigger on the facts table (so a candidate's cascade delete is counted too), and
--      re-derived hourly by candidate_list_cube_rebuild (§7).
--   §4 dirty triggers on every table the list enrichment reads (pinned by
--      candidate-facts-trigger-coverage.test.ts against the code): candidates, assessments,
--      call_sessions (the R1 exclusion), ashby_application_links, ashby_resume_ingestions,
--      phone_engagements, phone_call_attempts, phone_review_marks. ashby_job_mappings is read at
--      query time and carries none. Each is a ROW trigger whose UPDATE fires only when a column the
--      list reads changes (the WHEN clause is evaluated without calling the function), so a heartbeat
--      or a lease renewal costs nothing. The extra write per source write is AT MOST one dirty mark
--      per candidate touched, and none when that candidate already holds an unclaimed mark; the
--      attempts and ingestions triggers add one primary-key read to find the candidate. When nothing
--      happens nothing fires. The trigger body catches its own error, so a source write can never
--      fail because of the read model; the failure is visible as the Postgres log warning
--      `candidate_list_dirty_failed` and is repaired by the drift check within an hour.
--   §5 refresher RPCs: claim (with stamps), apply (guarded: an older claim never overwrites a newer
--      one), release (a failed batch re-marks), dirty counts.
--   §6 drift check: re-stamps a range of candidates and marks every row whose stamp differs, whose
--      facts row is missing or whose facts_version is not the API's. Bounded by the range.
--   §7 cube rebuild and health counts (counts only, no ids).
--   §8 backfill: every existing candidate is marked dirty (the refresher fills the facts once the
--      switch is on; until then the marks just wait, bounded by the candidate count).
--   §9 search support for the server-side list (slice S10): pg_trgm and unaccent, an IMMUTABLE fold
--      function and two trigram indexes on candidates. No copy of a name, email or number is made:
--      the indexes are on the candidates table itself.
--
-- ACCESS. Row level security on, no policy; every privilege revoked from public, anon and
-- authenticated. service_role may SELECT the three tables and execute the RPCs; it cannot write the
-- tables directly (every write goes through the SECURITY DEFINER functions here).
--
-- ADDITIVE ONLY. No existing row is written or deleted; the only change to an existing table is the
-- added triggers and the two search indexes on candidates. Rollback: CANDIDATE_LIST_MODE=legacy
-- stops every reader and the refresher; the triggers then only add marks (bounded, see §2).
-- Forward-only, like every migration here. See candidate-facts-migration.test.ts and
-- app/supabase/tests/candidate_list_facts_assert.sql.
set local lock_timeout = '5s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 candidate_list_facts
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_facts (
  candidate_id          uuid primary key references screening_v2.candidates(id) on delete cascade,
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
  constraint chk_candidate_list_dirty_claim check ((claim_token is null) = (claimed_until is null))
);

create index if not exists idx_candidate_list_dirty_candidate
  on screening_v2.candidate_list_dirty (candidate_id);
create index if not exists idx_candidate_list_dirty_token
  on screening_v2.candidate_list_dirty (claim_token) where claim_token is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- §3 candidate_list_cube
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_cube (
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
  constraint chk_candidate_list_cube_n check (n > 0),
  constraint uq_candidate_list_cube unique nulls not distinct (
    owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
    resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked)
);

-- ═══════════════════════════════════════════════════════════════════════
-- Access: service role reads; nobody writes except the functions below.
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.candidate_list_facts enable row level security;
alter table screening_v2.candidate_list_dirty enable row level security;
alter table screening_v2.candidate_list_cube enable row level security;
revoke all on screening_v2.candidate_list_facts from public, anon, authenticated, service_role;
revoke all on screening_v2.candidate_list_dirty from public, anon, authenticated, service_role;
revoke all on screening_v2.candidate_list_cube from public, anon, authenticated, service_role;
grant select on screening_v2.candidate_list_facts to service_role;
grant select on screening_v2.candidate_list_dirty to service_role;
grant select on screening_v2.candidate_list_cube to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 marks and the dirty triggers
-- ═══════════════════════════════════════════════════════════════════════

-- Marks the given candidates dirty: one mark each, skipped for a candidate that already holds an
-- unclaimed mark (a plain read, no lock: two racing writers may both insert, which is harmless).
-- Never waits on another transaction's mark: there is no unique key to conflict on.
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
  insert into screening_v2.candidate_list_dirty (candidate_id)
  select x.id
    from (select distinct u.id from unnest(p_ids) as u(id) where u.id is not null) x
   where not exists (
     select 1 from screening_v2.candidate_list_dirty d
      where d.candidate_id = x.id and d.claim_token is null);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- One trigger function for every source table: it maps the changed row(s) to candidate ids and marks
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
    elsif tg_table_name = 'phone_review_marks' then
      -- The list reads a mark by its session, so the session's candidate counts as well as the
      -- candidate the mark names.
      v_ids := case tg_op
        when 'INSERT' then array[new.candidate_id]
        when 'DELETE' then array[old.candidate_id]
        else array[old.candidate_id, new.candidate_id] end
        || array(select s.candidate_id from screening_v2.call_sessions s
                  where s.id in (case when tg_op <> 'INSERT' then old.session_id end,
                                 case when tg_op <> 'DELETE' then new.session_id end));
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

-- candidates: a new candidate, or a change to a column the list reads. `name` only decides whether
-- the row is an arriving shell; any change to it marks the row (names change rarely).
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
-- A deleted candidate's facts row goes with it (on delete cascade); no trigger needed.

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

-- call_sessions: only the R1 exclusion reads it (an assessment whose session has an interview round
-- is not the list's latest). A session is written on every call, so its triggers fire only for an
-- R1 session or a change of the round. Deleting a session deletes its assessments (cascade), whose
-- own trigger marks the candidate.
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.call_sessions;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.call_sessions
  for each row
  when (old.interview_round_id is distinct from new.interview_round_id
        or (old.candidate_id is distinct from new.candidate_id
            and (old.interview_round_id is not null or new.interview_round_id is not null)))
  execute function screening_v2.candidate_list_dirty_trigger();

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

-- phone_call_attempts: the dial count and the last dial. A lease renewal or a heartbeat changes none
-- of these columns, so it fires nothing.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.phone_call_attempts
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.phone_call_attempts
  for each row
  when ((old.engagement_id, old.state, old.abandon_reason, old.outcome_class, old.admitted_at, old.answered_at)
        is distinct from
        (new.engagement_id, new.state, new.abandon_reason, new.outcome_class, new.admitted_at, new.answered_at))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.phone_call_attempts;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.phone_call_attempts
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- phone_review_marks: reviewed / not reviewed.
drop trigger if exists trg_candidate_list_dirty_ins on screening_v2.phone_review_marks;
create trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.phone_review_marks
  for each row execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_upd on screening_v2.phone_review_marks;
create trigger trg_candidate_list_dirty_upd
  after update on screening_v2.phone_review_marks
  for each row
  when ((old.session_id, old.candidate_id, old.reviewed_at, old.reviewed_by)
        is distinct from
        (new.session_id, new.candidate_id, new.reviewed_at, new.reviewed_by))
  execute function screening_v2.candidate_list_dirty_trigger();
drop trigger if exists trg_candidate_list_dirty_del on screening_v2.phone_review_marks;
create trigger trg_candidate_list_dirty_del
  after delete on screening_v2.phone_review_marks
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- ═══════════════════════════════════════════════════════════════════════
-- §5 stamps and the refresher RPCs
-- ═══════════════════════════════════════════════════════════════════════

-- The source stamp of each candidate: an md5 over exactly the source columns the list enrichment
-- reads (the same columns the triggers above watch), each source row as a composite text (NULL and
-- '' differ), ordered by id. Of the name only whether it holds a non-space character is used: no
-- hash of a name, email or number is made.
create or replace function screening_v2.candidate_list_source_stamps(p_ids uuid[])
returns table (candidate_id uuid, source_stamp text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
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
                                  (select string_agg(row(t.id, t.state, t.abandon_reason, t.outcome_class,
                                                         t.admitted_at, t.answered_at)::text, '/' order by t.id)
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

-- Claims up to p_limit marks (oldest first; a mark whose lease ran out may be claimed again) and
-- answers the token, the claim time and, per distinct candidate, its stamp AT CLAIM TIME (before the
-- refresher reads anything, so a change racing the refresh leaves the stored stamp older than the
-- source and the drift check notices). p_owner_id scopes a read repair to an interviewer's own
-- candidates. A candidate that no longer exists is answered with a null stamp.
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
     where (d.claim_token is null or d.claimed_until < v_now)
       and (p_owner_id is null or exists (
             select 1 from screening_v2.candidates c where c.id = d.candidate_id and c.owner_id = p_owner_id))
     order by d.mark_id
     limit p_limit
       for update of d skip locked
  ), claimed as (
    update screening_v2.candidate_list_dirty d
       set claim_token = v_token, claimed_until = v_now + make_interval(secs => p_lease_seconds)
      from picked
     where d.mark_id = picked.mark_id
    returning d.candidate_id
  )
  select coalesce(array_agg(distinct candidate_id), '{}') into v_ids from claimed;

  return jsonb_build_object(
    'token', case when cardinality(v_ids) > 0 then v_token end,
    'claimed_at', v_now,
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object('candidate_id', i.id, 'source_stamp', s.source_stamp) order by i.id)
        from unnest(v_ids) as i(id)
        left join screening_v2.candidate_list_source_stamps(v_ids) s on s.candidate_id = i.id), '[]'::jsonb));
end;
$$;

-- Applies one refreshed batch. A row is written only when no newer claim has written it already
-- (source_claimed_at), and only for a candidate that still exists. p_missing are claimed candidates
-- the refresher found gone: any facts row of theirs is removed. Then the marks of this claim are
-- deleted; a mark added while the batch ran (a newer change) stays and is refreshed next.
create or replace function screening_v2.candidate_list_apply(
  p_token uuid,
  p_claimed_at timestamptz,
  p_version smallint,
  p_rows jsonb,
  p_missing uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_written integer := 0;
  v_removed integer := 0;
  v_released integer := 0;
begin
  if p_token is null or p_claimed_at is null or p_version is null then
    raise exception 'candidate_list_apply_arguments' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_rows, '[]'::jsonb)) <> 'array' then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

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
   where f.source_claimed_at <= excluded.source_claimed_at;
  get diagnostics v_written = row_count;

  if p_missing is not null and cardinality(p_missing) > 0 then
    delete from screening_v2.candidate_list_facts f
     where f.candidate_id = any(p_missing)
       and not exists (select 1 from screening_v2.candidates c where c.id = f.candidate_id);
    get diagnostics v_removed = row_count;
  end if;

  delete from screening_v2.candidate_list_dirty d where d.claim_token = p_token;
  get diagnostics v_released = row_count;

  return jsonb_build_object('written', v_written, 'removed', v_removed, 'marks_cleared', v_released);
end;
$$;

-- A failed batch: its marks become claimable again at once.
create or replace function screening_v2.candidate_list_release(p_token uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_count integer;
begin
  update screening_v2.candidate_list_dirty
     set claim_token = null, claimed_until = null
   where claim_token = p_token;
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
-- §3 (cont.) the cube trigger on the facts table
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_list_cube_apply()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    update screening_v2.candidate_list_cube k
       set n = k.n - 1, score_sum = k.score_sum - coalesce(old.latest_score, 0)
     where k.owner_id is not distinct from old.owner_id
       and k.role_id is not distinct from old.role_id
       and k.ashby_job_mapping_id is not distinct from old.ashby_job_mapping_id
       and k.status_key = old.status_key
       and k.status_key_viewer = old.status_key_viewer
       and k.latest_recommendation is not distinct from old.latest_recommendation
       and k.resume_review is not distinct from old.resume_review
       and k.intake_type is not distinct from old.intake_type
       and k.review_state is not distinct from old.review_state
       and k.assessed = (old.latest_score is not null)
       and k.in_flight_shell = old.in_flight_shell
       and k.decision_blocked = old.decision_blocked
       and k.n > 1;
    if not found then
      delete from screening_v2.candidate_list_cube k
       where k.owner_id is not distinct from old.owner_id
         and k.role_id is not distinct from old.role_id
         and k.ashby_job_mapping_id is not distinct from old.ashby_job_mapping_id
         and k.status_key = old.status_key
         and k.status_key_viewer = old.status_key_viewer
         and k.latest_recommendation is not distinct from old.latest_recommendation
         and k.resume_review is not distinct from old.resume_review
         and k.intake_type is not distinct from old.intake_type
         and k.review_state is not distinct from old.review_state
         and k.assessed = (old.latest_score is not null)
         and k.in_flight_shell = old.in_flight_shell
         and k.decision_blocked = old.decision_blocked;
    end if;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    insert into screening_v2.candidate_list_cube as k (
      owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
      resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum)
    values (new.owner_id, new.role_id, new.ashby_job_mapping_id, new.status_key, new.status_key_viewer,
            new.latest_recommendation, new.resume_review, new.intake_type, new.review_state,
            new.latest_score is not null, new.in_flight_shell, new.decision_blocked, 1, coalesce(new.latest_score, 0))
    on conflict on constraint uq_candidate_list_cube do update
       set n = k.n + 1, score_sum = k.score_sum + excluded.score_sum;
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
-- of a missed trigger, a table the triggers do not cover, or a hand edit.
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

-- Re-derives the cube from the facts with one GROUP BY and fixes every difference. The cube is locked
-- against the facts trigger meanwhile (a few hundred ms at 300,000 facts, ASSUMED; the scale test
-- measures it), so no change can slip between the read and the fix. Answers the rows it fixed.
create or replace function screening_v2.candidate_list_cube_rebuild()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_deleted integer;
  v_upserted integer;
begin
  lock table screening_v2.candidate_list_cube in share row exclusive mode;

  create temporary table if not exists candidate_list_cube_want (like screening_v2.candidate_list_cube) on commit drop;
  delete from pg_temp.candidate_list_cube_want;
  insert into pg_temp.candidate_list_cube_want
  select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
         resume_review, intake_type, review_state, latest_score is not null, in_flight_shell, decision_blocked,
         count(*), coalesce(sum(latest_score), 0)
    from screening_v2.candidate_list_facts
   group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12;

  delete from screening_v2.candidate_list_cube k
   where not exists (
     select 1 from pg_temp.candidate_list_cube_want w
      where w.owner_id is not distinct from k.owner_id and w.role_id is not distinct from k.role_id
        and w.ashby_job_mapping_id is not distinct from k.ashby_job_mapping_id
        and w.status_key = k.status_key and w.status_key_viewer = k.status_key_viewer
        and w.latest_recommendation is not distinct from k.latest_recommendation
        and w.resume_review is not distinct from k.resume_review and w.intake_type is not distinct from k.intake_type
        and w.review_state is not distinct from k.review_state and w.assessed = k.assessed
        and w.in_flight_shell = k.in_flight_shell and w.decision_blocked = k.decision_blocked
        and w.n = k.n and w.score_sum = k.score_sum);
  get diagnostics v_deleted = row_count;

  insert into screening_v2.candidate_list_cube
  select w.* from pg_temp.candidate_list_cube_want w
   where not exists (
     select 1 from screening_v2.candidate_list_cube k
      where w.owner_id is not distinct from k.owner_id and w.role_id is not distinct from k.role_id
        and w.ashby_job_mapping_id is not distinct from k.ashby_job_mapping_id
        and w.status_key = k.status_key and w.status_key_viewer = k.status_key_viewer
        and w.latest_recommendation is not distinct from k.latest_recommendation
        and w.resume_review is not distinct from k.resume_review and w.intake_type is not distinct from k.intake_type
        and w.review_state is not distinct from k.review_state and w.assessed = k.assessed
        and w.in_flight_shell = k.in_flight_shell and w.decision_blocked = k.decision_blocked);
  get diagnostics v_upserted = row_count;

  return v_deleted + v_upserted;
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
    'oldest_mark_age_seconds', (select floor(extract(epoch from now() - min(marked_at)))::bigint
                                  from screening_v2.candidate_list_dirty),
    'cube_rows', (select count(*) from screening_v2.candidate_list_cube),
    'cube_total', (select coalesce(sum(n), 0) from screening_v2.candidate_list_cube));
$$;

revoke all on function screening_v2.candidate_list_mark_dirty(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_dirty_trigger() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_cube_apply() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_source_stamps(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_claim_dirty(integer, integer, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_apply(uuid, timestamptz, smallint, jsonb, uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_release(uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_dirty_count(uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_drift(uuid, integer, smallint) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_cube_rebuild() from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facts_health(smallint) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_mark_dirty(uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_source_stamps(uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_claim_dirty(integer, integer, uuid) to service_role;
grant execute on function screening_v2.candidate_list_apply(uuid, timestamptz, smallint, jsonb, uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_release(uuid) to service_role;
grant execute on function screening_v2.candidate_list_dirty_count(uuid) to service_role;
grant execute on function screening_v2.candidate_list_drift(uuid, integer, smallint) to service_role;
grant execute on function screening_v2.candidate_list_cube_rebuild() to service_role;
grant execute on function screening_v2.candidate_list_facts_health(smallint) to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §8 backfill: every existing candidate starts dirty
-- ═══════════════════════════════════════════════════════════════════════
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
revoke all on function screening_v2.candidate_list_mark_all_dirty() from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_mark_all_dirty() to service_role;

select screening_v2.candidate_list_mark_all_dirty();

-- ═══════════════════════════════════════════════════════════════════════
-- §9 search support for the server-side list (read by slice S10, not by anything in this slice)
-- ═══════════════════════════════════════════════════════════════════════
-- `create extension if not exists` keeps an extension wherever it already lives, so the schema of
-- each is looked up rather than assumed, and the fold function and the opclass are named through it.
create extension if not exists pg_trgm with schema extensions;
create extension if not exists unaccent with schema extensions;

do $do$
declare
  v_unaccent_schema text;
  v_trgm_schema text;
begin
  select n.nspname into v_unaccent_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'unaccent';
  select n.nspname into v_trgm_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';

  -- IMMUTABLE on purpose (an index expression needs it): the dictionary is named explicitly, so the
  -- answer does not depend on the caller's search_path.
  execute format($f$
    create or replace function screening_v2.fold_search_text(p_text text)
    returns text
    language sql
    immutable
    parallel safe
    strict
    set search_path = pg_catalog
    as $body$ select lower(%1$I.unaccent(%2$L::regdictionary, p_text)) $body$
  $f$, v_unaccent_schema, v_unaccent_schema || '.unaccent');

  execute format(
    'create index if not exists idx_candidates_search_text_trgm on screening_v2.candidates '
    'using gin (screening_v2.fold_search_text(coalesce(name, %L) || %L || coalesce(email, %L)) %I.gin_trgm_ops)',
    '', E'\n', '', v_trgm_schema);
  execute format(
    'create index if not exists idx_candidates_phone_digits_trgm on screening_v2.candidates '
    'using gin ((regexp_replace(coalesce(phone_e164, %L), %L, %L, %L)) %I.gin_trgm_ops)',
    '', '\D', '', 'g', v_trgm_schema);
end;
$do$;

revoke all on function screening_v2.fold_search_text(text) from public, anon, authenticated;
grant execute on function screening_v2.fold_search_text(text) to service_role;

comment on table screening_v2.candidate_list_facts is
  'M045 S9: one row of the Candidates list''s derived facts per candidate (ids, codes, numbers, times; '
  'no personal data). Written only by candidate_list_apply from the API refresher.';
comment on table screening_v2.candidate_list_dirty is
  'M045 S9: append-only marks of candidates whose list facts may be stale; claimed under a lease by the '
  'refresher, deleted when applied.';
comment on table screening_v2.candidate_list_cube is
  'M045 S9: counts of candidates per combination of the list''s facet dimensions, kept by a trigger on '
  'candidate_list_facts and re-derived hourly by candidate_list_cube_rebuild.';

notify pgrst, 'reload schema';
