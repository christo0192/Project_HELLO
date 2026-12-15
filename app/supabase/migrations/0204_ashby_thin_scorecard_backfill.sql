-- 0204: the read-only list behind the thin-call scorecard backfill (request 2A).
--
-- WHY. Owner decision (2026-12-15, verbatim): "Write a scorecard for thin calls too, clearly marked as
-- thin ... also push the scorecard in ashby for the previously missed ones". The live path (API,
-- integrations/ashby/thin-scorecard.ts, ASHBY_THIN_SCORECARDS_ENABLED) writes every new thin call's
-- card. The thin calls that landed while the hold was in force never got one. This function LISTS
-- them; the admin route POST /api/integrations/ashby/mission-control/scorecards/thin-backfill then
-- enqueues each one through the SAME seam the live path uses (enqueueScorecardWrite), so a backfilled
-- card is built, marked and refused exactly as a live one. A scorecard marker is a TypeScript hash, so
-- SQL only lists; it writes nothing.
--
-- THE RULE. One row per Ashby application link whose NEWEST assessment (over the link's own session
-- and every phone engagement session on it, newest by created_at then id) is a thin call with a
-- verdict, and that has never had a card:
--   * the assessment: evidence_grade = 'insufficient' and recommendation advance, hold or reject (a
--     thin call with no verdict has no Overall value, so it never gets a card);
--   * the link: provider ashby, not terminal, not ended by an erasure, not on the erasure list
--     (ashby_erased_application_links), not a public booking import (intake r1_public_booking), and
--     NO scorecard_write operation in any state (an Ashby card cannot be retracted; one card per link);
--   * the candidate: decision use not blocked by an appeal (candidates.decision_use_blocked_at is
--     null), and no restriction or erasure request pending, in progress or fulfilled (0190's rule);
--   * the mapping: a screening mapping, not archived, on the verified Hello Christy form, enabled, or
--     also paused when p_include_paused is true (the owner asked for "the previously missed ones",
--     and 18 of them are on jobs whose mapping is paused today).
-- Each row also says, for the counts only: the mapping status, the verdict, whether the application
-- still sits in the job's AI screening stage (an open Hello Christy interval) and whether the call
-- answered none of its planned questions (a MEASURED 0; the owner chose to write those too).
--
-- ORDER. Deterministic: paused mappings first, then the oldest assessment first, then the link id. The
-- runbook's canary (`limit: 1`) therefore writes the hardest case first: an old application on a paused
-- job.
--
-- p_limit: rows returned, clamped to 0..1000 (null is 0). The route asks for one more row than it may
-- process (201 for 200), so "too many" is visible to it.
--
-- POSTURE. stable, security definer, search_path pinned; executable by service_role only (revoked from
-- PUBLIC, anon and authenticated: screening_v2 is the PostgREST schema, and the rows carry link and
-- session ids). Creates one function; no table, row, trigger or index is created or changed. It also
-- refreshes one column comment (assessments.evidence_grade: 0114's "never written to Ashby" stopped
-- being true with request 2A). A comment is catalogue metadata, not data; it takes a brief SHARE UPDATE
-- EXCLUSIVE lock on assessments, which ordinary reads and writes never wait on. Re-runnable. Rollback:
-- none needed; the function is unused without the route. Deploy: any time (no phone row or definition
-- changes).

create or replace function screening_v2.ashby_thin_scorecard_backfill_rows(
  p_include_paused boolean,
  p_limit integer
)
returns table (
  application_link_id uuid,
  session_id uuid,
  mapping_status text,
  recommendation text,
  in_ai_stage boolean,
  answered_none boolean
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with lk as (
    select l.id as link_id, l.session_id as link_session_id, m.status as m_status,
           m.ai_screening_stage_id as ai_stage_id
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
      join screening_v2.candidates c on c.id = l.candidate_id
     where l.provider = 'ashby'
       and l.terminal_state is null
       and l.terminal_reason is distinct from 'subject_erasure'
       and l.intake_type <> 'r1_public_booking'
       and m.mapping_kind = 'screening'
       and m.archived_at is null
       and m.feedback_form_id = '1c9a92c0-c18f-4bf1-898f-c29e71d7d303'
       and (m.status = 'enabled' or (coalesce(p_include_paused, false) and m.status = 'paused'))
       and c.decision_use_blocked_at is null
       and not exists (
         select 1 from screening_v2.ashby_operations o
          where o.application_link_id = l.id
            and o.operation_type = 'scorecard_write')
       and not exists (
         select 1 from screening_v2.ashby_erased_application_links e
          where e.application_link_id = l.id)
       and not exists (
         select 1 from screening_v2.data_subject_requests d
          where d.candidate_id = l.candidate_id
            and d.request_type in ('restrict', 'delete')
            and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  ),
  sess as (
    select lk.link_id, lk.link_session_id as s_id
      from lk
     where lk.link_session_id is not null
    union
    select lk.link_id, pe.session_id
      from lk
      join screening_v2.phone_engagements pe on pe.application_link_id = lk.link_id
     where pe.session_id is not null
  ),
  newest as (
    select distinct on (s.link_id)
           s.link_id, s.s_id, a.evidence_grade as grade, a.recommendation as verdict,
           a.evidence_answered as answered, a.created_at as scored_at
      from sess s
      join screening_v2.assessments a on a.session_id = s.s_id
     order by s.link_id, a.created_at desc, a.id desc
  )
  select n.link_id, n.s_id, lk.m_status, n.verdict,
         exists (
           select 1 from screening_v2.ashby_application_stage_intervals i
            where i.application_link_id = n.link_id
              and i.stage_id = lk.ai_stage_id
              and i.left_at is null
              and i.gone_at is null),
         coalesce(n.answered = 0, false)
    from newest n
    join lk on lk.link_id = n.link_id
   where n.grade = 'insufficient'
     and n.verdict in ('advance', 'hold', 'reject')
   order by (lk.m_status = 'paused') desc, n.scored_at asc, n.link_id asc
   limit least(greatest(coalesce(p_limit, 0), 0), 1000);
$$;

revoke all on function screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)
  to service_role;

comment on function screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer) is
  'Request 2A: read-only list of Ashby links whose newest assessment is a thin call (evidence '
  'insufficient) with a verdict and that never had a scorecard_write, for the admin thin-call '
  'backfill route. Excludes terminal, erased, public-booking, appeal-blocked and restricted links '
  'and archived, non-screening or unverified-form mappings; paused mappings only when asked. '
  'Paused first, then oldest first. Writes nothing. Service-role only.';

comment on column screening_v2.assessments.evidence_grade is
  '0114 (C3): INTERVIEW-coverage grade of this revision. `decision`: may '
  'drive the candidate status and reach Ashby. `insufficient` (a thin call): '
  'never auto-rejects or advances; since 0204 / request 2A its Ashby scorecard '
  'is written when it carries a verdict and ASHBY_THIN_SCORECARDS_ENABLED is '
  'on, its Summary opening with a "Thin call" line. NULL: not graded '
  '(browser / pre-0114) and read as `decision`. Graded by '
  'app/api/src/lib/scorecards/evidence.ts gradeEvidence.';
