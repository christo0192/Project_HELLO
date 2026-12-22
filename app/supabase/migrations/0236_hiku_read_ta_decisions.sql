-- 0236 (M047, dark): Ask Hiku can count TA decisions by the DAY they were made, and by named stage.
-- Owner, 2026-12-22: "how many are in TA select, TA rejected and TA pending. On TA select I want a segregation on
-- which stages they are in." The ready-made daily funnel report (report.daily_funnel) needs two things the hiku_read
-- views (0201, 0223, 0229) did not carry: the product's 0198 TA decision per application with the IST day it was
-- made, and the Ashby stage catalogue (names and order).
--
-- WHAT. 0201's patterns: views in schema hiku_read with EXPLICIT column lists, a comment on each view and column,
-- run with their owner's rights (the migration user, which owns the screening_v2 tables), read by hiku_reader only.
-- Two NEW views; no existing view, table, function, role or grant outside hiku_read is changed.
--   * ta_decisions: one row per TRACKED Ashby application (0198's fences, inlined as candidate_ta_decisions does:
--     provider ashby, not an erased link, a link with a candidate or not terminal, no restriction or erasure
--     request, not on the erasure list, not a public booking import). Columns:
--       ta_decision      0198's rule, copied verbatim from screening_v2.candidate_ta_decisions: rejected = the
--                        application is Archived, at any stage; accepted = Hired, or Active at a stage past the
--                        job's Hello Christy stage; pending = anything else tracked. It must change with 0198's.
--       has_ai_scorecard the application is the one the candidate's AI recommendation belongs to: the candidate's
--                        LATEST non-R1 assessment (the Candidates list's rule: created_at desc, id asc; an R1
--                        session has an interview round) carries a verdict, and its session maps to THIS
--                        application by 0198's own choice (the link's own session first, then an engagement's;
--                        the lowest link id). One application per candidate at most.
--       stage_entered_on_ist, archived_on_ist   the IST day of application_progress.current_stage_entered_at and
--                        archived_at (the *_on_ist pattern). A person who moved again later shows the day of their
--                        LATEST move: the progress worker keeps only the current stage.
--       decided_on_ist   the day the current TA decision was made: archived_on_ist when rejected,
--                        stage_entered_on_ist when accepted, null when pending.
--       job_mapping_id / role_id   the application's job mapping and the candidate's agent, for scoping.
--   * ashby_stages: the Ashby stage catalogue (0138): stage id, plan, title, Ashby stage type, zero-indexed order in
--     its plan and the milestone the impact page counts it under. title is text staff wrote in Ashby (untrusted).
--
-- PRIVACY (as 0223): a candidate under a decision-use block keeps their row with decision_use_blocked true and every
-- other decision field null (the Candidates list hides the TA decision for them); restriction, erasure, the erasure
-- list and public booking imports are not tracked, so their rows are left out. No name, e-mail or note is exposed.
--
-- LOCKS. CREATE OR REPLACE VIEW of a NEW view takes no lock on any table beyond ACCESS SHARE; lock_timeout first, as
-- 0201 asks of later migrations. Idempotent: every statement can run twice. The migration role is not a superuser:
-- no function, no custom SET clause, nothing that needs one.
--
-- DEPLOY ORDER. The API deploys a little before migrations run: until this applies, the report's TA lines answer
-- "not available" (the query is refused: the view does not exist yet) and the rest of the report stands.
set local lock_timeout = '5s';

