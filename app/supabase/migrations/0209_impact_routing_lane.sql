-- 0209_impact_routing_lane.sql
--
-- BUSINESS IMPACT LEAVES NEW LEAD LEADS OUT (cold / warm routing, 0208). A New Lead lead (an
-- application link with call_lane = 'cold') never applied to the Christy stage: counted, it would
-- join the "came in" cohort of its job with its New Lead stage read as the Christy stage. One
-- marked hunk (`-- ▼ 0209 routing ...`) in the lk CTE of BOTH copies of the read model:
--   §1 v_ashby_application_impact, its newest declaration (0144 §5) byte for byte plus the hunk,
--      with the 0144 grants and the 0144 comment plus one sentence;
--   §2 impact_application_compute, its newest declaration (0190) byte for byte plus the same hunk,
--      so the compute stays the view plus its own three 0190 hunks (impact-facts-migration.test.ts);
--   §3 impact_facts_sources (0190) byte for byte with call_lane added to the links' watched columns
--      (one `-- was:` line), so every column the view reads stays watched.
-- Stripping the 0209 hunks gives each body back exactly (phone-routing-migration.test.ts).
--
-- WHAT DOES NOT CHANGE. Every other row, column and type: no cold link exists until cold calling is
-- turned on, so every view row and every stored fact is the same as before this migration. The
-- columns are unchanged, so `create or replace view` keeps every dependent function valid. Nothing
-- is written. Merge before cold calling is turned on.
--
-- ROLLBACK: re-issue the 0144 view and the 0190 compute (they would then count cold leads again).

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. v_ashby_application_impact
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace view screening_v2.v_ashby_application_impact
  with (security_invoker = true) as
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
     -- ▼ 0209 routing a New Lead (cold) lead is not an application Christy screens
     and l.call_lane is distinct from 'cold'
     -- ▲ 0209 routing a New Lead (cold) lead is not an application Christy screens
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
   group by e.application_link_id
),
pcons as (
  select e.application_link_id, min(pl.created_at) as consent_at
    from screening_v2.phone_engagements e
    join screening_v2.phone_session_plans pl on pl.engagement_id = e.id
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
from facts f;

comment on view screening_v2.v_ashby_application_impact is
  'One row per imported Ashby application on a mapping (M031), erased or '
  'restricted subjects left out (the erasure list, a link an erasure '
  'terminated, a restriction or erasure request): when it came in (first Christy-stage entry '
  'in Ashby history, else the import time; cohort = IST date), Christy''s '
  'called/answered/connected on THIS application (phone engagements, or the '
  'browser session and its consent for a browser_primary mapping), the '
  'verdict of the newest non-R1 assessment on its own sessions, and, once '
  'the progress worker has read it, its Ashby status, stage, milestones '
  'reached (Archived/Lead types never count) and where it left. Raw facts; '
  'impact_application_rows nests them. Ids, codes, flags, times and stage '
  'titles only. Service-role only.'
  ' 0144 (M035 S12): r1_public_booking links (on-the-spot imports by the public R1 booking page) are left out.'
  ' 0209: New Lead (cold lane) leads are left out: they never applied to the Christy stage.';

revoke all on screening_v2.v_ashby_application_impact from anon, authenticated, public;
grant select on screening_v2.v_ashby_application_impact to service_role;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. impact_application_compute (the facts refresh copy of the view)
-- ═════════════════════════════════════════════════════════════════════════════════════════════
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
     -- ▼ 0209 routing a New Lead (cold) lead is not an application Christy screens
     and l.call_lane is distinct from 'cold'
     -- ▲ 0209 routing a New Lead (cold) lead is not an application Christy screens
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

revoke all on function screening_v2.impact_application_compute(uuid[]) from public, anon, authenticated, service_role;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. impact_facts_sources: the view now reads ashby_application_links.call_lane, so it joins the
-- links' watched columns (one `was:` hunk). The links trigger is row-level: its function does not
-- depend on the list, only the WHEN that a later impact_facts_arm() builds from it. call_lane never
-- changes after insert, so a trigger armed before this migration (without it) misses nothing.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.impact_facts_sources()
returns table (ord integer, table_name text, kind text, key_column text, watched text[], row_level boolean)
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  values
    (1, 'ashby_stage_catalog', 'stage', 'stage_id',
       array['stage_id', 'interview_plan_id', 'title', 'stage_type', 'order_in_plan', 'milestone'], false),
    (2, 'ashby_archive_reasons', 'reason', 'reason_id',
       array['reason_id', 'reason_type', 'text'], false),
    (3, 'ashby_job_mappings', 'mapping', 'id',
       array['id', 'ai_screening_stage_id', 'screening_mode', 'archived_at'], false),
    (4, 'ashby_impact_exclusions', 'mapping', 'job_mapping_id',
       array['job_mapping_id', 'excluded'], false),
    (5, 'ashby_application_links', 'link', 'id',
       array['id', 'provider', 'job_mapping_id', 'candidate_id', 'session_id', 'external_job_id', 'created_at',
    -- ▼ 0209 routing watched
-- was:              'external_stage_id', 'terminal_reason', 'intake_type'], true),
             'external_stage_id', 'terminal_reason', 'intake_type', 'call_lane'], true),
    -- ▲ 0209 routing watched
    (6, 'ashby_erased_application_links', 'link', 'application_link_id',
       array['application_link_id'], false),
    (7, 'ashby_application_stage_intervals', 'link', 'application_link_id',
       array['id', 'application_link_id', 'stage_id', 'stage_title_seen', 'entered_at', 'left_at', 'gone_at'], true),
    (8, 'ashby_application_progress', 'link', 'application_link_id',
       array['id', 'application_link_id', 'last_checked_at', 'next_check_at', 'check_error_code', 'status',
             'current_job_id', 'archive_reason_id', 'archive_reason_type', 'archived_at', 'current_stage_id'], true),
    (9, 'phone_engagements', 'link', 'application_link_id',
       array['id', 'application_link_id', 'session_id'], true),
    (10, 'phone_call_attempts', 'engagement', 'engagement_id',
       array['id', 'engagement_id', 'admitted_at', 'answered_at'], true),
    (11, 'phone_session_plans', 'engagement', 'engagement_id',
       array['session_id', 'engagement_id', 'created_at'], true),
    (12, 'call_sessions', 'session', 'id',
       array['id', 'status', 'waiting_at', 'started_at', 'interview_round_id'], true),
    (13, 'assessments', 'session', 'session_id',
       array['id', 'session_id', 'recommendation', 'scoring_status', 'evidence_grade', 'overall_score', 'created_at'], true),
    (14, 'consent_records', 'candidate', 'candidate_id',
       array['id', 'candidate_id', 'proof', 'status', 'consents', 'created_at'], true),
    (15, 'data_subject_requests', 'candidate', 'candidate_id',
       array['id', 'candidate_id', 'request_type', 'request_status'], false),
    (16, 'candidates', 'candidate', 'id',
       array['id', 'decision_use_blocked_at'], true)
$$;

revoke all on function screening_v2.impact_facts_sources() from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';
