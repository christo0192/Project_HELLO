-- 0207: the Candidates page's eight groups and its two date filters (owner, 2026-12-16).
--
-- The page's colour bar, its filter and the row badge group every candidate into exactly one of
-- In process, Select, Borderline, Reject, No response, Disconnected, Advanced, Hired. The rule lives in
-- ONE TypeScript module in two byte-identical copies (web components/talent/candidate-group.ts, API
-- lib/candidate-facts/candidate-group.ts); the list read model stores its answer. The one input the
-- module cannot see is where the candidate's application stands in Ashby: this migration answers it
-- (candidate_ashby_positions), so the legacy list and the refresher ask the same SQL.
--
-- WHAT.
--   §1 candidate_list_facts gains candidate_group, candidate_group_viewer (a viewer's row has no phone
--      reason, so its status key, and so its group, can differ), group_sub, group_sub_viewer (the
--      Disconnected sub-status, null for every other group) and scorecard_at (when Christy scored the
--      assessment the row's recommendation comes from; thin calls count). In no index: every read that
--      uses them scans the scope's facts rows (about 1,400 today; a single pass suits 10,000).
--   §2 candidate_ashby_positions(candidate ids): per candidate, the application the row shows and where
--      it stands: christy_or_before | advanced | hired | archived (no row: no tracked application).
--      The application: the one of the latest phone (non-R1) assessment's session (0198's attribution,
--      candidate_ta_decisions' `one`); with no assessment, the newest Ashby link (the list's job
--      attribution, with the refresher's id tie-break). Tracked as in 0198 (the same fences).
--      hired (owner C1, 2026-12-16: "reference check and further is hired"): status Hired, or Active at
--      the plan's Reference Check or any later stage (Document Submission, Offer, Hired), or of milestone
--      reference / offer / hired, or stage type Hired. archived: status Archived, or an Archived stage.
--      advanced ("anything before reference check is advanced"): Active past the job's Hello Christy stage
--      (0198's `accepted` test) and BEFORE Reference Check. christy_or_before: everything else that is
--      Active or Lead.
--   §3 candidate_list_apply_v4: apply_v3 plus the five columns. v3 and v2 are left as they are: a row
--      an older API writes carries that API's facts version, so readiness says `other_version` (the web
--      stays on the legacy list) and the drift check rebuilds it; the new columns are read only while
--      every row is of the current version.
--   §4 freshness. A change of an application's Ashby status or current stage already marks its candidate
--      (0198's triggers on ashby_application_progress: archive, Hired and every stage move). NEW: an edit
--      of the stage catalogue's plan, order, type or milestone marks every candidate whose application
--      sits in that plan (statement triggers with transition tables: the worker's sync, which rewrites
--      last_seen_at, marks nothing). The source stamp hashes each candidate's position, so the hourly
--      drift check repairs what no trigger sees (a mapping's Hello Christy stage, a restriction request).
--   §5 the reads. candidate_list_groups parses the query's `groups` (the eight), `added_from` / `added_to` (the Date column, `waiting_since`) and `scored_from` /
--      `scored_to` (scorecard_at): YYYY-MM-DD, IST days, inclusive; a null scorecard_at never matches.
--      Parameters $30..$34 in every statement. The cube has none of these dimensions: any of them makes
--      the read scan the facts (as the TA filter and the rubric ticks do); a date also takes the scope
--      counts (status, recommendation, job state) from the facts, so they agree with the list. Facets
--      answer `group` (all eight, zeros included), `group_sub`, `group_total` and `group_pending` (rows
--      not yet given a group: 0 once the rebuild is done), over the current view with every filter but
--      the group, the sub-status and the status, so the eight add up to the list's total without them.
--      Each function is lifted from its newest declaration (0198; candidate_list_pick is unchanged and
--      not redeclared) with every change between `-- ▼ 0207` and `-- ▲ 0207`.
--
-- PARAMETERS: 0198's $1..$29, then $30 groups (text[]), $31 / $32 the added bounds and $33 / $34 the
-- scored bounds (timestamptz, lower inclusive, upper exclusive; null for none).
--
-- THE GROUP AND THE STATUS FILTER TOGETHER (the page's matchesGroupAndStatus, candidateGroupView.ts): the
-- group filter keeps the chosen groups; the status filter then narrows Disconnected only (a row of
-- another chosen group stays), matching a Disconnected row by its sub-status or its status key; with no
-- group chosen, a row matches the status filter by its status key, or a Disconnected row by its
-- sub-status (`archived_unscreened` is a sub-status only, so it makes the read scan the facts).
--
-- LOCKS. FIRST, one subtransaction takes every table lock this migration needs, NOWAIT, all or none,
-- tried 60 times 50 ms apart (0198's pattern): ACCESS EXCLUSIVE on candidate_list_facts (the new columns
-- and checks; only the refresher writes it) and SHARE ROW EXCLUSIVE on ashby_stage_catalog (CREATE OR
-- REPLACE TRIGGER; only the progress worker writes it, never the phone flow).
--
-- ADDITIVE. Five columns, four checks, new and replaced functions, three new triggers; no row is written.
-- DEPLOY ORDER: migrations before the API, as always. An API built before this keeps its facts version and
-- its apply (v3) and never reads the new columns. This API's facts version moves (6: versions 24 to 27),
-- so every row is rebuilt once; until the last one is, readiness says not ready and the web uses the
-- legacy list, which computes the groups itself, so no total is ever counted from half-built rows.
-- Re-runnable. Rollback: deploy the previous API (it keeps reading what it read; the columns stay).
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
      lock table screening_v2.ashby_stage_catalog in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'candidate_list_lock_busy' using
          hint = 'live work held candidate_list_facts or ashby_stage_catalog for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the columns
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.candidate_list_facts add column if not exists candidate_group text null;
alter table screening_v2.candidate_list_facts add column if not exists candidate_group_viewer text null;
alter table screening_v2.candidate_list_facts add column if not exists group_sub text null;
alter table screening_v2.candidate_list_facts add column if not exists group_sub_viewer text null;
alter table screening_v2.candidate_list_facts add column if not exists scorecard_at timestamptz null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_group'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_group
      check (candidate_group in ('in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired')
             and candidate_group_viewer in ('in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_group_sub'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_group_sub
      check ((group_sub is null or (candidate_group = 'disconnected' and group_sub ~ '^[a-z][a-z0-9_]{0,63}$'))
             and (group_sub_viewer is null or (candidate_group_viewer = 'disconnected' and group_sub_viewer ~ '^[a-z][a-z0-9_]{0,63}$')));
  end if;
  -- A group is written with its viewer twin, always both (apply_v4).
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_group_pair'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_group_pair
      check ((candidate_group is null) = (candidate_group_viewer is null));
  end if;
  -- A scorecard date only with a recommendation shown (it is that recommendation's).
  if not exists (select 1 from pg_constraint where conname = 'chk_candidate_list_facts_scorecard_needs_recommendation'
                  and conrelid = 'screening_v2.candidate_list_facts'::regclass) then
    alter table screening_v2.candidate_list_facts add constraint chk_candidate_list_facts_scorecard_needs_recommendation
      check (scorecard_at is null or latest_recommendation is not null);
  end if;
end;
$$;
comment on column screening_v2.candidate_list_facts.candidate_group is
  '0207: the Candidates page group for staff (candidate-group.ts): in_process | select | borderline | reject | '
  'no_response | disconnected | advanced | hired; null only on a row not rebuilt since 0207. In no index.';
comment on column screening_v2.candidate_list_facts.candidate_group_viewer is
  '0207: the group from status_key_viewer (a viewer''s row has no phone reason).';
comment on column screening_v2.candidate_list_facts.group_sub is
  '0207: the Disconnected sub-status (the status key, or archived_unscreened); null for every other group.';
comment on column screening_v2.candidate_list_facts.group_sub_viewer is
  '0207: group_sub of the viewer group.';
comment on column screening_v2.candidate_list_facts.scorecard_at is
  '0207: when Christy scored the assessment behind latest_recommendation (its created_at; thin calls count); '
  'null without a shown recommendation.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 where the application stands in Ashby
-- ═══════════════════════════════════════════════════════════════════════
-- One row per given candidate with a TRACKED application: that application and its position. A
-- candidate with none answers no row (the API reads that as null: no Ashby position). Must change with
-- candidate_ta_decisions (0198): the session's application and the tracking fences are its, inlined.
create or replace function screening_v2.candidate_ashby_positions(p_candidate_ids uuid[])
returns table (candidate_id uuid, application_link_id uuid, ashby_position text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with c as (
    select distinct x.cid
      from unnest(coalesce(p_candidate_ids, array[]::uuid[])) as x(cid)
     where x.cid is not null),
  -- The latest phone assessment's session: the list's rule (latestAssessmentByCandidate over the
  -- assessments without R1 rounds: created_at newest first, then the lowest id).
  ls as (
    select c.cid,
           (select a.session_id
              from screening_v2.assessments a
              left join screening_v2.call_sessions s on s.id = a.session_id
             where a.candidate_id = c.cid and s.interview_round_id is null
             order by a.created_at desc, a.id asc
             limit 1) as sid
      from c),
  -- That session's ONE application, as candidate_ta_decisions picks it (0198 `one`): the link's own
  -- session first, then an engagement's, then the lowest link id; picked BEFORE the fences.
  sa as (
    select distinct on (ls.cid) ls.cid, x.link_id
      from ls
      cross join lateral (
        select l.id as link_id, 0 as pref from screening_v2.ashby_application_links l where l.session_id = ls.sid
        union all
        select e.application_link_id, 1 from screening_v2.phone_engagements e
         where e.session_id = ls.sid and e.application_link_id is not null) x
     where ls.sid is not null
     order by ls.cid, x.pref, x.link_id),
  -- No assessed application: the newest Ashby link (jobMappingByCandidate, with the refresher's tie-break).
  nl as (
    select c.cid,
           (select l.id from screening_v2.ashby_application_links l
             where l.candidate_id = c.cid and l.provider = 'ashby'
             order by l.updated_at desc, l.id asc
             limit 1) as link_id
      from c
     where not exists (select 1 from sa where sa.cid = c.cid)),
  pk as (
    select sa.cid, sa.link_id from sa
    union all
    select nl.cid, nl.link_id from nl where nl.link_id is not null),
  mrank (milestone, milestone_rank) as (
    values ('christy', 0), ('r1', 1), ('r2', 2), ('r3', 3), ('r4', 4), ('r5', 5),
           ('reference', 6), ('offer', 7), ('hired', 8))
  select pk.cid, l.id,
         case
           when p.status = 'Hired' then 'hired'
           when p.status = 'Archived' then 'archived'
           when p.status = 'Active' and cc.stage_id is not null then
             case
               when coalesce(cc.stage_type, '') = 'Archived' or cc.milestone is not distinct from 'archived' then 'archived'
               when coalesce(cc.stage_type, '') = 'Lead' then 'christy_or_before'
               -- Reference Check itself and every later stage (Document Submission, Offer, Hired): owner C1.
               when cc.stage_type = 'Hired' or cc.milestone in ('reference', 'offer', 'hired')
                    or (cr.order_in_plan is not null and cc.order_in_plan >= cr.order_in_plan) then 'hired'
               -- Past Hello Christy and before Reference Check: 0198's `accepted` stage test.
               when cc.stage_id is distinct from coalesce(m.ai_screening_stage_id, l.external_stage_id)
                    and cc.milestone is distinct from 'christy'
                    and (coalesce(mr.milestone_rank, 0) >= 1
                         or (cc.interview_plan_id = cp.interview_plan_id and cc.order_in_plan > cp.order_in_plan))
               then 'advanced'
               else 'christy_or_before'
             end
           when p.status in ('Active', 'Lead') then 'christy_or_before'
         end
    from pk
    join screening_v2.ashby_application_links l on l.id = pk.link_id
    left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
    left join screening_v2.ashby_application_progress p on p.application_link_id = l.id
    left join screening_v2.ashby_stage_catalog cc on cc.stage_id = p.current_stage_id
    left join mrank mr on mr.milestone = cc.milestone
    left join screening_v2.ashby_stage_catalog cp on cp.stage_id = coalesce(m.ai_screening_stage_id, l.external_stage_id)
    left join lateral (
      select r.order_in_plan from screening_v2.ashby_stage_catalog r
       where r.interview_plan_id = cc.interview_plan_id and r.milestone = 'reference'
       order by r.order_in_plan
       limit 1) cr on true
   where l.provider = 'ashby'
     -- ▼ ashby_progress_covered_links() (0139:91-98), inlined (as 0198)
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
comment on function screening_v2.candidate_ashby_positions(uuid[]) is
  '0207: per candidate with a tracked Ashby application, the application the list row shows and where it '
  'stands (christy_or_before | advanced | hired | archived, or null when not placeable). Reads only. '
  'Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 the refresher's write
-- ═══════════════════════════════════════════════════════════════════════
-- 0198's apply_v3 under a new name, writing the five 0207 columns too (a value outside the columns'
-- checks refuses the batch). Lifted from 0198 with every change marked.
create or replace function screening_v2.candidate_list_apply_v4(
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
                 or coalesce(jsonb_typeof(x->'ta_decision'), 'null') not in ('string', 'null')
                 -- ▼ 0207: a group is a string, always (both twins); a sub-status a string or null
                 or jsonb_typeof(x->'candidate_group') is distinct from 'string'
                 or jsonb_typeof(x->'candidate_group_viewer') is distinct from 'string'
                 or coalesce(jsonb_typeof(x->'group_sub'), 'null') not in ('string', 'null')
                 or coalesce(jsonb_typeof(x->'group_sub_viewer'), 'null') not in ('string', 'null')
                 or coalesce(jsonb_typeof(x->'scorecard_at'), 'null') not in ('string', 'null')) then
                 -- ▲ 0207
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

  -- Hold this claim's marks: a claim after a lease ran out cannot take them while this applies.
  perform 1 from screening_v2.candidate_list_dirty d where d.claim_token = p_token order by d.mark_id for update of d;

  insert into screening_v2.candidate_list_facts as f (
    candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
    latest_session_id, latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id,
    dial_count, phone_state, phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by,
    in_flight_shell, waiting_since, rubric, ta_decision,
    -- ▼ 0207
    candidate_group, candidate_group_viewer, group_sub, group_sub_viewer, scorecard_at,
    -- ▲ 0207
    facts_version, source_stamp, source_claimed_at, refreshed_at)
  select r.candidate_id, r.role_id, r.owner_id, r.created_at, r.status, r.status_key, r.status_key_viewer,
         r.decision_blocked, r.latest_session_id, r.latest_recommendation, r.latest_score, r.resume_review,
         r.intake_type, r.ashby_job_mapping_id, r.dial_count, r.phone_state, r.phone_state_reason,
         r.last_dialed_at, r.review_state, r.reviewed_at, r.reviewed_by, r.in_flight_shell, r.waiting_since,
         nullif(r.rubric, 'null'::jsonb), r.ta_decision,
         -- ▼ 0207
         r.candidate_group, r.candidate_group_viewer, r.group_sub, r.group_sub_viewer, r.scorecard_at,
         -- ▲ 0207
         p_version, r.source_stamp, p_claimed_at, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
           candidate_id uuid, role_id uuid, owner_id uuid, created_at timestamptz, status text, status_key text,
           status_key_viewer text, decision_blocked boolean, latest_session_id uuid, latest_recommendation text,
           latest_score numeric, resume_review text, intake_type text, ashby_job_mapping_id uuid, dial_count integer,
           phone_state text, phone_state_reason text, last_dialed_at timestamptz, review_state text,
           reviewed_at timestamptz, reviewed_by uuid, in_flight_shell boolean, waiting_since timestamptz,
           rubric jsonb, ta_decision text,
           -- ▼ 0207
           candidate_group text, candidate_group_viewer text, group_sub text, group_sub_viewer text,
           scorecard_at timestamptz,
           -- ▲ 0207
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
         rubric = excluded.rubric, ta_decision = excluded.ta_decision,
         -- ▼ 0207
         candidate_group = excluded.candidate_group, candidate_group_viewer = excluded.candidate_group_viewer,
         group_sub = excluded.group_sub, group_sub_viewer = excluded.group_sub_viewer,
         scorecard_at = excluded.scorecard_at,
         -- ▲ 0207
         facts_version = excluded.facts_version, source_stamp = excluded.source_stamp,
         source_claimed_at = excluded.source_claimed_at, refreshed_at = excluded.refreshed_at
   where f.source_claimed_at <= excluded.source_claimed_at
     and (f.role_id, f.owner_id, f.created_at, f.status, f.status_key, f.status_key_viewer, f.decision_blocked,
          f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
          f.ashby_job_mapping_id, f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at,
          f.review_state, f.reviewed_at, f.reviewed_by, f.in_flight_shell, f.waiting_since, f.rubric,
          f.ta_decision,
          -- ▼ 0207
          f.candidate_group, f.candidate_group_viewer, f.group_sub, f.group_sub_viewer, f.scorecard_at,
          -- ▲ 0207
          f.facts_version, f.source_stamp)
         is distinct from
         (excluded.role_id, excluded.owner_id, excluded.created_at, excluded.status, excluded.status_key,
          excluded.status_key_viewer, excluded.decision_blocked, excluded.latest_session_id,
          excluded.latest_recommendation, excluded.latest_score, excluded.resume_review, excluded.intake_type,
          excluded.ashby_job_mapping_id, excluded.dial_count, excluded.phone_state, excluded.phone_state_reason,
          excluded.last_dialed_at, excluded.review_state, excluded.reviewed_at, excluded.reviewed_by,
          excluded.in_flight_shell, excluded.waiting_since, excluded.rubric, excluded.ta_decision,
          -- ▼ 0207
          excluded.candidate_group, excluded.candidate_group_viewer, excluded.group_sub, excluded.group_sub_viewer,
          excluded.scorecard_at,
          -- ▲ 0207
          excluded.facts_version, excluded.source_stamp);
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
-- §4 freshness: the source stamp and the stage catalogue triggers
-- ═══════════════════════════════════════════════════════════════════════

-- 0198's source stamp, with each candidate's Ashby position (the application and where it stands),
-- in ONE call for the batch. Lifted from 0198 with the change marked.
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
              where a.candidate_id = any(p_ids) and a.session_id is not null)) t),
  -- ▼ 0207: the positions, in one call, for the same reason
  pos as (
    select ap.candidate_id, ap.application_link_id, ap.ashby_position
      from screening_v2.candidate_ashby_positions(p_ids) ap)
  -- ▲ 0207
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
             where ta.session_id in (select a.session_id from screening_v2.assessments a where a.candidate_id = c.id)),
           -- ▼ 0207 (null with no tracked application: concat_ws leaves such a stamp as it was)
           (select row(pos.application_link_id, pos.ashby_position)::text from pos where pos.candidate_id = c.id)))
           -- ▲ 0207
    from screening_v2.candidates c
   where c.id = any(p_ids);
$$;

-- A stage catalogue edit that can move a position (plan, order, type, milestone; an added or removed
-- stage) marks every candidate whose application currently sits in an affected plan. Statement level,
-- with the transition tables, so the worker's catalogue sync (an upsert that rewrites last_seen_at on
-- every stage) costs one cheap statement and marks nothing. Its error is caught: the catalogue write
-- always goes on (0188's rule), and the hourly drift repairs what a failed mark missed.
create or replace function screening_v2.candidate_list_dirty_stage_catalog()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_plans text[];
  v_ids uuid[];
begin
  begin
    if tg_op = 'UPDATE' then
      v_plans := array(
        select distinct pl.plan
          from new_stages n
          join old_stages o on o.stage_id = n.stage_id
          cross join lateral (values (n.interview_plan_id), (o.interview_plan_id)) pl(plan)
         where (o.interview_plan_id, o.stage_type, o.order_in_plan, o.milestone)
               is distinct from (n.interview_plan_id, n.stage_type, n.order_in_plan, n.milestone)
           and pl.plan is not null);
    elsif tg_op = 'INSERT' then
      v_plans := array(select distinct n.interview_plan_id from new_stages n where n.interview_plan_id is not null);
    else
      v_plans := array(select distinct o.interview_plan_id from old_stages o where o.interview_plan_id is not null);
    end if;
    if cardinality(v_plans) = 0 then
      return null;
    end if;
    v_ids := array(
      select distinct l.candidate_id
        from screening_v2.ashby_application_progress p
        join screening_v2.ashby_stage_catalog s on s.stage_id = p.current_stage_id
        join screening_v2.ashby_application_links l on l.id = p.application_link_id
       where s.interview_plan_id = any(v_plans)
         and l.candidate_id is not null);
    perform screening_v2.candidate_list_mark_dirty(v_ids);
  exception when others then
    raise warning 'candidate_list_dirty_failed table=% sqlstate=%', tg_table_name, sqlstate;
  end;
  return null;
end;
$$;

-- CREATE OR REPLACE: SHARE ROW EXCLUSIVE on the catalogue, held already. A trigger with transition
-- tables takes one event, hence three.
create or replace trigger trg_candidate_list_dirty_stage_ins
  after insert on screening_v2.ashby_stage_catalog
  referencing new table as new_stages
  for each statement execute function screening_v2.candidate_list_dirty_stage_catalog();
create or replace trigger trg_candidate_list_dirty_stage_upd
  after update on screening_v2.ashby_stage_catalog
  referencing old table as old_stages new table as new_stages
  for each statement execute function screening_v2.candidate_list_dirty_stage_catalog();
create or replace trigger trg_candidate_list_dirty_stage_del
  after delete on screening_v2.ashby_stage_catalog
  referencing old table as old_stages
  for each statement execute function screening_v2.candidate_list_dirty_stage_catalog();

-- ═══════════════════════════════════════════════════════════════════════
-- §5 the filters and the reads (successors of 0198's)
-- ═══════════════════════════════════════════════════════════════════════

-- The query's group and date filters. `groups`: up to 8 distinct group names; `added_from` / `added_to` / `scored_from` / `scored_to`: a
-- YYYY-MM-DD IST day each, inclusive, a range's start not after its end. Absent or null is none; anything
-- else is refused (22023, the API's 400; the API sends only this shape). The bounds come back as
-- instants: the start of the first IST day and the start of the day after the last.
create or replace function screening_v2.candidate_list_groups(
  p_query jsonb,
  out groups text[],
  out added_lo timestamptz,
  out added_hi timestamptz,
  out scored_lo timestamptz,
  out scored_hi timestamptz)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  v_day constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
  v_from date;
  v_to date;
  k text;
begin
  groups := screening_v2.candidate_list_codes(p_query->'groups', 8);
  if exists (select 1 from unnest(groups) t(x)
              where t.x not in ('in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'))
     or (select count(distinct t.x) from unnest(groups) t(x)) <> cardinality(groups) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  foreach k in array array['added', 'scored'] loop
    v_from := null;
    v_to := null;
    if p_query ? (k || '_from') and jsonb_typeof(p_query->(k || '_from')) <> 'null' then
      if jsonb_typeof(p_query->(k || '_from')) <> 'string' or (p_query->>(k || '_from')) !~ v_day then
        raise exception 'candidate_list_query' using errcode = '22023';
      end if;
      begin
        v_from := (p_query->>(k || '_from'))::date;
      exception when others then
        raise exception 'candidate_list_query' using errcode = '22023';
      end;
    end if;
    if p_query ? (k || '_to') and jsonb_typeof(p_query->(k || '_to')) <> 'null' then
      if jsonb_typeof(p_query->(k || '_to')) <> 'string' or (p_query->>(k || '_to')) !~ v_day then
        raise exception 'candidate_list_query' using errcode = '22023';
      end if;
      begin
        v_to := (p_query->>(k || '_to'))::date;
      exception when others then
        raise exception 'candidate_list_query' using errcode = '22023';
      end;
    end if;
    if v_from is not null and v_to is not null and v_from > v_to then
      raise exception 'candidate_list_query' using errcode = '22023';
    end if;
    if k = 'added' then
      added_lo := v_from::timestamp at time zone 'Asia/Kolkata';
      added_hi := (v_to + 1)::timestamp at time zone 'Asia/Kolkata';
    else
      scored_lo := v_from::timestamp at time zone 'Asia/Kolkata';
      scored_hi := (v_to + 1)::timestamp at time zone 'Asia/Kolkata';
    end if;
  end loop;
end;
$$;

-- 0198's filter predicate, with the 0207 group and date filters ($30..$34) unless p_skip names `group`,
-- `added` or `scored`, and the status filter combined with the group filter as the page combines them.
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
    -- ▼ 0207: on the facts, the page's group-and-status rule (see the header). The cube holds no group:
    -- there the status key alone, and a read whose status filter needs a sub-status scans the facts.
    if a = 'f' then
      v := v || ('(cardinality($3::text[]) = 0'
        || case when not ('group' = any(s))
             then ' or (cardinality($30::text[]) > 0 and (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) <> ''disconnected'')'
             else '' end
        || ' or ((case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) = ''disconnected'''
        || ' and (case when $2::boolean then f.group_sub else f.group_sub_viewer end) = any($3::text[]))'
        || ' or (case when $2::boolean then f.status_key else f.status_key_viewer end) = any($3::text[]))')::text;
    else
    -- ▲ 0207
      v := v || format('(cardinality($3::text[]) = 0 or (case when $2::boolean then %1$s.status_key else %1$s.status_key_viewer end) = any($3::text[]))', a);
    end if; -- ▼▲ 0207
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
  -- ▼ 0207: the group ($30), the Disconnected sub-status ($31), the date added ($31, $32) and the scorecard
  -- date ($33, $34). The cube has none of them: there each predicate is "no such filter", and a read with
  -- one takes the facts (v_scan), as for the TA filter. Staff read the staff group, viewers the viewer's.
  if not ('group' = any(s)) then
    if a = 'f' then
      v := v || '(cardinality($30::text[]) = 0 or (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) = any($30::text[]))'::text;
    else
      v := v || '(cardinality($30::text[]) = 0)'::text;
    end if;
  end if;
  if not ('added' = any(s)) then
    if a = 'f' then
      v := v || '(($31::timestamptz is null or f.waiting_since >= $31::timestamptz) and ($32::timestamptz is null or f.waiting_since < $32::timestamptz))'::text;
    else
      v := v || '($31::timestamptz is null and $32::timestamptz is null)'::text;
    end if;
  end if;
  if not ('scored' = any(s)) then
    if a = 'f' then
      -- A null scorecard_at never matches a scored filter (no comparison with null is true).
      v := v || '(($33::timestamptz is null or f.scorecard_at >= $33::timestamptz) and ($34::timestamptz is null or f.scorecard_at < $34::timestamptz))'::text;
    else
      v := v || '($33::timestamptz is null and $34::timestamptz is null)'::text;
    end if;
  end if;
  -- ▲ 0207
  if a = 'f' and p_terms > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_terms, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

-- 0198's row, with the facts' group, its sub-status (staff or viewer, as the status key) and scorecard_at.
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
    || '''ta_decision'', f.ta_decision, '
    -- ▼ 0207
    || '''group'', case when $2::boolean then f.candidate_group else f.candidate_group_viewer end, '
    || '''group_sub'', case when $2::boolean then f.group_sub else f.group_sub_viewer end, '
    || '''scorecard_at'', f.scorecard_at)'
    -- ▲ 0207
$$;

-- 0198's rubric resolve: its scope pass (owner, role, job, job state) also leaves out the 0207 group and
-- date filters (it passes no $30..$34).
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
          -- ▼ 0207: + group, added, scored
          array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search',
                'group', 'added', 'scored'], 0, false))
          -- ▲ 0207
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

