-- 0198: the TA decision sub-status of the Candidates list. Every candidate row that shows an AI
-- recommendation (Select / Borderline / Reject) also says what the TA did with the Ashby application
-- that recommendation came from: TA accepted, TA rejected or TA pending.
--
-- THE RULE (owner, 2026-12-14; decided from the application's CURRENT Ashby status and stage, as the
-- M031 progress worker keeps them in ashby_application_progress; read-only towards Ashby):
--   rejected  the application's status is Archived, at any stage (also when the candidate withdrew);
--   accepted  status Hired, or Active and the current stage is past the job's Hello Christy stage
--             (impact's `fwd` test, 0190:650-652, applied to the current stage: not an Archived or Lead
--             stage, not the Christy stage, and a milestone r1..hired or a later stage of the same plan);
--   pending   everything else that is tracked: still in Hello Christy, an earlier stage, a stage that
--             cannot be placed, status Lead or not read yet, no progress row.
--   null      the recommendation's session has no tracked Ashby application: no link, a link that is not
--             provider ashby, erased, under a restriction or erasure request, or a public booking import
--             (the list shows "not tracked in Ashby"). The Christy stage is the job's configured AI
--             screening stage (ashby_job_mappings.ai_screening_stage_id), else the stage at import.
-- The application is the one whose session the recommendation came from (the list's latest non-R1
-- assessment): the link's own session, or a phone engagement's (one per re-screen; most often this one).
--
-- WHAT.
--   §1 candidate_list_facts.ta_decision (text, null; accepted | rejected | pending), never without a
--      recommendation. In no index.
--   §2 candidate_ta_decisions(session ids): the one place the rule lives. The API calls it for the legacy
--      list and for the refresher (service_role); the source stamp calls it too.
--   §3 candidate_list_apply_v3 writes the column (a NEW name, as 0194's v2: an API built for this column
--      never writes through v2, an older API keeps v2). apply_v2 is redeclared, same signature, to write
--      the column as null: a v2 write (switch off, rollback, an old machine) can never trip its check.
--   §4 freshness: the dirty trigger marks a candidate when its application's Ashby status or current
--      stage changes (never for the worker's schedule: next_check_at, attempts); the source stamp hashes
--      the decision itself, so the hourly drift check repairs whatever no trigger sees (a stage catalogue
--      or milestone edit, a mapping's stage, a restriction request, an engagement's session).
--   §5 the list reads take the filter: candidate_list_ta parses the query's `ta` (accepted | rejected |
--      pending), $29 in every statement; the cube has no TA dimension, so a `ta` filter scans the facts
--      (as rubric ticks do). Facets answer `ta_decision`: per recommendation the counts of the three plus
--      `untracked`, over the scope and the recommendation filter only (one facts pass, in the facets'
--      own snapshot, so the four add up to the recommendation's count).
--
-- PARAMETERS: 0194's $1..$28, and $29 the TA filter (text[], empty for none).
--
-- LOCKS. FIRST, one subtransaction takes every table lock this migration needs, NOWAIT, all or none,
-- tried 60 times 50 ms apart (about 3 s, never queued behind a reader; 0194's pattern), then the
-- migration fails with candidate_list_lock_busy. `lock_timeout` (10 s, set below) only bounds the later
-- statements, which take no table lock beyond those already held. The locks: ACCESS EXCLUSIVE on
-- candidate_list_facts (the new column and its checks; only the refresher writes it, server-mode reads
-- wait milliseconds) and SHARE ROW EXCLUSIVE on ashby_application_progress (for CREATE OR REPLACE
-- TRIGGER; only the progress worker writes it, never the phone flow). Everything after
-- is function definitions and the triggers on the table already held.
--
-- ADDITIVE. One column, two checks, new and replaced functions, three new triggers; no row is written.
-- DEPLOY ORDER: migrations before the API, as always; the new apply name keeps the opposite order safe.
-- Re-runnable. Rollback: CANDIDATE_TA_DECISION=off on the API (it stops reading and sending the field,
-- the refresher goes back to v2 and the facts version moves, so the drift check rebuilds the rows). The
-- API's facts version moves with this change, so the read model is rebuilt once (the web stays on the
-- legacy list until every row is of the new version).
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §0 FIRST: every table lock, all or none, never waiting (see LOCKS)
-- ═══════════════════════════════════════════════════════════════════════
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      -- One subtransaction: if the second lock is busy, the first is released with it.
      lock table screening_v2.candidate_list_facts in access exclusive mode nowait;
      lock table screening_v2.ashby_application_progress in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'candidate_list_lock_busy' using
          hint = 'live work held candidate_list_facts or ashby_application_progress for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the column
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.candidate_list_facts add column if not exists ta_decision text null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_ta_decision'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_ta_decision
      check (ta_decision in ('accepted', 'rejected', 'pending'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_ta_needs_recommendation'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_ta_needs_recommendation
      check (ta_decision is null or latest_recommendation is not null);
  end if;
end;
$$;
comment on column screening_v2.candidate_list_facts.ta_decision is
  '0198: the TA decision on the Ashby application the recommendation came from (accepted | rejected | '
  'pending), null with no recommendation or no tracked Ashby application; candidate_ta_decisions. In no index.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 the rule
-- ═══════════════════════════════════════════════════════════════════════

-- For each given session that belongs to a TRACKED Ashby application: that application and its TA
-- decision, with the archive reason when it is archived (a closed code and Ashby's own catalogue text).
-- A session with no tracked application answers no row (the API reads that as null). The tracked rule
-- is ashby_progress_covered_links() (0139:91-98) INLINED, so the planner can use the links' and the
-- requests' indexes (that function is a SECURITY DEFINER SRF, which is never inlined); it must change with
-- 0139's. Two more fences, as Business impact (0144 M035-S12-b, 0190:596-603): a link on the erasure
-- list and a public booking import are not tracked.
create or replace function screening_v2.candidate_ta_decisions(p_session_ids uuid[])
returns table (session_id uuid, application_link_id uuid, ta_decision text,
               archive_reason_type text, archive_reason_text text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with s as (
    select distinct x.sid
      from unnest(coalesce(p_session_ids, array[]::uuid[])) as x(sid)
     where x.sid is not null),
  -- The session's application: the link's own session, or an engagement's (one per re-screen cycle),
  -- as Business impact's `sess` (0144:403-411). The link's own session first, then the lowest link id.
  sl as (
    select s.sid, l.id as link_id, 0 as pref
      from s join screening_v2.ashby_application_links l on l.session_id = s.sid
    union all
    select s.sid, e.application_link_id, 1
      from s join screening_v2.phone_engagements e on e.session_id = s.sid),
  -- The session's ONE application is picked first, with no fence: when that application is not tracked
  -- (the fences below), the session has no decision; another link of the same session never answers.
  one as (
    select distinct on (sl.sid) sl.sid, sl.link_id
      from sl
     where sl.link_id is not null
     order by sl.sid, sl.pref, sl.link_id),
  mrank (milestone, milestone_rank) as (
    values ('christy', 0), ('r1', 1), ('r2', 2), ('r3', 3), ('r4', 4), ('r5', 5),
           ('reference', 6), ('offer', 7), ('hired', 8))
  select o.sid, o.link_id,
         case
           when p.status = 'Archived' then 'rejected'
           when p.status = 'Hired' then 'accepted'
           when p.status = 'Active'
            and cc.stage_id is not null
            and coalesce(cc.stage_type, '') not in ('Archived', 'Lead')
            and cc.milestone is distinct from 'archived'
            and cc.stage_id is distinct from coalesce(m.ai_screening_stage_id, l.external_stage_id)
            and cc.milestone is distinct from 'christy'
            and (coalesce(mr.milestone_rank, 0) >= 1
                 or (cc.interview_plan_id = cp.interview_plan_id and cc.order_in_plan > cp.order_in_plan))
           then 'accepted'
           else 'pending'
         end,
         case when p.status = 'Archived' then
           case coalesce(p.archive_reason_type, ar.reason_type)
             when 'RejectedByOrg' then 'rejected_by_org'
             when 'RejectedByCandidate' then 'rejected_by_candidate'
             else 'other'
           end
         end,
         case when p.status = 'Archived' then ar.text end
    from one o
    join screening_v2.ashby_application_links l on l.id = o.link_id
    left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
    left join screening_v2.ashby_application_progress p on p.application_link_id = l.id
    left join screening_v2.ashby_stage_catalog cc on cc.stage_id = p.current_stage_id
    left join mrank mr on mr.milestone = cc.milestone
    left join screening_v2.ashby_stage_catalog cp on cp.stage_id = coalesce(m.ai_screening_stage_id, l.external_stage_id)
    left join screening_v2.ashby_archive_reasons ar on ar.reason_id = p.archive_reason_id
   where l.provider = 'ashby'
     -- ▼ ashby_progress_covered_links() (0139:91-98), inlined
     and l.terminal_reason is distinct from 'subject_erasure'
     and (l.terminal_state is null or l.candidate_id is not null)
     and not exists (
       select 1 from screening_v2.data_subject_requests d
        where d.candidate_id = l.candidate_id
          and d.request_type in ('restrict', 'delete')
          and d.request_status in ('pending', 'in_progress', 'fulfilled'))
     -- ▲ ashby_progress_covered_links() (0139:91-98), inlined
     and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = l.id)
     and l.intake_type is distinct from 'r1_public_booking'
$$;
comment on function screening_v2.candidate_ta_decisions(uuid[]) is
  '0198: per session of a tracked Ashby application, that application and its TA decision (accepted | '
  'rejected | pending) from its current Ashby status and stage, with the archive reason when archived. '
  'Reads only. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 the refresher's write
-- ═══════════════════════════════════════════════════════════════════════
-- 0194's apply_v2 under a new name, writing `ta_decision` too (a string or null; a value outside the
-- column's check refuses the batch). v2 is kept for an API of the older facts version (and clears the column, below).
create or replace function screening_v2.candidate_list_apply_v3(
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
  if exists (select 1 from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
              where jsonb_typeof(x) <> 'object'
                 or coalesce(jsonb_typeof(x->'rubric'), 'null') not in ('object', 'null')
                 or coalesce(jsonb_typeof(x->'ta_decision'), 'null') not in ('string', 'null')) then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

  -- Hold this claim's marks: a claim after a lease ran out cannot take them while this applies.
  perform 1 from screening_v2.candidate_list_dirty d where d.claim_token = p_token order by d.mark_id for update of d;

  insert into screening_v2.candidate_list_facts as f (
    candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
    latest_session_id, latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id,
    dial_count, phone_state, phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by,
    in_flight_shell, waiting_since, rubric, ta_decision, facts_version, source_stamp, source_claimed_at, refreshed_at)
  select r.candidate_id, r.role_id, r.owner_id, r.created_at, r.status, r.status_key, r.status_key_viewer,
         r.decision_blocked, r.latest_session_id, r.latest_recommendation, r.latest_score, r.resume_review,
         r.intake_type, r.ashby_job_mapping_id, r.dial_count, r.phone_state, r.phone_state_reason,
         r.last_dialed_at, r.review_state, r.reviewed_at, r.reviewed_by, r.in_flight_shell, r.waiting_since,
         nullif(r.rubric, 'null'::jsonb), r.ta_decision, p_version, r.source_stamp, p_claimed_at, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
           candidate_id uuid, role_id uuid, owner_id uuid, created_at timestamptz, status text, status_key text,
           status_key_viewer text, decision_blocked boolean, latest_session_id uuid, latest_recommendation text,
           latest_score numeric, resume_review text, intake_type text, ashby_job_mapping_id uuid, dial_count integer,
           phone_state text, phone_state_reason text, last_dialed_at timestamptz, review_state text,
           reviewed_at timestamptz, reviewed_by uuid, in_flight_shell boolean, waiting_since timestamptz,
           rubric jsonb, ta_decision text, source_stamp text)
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
         rubric = excluded.rubric, ta_decision = excluded.ta_decision,
         facts_version = excluded.facts_version, source_stamp = excluded.source_stamp,
         source_claimed_at = excluded.source_claimed_at, refreshed_at = excluded.refreshed_at
   where f.source_claimed_at <= excluded.source_claimed_at
     and (f.role_id, f.owner_id, f.created_at, f.status, f.status_key, f.status_key_viewer, f.decision_blocked,
          f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
          f.ashby_job_mapping_id, f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at,
          f.review_state, f.reviewed_at, f.reviewed_by, f.in_flight_shell, f.waiting_since, f.rubric,
          f.ta_decision, f.facts_version, f.source_stamp)
         is distinct from
         (excluded.role_id, excluded.owner_id, excluded.created_at, excluded.status, excluded.status_key,
          excluded.status_key_viewer, excluded.decision_blocked, excluded.latest_session_id,
          excluded.latest_recommendation, excluded.latest_score, excluded.resume_review, excluded.intake_type,
          excluded.ashby_job_mapping_id, excluded.dial_count, excluded.phone_state, excluded.phone_state_reason,
          excluded.last_dialed_at, excluded.review_state, excluded.reviewed_at, excluded.reviewed_by,
          excluded.in_flight_shell, excluded.waiting_since, excluded.rubric, excluded.ta_decision, excluded.facts_version,
          excluded.source_stamp);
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

-- 0194's apply_v2, same signature and grants, now CLEARING `ta_decision` (insert, update and the
-- "anything changed" test). v2 is what writes when the decision is off: CANDIDATE_TA_DECISION=off, an
-- API rolled back to an older image, or an old machine during a rolling deploy. Left as 0194 wrote it,
-- it would keep a value v3 stored, and a candidate whose recommendation then goes to null (a
-- decision-use block, an unreadable newer assessment) would fail chk_candidate_list_facts_ta_needs_
-- recommendation: its batch refused, its row (and its blocked recommendation) stale for good. Any v2
-- write leaves the column null, so the check can never refuse it.
create or replace function screening_v2.candidate_list_apply_v2(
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
  if exists (select 1 from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
              where jsonb_typeof(x) <> 'object'
                 or coalesce(jsonb_typeof(x->'rubric'), 'null') not in ('object', 'null')) then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

  -- Hold this claim's marks: a claim after a lease ran out cannot take them while this applies.
  perform 1 from screening_v2.candidate_list_dirty d where d.claim_token = p_token order by d.mark_id for update of d;

  insert into screening_v2.candidate_list_facts as f (
    candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
    latest_session_id, latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id,
    dial_count, phone_state, phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by,
    in_flight_shell, waiting_since, rubric, ta_decision, facts_version, source_stamp, source_claimed_at, refreshed_at)
  select r.candidate_id, r.role_id, r.owner_id, r.created_at, r.status, r.status_key, r.status_key_viewer,
         r.decision_blocked, r.latest_session_id, r.latest_recommendation, r.latest_score, r.resume_review,
         r.intake_type, r.ashby_job_mapping_id, r.dial_count, r.phone_state, r.phone_state_reason,
         r.last_dialed_at, r.review_state, r.reviewed_at, r.reviewed_by, r.in_flight_shell, r.waiting_since,
         nullif(r.rubric, 'null'::jsonb), null, p_version, r.source_stamp, p_claimed_at, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
           candidate_id uuid, role_id uuid, owner_id uuid, created_at timestamptz, status text, status_key text,
           status_key_viewer text, decision_blocked boolean, latest_session_id uuid, latest_recommendation text,
           latest_score numeric, resume_review text, intake_type text, ashby_job_mapping_id uuid, dial_count integer,
           phone_state text, phone_state_reason text, last_dialed_at timestamptz, review_state text,
           reviewed_at timestamptz, reviewed_by uuid, in_flight_shell boolean, waiting_since timestamptz,
           rubric jsonb, source_stamp text)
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
         rubric = excluded.rubric, ta_decision = null,
         facts_version = excluded.facts_version, source_stamp = excluded.source_stamp,
         source_claimed_at = excluded.source_claimed_at, refreshed_at = excluded.refreshed_at
   where f.source_claimed_at <= excluded.source_claimed_at
     and (f.role_id, f.owner_id, f.created_at, f.status, f.status_key, f.status_key_viewer, f.decision_blocked,
          f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
          f.ashby_job_mapping_id, f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at,
          f.review_state, f.reviewed_at, f.reviewed_by, f.in_flight_shell, f.waiting_since, f.rubric,
          f.ta_decision, f.facts_version, f.source_stamp)
         is distinct from
         (excluded.role_id, excluded.owner_id, excluded.created_at, excluded.status, excluded.status_key,
          excluded.status_key_viewer, excluded.decision_blocked, excluded.latest_session_id,
          excluded.latest_recommendation, excluded.latest_score, excluded.resume_review, excluded.intake_type,
          excluded.ashby_job_mapping_id, excluded.dial_count, excluded.phone_state, excluded.phone_state_reason,
          excluded.last_dialed_at, excluded.review_state, excluded.reviewed_at, excluded.reviewed_by,
          excluded.in_flight_shell, excluded.waiting_since, excluded.rubric, null::text, excluded.facts_version,
          excluded.source_stamp);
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

-- ═══════════════════════════════════════════════════════════════════════
-- §4 freshness: the dirty trigger and the source stamp
-- ═══════════════════════════════════════════════════════════════════════

-- 0188's trigger function, with ashby_application_progress: its application link's candidate.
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
    elsif tg_table_name = 'ashby_application_progress' then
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

-- 0194's source stamp, with the TA decision of each of the candidate's assessed sessions (null when
-- none is tracked: concat_ws then leaves the stamp of a candidate with no Ashby application as it was).
create or replace function screening_v2.candidate_list_source_stamps(p_ids uuid[])
returns table (candidate_id uuid, source_stamp text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
set datestyle = 'ISO, YMD'
as $$
  -- The TA decisions of every session the candidates' assessments name, in ONE call: the decision is a
  -- function of many tables (progress, the stage catalogue, the mapping's stage, the link's fences, the
  -- engagements), so the stamp hashes its answer, and a change no trigger watches is found by the drift.
  with ta as (
    select t.session_id, t.application_link_id, t.ta_decision
      from screening_v2.candidate_ta_decisions(array(
             select a.session_id from screening_v2.assessments a
              where a.candidate_id = any(p_ids) and a.session_id is not null)) t)
  select c.id,
         md5(concat_ws('#',
           row(c.status, c.role_id, c.owner_id, c.created_at, c.decision_use_blocked_at, c.resume_id,
               c.name ~ '[^[:space:]]')::text,
           (select string_agg(row(a.id, a.session_id, a.overall_score, a.recommendation, a.created_at,
                                  s.interview_round_id is not null, a.xmin)::text, ';' order by a.id)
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
             where m.candidate_id = c.id),
           (select string_agg(row(ta.session_id, ta.application_link_id, ta.ta_decision)::text, ';' order by ta.session_id)
              from ta
             where ta.session_id in (select a.session_id from screening_v2.assessments a where a.candidate_id = c.id))))
    from screening_v2.candidates c
   where c.id = any(p_ids);
$$;

-- ashby_application_progress: the status and the current stage decide; the worker's own schedule
-- (next_check_at, attempts, last_checked_at, the lease) and the archive reason fire nothing. A seed row
-- (status and stage null, up to 500 a pass, 0139) decides nothing either: pending, as no row at all.
-- CREATE OR REPLACE: SHARE ROW EXCLUSIVE, held already.
create or replace trigger trg_candidate_list_dirty_ins
  after insert on screening_v2.ashby_application_progress
  for each row
  when (new.status is not null or new.current_stage_id is not null)
  execute function screening_v2.candidate_list_dirty_trigger();
create or replace trigger trg_candidate_list_dirty_upd
  after update on screening_v2.ashby_application_progress
  for each row
  when ((old.application_link_id, old.status, old.current_stage_id)
        is distinct from
        (new.application_link_id, new.status, new.current_stage_id))
  execute function screening_v2.candidate_list_dirty_trigger();
create or replace trigger trg_candidate_list_dirty_del
  after delete on screening_v2.ashby_application_progress
  for each row execute function screening_v2.candidate_list_dirty_trigger();

-- ═══════════════════════════════════════════════════════════════════════
-- §5 the filter and the reads (successors of 0194's)
-- ═══════════════════════════════════════════════════════════════════════

-- The query's `ta`: null or absent is none; else an array of at most 3 distinct values of accepted,
-- rejected, pending; anything else is refused (22023, the API's 400; the API sends only this shape).
-- A separate helper, as 0194's ticks: candidate_list_params keeps its OUT columns (its type is fixed).
create or replace function screening_v2.candidate_list_ta(p_query jsonb)
returns text[]
language plpgsql
immutable
set search_path = pg_catalog, screening_v2
as $$
declare
  v text[];
begin
  v := screening_v2.candidate_list_codes(p_query->'ta', 3);
  if exists (select 1 from unnest(v) t(x) where t.x not in ('accepted', 'rejected', 'pending'))
     or (select count(distinct t.x) from unnest(v) t(x)) <> cardinality(v) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  return v;
end;
$$;

-- 0194's filter predicate, with the TA filter ($29) unless p_skip names `ta`.
create or replace function screening_v2.candidate_list_where_sql(p_src text, p_skip text[], p_terms integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  a text;
  v text[] := array[]::text[];
  s text[] := coalesce(p_skip, array[]::text[]);
begin
  a := case p_src when 'facts' then 'f' when 'cube' then 'x' end;
  if a is null or p_terms is null or p_terms < 0 or p_terms > 50 or (a = 'x' and p_terms > 0) then
    raise exception 'candidate_list_where_arguments' using errcode = '22023';
  end if;
  v := v || format('($1::uuid is null or %s.owner_id = $1::uuid)', a);
  if a = 'f' then
    v := v || ('($1::uuid is null or not (f.candidate_id = any (array(' || screening_v2.candidate_list_moved_sql() || '))))')::text;
  end if;
  if not ('role' = any(s)) then
    v := v || format('($9::uuid is null or %s.role_id = $9::uuid)', a);
  end if;
  if not ('job' = any(s)) then
    v := v || '($10::uuid is null or m.id = $10::uuid)'::text;
  end if;
  if not ('job_state' = any(s)) then
    v := v || '($11::text is null or m.status = $11::text)'::text;
  end if;
  if not ('status' = any(s)) then
    v := v || format('(cardinality($3::text[]) = 0 or (case when $2::boolean then %1$s.status_key else %1$s.status_key_viewer end) = any($3::text[]))', a);
  end if;
  if not ('recommendation' = any(s)) then
    v := v || format('(cardinality($4::text[]) = 0 or %s.latest_recommendation = any($4::text[]))', a);
  end if;
  if not ('resume' = any(s)) then
    v := v || format('(cardinality($5::text[]) = 0 or %s.resume_review = any($5::text[]))', a);
  end if;
  if not ('intake' = any(s)) then
    v := v || format('(cardinality($6::text[]) = 0 or %s.intake_type = any($6::text[]))', a);
  end if;
  if not ('arriving' = any(s)) then
    v := v || format('(not $7::boolean or %s.in_flight_shell)', a);
  end if;
  if not ('assessed' = any(s)) then
    v := v || (case a when 'f' then '(not $8::boolean or f.latest_score is not null)' else '(not $8::boolean or x.assessed)' end)::text;
  end if;
  if not ('review' = any(s)) then
    v := v || format('($12::text is null or %s.review_state = $12::text)', a);
  end if;
  if not ('rubric' = any(s)) then
    if a = 'f' then
      -- rubricFilter.ts matchesRubricFilter: the agent's own rubric, and for every tick a rating at one of
      -- its levels scored under the metric's current definition. A missing key or a null level gives
      -- [null], which no levels array contains.
      v := v || ('(jsonb_array_length($26::jsonb) = 0 or (f.rubric->>''role_id'' = $27::text '
        || 'and not exists (select 1 from jsonb_array_elements($26::jsonb) rt(t) '
        || 'where not coalesce((f.rubric->''ratings''->(rt.t->>''key'')->>1) = (rt.t->>''def'') '
        || 'and (rt.t->''levels'') @> jsonb_build_array(f.rubric->''ratings''->(rt.t->>''key'')->0), false))))')::text;
    else
      v := v || '(jsonb_array_length($26::jsonb) = 0)'::text;
    end if;
  end if;
  if not ('ta' = any(s)) then
    -- The TA decision ($29). The cube has no TA dimension: there the predicate is "no TA filter", and a
    -- read with one takes the facts (v_scan), as for the rubric ticks.
    if a = 'f' then
      v := v || '(cardinality($29::text[]) = 0 or f.ta_decision = any($29::text[]))'::text;
    else
      v := v || '(cardinality($29::text[]) = 0)'::text;
    end if;
  end if;
  if a = 'f' and p_terms > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_terms, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

-- 0194's row, with the facts' `ta_decision` (null whenever the recommendation is: the facts' check).
create or replace function screening_v2.candidate_list_row_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select 'jsonb_build_object(''id'', c.id, ''name'', c.name, ''email'', c.email, '
    || '''phone_e164'', case when $16::boolean then c.phone_e164 end, ''phone_valid'', c.phone_valid, '
    || '''skills'', c.skills, ''experience_years'', c.experience_years, ''status'', f.status, '
    || '''role_id'', f.role_id, ''created_at'', f.created_at, '
    || '''latest_recommendation'', f.latest_recommendation, ''latest_score'', f.latest_score, '
    || '''resume_review'', f.resume_review, ''intake_type'', f.intake_type, '
    || '''ashby_job_status'', m.status, ''ashby_job_id'', m.id, ''dial_count'', f.dial_count, '
    || '''phone_state'', f.phone_state, '
    || '''phone_state_reason'', case when $2::boolean then f.phone_state_reason end, '
    || '''last_dialed_at'', f.last_dialed_at, ''review_state'', f.review_state, '
    || '''reviewed_at'', f.reviewed_at, ''reviewed_by'', f.reviewed_by, '
    -- A decision-use block hides the ratings at once, before the refresher rewrites the facts.
    || '''rubric'', case when c.decision_use_blocked_at is null then f.rubric end, '
    || '''ta_decision'', f.ta_decision)'
$$;

-- 0194's rubric resolve: its scope pass also leaves out the TA filter (it passes no $29).
create or replace function screening_v2.candidate_list_rubric_resolve(
  p_query jsonb,
  p_owner uuid,
  p_role uuid,
  p_job uuid,
  p_job_state text,
  out rubric_role uuid,
  out metrics jsonb,
  out ticks jsonb)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  v_scope record;
  v_all jsonb;
  t jsonb;
  v_found boolean;
  v_kept jsonb := '[]'::jsonb;
begin
  select * into v_scope from screening_v2.candidate_list_rubric_scope(p_job);
  rubric_role := v_scope.role_id;
  metrics := v_scope.metrics;
  v_all := screening_v2.candidate_list_rubric_ticks(p_query->'rubric', metrics);
  ticks := '[]'::jsonb;
  if rubric_role is null then
    return;
  end if;
  for t in select e.x from jsonb_array_elements(v_all) e(x) loop
    if (t->'retired') = 'true'::jsonb then
      execute format('select exists (select 1 from %1$s where %2$s and f.rubric->>''role_id'' = $27::text '
        || 'and (f.rubric->''ratings''->($26::jsonb->>''key'')->>1) = ($26::jsonb->>''def'') '
        || 'and (f.rubric->''ratings''->($26::jsonb->>''key'')->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb))',
        screening_v2.candidate_list_from_sql('facts'),
        screening_v2.candidate_list_where_sql('facts',
          array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search'], 0, false))
        into v_found
        using p_owner, false, array[]::text[], array[]::text[], array[]::text[], array[]::text[], false, false,
              p_role, p_job, p_job_state, null::text, array[]::text[], array[]::text[], null::text, false,
              null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
              null::uuid, null::uuid, null::integer, t, rubric_role::text;
      if not v_found then
        continue;
      end if;
    end if;
    v_kept := v_kept || jsonb_build_array(t);
  end loop;
  ticks := v_kept;
end;
$$;

-- 0194's Rubric group statement: over the scope only, so the TA filter is left out as every other.
create or replace function screening_v2.candidate_list_rubric_group_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select format(
      'with mt as (select e.ord, e.m->>''key'' as k, e.m->>''def'' as d, (e.m->''retired'') = ''true''::jsonb as ret '
    || 'from jsonb_array_elements($28::jsonb) with ordinality e(m, ord)), '
    || 'agg as (select x.ord, x.lvl, r.early, count(*) as n, grouping(x.ord, r.early) as g '
    || 'from (select f.rubric->''ratings'' as rt, '
    || '(select coalesce(array_agg(m2.k order by m2.k), array[]::text[]) from mt m2 '
    || 'where (f.rubric->''ratings''->m2.k->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb) '
    || 'and (f.rubric->''ratings''->m2.k->>1) is distinct from m2.d) as early '
    || 'from %1$s where %2$s and f.rubric->>''role_id'' = $27::text) r '
    -- The metrics are read per row (LATERAL, the row's rating inside), so the facts rows stream through
    -- once as the outer side: nothing of them is materialized or sorted.
    || 'cross join lateral (select e.ord, case when (r.rt->(e.m->>''key'')->>1) = (e.m->>''def'') '
    || 'and (r.rt->(e.m->>''key'')->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb) '
    || 'then (r.rt->(e.m->>''key'')->>0)::integer end as lvl '
    || 'from jsonb_array_elements($28::jsonb) with ordinality e(m, ord)) x '
    || 'group by grouping sets ((x.ord, x.lvl), (r.early))), '
    || 'cnt as (select mt.ord, mt.k, mt.ret, '
    || 'coalesce(sum(a.n) filter (where a.lvl = 1), 0)::bigint as c1, coalesce(sum(a.n) filter (where a.lvl = 2), 0)::bigint as c2, '
    || 'coalesce(sum(a.n) filter (where a.lvl = 3), 0)::bigint as c3, coalesce(sum(a.n) filter (where a.lvl = 4), 0)::bigint as c4 '
    || 'from mt left join agg a on a.ord = mt.ord and a.g = 1 group by mt.ord, mt.k, mt.ret), '
    || 'offered as (select coalesce(array_agg(cnt.k), array[]::text[]) as keys from cnt '
    || 'where not cnt.ret or cnt.c1 + cnt.c2 + cnt.c3 + cnt.c4 > 0), '
    || 'm as (select count(*) as n from mt) '
    || 'select jsonb_build_object(''role_id'', $27::text, '
    || '''rated_total'', (select (coalesce(sum(a.n), 0) / (select n from m))::bigint from agg a where a.g = 2), '
    || '''earlier_version'', (select (coalesce(sum(a.n), 0) / (select n from m))::bigint from agg a, offered o '
    || 'where a.g = 2 and a.early && o.keys), '
    || '''metrics'', (select coalesce(jsonb_agg(jsonb_build_object(''key'', cnt.k, ''counts'', '
    || 'jsonb_build_array(cnt.c1, cnt.c2, cnt.c3, cnt.c4)) order by cnt.ord), ''[]''::jsonb) from cnt))',
      screening_v2.candidate_list_from_sql('facts'),
      screening_v2.candidate_list_where_sql('facts',
        array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search'], 0, false))
$$;

-- 0194's page, with the TA filter: the total takes the facts whenever it applies, as with ticks.
create or replace function screening_v2.candidate_list_page(
  p_query jsonb,
  p_limit integer,
  p_offset integer default 0,
  p_after uuid default null,
  p_before uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  a record;
  v_terms integer;
  v_scan boolean;
  v_anchor uuid := coalesce(p_after, p_before);
  v_rows jsonb := '[]'::jsonb;
  v_more boolean := false;
  v_total bigint;
  v_total_capped boolean := false;
  v_capped boolean := false;
  v_missing boolean := false;
  v_pending jsonb;
  v_ta text[];
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'candidate_list_limit' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 then
    raise exception 'candidate_list_offset' using errcode = '22023';
  end if;
  if (p_after is not null and p_before is not null) or (v_anchor is not null and p_offset <> 0) then
    raise exception 'candidate_list_anchor' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0;

  execute screening_v2.candidate_list_total_sql(v_terms, p.with_phone, v_scan)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
  if v_scan and v_total > 50000 then
    v_total := 50000;
    v_total_capped := true;
  end if;

  if v_anchor is not null then
    select f.in_flight_shell, f.latest_score, f.waiting_since, f.created_at, f.candidate_id into a
      from screening_v2.candidate_list_facts f
      join screening_v2.candidates c on c.id = f.candidate_id
     where f.candidate_id = v_anchor
       and (p.owner_id is null or (f.owner_id = p.owner_id and c.owner_id = p.owner_id));
    v_missing := not found;
  elsif p_offset >= 2000 then
    v_capped := true;
  end if;

  if not v_missing and not v_capped then
    execute screening_v2.candidate_list_rows_sql(p.sort_order, v_terms, p.with_phone,
        case when p_after is not null then 'after' when p_before is not null then 'before' else 'offset' end)
      into v_rows, v_more
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, p_limit + 1, p_offset, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, null::uuid, p_limit, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
  end if;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return jsonb_build_object(
    'rows', v_rows,
    'has_more', coalesce(v_more, false),
    'total', v_total,
    'total_capped', v_total_capped,
    'capped', v_capped,
    'anchor_missing', v_missing,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0194's facets, with the TA filter (the review counts, visible and the arrivals take it, from the
-- matched facts rows) and the TA group `ta_decision` (over the scope and the recommendation filter).
create or replace function screening_v2.candidate_list_facets(p_query jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  v_terms integer;
  v_scan boolean;
  v_cube constant text := screening_v2.candidate_list_from_sql('cube');
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta'];
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_rubric jsonb;
  v_pending jsonb;
  v_capped boolean := false;
  v_group boolean;
  v_ta text[];
  v_ta_counts jsonb;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- rubric_group: absent or null is true (an older client gets the group); anything but a boolean is refused.
  if p_query ? 'rubric_group' and jsonb_typeof(p_query->'rubric_group') not in ('boolean', 'null') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_group := coalesce((p_query->>'rubric_group')::boolean, true);
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0;

  execute format(
    'with sc as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from %1$s where %2$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from sc), '
    || '''assessed_total'', (select coalesce(sum(n), 0) from sc where latest_recommendation is not null), '
    || '''assessed'', (select coalesce(sum(n), 0) from sc where assessed), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from sc group by k having sum(n) <> 0) t), '
    || '''recommendation'', (select coalesce(jsonb_object_agg(latest_recommendation, n), ''{}''::jsonb) from '
    || '(select latest_recommendation, sum(n) as n from sc where latest_recommendation is not null group by 1 having sum(n) <> 0) t), '
    || '''resume_review'', (select coalesce(jsonb_object_agg(resume_review, n), ''{}''::jsonb) from '
    || '(select resume_review, sum(n) as n from sc where resume_review is not null group by 1 having sum(n) <> 0) t), '
    || '''intake_type'', (select coalesce(jsonb_object_agg(intake_type, n), ''{}''::jsonb) from '
    || '(select intake_type, sum(n) as n from sc where intake_type is not null group by 1 having sum(n) <> 0) t))',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel, 0, false))
    into v_scope
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;

  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
    || '''active'', coalesce(sum(x.n) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(x.n) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel || array['job_state'], 0, false))
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;

  if not v_scan then
    execute format(
      'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
      || '''not_reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''not_reviewed''), 0), '
      || '''reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''reviewed''), 0), '
      || '''visible'', coalesce(sum(x.n) filter (where $12::text is null or x.review_state = $12::text), 0), '
      || '''arriving'', coalesce(sum(x.n) filter (where x.in_flight_shell and ($12::text is null or x.review_state = $12::text)), 0), '
      || '''oldest_arrival'', (select min(f.created_at) from %3$s where %4$s and f.in_flight_shell), '
      || '''matched'', 0) from %1$s where %2$s',
      v_cube, screening_v2.candidate_list_where_sql('cube', array['review'], 0, false),
      v_from, screening_v2.candidate_list_where_sql('facts', null, 0, false))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
            null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
  else
    -- ONE pass over the matched rows (the search and the ticks).
    execute format(
      'with mr as materialized (select f.review_state, f.in_flight_shell, f.created_at from %1$s where %2$s limit $25::integer) '
      || 'select jsonb_build_object(''all'', count(*), '
      || '''not_reviewed'', count(*) filter (where review_state = ''not_reviewed''), '
      || '''reviewed'', count(*) filter (where review_state = ''reviewed''), '
      || '''visible'', count(*) filter (where $12::text is null or review_state = $12::text), '
      || '''arriving'', count(*) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''oldest_arrival'', min(created_at) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''matched'', count(*)) from mr',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0),
      screening_v2.candidate_list_where_sql('facts', array['review'], v_terms, p.with_phone))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
    v_capped := (v_review->>'matched')::bigint > 50000;
  end if;

  -- The two facts-only flags of the scope.
  execute format(
    'select jsonb_build_object('
    || '''phone_progress_unknown'', exists (select 1 from %1$s where %2$s and f.dial_count is null '
    || 'and coalesce(nullif(btrim(f.status), ''''), ''new'') not in (''screened'', ''advanced'', ''rejected'', ''consent_declined'')), '
    || '''phone_searchable'', $16::boolean and exists (select 1 from %1$s join screening_v2.candidate_list_search s on s.candidate_id = f.candidate_id '
    || 'where %2$s and s.phone_digits <> ''''))',
    v_from, screening_v2.candidate_list_where_sql('facts', v_panel, 0, false))
    into v_flags
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;

  -- The Rubric group: ONE pass over the scope's rows whose rubric is the agent's (by the job's index),
  -- unless the query says rubric_group false (the page asks for it only when the scope changes or the
  -- Filters panel opens): then only {role_id, skipped: true}, and nothing of the pass runs.
  if r.rubric_role is not null and not v_group then
    v_rubric := jsonb_build_object('role_id', r.rubric_role, 'skipped', true);
  elsif r.rubric_role is not null then
    execute screening_v2.candidate_list_rubric_group_sql()
      into v_rubric
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
            null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, r.metrics, v_ta;
  end if;

  -- The TA group: ONE pass over the scope's facts rows that the recommendation filter keeps (the other
  -- panel filters, the search and the TA filter itself left out, as the page counts it), per
  -- recommendation the three decisions and `untracked` (a recommendation with no tracked Ashby
  -- application). In this function's one snapshot, so per recommendation the four add up to the
  -- recommendation's count above (the cube is kept in the facts' own transactions).
  execute format(
    'with g as (select f.latest_recommendation as rec, coalesce(f.ta_decision, ''untracked'') as ta, count(*) as n '
    || 'from %1$s where %2$s and f.latest_recommendation is not null group by 1, 2) '
    || 'select jsonb_object_agg(rc.rec, jsonb_build_object('
    || '''accepted'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''accepted''), 0), '
    || '''rejected'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''rejected''), 0), '
    || '''pending'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''pending''), 0), '
    || '''untracked'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''untracked''), 0))) '
    || 'from unnest(array[''advance'', ''hold'', ''reject'']) rc(rec)',
    v_from, screening_v2.candidate_list_where_sql('facts',
      array['status', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta'], 0, false))
    into v_ta_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_scope || jsonb_build_object(
    'job_state', v_jobs,
    'review', jsonb_build_object('all', v_review->'all', 'not_reviewed', v_review->'not_reviewed', 'reviewed', v_review->'reviewed'),
    'visible', v_review->'visible',
    'arriving', jsonb_build_object('count', v_review->'arriving', 'oldest_created_at', v_review->'oldest_arrival'),
    'phone_progress_unknown', v_flags->'phone_progress_unknown',
    'phone_searchable', v_flags->'phone_searchable',
    'rubric', v_rubric,
    'ta_decision', v_ta_counts,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0194's "Next not reviewed", with the TA filter: the walk and the count take it (the facts, not the cube).
create or replace function screening_v2.candidate_list_review_next(p_query jsonb, p_current uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  a record;
  v_terms integer;
  v_scan boolean;
  v_where text;
  v_review constant text := 'not_reviewed';
  v_unmarked constant text :=
    'not exists (select 1 from screening_v2.phone_review_marks pm where pm.session_id = f.latest_session_id)';
  v_next uuid;
  v_count bigint := 0;
  v_marked bigint := 0;
  v_capped boolean := false;
  v_current_in_cube boolean := false;
  v_current_open boolean := false;
  v_pending jsonb;
  v_ta text[];
begin
  if p_current is null then
    raise exception 'candidate_list_current' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'current_open', false, 'search_capped', false,
      'facts_as_of', now()) || v_pending;
  end if;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0;
  v_where := screening_v2.candidate_list_where_sql('facts', null, v_terms, p.with_phone)
    || ' and f.candidate_id <> $24::uuid and ' || v_unmarked;

  select f.in_flight_shell, f.latest_score, f.waiting_since, f.created_at, f.candidate_id into a
    from screening_v2.candidate_list_facts f
    join screening_v2.candidates c on c.id = f.candidate_id
   where f.candidate_id = p_current
     and (p.owner_id is null or (f.owner_id = p.owner_id and c.owner_id = p.owner_id));

  if found then
    execute format('select f.candidate_id from %1$s where %2$s and %3$s order by %4$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_after_sql(p.sort_order),
      screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
  end if;

  if v_next is not null then
    if not v_scan then
      -- The cube counts every not-reviewed row; then take off the current one if it is among them and
      -- the ones whose mark is newer than their facts (only candidates holding a dirty mark can be).
      execute screening_v2.candidate_list_total_sql(0, false, false)
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
              null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
              null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid), '
        || '(select count(*) from %1$s where %2$s and f.candidate_id <> $24::uuid '
        || 'and f.candidate_id in (select dd.candidate_id from screening_v2.candidate_list_dirty dd) and not %3$s)',
        screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', null, 0, false), v_unmarked)
        into v_current_in_cube, v_marked
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
      v_count := v_count - v_marked - case when v_current_in_cube then 1 else 0 end;
    else
      execute 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', v_terms > 0)
        || ' where ' || v_where || ' limit $25::integer) q'
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta;
      if v_count > 50000 then
        v_count := 50000;
        v_capped := true;
      end if;
    end if;
  end if;

  execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid and %3$s)',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', null, v_terms, p.with_phone), v_unmarked)
    into v_current_open
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta;

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', greatest(v_count, 0),
    'current_open', v_current_open,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0194's Dashboard, unchanged in meaning (no filter); its recent rows carry `ta_decision`.
create or replace function screening_v2.candidate_dashboard_summary(p_query jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  v_counts jsonb;
  v_recent jsonb;
  v_more boolean;
  v_pending jsonb;
  v_scope_only constant text[] :=
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search'];
  v_today date;
  v_extra jsonb;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  if p_query->>'today' is not null and (p_query->>'today') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_today := coalesce((p_query->>'today')::date, (now() at time zone 'UTC')::date);
  execute format(
    'with sc as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from '
    || '%2$s where %1$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from sc), '
    || '''arriving'', (select coalesce(sum(n), 0) from sc where in_flight_shell), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from sc group by k having sum(n) <> 0) t), '
    || '''recommendation_distribution'', jsonb_build_object('
    || '''advance'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''advance''), '
    || '''hold'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''hold''), '
    || '''reject'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''reject'')), '
    || '''assessed_count'', (select coalesce(sum(n), 0) from sc where not decision_blocked and assessed), '
    || '''score_sum'', (select coalesce(sum(score_sum), 0) from sc where not decision_blocked and assessed))',
    screening_v2.candidate_list_where_sql('cube', v_scope_only, 0, false), screening_v2.candidate_list_from_sql('cube'))
    into v_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  -- The query object of a Dashboard has no filter, so the list's own page statement is the scope.
  execute screening_v2.candidate_list_rows_sql('arrivals_in_place', 0, false, 'offset')
    into v_recent, v_more
    using p.owner_id, p.staff, array[]::text[], array[]::text[], array[]::text[], array[]::text[], false, false,
          null::uuid, null::uuid, null::text, null::text, array[]::text[], array[]::text[], null::text,
          p.with_phone, 6, 0, null::boolean, null::numeric, null::timestamptz, null::timestamptz, null::uuid,
          null::uuid, 5, '[]'::jsonb, null::text, null::jsonb, array[]::text[];

  execute format(
    'select jsonb_build_object('
    || '''added_per_day'', (select jsonb_agg(jsonb_build_object(''day'', to_char(d.day, ''YYYY-MM-DD''), ''count'', coalesce(a.n, 0)) order by d.day) '
    || 'from generate_series($17::date - 13, $17::date, interval ''1 day'') d(day) '
    || 'left join (select (f.created_at at time zone ''UTC'')::date as day, count(*) as n from %1$s where %2$s '
    || 'and f.created_at >= ($17::date - 13)::timestamp at time zone ''UTC'' and f.created_at < ($17::date + 1)::timestamp at time zone ''UTC'' '
    || 'group by 1) a on a.day = d.day::date), '
    || '''phone_progress_unknown'', exists (select 1 from %1$s where %2$s and f.dial_count is null '
    || 'and coalesce(nullif(btrim(f.status), ''''), ''new'') not in (''screened'', ''advanced'', ''rejected'', ''consent_declined'')))',
    screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', v_scope_only, 0, false))
    into v_extra
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone, v_today;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_counts || v_extra || jsonb_build_object('recent', v_recent, 'facts_as_of', now()) || v_pending;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- Grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_ta_decisions(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_ta_decisions(uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_apply_v2(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_apply_v2(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_apply_v3(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_apply_v3(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_dirty_trigger() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_source_stamps(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_source_stamps(uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_ta(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_row_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_resolve(jsonb, uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_group_sql() from public, anon, authenticated, service_role;

revoke all on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facets(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_review_next(jsonb, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_dashboard_summary(jsonb) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) to service_role;
grant execute on function screening_v2.candidate_list_facets(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_review_next(jsonb, uuid) to service_role;
grant execute on function screening_v2.candidate_dashboard_summary(jsonb) to service_role;

notify pgrst, 'reload schema';