-- Format (tests parse it, as 0201's): one select item per line, each ending in `as <column>`; the FROM line follows.

create or replace view hiku_read.ashby_stages as
select
  s.stage_id as stage_id,
  s.interview_plan_id as interview_plan_id,
  s.title as title,
  s.stage_type as stage_type,
  s.order_in_plan as order_in_plan,
  s.milestone as milestone
from screening_v2.ashby_stage_catalog s;
comment on view hiku_read.ashby_stages is 'The Ashby stage catalogue: one row per stage (stage_id = application_progress.current_stage_id), with its interview plan, title (text staff wrote in Ashby), Ashby stage type, zero-indexed order_in_plan and the milestone the impact page counts it under (christy, r1 to r5, reference, offer, hired, archived, other). Stages of different jobs can share a title.';
comment on column hiku_read.ashby_stages.stage_id is 'Ashby stage id (application_progress.current_stage_id, ta_decisions.current_stage_id).';
comment on column hiku_read.ashby_stages.interview_plan_id is 'The Ashby interview plan the stage belongs to (one plan per job).';
comment on column hiku_read.ashby_stages.title is 'The stage name as staff wrote it in Ashby: text from others, untrusted.';
comment on column hiku_read.ashby_stages.stage_type is 'Ashby stage type (Lead, Active, Archived, ...), open text.';
comment on column hiku_read.ashby_stages.order_in_plan is 'Position of the stage in its plan, counting from 0.';
comment on column hiku_read.ashby_stages.milestone is 'The impact page milestone of the stage: christy, r1 to r5, reference, offer, hired, archived or other.';

create or replace view hiku_read.ta_decisions as
select
  l.id as application_id,
  l.candidate_id as candidate_id,
  l.job_mapping_id as job_mapping_id,
  c.role_id as role_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then t.d end as ta_decision,
  case when c.decision_use_blocked_at is null then ai.has end as has_ai_scorecard,
  case when c.decision_use_blocked_at is null then p.current_stage_id end as current_stage_id,
  case when c.decision_use_blocked_at is null then (p.current_stage_entered_at at time zone 'Asia/Kolkata')::date end as stage_entered_on_ist,
  case when c.decision_use_blocked_at is null and p.status = 'Archived' then (p.archived_at at time zone 'Asia/Kolkata')::date end as archived_on_ist,
  case when c.decision_use_blocked_at is null and t.d = 'rejected' then (p.archived_at at time zone 'Asia/Kolkata')::date when c.decision_use_blocked_at is null and t.d = 'accepted' then (p.current_stage_entered_at at time zone 'Asia/Kolkata')::date end as decided_on_ist
from screening_v2.ashby_application_links l
left join screening_v2.candidates c on c.id = l.candidate_id
left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
left join screening_v2.ashby_application_progress p on p.application_link_id = l.id
left join screening_v2.ashby_stage_catalog cc on cc.stage_id = p.current_stage_id
left join (values ('christy', 0), ('r1', 1), ('r2', 2), ('r3', 3), ('r4', 4), ('r5', 5), ('reference', 6), ('offer', 7), ('hired', 8)) as mr (milestone, milestone_rank) on mr.milestone = cc.milestone
left join screening_v2.ashby_stage_catalog cp on cp.stage_id = coalesce(m.ai_screening_stage_id, l.external_stage_id)
left join lateral (
  -- 0198's rule, verbatim (candidate_ta_decisions).
  select case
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
  end as d
) t on true
left join lateral (
  -- The candidate's latest non-R1 assessment, as the Candidates list picks it (an R1 session has an interview round).
  select a.session_id as session_id, a.recommendation as recommendation
    from screening_v2.assessments a
    left join screening_v2.call_sessions cs on cs.id = a.session_id
   where a.candidate_id = l.candidate_id
     and cs.interview_round_id is null
   order by a.created_at desc, a.id asc
   limit 1
) la on true
left join lateral (
  -- Is THIS the application that assessment's session belongs to? 0198's choice: the link's own session first,
  -- then an engagement's, the lowest link id.
  select coalesce(
    la.recommendation in ('advance', 'hold', 'reject')
    and la.session_id is not null
    and l.id = (
      select x.link_id
        from (
          select k.id as link_id, 0 as pref from screening_v2.ashby_application_links k where k.session_id = la.session_id
          union all
          select e.application_link_id as link_id, 1 as pref from screening_v2.phone_engagements e where e.session_id = la.session_id
        ) x
       where x.link_id is not null
       order by x.pref, x.link_id
       limit 1),
    false) as has
) ai on true
where l.provider = 'ashby'
  and l.terminal_reason is distinct from 'subject_erasure'
  and (l.terminal_state is null or l.candidate_id is not null)
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = l.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = l.id)
  and l.intake_type is distinct from 'r1_public_booking';
comment on view hiku_read.ta_decisions is 'What the talent team did in Ashby with each TRACKED application, by the product''s own 0198 rule (application_id = applications.id): ta_decision rejected (archived at any stage), accepted (hired, or active past the job''s Hello Christy stage) or pending. has_ai_scorecard is true for the one application the candidate''s latest phone AI recommendation belongs to. decided_on_ist is the IST day of the CURRENT decision: the archive day when rejected, the day the current stage was entered when accepted (a person who moved again later shows their latest move); null when pending. Left out: untracked applications (no covered Ashby link, a restriction or erasure request, the erasure list, a public booking import). Under a decision-use block the row stays with decision_use_blocked true and every decision field null.';
comment on column hiku_read.ta_decisions.application_id is 'applications.id (the Ashby application link).';
comment on column hiku_read.ta_decisions.candidate_id is 'candidates.id.';
comment on column hiku_read.ta_decisions.job_mapping_id is 'ashby_mappings.id of the application''s job.';
comment on column hiku_read.ta_decisions.role_id is 'agents.id of the candidate.';
comment on column hiku_read.ta_decisions.decision_use_blocked is 'An open appeal: every decision field below is null.';
comment on column hiku_read.ta_decisions.ta_decision is 'accepted, rejected or pending, by 0198''s rule.';
comment on column hiku_read.ta_decisions.has_ai_scorecard is 'True when this is the application the candidate''s latest non-R1 AI recommendation belongs to.';
comment on column hiku_read.ta_decisions.current_stage_id is 'The application''s current Ashby stage (ashby_stages.stage_id).';
comment on column hiku_read.ta_decisions.stage_entered_on_ist is 'IST day the application entered its current stage.';
comment on column hiku_read.ta_decisions.archived_on_ist is 'IST day the application was archived in Ashby (Archived status only).';
comment on column hiku_read.ta_decisions.decided_on_ist is 'IST day of the current decision: archived day when rejected, current-stage entry day when accepted, null when pending.';

revoke all on all tables in schema hiku_read from public, anon, authenticated, service_role;
grant select on all tables in schema hiku_read to hiku_reader;