-- 0198's Rubric group statement: over the scope only, so the group is left out as every panel filter; the 0207 dates are scope (beside the job filter on the page) and apply.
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
        -- ▼ 0207: + group
        array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search',
              'group'], 0, false))
        -- ▲ 0207
$$;

-- 0198's page, with the 0207 group and date filters ($30..$34): the total takes the facts whenever one
-- applies, as with the TA filter and the ticks.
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
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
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
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped

  execute screening_v2.candidate_list_total_sql(v_terms, p.with_phone, v_scan)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
            a.created_at, a.candidate_id, null::uuid, p_limit, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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

-- 0198's facets, with the 0207 group counts and filters (the scope counts from the facts under a date
-- filter). 0198: 0194's facets, with the TA filter (the review counts, visible and the arrivals take it, from the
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
  -- ▼ 0207: + group (a panel filter: the scope counts leave it out)
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta',
                                   'group'];
  -- ▲ 0207
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_rubric jsonb;
  v_pending jsonb;
  v_capped boolean := false;
  v_group boolean;
  v_ta text[];
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
  v_ta_counts jsonb;
  v_dated boolean;   -- ▼▲ 0207: a date filter is set (the cube has no dates)
  v_groups jsonb;    -- ▼▲ 0207: the group counts
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  -- rubric_group: absent or null is true (an older client gets the group); anything but a boolean is refused.
  if p_query ? 'rubric_group' and jsonb_typeof(p_query->'rubric_group') not in ('boolean', 'null') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_group := coalesce((p_query->>'rubric_group')::boolean, true);
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped
  v_dated := g.added_lo is not null or g.added_hi is not null or g.scored_lo is not null or g.scored_hi is not null; -- ▼▲ 0207

  -- ▼ 0207: with a date filter the scope counts come from the facts (the dates are scope: they sit beside
  -- the job filter), one row each, the cube's columns named alike; without one, from the cube as before.
  execute format(
    'with sc as (%1$s) '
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
    case when v_dated then
      format('select f.status_key, f.status_key_viewer, f.latest_recommendation, f.resume_review, f.intake_type, '
        || '(f.latest_score is not null) as assessed, 1::bigint as n, '
        || '(case when $2::boolean then f.status_key else f.status_key_viewer end) as k from %1$s where %2$s',
        v_from, screening_v2.candidate_list_where_sql('facts', v_panel, 0, false))
    else
      format('select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from %1$s where %2$s',
        v_cube, screening_v2.candidate_list_where_sql('cube', v_panel, 0, false))
    end)
    -- ▲ 0207
    into v_scope
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34

  -- ▼ 0207: from the facts with a date filter, as the scope counts above
  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(%3$s), 0), '
    || '''active'', coalesce(sum(%3$s) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(%3$s) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    case when v_dated then v_from else v_cube end,
    screening_v2.candidate_list_where_sql(case when v_dated then 'facts' else 'cube' end, v_panel || array['job_state'], 0, false),
    case when v_dated then '1' else 'x.n' end)
    -- ▲ 0207
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34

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
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
            null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34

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
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, r.metrics, v_ta,
            g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
      array['status', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'group'], 0, false)) -- ▼▲ 0207: + group
    into v_ta_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34

  -- ▼ 0207: the groups. ONE pass over the current view's facts rows with every filter but the group and
  -- the status (the search, the ticks, the TA filter and the dates included), so the
  -- eight counts add up to the list's total without those three. Every group is answered, zeros
  -- included; `group_sub` counts the Disconnected sub-statuses (over the same rows); `group_pending` the rows the refresher has
  -- not yet given a group (0 once every row is of this version, which readiness waits for), so
  -- `group_total` = the eight + group_pending, always.
  execute format(
    'with gr as materialized (select (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) as grp, '
    || '(case when $2::boolean then f.group_sub else f.group_sub_viewer end) as sub from %1$s where %2$s) '
    || 'select jsonb_build_object('
    || '''group'', (select jsonb_object_agg(o.k, coalesce((select count(*) from gr where gr.grp = o.k), 0)) '
    || 'from unnest(array[''in_process'', ''select'', ''borderline'', ''reject'', ''no_response'', ''disconnected'', ''advanced'', ''hired'']) o(k)), '
    || '''group_sub'', (select coalesce(jsonb_object_agg(t.sub, t.n), ''{}''::jsonb) from '
    || '(select gr.sub, count(*) as n from gr where gr.grp = ''disconnected'' and gr.sub is not null group by gr.sub) t), '
    || '''group_total'', (select count(*) from gr), '
    || '''group_pending'', (select count(*) from gr where gr.grp is null))',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', array['status', 'group'], v_terms, p.with_phone))
    into v_groups
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi;
  -- ▲ 0207

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_scope || v_groups || jsonb_build_object( -- ▼▲ 0207: || v_groups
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

-- 0198's "Next not reviewed", with the 0207 group and date filters: the walk and the count take them (the
-- facts, not the cube), as the TA filter.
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
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
begin
  if p_current is null then
    raise exception 'candidate_list_current' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'current_open', false, 'search_capped', false,
      'facts_as_of', now()) || v_pending;
  end if;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped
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
            a.created_at, a.candidate_id, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
              null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid), '
        || '(select count(*) from %1$s where %2$s and f.candidate_id <> $24::uuid '
        || 'and f.candidate_id in (select dd.candidate_id from screening_v2.candidate_list_dirty dd) and not %3$s)',
        screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', null, 0, false), v_unmarked)
        into v_current_in_cube, v_marked
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
      v_count := v_count - v_marked - case when v_current_in_cube then 1 else 0 end;
    else
      execute 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', v_terms > 0)
        || ' where ' || v_where || ' limit $25::integer) q'
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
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
          null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', greatest(v_count, 0),
    'current_open', v_current_open,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0198's Dashboard, unchanged in meaning (no filter); its recent rows carry the 0207 group fields (the page
-- statement it runs takes $30..$34: passed empty).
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
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search',
          'group', 'added', 'scored']; -- ▼▲ 0207: + group, added, scored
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
          null::uuid, 5, '[]'::jsonb, null::text, null::jsonb, array[]::text[],
          array[]::text[], null::timestamptz, null::timestamptz, null::timestamptz, null::timestamptz; -- ▼▲ 0207: $30..$34, none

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
revoke all on function screening_v2.candidate_ashby_positions(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_ashby_positions(uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_apply_v4(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_apply_v4(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_source_stamps(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_source_stamps(uuid[]) to service_role;
revoke all on function screening_v2.candidate_list_dirty_stage_catalog() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_groups(jsonb) from public, anon, authenticated, service_role;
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
