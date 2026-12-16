-- 0206: the Calibration page's reads: our bot's verdict next to the TA's decision, with the TA's reasons.
--
-- WHAT. Four read-only functions over 0205's copies and the tables they join, service-role only:
--   calibration_base(owner, facts version)        the population, one row per candidate: the Candidates
--        list facts row (0188) with a recommendation and a TA decision (0198) of the facts version the API
--        expects, whose application (0198's candidate_ta_decisions of the latest session: every fence of
--        the list, the erasure list and public booking imports included) has a 0205 sync row (a Christy
--        scorecard reached Ashby). The agreement is computed, never stored:
--          pending     TA pending;
--          withdrawn   archived by the candidate (reason type RejectedByCandidate): never a TA reject;
--          borderline  bot Borderline (hold), TA accepted or rejected;
--          agree       bot Select (advance) and TA accepted, or bot Reject and TA rejected;
--          disagree    bot Select and TA rejected ("bot Select, TA Reject"), or bot Reject and TA accepted.
--   calibration_rows(...)       a page of the population with the filters (job, agreement, bot, TA), the
--        total, and per row: candidate name, job, bot, TA, agreement, archive reason (Ashby's catalogue
--        text), Ashby status, archive time, stage reached, furthest milestone, the count of TA cards with the
--        newest one's overall label, date and stage, the count of TA notes, the last TA activity, how the
--        link was last read. No TA free text in a list row.
--   calibration_facets(...)     counts by agreement x bot x TA under the job filter.
--   calibration_detail(link, owner, version)   one application: reasons, the stage path, every TA card
--        (form, stage at submission, author display name, date, overall, answers), our own bot cards as
--        metadata (date and kind), and the candidate's notes (TA and system; never the bot's), newest first.
--   calibration_candidate(candidate, owner, version)   the detail of the candidate's covered application(s).
--        Narrow (review S6): it reads only that candidate's facts row and session through
--        calibration_base_scoped / calibration_detail_scoped, never the whole population, so a staff
--        candidate-page visit costs one candidate, not the ~77 ms of a population read.
-- Every function also answers `stale_rows`: rows of the scope with a recommendation whose facts are of
-- another version (the API then answers calibration_source_unavailable instead of an outdated table).
-- The candidate read counts only that candidate's row.
--
-- SCOPE. p_owner_id null = every candidate (admin); else only that owner's candidates (an interviewer:
-- the candidate page's rule, lib/candidate-scope.ts). Our own bot cards (author_kind bot_*) and bot notes
-- are left out of every count and list here.
--
-- STAGE REACHED is read from the stage intervals (0138) directly: the latest interval that is not an
-- Archived stage; the furthest milestone r1..hired any interval reached. It does not depend on the
-- Business impact read model's switches.
--
-- ADDITIVE. Functions only, no table lock beyond the catalog. Needs 0205 (its tables are read here).
set local lock_timeout = '10s';

-- The population, or (p_candidate_id not null) one candidate's part of it: the candidate filter is
-- applied to the facts rows BEFORE the 0198 decision read, so a candidate read decides one session.
create or replace function screening_v2.calibration_base_scoped(p_owner_id uuid, p_facts_version integer, p_candidate_id uuid)
returns table (candidate_id uuid, link_id uuid, job_mapping_id uuid, owner_id uuid, bot text, ta text,
               agreement text, archive_reason_type text, archive_reason_text text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with f as (
    select x.candidate_id, x.latest_session_id, x.latest_recommendation, x.ta_decision,
           x.ashby_job_mapping_id, x.owner_id
      from screening_v2.candidate_list_facts x
     where x.latest_recommendation is not null
       and x.ta_decision is not null
       and x.latest_session_id is not null
       and x.facts_version = p_facts_version
       and (p_owner_id is null or x.owner_id = p_owner_id)
       and (p_candidate_id is null or x.candidate_id = p_candidate_id)),
  d as (
    select t.* from screening_v2.candidate_ta_decisions((select array_agg(f.latest_session_id) from f)) t)
  select f.candidate_id, d.application_link_id, coalesce(l.job_mapping_id, f.ashby_job_mapping_id), f.owner_id,
         f.latest_recommendation, f.ta_decision,
         case
           when f.ta_decision = 'pending' then 'pending'
           when f.ta_decision = 'rejected' and d.archive_reason_type = 'rejected_by_candidate' then 'withdrawn'
           when f.latest_recommendation = 'hold' then 'borderline'
           when (f.latest_recommendation = 'advance' and f.ta_decision = 'accepted')
             or (f.latest_recommendation = 'reject' and f.ta_decision = 'rejected') then 'agree'
           else 'disagree'
         end,
         d.archive_reason_type, d.archive_reason_text
    from f
    join d on d.session_id = f.latest_session_id
    join screening_v2.ashby_application_links l on l.id = d.application_link_id
    join screening_v2.ashby_ta_feedback_sync s on s.application_link_id = d.application_link_id
$$;
revoke all on function screening_v2.calibration_base_scoped(uuid, integer, uuid) from public, anon, authenticated;
grant execute on function screening_v2.calibration_base_scoped(uuid, integer, uuid) to service_role;

create or replace function screening_v2.calibration_base(p_owner_id uuid, p_facts_version integer)
returns table (candidate_id uuid, link_id uuid, job_mapping_id uuid, owner_id uuid, bot text, ta text,
               agreement text, archive_reason_type text, archive_reason_text text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select * from screening_v2.calibration_base_scoped(p_owner_id, p_facts_version, null)
$$;
revoke all on function screening_v2.calibration_base(uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.calibration_base(uuid, integer) to service_role;
comment on function screening_v2.calibration_base(uuid, integer) is
  '0206: the Calibration population: list facts rows (of the given version, in the owner''s scope) with '
  'a recommendation and a TA decision whose application has a 0205 sync row, with the computed agreement '
  '(agree | disagree | borderline | withdrawn | pending). Reads only. Service-role only.';

-- Rows of the scope with a recommendation whose facts are of another version.
create or replace function screening_v2.calibration_stale_rows(p_owner_id uuid, p_facts_version integer)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select count(*)::integer
    from screening_v2.candidate_list_facts x
   where x.latest_recommendation is not null
     and x.facts_version <> p_facts_version
     and (p_owner_id is null or x.owner_id = p_owner_id)
$$;
revoke all on function screening_v2.calibration_stale_rows(uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.calibration_stale_rows(uuid, integer) to service_role;

-- The stage reached by one link: the latest interval that is not an Archived stage (else the current
-- stage when it is not one), and the furthest milestone r1..hired any interval reached.
create or replace function screening_v2.calibration_stage_reached(p_link_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with mrank (milestone, milestone_rank) as (
    values ('r1', 1), ('r2', 2), ('r3', 3), ('r4', 4), ('r5', 5), ('reference', 6), ('offer', 7), ('hired', 8)),
  iv as (
    select i.stage_id, i.entered_at, i.left_at, coalesce(c.title, i.stage_title_seen) as title,
           c.milestone, c.stage_type
      from screening_v2.ashby_application_stage_intervals i
      left join screening_v2.ashby_stage_catalog c on c.stage_id = i.stage_id
     where i.application_link_id = p_link_id and i.gone_at is null),
  reached as (
    select iv.title, iv.milestone, iv.entered_at, 0 as pref
      from iv
     where coalesce(iv.stage_type, '') <> 'Archived' and iv.milestone is distinct from 'archived'
     order by iv.entered_at desc nulls last, iv.stage_id
     limit 1),
  cur as (
    select c.title, c.milestone, p.current_stage_entered_at as entered_at, 1 as pref
      from screening_v2.ashby_application_progress p
      join screening_v2.ashby_stage_catalog c on c.stage_id = p.current_stage_id
     where p.application_link_id = p_link_id
       and coalesce(c.stage_type, '') <> 'Archived' and c.milestone is distinct from 'archived')
  select jsonb_build_object(
    'stage', (select jsonb_build_object('title', x.title, 'milestone', x.milestone, 'entered_at', x.entered_at)
                from (select * from reached union all select * from cur) x order by x.pref limit 1),
    'furthest_milestone', (select iv.milestone from iv join mrank m on m.milestone = iv.milestone
                            order by m.milestone_rank desc limit 1))
$$;
revoke all on function screening_v2.calibration_stage_reached(uuid) from public, anon, authenticated;
grant execute on function screening_v2.calibration_stage_reached(uuid) to service_role;

create or replace function screening_v2.calibration_rows(
  p_owner_id       uuid,
  p_facts_version  integer,
  p_job_mapping_id uuid,
  p_agreement      text,
  p_bot            text[],
  p_ta             text[],
  p_limit          integer,
  p_offset         integer
)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with b as (
    select x.*
      from screening_v2.calibration_base(p_owner_id, p_facts_version) x
     where (p_job_mapping_id is null or x.job_mapping_id = p_job_mapping_id)
       and (p_agreement is null or x.agreement = p_agreement)
       and (coalesce(cardinality(p_bot), 0) = 0 or x.bot = any (p_bot))
       and (coalesce(cardinality(p_ta), 0) = 0 or x.ta = any (p_ta))),
  e as (
    select b.*, c.name as candidate_name, coalesce(nullif(btrim(m.label), ''), r.title) as job_name,
           p.status as ashby_status, p.archived_at, s.last_read_at, s.feedback_complete, s.notes_complete,
           s.check_error_code, fb.cards, fb.newest_at, fb.newest_label, fb.newest_submitted, nt.notes, nt.newest_note_at,
           greatest(p.archived_at, fb.newest_at, nt.newest_note_at) as activity
      from b
      join screening_v2.candidates c on c.id = b.candidate_id
      join screening_v2.ashby_application_links l on l.id = b.link_id
      left join screening_v2.ashby_job_mappings m on m.id = b.job_mapping_id
      left join screening_v2.roles r on r.id = m.role_id
      left join screening_v2.ashby_application_progress p on p.application_link_id = b.link_id
      left join screening_v2.ashby_ta_feedback_sync s on s.application_link_id = b.link_id
      left join lateral (
        select count(*)::integer as cards, max(f.submitted_at) as newest_at,
               (array_agg(f.overall_label order by f.submitted_at desc nulls last, f.id))[1] as newest_label,
               (array_agg(f.submitted_at order by f.submitted_at desc nulls last, f.id))[1] as newest_submitted
          from screening_v2.ashby_ta_feedback f
         where f.application_link_id = b.link_id and f.author_kind = 'ta' and f.gone_at is null) fb on true
      left join lateral (
        select count(*)::integer as notes, max(n.noted_at) as newest_note_at
          from screening_v2.ashby_ta_notes n
         where n.candidate_id = b.candidate_id and n.external_candidate_id = l.external_candidate_id
           and n.author_kind = 'ta' and n.gone_at is null) nt on true),
  pg as (
    select e.* from e
     order by e.activity desc nulls last, e.candidate_id
     limit least(greatest(coalesce(p_limit, 50), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0))
  select jsonb_build_object(
    'total', (select count(*) from e),
    'stale_rows', screening_v2.calibration_stale_rows(p_owner_id, p_facts_version),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
        'candidate_id', pg.candidate_id,
        'link_id', pg.link_id,
        'candidate_name', pg.candidate_name,
        'job_mapping_id', pg.job_mapping_id,
        'job_name', pg.job_name,
        'bot', pg.bot,
        'ta', pg.ta,
        'agreement', pg.agreement,
        'archive_reason_type', pg.archive_reason_type,
        'archive_reason_text', pg.archive_reason_text,
        'ashby_status', pg.ashby_status,
        'archived_at', pg.archived_at,
        'stage_reached', screening_v2.calibration_stage_reached(pg.link_id),
        'ta_cards', pg.cards,
        'newest_card', case when pg.cards > 0 then jsonb_build_object(
            'overall_label', pg.newest_label,
            'submitted_at', pg.newest_submitted,
            'stage_title', (select coalesce(c.title, i.stage_title_seen)
                              from screening_v2.ashby_application_stage_intervals i
                              left join screening_v2.ashby_stage_catalog c on c.stage_id = i.stage_id
                             where i.application_link_id = pg.link_id and i.gone_at is null
                               and pg.newest_submitted is not null
                               and i.entered_at <= pg.newest_submitted
                               and (i.left_at is null or i.left_at > pg.newest_submitted)
                             order by i.entered_at desc limit 1)) end,
        'ta_notes', pg.notes,
        'last_ta_activity', pg.activity,
        'read', jsonb_build_object('last_read_at', pg.last_read_at, 'feedback_complete', pg.feedback_complete,
                                   'notes_complete', pg.notes_complete, 'error_code', pg.check_error_code))
      order by pg.activity desc nulls last, pg.candidate_id) from pg), '[]'::jsonb))
$$;
revoke all on function screening_v2.calibration_rows(uuid, integer, uuid, text, text[], text[], integer, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.calibration_rows(uuid, integer, uuid, text, text[], text[], integer, integer)
  to service_role;
comment on function screening_v2.calibration_rows(uuid, integer, uuid, text, text[], text[], integer, integer) is
  '0206: a page of the Calibration population (bot verdict vs TA decision) with its filters and total; '
  'counts and catalogue text only, no TA free text. Reads only. Service-role only.';

create or replace function screening_v2.calibration_facets(p_owner_id uuid, p_facts_version integer, p_job_mapping_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with b as (
    select x.agreement, x.bot, x.ta
      from screening_v2.calibration_base(p_owner_id, p_facts_version) x
     where p_job_mapping_id is null or x.job_mapping_id = p_job_mapping_id)
  select jsonb_build_object(
    'total', (select count(*) from b),
    'stale_rows', screening_v2.calibration_stale_rows(p_owner_id, p_facts_version),
    'by', coalesce((select jsonb_agg(jsonb_build_object('agreement', g.agreement, 'bot', g.bot, 'ta', g.ta, 'count', g.n)
                                     order by g.agreement, g.bot, g.ta)
                      from (select b.agreement, b.bot, b.ta, count(*) as n from b group by b.agreement, b.bot, b.ta) g),
                   '[]'::jsonb))
$$;
revoke all on function screening_v2.calibration_facets(uuid, integer, uuid) from public, anon, authenticated;
grant execute on function screening_v2.calibration_facets(uuid, integer, uuid) to service_role;

-- One application of the population (null when it is not in it: another owner's, fenced, no sync row),
-- looked up in the whole scope (p_candidate_id null) or in one candidate's part of it.
create or replace function screening_v2.calibration_detail_scoped(p_link_id uuid, p_owner_id uuid, p_facts_version integer,
                                                                  p_candidate_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'candidate_id', b.candidate_id,
    'link_id', b.link_id,
    'candidate_name', c.name,
    'job_mapping_id', b.job_mapping_id,
    'job_name', coalesce(nullif(btrim(m.label), ''), r.title),
    'bot', b.bot,
    'ta', b.ta,
    'agreement', b.agreement,
    'archive_reason_type', b.archive_reason_type,
    'archive_reason_text', b.archive_reason_text,
    'ashby_status', p.status,
    'archived_at', p.archived_at,
    'stage_reached', screening_v2.calibration_stage_reached(b.link_id),
    'stages', coalesce((select jsonb_agg(jsonb_build_object('title', coalesce(sc.title, i.stage_title_seen),
                                                             'milestone', sc.milestone, 'entered_at', i.entered_at,
                                                             'left_at', i.left_at)
                                         order by i.entered_at nulls last, i.history_id)
                          from screening_v2.ashby_application_stage_intervals i
                          left join screening_v2.ashby_stage_catalog sc on sc.stage_id = i.stage_id
                         where i.application_link_id = b.link_id and i.gone_at is null), '[]'::jsonb),
    'cards', coalesce((select jsonb_agg(jsonb_build_object(
                          'form_title', f.form_title,
                          'author_name', f.author_name,
                          'submitted_at', f.submitted_at,
                          'overall_label', f.overall_label,
                          'stage_title', (select coalesce(sc.title, i.stage_title_seen)
                                            from screening_v2.ashby_application_stage_intervals i
                                            left join screening_v2.ashby_stage_catalog sc on sc.stage_id = i.stage_id
                                           where i.application_link_id = b.link_id and i.gone_at is null
                                             and f.submitted_at is not null and i.entered_at <= f.submitted_at
                                             and (i.left_at is null or i.left_at > f.submitted_at)
                                           order by i.entered_at desc limit 1),
                          'answers', f.answers,
                          'truncated', f.truncated)
                        order by f.submitted_at desc nulls last, f.id)
                         from screening_v2.ashby_ta_feedback f
                        where f.application_link_id = b.link_id and f.author_kind = 'ta' and f.gone_at is null), '[]'::jsonb),
    'bot_cards', coalesce((select jsonb_agg(jsonb_build_object('kind', f.author_kind, 'submitted_at', f.submitted_at)
                                            order by f.submitted_at desc nulls last, f.id)
                             from screening_v2.ashby_ta_feedback f
                            where f.application_link_id = b.link_id and f.author_kind <> 'ta' and f.gone_at is null), '[]'::jsonb),
    'notes', coalesce((select jsonb_agg(jsonb_build_object(
                          'noted_at', n.noted_at,
                          'author_kind', n.author_kind,
                          'author_name', n.author_name,
                          'is_private', n.is_private,
                          'text', n.content_text,
                          'truncated', n.truncated)
                        order by n.noted_at desc nulls last, n.id)
                         from screening_v2.ashby_ta_notes n
                        where n.candidate_id = b.candidate_id and n.external_candidate_id = l.external_candidate_id
                          and n.author_kind <> 'bot' and n.gone_at is null), '[]'::jsonb),
    'read', jsonb_build_object('last_read_at', s.last_read_at, 'feedback_complete', s.feedback_complete,
                               'notes_complete', s.notes_complete, 'error_code', s.check_error_code))
    from screening_v2.calibration_base_scoped(p_owner_id, p_facts_version, p_candidate_id) b
    join screening_v2.candidates c on c.id = b.candidate_id
    join screening_v2.ashby_application_links l on l.id = b.link_id
    left join screening_v2.ashby_job_mappings m on m.id = b.job_mapping_id
    left join screening_v2.roles r on r.id = m.role_id
    left join screening_v2.ashby_application_progress p on p.application_link_id = b.link_id
    left join screening_v2.ashby_ta_feedback_sync s on s.application_link_id = b.link_id
   where b.link_id = p_link_id
   limit 1
$$;
revoke all on function screening_v2.calibration_detail_scoped(uuid, uuid, integer, uuid) from public, anon, authenticated;
grant execute on function screening_v2.calibration_detail_scoped(uuid, uuid, integer, uuid) to service_role;

create or replace function screening_v2.calibration_detail(p_link_id uuid, p_owner_id uuid, p_facts_version integer)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.calibration_detail_scoped(p_link_id, p_owner_id, p_facts_version, null)
$$;
revoke all on function screening_v2.calibration_detail(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.calibration_detail(uuid, uuid, integer) to service_role;
comment on function screening_v2.calibration_detail(uuid, uuid, integer) is
  '0206: one application of the Calibration population: reasons, stage path, TA cards with answers, our '
  'bot cards as dates only, and the candidate''s TA and system notes; null outside the owner''s scope or '
  'the population. Staff free text: the API never logs it. Reads only. Service-role only.';

create or replace function screening_v2.calibration_candidate(p_candidate_id uuid, p_owner_id uuid, p_facts_version integer)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- One candidate only (review S6): its facts row, its session, its links; never the population.
  select jsonb_build_object(
    'stale_rows', (select count(*)::integer
                     from screening_v2.candidate_list_facts x
                    where x.candidate_id = p_candidate_id
                      and x.latest_recommendation is not null
                      and x.facts_version <> p_facts_version
                      and (p_owner_id is null or x.owner_id = p_owner_id)),
    'items', coalesce((select jsonb_agg(screening_v2.calibration_detail_scoped(b.link_id, p_owner_id, p_facts_version, p_candidate_id)
                                        order by b.link_id)
                         from screening_v2.calibration_base_scoped(p_owner_id, p_facts_version, p_candidate_id) b
                        where b.candidate_id = p_candidate_id), '[]'::jsonb))
$$;
revoke all on function screening_v2.calibration_candidate(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.calibration_candidate(uuid, uuid, integer) to service_role;

notify pgrst, 'reload schema';
