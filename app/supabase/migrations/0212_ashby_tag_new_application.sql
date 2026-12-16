-- 0212: the Christy tag and the duplicate hold when one person applies to a NEW job.
--
-- WHY. Owner (2026-12-16, verbatim): "Keep tags and clear the old one. When a person enters Hello
-- Christy on a new job, HIKU removes the old Christy tag. TA keeps today's tag filter. The catch is
-- that her old result disappears from the tag view while she waits, though the old scorecard stays.
-- yes please make this changes and backfill it up for the exiting candidates as well as make it
-- live going forward". Then, on the people held as duplicates (verbatim): "Clear tag and call them:
-- The old tag comes off and Christy calls them for the new job, with the usual limit of 3 calls.
-- Their new result becomes the tag. The 2 archived people are not called. In future, the same
-- person on a different job is no longer treated as a duplicate."
--
-- A. THE DUPLICATE HOLD (`ensure_ashby_phone_engagement`, the 0208 body plus two marked hunks): a
-- first-cycle application is held as `duplicate_application` only when the person's other
-- application (the one with a live or completed screen) is on the SAME Ashby job
-- (`ashby_links_same_job`: the same external_job_id, so an archived and re-added mapping of one job
-- is still that job, or the same mapping). A different job is never a duplicate, whatever agent the
-- jobs share. Everything else in the hold (role / role family, identity match, the lock, release
-- rows) is unchanged; admit's line guards (one call in flight, one cold dial per line per IST day),
-- suppression and the three dials per cycle are untouched, so two jobs of one person never ring at
-- once.
--
-- B. THE TAG RULE (`ashby_candidate_tag_verdict`, 0168 plus three marked hunks). The person's
-- newest result (an assessment, a thin call included, or a clear "not interested") is
-- SUPERSEDED (new status `superseded_by_new_application`: the tag lane takes every Christy tag off)
-- by an application of the person that was imported AFTER that result and has no result of its
-- own, and that is either
--   * on an Ashby job that none of the person's other applications is on (so not the result's job):
--     at once, whatever its call state (held, waiting, no valid number, dialled, blocked by routing,
--     later archived); or
--   * on a job the person already applied to (the result's, or another): only once it was admitted
--     to calling (an engagement past pending_prereqs; a cancelled one only when dialled). A
--     re-application held as a same-job duplicate, or blocked by routing, is never called, so it
--     never counts there.
-- Screening mappings only (not AI Interview, not a public booking import); erased links never
-- count. When that application gets a result it is the newest and the usual rule applies. The
-- answer keeps every field of today's answer plus `superseded_status`, so the API switch
-- ASHBY_TAG_CLEAR_ON_NEW_APPLICATION, off, reads exactly today's answer from it.
--
-- C. TRIGGERS AND BACKFILL. The API enqueues one `recommendation_tag` operation per application
-- (key `ashby:recommendation_tag:<link>:new_application`) through
-- `enqueue_ashby_new_application_tag` at import and after a routing block (the new-job case) and at
-- admission (the same-job case); the RPC enqueues only when the verdict is superseded. The admin
-- route POST /api/integrations/ashby/mission-control/tags/new-application-backfill reads
-- `ashby_new_application_tag_backfill_rows` (tags to clear) and `ashby_cross_job_hold_release_rows`
-- (holds that the new rule no longer imposes, active in Hello Christy on a live job) and releases
-- each through 0114's `release_phone_identity_hold` (its release row and audit; it re-runs ensure on
-- the same engagement: no second cycle, every consent and number check still applies). A same-job
-- hold is never released.
--
-- POSTURE. Every function is security definer with search_path pinned, revoked from PUBLIC, anon and
-- authenticated and executable by service_role only. No table, column, row, trigger or index is
-- created or changed; scorecards are never touched. Re-runnable. Rollback: the API switch for the
-- tag; the hold rule needs a forward migration that re-declares ensure from 0208.

set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- 1. ashby_links_same_job: are two applications on the same Ashby job?
-- ═══════════════════════════════════════════════════════════════════════
--
-- The same external_job_id (an archived and re-added mapping of one job is still that job), or the
-- same mapping. Null-safe: an unknown job or mapping never matches by itself.

create or replace function screening_v2.ashby_links_same_job(
  p_a uuid,
  p_b uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select (a.external_job_id is not null and a.external_job_id = b.external_job_id)
        or (a.job_mapping_id is not null and a.job_mapping_id = b.job_mapping_id)
      from screening_v2.ashby_application_links a, screening_v2.ashby_application_links b
     where a.id = p_a and b.id = p_b), false)
$$;

revoke all on function screening_v2.ashby_links_same_job(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_links_same_job(uuid, uuid)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. ashby_link_awaits_result / ashby_link_admitted_to_calling: the two
--    halves of "a newer application" for the tag
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.ashby_link_awaits_result(
  p_application_link_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
     where l.id = p_application_link_id
       and l.provider = 'ashby'
       -- A screening application: not an AI Interview mapping, not a public booking import.
       and m.mapping_kind = 'screening'
       and l.intake_type <> 'r1_public_booking'
       -- Erasure keeps today's behaviour.
       and l.terminal_reason is distinct from 'subject_erasure'
       and not exists (
         select 1 from screening_v2.ashby_erased_application_links x
          where x.application_link_id = l.id)
       -- No result of its own: no clear "not interested" ...
       and screening_v2.ashby_links_not_interested_at(array[l.id]) is null
       -- ... and no assessment on its own session or any of its engagements' sessions.
       and not exists (
         select 1 from screening_v2.assessments a
          where a.session_id in (
            select l.session_id
            union
            select e.session_id from screening_v2.phone_engagements e
             where e.application_link_id = l.id and e.session_id is not null)))
$$;

revoke all on function screening_v2.ashby_link_awaits_result(uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_link_awaits_result(uuid)
  to service_role;

-- Admitted to calling: past pending_prereqs, which a duplicate-held application never is; a cancelled
-- engagement only when it was dialled. One-way, so the answer never flips back. A link blocked by
-- routing (0208 stage_conflict) is never called, so it does not count here.
create or replace function screening_v2.ashby_link_admitted_to_calling(
  p_application_link_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.ashby_application_links l
     where l.id = p_application_link_id
       and exists (
         select 1 from screening_v2.phone_engagements e
          where e.application_link_id = l.id
            and e.state <> 'pending_prereqs'
            and (e.state <> 'cancelled' or e.last_attempt_at is not null)))
$$;

revoke all on function screening_v2.ashby_link_admitted_to_calling(uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_link_admitted_to_calling(uuid)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. ashby_result_link: which of the person's applications holds the result
-- ═══════════════════════════════════════════════════════════════════════
--
-- With an assessment id: the link among p_links whose own session, or one of whose engagements'
-- sessions, carries it. Without one (the result is a clear "not interested"): the link of the newest
-- engagement on p_links, the engagement ashby_links_not_interested_at reads. Null when not found.

create or replace function screening_v2.ashby_result_link(
  p_links         uuid[],
  p_assessment_id uuid
)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when p_assessment_id is not null then (
      select l.id
        from screening_v2.assessments a
        join screening_v2.ashby_application_links l on l.id = any(coalesce(p_links, '{}'::uuid[]))
       where a.id = p_assessment_id
         and (l.session_id = a.session_id
              or exists (select 1 from screening_v2.phone_engagements e
                          where e.application_link_id = l.id and e.session_id = a.session_id))
       order by l.created_at desc, l.id desc
       limit 1)
    else (
      select e.application_link_id
        from screening_v2.phone_engagements e
       where e.application_link_id = any(coalesce(p_links, '{}'::uuid[]))
       order by e.created_at desc, e.id desc
       limit 1)
  end
$$;

revoke all on function screening_v2.ashby_result_link(uuid[], uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_result_link(uuid[], uuid)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. ashby_has_newer_application: does a newer application supersede the
--    person's newest result?
-- ═══════════════════════════════════════════════════════════════════════
--
-- The person's links are matched as the verdict matches them (the link itself, the same Ashby
-- candidate id, the same internal candidate), but terminal links are NOT left out: a newer
-- application that was archived keeps the old tag off. "At once" needs the waiting application to be
-- on a job that NONE of the person's other applications is on (not the result's, not any other): a
-- re-application to a job the person already applied to is a same-job duplicate (held, never called)
-- even when the newest result is on a third job, so it waits for admission like any same-job
-- application. A result whose application cannot be found is treated as the same job (admission
-- required), the conservative side.

create or replace function screening_v2.ashby_has_newer_application(
  p_links                 uuid[],
  p_application_link_id   uuid,
  p_candidate_id          uuid,
  p_external_candidate_id text,
  p_result_at             timestamptz,
  p_assessment_id         uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_result_link uuid;
begin
  if p_result_at is null then return false; end if;
  v_result_link := screening_v2.ashby_result_link(p_links, p_assessment_id);
  return exists (
    select 1
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       and (l.id = p_application_link_id
            or (p_external_candidate_id is not null
                and l.external_candidate_id = p_external_candidate_id)
            or (p_candidate_id is not null
                and l.candidate_id = p_candidate_id))
       and l.created_at > p_result_at
       and screening_v2.ashby_link_awaits_result(l.id)
       and (
         -- A job none of the person's other applications is on: at once, whatever its call state
         -- (held under the old rule, waiting, no valid number, dialled, blocked by routing, archived).
         (v_result_link is not null
          and not screening_v2.ashby_links_same_job(l.id, v_result_link)
          and not exists (
            select 1
              from screening_v2.ashby_application_links o
             where o.provider = 'ashby'
               and o.id <> l.id
               and (o.id = p_application_link_id
                    or (p_external_candidate_id is not null
                        and o.external_candidate_id = p_external_candidate_id)
                    or (p_candidate_id is not null
                        and o.candidate_id = p_candidate_id))
               and screening_v2.ashby_links_same_job(l.id, o.id)))
         -- A job the person already applied to (or an unknown result application): once admitted to
         -- calling.
         or screening_v2.ashby_link_admitted_to_calling(l.id)));
end;
$$;

revoke all on function screening_v2.ashby_has_newer_application(uuid[], uuid, uuid, text, timestamptz, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_has_newer_application(uuid[], uuid, uuid, text, timestamptz, uuid)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. phone_hold_same_job_blocker: would the 0212 duplicate hold still hold
--    this engagement? (the backfill's guard; never true across jobs)
-- ═══════════════════════════════════════════════════════════════════════
--
-- The hold's own test (ensure, both branches) widened to the job's whole role family plus the
-- candidate's role, so it errs on the side of "still a duplicate": a same-job hold is never
-- released by the backfill. Another candidate row of those roles matching on the phone line, the
-- normalised email or (Ashby candidate id, job mapping), with an engagement live past prerequisites
-- or completed, on the SAME Ashby job.

create or replace function screening_v2.phone_hold_same_job_blocker(
  p_engagement_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select exists (
      select 1
        from screening_v2.candidates c
        join screening_v2.phone_engagements o on o.candidate_id = c.id
       where c.id <> v.id
         and c.role_id = any (array[m.role_id, m.cold_role_id, m.warm_role_id, v.role_id])
         and ((o.terminal_at is null and o.state <> 'pending_prereqs')
              or o.state = 'completed')
         and (c.phone_e164 = v.phone_e164
              or (nullif(btrim(v.email), '') is not null
                  and c.email is not null
                  and lower(btrim(c.email)) = lower(btrim(v.email)))
              or (l.external_candidate_id is not null
                  and exists (
                    select 1 from screening_v2.ashby_application_links l2
                     where l2.candidate_id = c.id
                       and l2.external_candidate_id = l.external_candidate_id
                       and l2.job_mapping_id = l.job_mapping_id)))
         and screening_v2.ashby_links_same_job(o.application_link_id, l.id))
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.candidates v on v.id = l.candidate_id
      left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
     where e.id = p_engagement_id), true)
$$;

revoke all on function screening_v2.phone_hold_same_job_blocker(uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_hold_same_job_blocker(uuid)
  to service_role;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- 6. ensure_ashby_phone_engagement: 0208 §9, its newest declaration, byte for byte, plus two hunks
-- marked `0212 same job`, one in each branch of the duplicate hold (the 0114 text and the 0208 role
-- family): the blocking engagement must belong to an application on the SAME Ashby job
-- (ashby_links_same_job). Stripping them restores the 0208 body exactly (pinned by
-- app/api/src/__tests__/ashby-tag-new-application-migration.test.ts). Nothing else changes: the
-- identity match, the role / role-family test, the lock order, release rows, the consent and number
-- checks, and admit's line guards.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.ensure_ashby_phone_engagement(
  p_application_link_id uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link screening_v2.ashby_application_links%rowtype;
  v_map screening_v2.ashby_job_mappings%rowtype;
  v_candidate screening_v2.candidates%rowtype;
  v_ing_state text;
  v_eng screening_v2.phone_engagements%rowtype;
  v_template screening_v2.consent_templates%rowtype;
  v_consent screening_v2.consent_records%rowtype;
  v_next timestamptz;
  -- ▼ 0208 routing declare
  v_lane_role uuid;
  -- ▲ 0208 routing declare
begin
  perform pg_advisory_xact_lock(
    hashtext('ashby_phone_engagement'),
    hashtext(coalesce(p_application_link_id::text, ''))
  );

  select * into v_link
    from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby'
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  if v_link.candidate_id is null then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  select * into v_candidate
    from screening_v2.candidates
   where id = v_link.candidate_id;
  if not found then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  -- Automatic Ashby materialization is allowed to create only the first
  -- cycle. A terminal cycle is history, not an invitation to create an
  -- implicit re-screen; explicit re-screen intent owns every later cycle.
  if not exists (
    select 1 from screening_v2.phone_engagements
     where application_link_id = v_link.id
  ) then
    insert into screening_v2.phone_engagements (
      application_link_id, candidate_id, role_id, cycle_number,
      state, state_reason
    ) values (
      v_link.id, v_candidate.id, v_candidate.role_id, 1,
      'pending_prereqs', 'evaluating'
    );
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc
   limit 1
   for update;

  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('pending_prereqs', 'eligible') then
    return jsonb_build_object('status', 'engagement_active', 'state', v_eng.state,
                              'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing hand-over
  -- A cold or governed Hello Christy cycle whose conversation has not begun is handed to its
  -- lane's agent first (engagement, candidate, never-started sessions), so the identity and
  -- role checks below see the agent that will call. A legacy link is never touched.
  if screening_v2.phone_route_sync_agent(v_link.id, v_eng.id, p_now) then
    select * into v_candidate from screening_v2.candidates where id = v_link.candidate_id;
    select * into v_eng from screening_v2.phone_engagements where id = v_eng.id;
  end if;
  -- ▲ 0208 routing hand-over

  if v_eng.candidate_id <> v_candidate.id
     or v_eng.role_id is distinct from v_candidate.role_id then
    update screening_v2.phone_engagements
       set state_reason = 'identity_mismatch', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'identity_mismatch', 'engagement_id', v_eng.id);
  end if;

  if v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
    update screening_v2.phone_engagements
       set state = 'cancelled', state_reason = 'application_terminal',
           terminal_at = p_now, updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'application_terminal', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing block
  -- Moved between New Lead and Hello Christy (blocked at import or re-import, or seen in the
  -- stage history after routing went live): this cycle is closed as cancelled / stage_conflict,
  -- no consent is minted, and the person reads "Not called", on a paused job too (checked
  -- before the mapping and role checks). Before go-live a link that is not blocked never enters
  -- here (the history check is off until then).
  if v_link.routing_block is not null
     or screening_v2.phone_route_stage_conflict(v_link.id) then
    perform screening_v2.phone_route_block_link(v_link.id, p_now);
    perform screening_v2.phone_route_close(v_eng.id, array['pending_prereqs', 'eligible'],
                                           'ensure', p_now);
    return jsonb_build_object('status', 'engagement_terminal', 'state', 'cancelled',
                              'reason', 'stage_conflict', 'engagement_id', v_eng.id);
  end if;
  -- ▲ 0208 routing block

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  -- ▼ 0208 role check
  -- was: if not found or v_map.status <> 'enabled' or v_map.role_id is distinct from v_candidate.role_id then
  -- A legacy link: exactly the 0130 test. A cold or governed link: the candidate's role must be
  -- one of the job's agents (role_id, cold_role_id, warm_role_id); which one may dial is decided
  -- at admission (the verdict and the hand-over).
  if not found or v_map.status <> 'enabled'
     or (case when screening_v2.phone_route_link_lane(v_link.id, p_now) = 'legacy'
              then v_map.role_id is distinct from v_candidate.role_id
              else not coalesce(v_candidate.role_id = any (array_remove(
                     array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id], null)), false)
         end) then
  -- ▲ 0208 role check
    update screening_v2.phone_engagements
       set state_reason = 'mapping_not_enabled', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'mapping_not_enabled', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0130 M017-b intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-b intake gate open
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link.id;
  if v_ing_state is distinct from 'ready' then
    update screening_v2.phone_engagements
       set state_reason = 'ingestion_not_ready', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'ingestion_not_ready', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0130 M017-b intake gate close
  end if;
  -- ▲ 0130 M017-b intake gate close

  if not coalesce(v_candidate.phone_valid, false)
     or v_candidate.phone_e164 is null
     or v_candidate.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    update screening_v2.phone_engagements
       set state_reason = 'phone_invalid', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'phone_invalid', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0114 C8-b duplicate hold
  -- Same-role duplicate application (C8). ONLY a first-cycle engagement still
  -- in `pending_prereqs` that is not an HR rescreen child and was not
  -- released by an operator can be held: 0042 lets pending_prereqs reach
  -- only eligible|cancelled, an eligible row is never relabelled, and an HR
  -- rescreen cycle is never held. Placed after the phone_invalid return and
  -- BEFORE the consent checks, so no consent record is minted for a held row.
  --
  -- Lock order: the link and the engagement (locked above), THEN the
  -- `ashby_person_identity` advisory lock. It is keyed by ROLE: a hold needs
  -- the same role, so every row that could match this one serialises on the
  -- same key, and the second of two racing rows always sees the first one's
  -- committed promotion.
  --
  -- Another row blocks this one only when it is a DIFFERENT candidate row of
  -- the SAME role that matches on the phone line, the normalised email, or
  -- (external_candidate_id, job mapping) AND holds an engagement that is live
  -- past prerequisites (eligible, scheduled, dialing, in_call, reconnecting,
  -- awaiting_retry) or `completed`. A pending_prereqs row (held or not)
  -- promised no call and never blocks, so two stuck rows cannot hold each
  -- other; a withdrawn, failed, unreached or cancelled screen never blocks,
  -- so a re-application after it is screened.
  --
  -- The row stays pending_prereqs with state_reason duplicate_application.
  -- The result names only THIS engagement, never the other row; no number,
  -- email or external id is returned, logged or audited.
  if v_eng.state = 'pending_prereqs'
     and v_eng.cycle_number = 1
     and not exists (select 1 from screening_v2.phone_rescreen_requests r
                      where r.new_engagement_id = v_eng.id)
     and not exists (select 1 from screening_v2.phone_identity_hold_releases h
                      where h.engagement_id = v_eng.id) then
    -- ▼ 0208 role family open
    -- Once routing is live (or for a cold link), one person's cold and warm applications carry
    -- different roles, so the hold compares the job's whole role family (the else branch
    -- below). With no lane column set, or routing never live and a Hello Christy link (both
    -- switches off, agents merely attached), this is the 0114 text, unchanged.
    if (v_map.cold_role_id is null and v_map.warm_role_id is null)
       or (v_link.call_lane is distinct from 'cold' and screening_v2.phone_routing_go_live() is null) then
    -- ▲ 0208 role family open
    perform pg_advisory_xact_lock(
      hashtext('ashby_person_identity'),
      hashtext(coalesce(v_candidate.role_id::text, ''))
    );
    if exists (
      select 1
        from screening_v2.candidates c
        join screening_v2.phone_engagements o on o.candidate_id = c.id
       where c.id <> v_candidate.id
         and c.role_id = v_candidate.role_id
         and ((o.terminal_at is null and o.state <> 'pending_prereqs')
              or o.state = 'completed')
         and (c.phone_e164 = v_candidate.phone_e164
              or (nullif(btrim(v_candidate.email), '') is not null
                  and c.email is not null
                  and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
              or (v_link.external_candidate_id is not null
                  and exists (
                    select 1 from screening_v2.ashby_application_links l2
                     where l2.candidate_id = c.id
                       and l2.external_candidate_id = v_link.external_candidate_id
                       and l2.job_mapping_id = v_link.job_mapping_id)))
         -- ▼ 0212 same job
         -- Owner decision 2026-12-16: only the person's application on the SAME Ashby job holds
         -- this one; a different job is never a duplicate, whatever agent the jobs share.
         and screening_v2.ashby_links_same_job(o.application_link_id, v_link.id)
         -- ▲ 0212 same job
    ) then
      update screening_v2.phone_engagements
         set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
    end if;
    -- ▼ 0208 role family else
    else
      -- Every family role's identity lock, in one order, so two holds never deadlock and every
      -- row that could match this one serialises on a shared key.
      for v_lane_role in
        select distinct x from unnest(array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id]) x
         where x is not null order by x
      loop
        perform pg_advisory_xact_lock(hashtext('ashby_person_identity'), hashtext(v_lane_role::text));
      end loop;
      if exists (
        select 1
          from screening_v2.candidates c
          join screening_v2.phone_engagements o on o.candidate_id = c.id
         where c.id <> v_candidate.id
           and c.role_id = any (array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id])
           and ((o.terminal_at is null and o.state <> 'pending_prereqs')
                or o.state = 'completed')
           and (c.phone_e164 = v_candidate.phone_e164
                or (nullif(btrim(v_candidate.email), '') is not null
                    and c.email is not null
                    and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
                or (v_link.external_candidate_id is not null
                    and exists (
                      select 1 from screening_v2.ashby_application_links l2
                       where l2.candidate_id = c.id
                         and l2.external_candidate_id = v_link.external_candidate_id
                         and l2.job_mapping_id = v_link.job_mapping_id)))
           -- ▼ 0212 same job
           and screening_v2.ashby_links_same_job(o.application_link_id, v_link.id)
           -- ▲ 0212 same job
      ) then
        update screening_v2.phone_engagements
           set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
         where id = v_eng.id;
        return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
      end if;
    end if;
    -- ▲ 0208 role family else
  end if;
  -- ▲ 0114 C8-b duplicate hold
  if v_link.submitted_at is null or v_link.submitted_at > p_now + interval '5 minutes' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_evidence_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_evidence_missing', 'engagement_id', v_eng.id);
  end if;

  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_candidate.id
   order by created_at desc, id desc
   limit 1;

  if found and v_consent.status <> 'granted' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_not_granted', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_not_granted', 'engagement_id', v_eng.id);
  end if;

  if not found then
    select * into v_template
      from screening_v2.consent_templates
     where is_active
     order by updated_at desc, id desc
     limit 1;
    if not found or v_template.required_consents is null then
      update screening_v2.phone_engagements
         set state_reason = 'consent_template_inactive', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'consent_template_inactive', 'engagement_id', v_eng.id);
    end if;

    insert into screening_v2.consent_records (
      candidate_id, source, proof, created_at, updated_at, version, consents,
      status, classification_level
    ) values (
      v_candidate.id,
      'job_application',
      jsonb_build_object('basis', 'ashby_application_submission', 'application_link_id', v_link.id),
      v_link.submitted_at,
      p_now,
      v_template.version,
      v_template.required_consents,
      'granted',
      3
    ) returning * into v_consent;
    -- ▼ 0130 M017-c consent basis
    if v_link.intake_type = 'phone_parsing' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis','ashby_ai_stage_application','intake_type','phone_parsing')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0130 M017-c consent basis
    -- ▼ 0208 cold consent basis
    -- A New Lead lead did not apply to this screening: its minted record says so (basis
    -- ashby_new_lead, lane cold). Source stays job_application.
    if v_link.call_lane = 'cold' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis', 'ashby_new_lead', 'lane', 'cold')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0208 cold consent basis

    update screening_v2.candidates
       set consent_source = 'job_application', consent_at = v_link.submitted_at,
           updated_at = p_now
     where id = v_candidate.id;
  end if;

  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    update screening_v2.phone_engagements
       set state_reason = 'consent_expired', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_expired', 'engagement_id', v_eng.id);
  end if;

  select * into v_template
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if not found or not (v_template.required_consents <@ v_consent.consents) then
    update screening_v2.phone_engagements
       set state_reason = 'consent_subset_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_subset_missing', 'engagement_id', v_eng.id);
  end if;

  v_next := case
    when screening_v2.phone_ist_window_open(p_now) then p_now
    else screening_v2.phone_next_window_open(p_now)
  end;

  update screening_v2.phone_engagements
     set state = 'eligible', state_reason = null, consent_record_id = v_consent.id,
         next_eligible_at = v_next, updated_at = p_now, version = version + 1
   where id = v_eng.id;

  return jsonb_build_object(
    'status', case when v_next <= p_now then 'eligible' else 'scheduled_next_window' end,
    'engagement_id', v_eng.id,
    'next_eligible_at', v_next
  );
end;
$$;

revoke all on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)
  to service_role;

comment on function screening_v2.ensure_ashby_phone_engagement is
  'Ashby prerequisite evaluator: materialises cycle 1 and promotes '
  'pending_prereqs -> eligible when every prerequisite holds. POLICY (0114, '
  'C8; 0212): a first-cycle pending_prereqs engagement is HELD (state_reason '
  'duplicate_application, status duplicate_application) when a different '
  'candidate row of the SAME role (0208: the job''s role family once routing is '
  'live) matches it on phone line, normalised email or (external_candidate_id, '
  'job mapping) and holds an engagement past prerequisites or completed ON THE '
  'SAME ASHBY JOB (0212, owner decision 2026-12-16: a different job is never a '
  'duplicate). HR rescreen cycles, eligible rows, other roles and released '
  'engagements are never held; a withdrawn, failed, unreached or cancelled '
  'screen never blocks a re-application. The hold mints no consent, names only '
  'this engagement, and is lifted by release_phone_identity_hold. Never creates '
  'an attempt or a queue job. 0130 (M017, ADR-0018): a phone_parsing link skips '
  'only the ingestion gate, and the consent record it mints carries the proof '
  'basis ashby_ai_stage_application. 0208: a cold or governed Hello Christy cycle '
  'is handed to its lane''s agent, accepts any role of the job''s family, and a '
  'blocked or conflicting link closes its waiting cycle as cancelled / '
  'stage_conflict; a legacy link is unchanged. Service-role-only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 7. ashby_candidate_tag_verdict: 0168's body BYTE FOR BYTE plus exactly the
--    three blocks marked `0212 new application` (pinned by
--    app/api/src/__tests__/ashby-tag-new-application-migration.test.ts).
--    Signature and grants unchanged.
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.ashby_candidate_tag_verdict(
  p_application_link_id   uuid,
  p_external_candidate_id text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link       screening_v2.ashby_application_links%rowtype;
  v_links      uuid[];
  v_sessions   uuid[];
  v_assessment record;
  -- ▼ 0168 not interested tag
  v_declined   timestamptz;
  -- ▲ 0168 not interested tag
begin
  if p_application_link_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_link from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby';
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  select coalesce(array_agg(l.id), '{}'::uuid[]) into v_links
    from screening_v2.ashby_application_links l
   where l.id = v_link.id
      or (l.provider = 'ashby'
          and l.terminal_state is null
          and ((p_external_candidate_id is not null
                and l.external_candidate_id = p_external_candidate_id)
               or (v_link.candidate_id is not null
                   and l.candidate_id = v_link.candidate_id)));

  select coalesce(array_agg(s.session_id), '{}'::uuid[]) into v_sessions
    from (
      select l.session_id
        from screening_v2.ashby_application_links l
       where l.id = any(v_links) and l.session_id is not null
      union
      select e.session_id
        from screening_v2.phone_engagements e
       where e.application_link_id = any(v_links) and e.session_id is not null
    ) s;

  select a.id, a.recommendation, a.evidence_grade, a.created_at
    into v_assessment
    from screening_v2.assessments a
   where a.session_id = any(v_sessions)
   order by a.created_at desc, a.id desc
   limit 1;
  if not found then
    -- ▼ 0168 not interested tag
    -- No result, but the newest phone engagement on these links ended with a
    -- clear no to the opening interest question: the candidate's tag is
    -- `Christy: Not interested`.
    v_declined := screening_v2.ashby_links_not_interested_at(v_links);
    if v_declined is not null then
      -- ▼ 0212 new application
      -- The no is older than an application still waiting on its own result: no tag.
      if screening_v2.ashby_has_newer_application(
           v_links, v_link.id, v_link.candidate_id, p_external_candidate_id, v_declined, null) then
        return jsonb_build_object(
          'status', 'superseded_by_new_application',
          'superseded_status', 'not_interested',
          'link_count', cardinality(v_links),
          'session_count', cardinality(v_sessions));
      end if;
      -- ▲ 0212 new application
      return jsonb_build_object(
        'status', 'not_interested',
        'link_count', cardinality(v_links),
        'session_count', cardinality(v_sessions));
    end if;
    -- ▲ 0168 not interested tag
    return jsonb_build_object(
      'status', 'no_assessment',
      'link_count', cardinality(v_links),
      'session_count', cardinality(v_sessions));
  end if;

  -- ▼ 0168 not interested tag
  -- A clear no newer than the newest result wins (newest wins, one tag).
  v_declined := screening_v2.ashby_links_not_interested_at(v_links);
  if v_declined is not null and v_declined > v_assessment.created_at then
    -- ▼ 0212 new application
    if screening_v2.ashby_has_newer_application(
         v_links, v_link.id, v_link.candidate_id, p_external_candidate_id, v_declined, null) then
      return jsonb_build_object(
        'status', 'superseded_by_new_application',
        'superseded_status', 'not_interested',
        'link_count', cardinality(v_links),
        'session_count', cardinality(v_sessions));
    end if;
    -- ▲ 0212 new application
    return jsonb_build_object(
      'status', 'not_interested',
      'link_count', cardinality(v_links),
      'session_count', cardinality(v_sessions));
  end if;
  -- ▲ 0168 not interested tag

  -- ▼ 0212 new application
  -- The newest result is older than an application still waiting on its own result: no tag.
  -- Today's answer rides along (`superseded_status` ok), for the API's switch off.
  if screening_v2.ashby_has_newer_application(
       v_links, v_link.id, v_link.candidate_id, p_external_candidate_id, v_assessment.created_at,
       v_assessment.id) then
    return jsonb_build_object(
      'status', 'superseded_by_new_application',
      'superseded_status', 'ok',
      'assessment_id', v_assessment.id,
      'recommendation', v_assessment.recommendation,
      'evidence_grade', v_assessment.evidence_grade,
      'assessment_created_at', v_assessment.created_at,
      'link_count', cardinality(v_links),
      'session_count', cardinality(v_sessions));
  end if;
  -- ▲ 0212 new application

  return jsonb_build_object(
    'status', 'ok',
    'assessment_id', v_assessment.id,
    'recommendation', v_assessment.recommendation,
    'evidence_grade', v_assessment.evidence_grade,
    'assessment_created_at', v_assessment.created_at,
    'link_count', cardinality(v_links),
    'session_count', cardinality(v_sessions));
end;
$$;

revoke all on function screening_v2.ashby_candidate_tag_verdict(uuid, text)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_candidate_tag_verdict(uuid, text)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 8. enqueue_ashby_new_application_tag: one recommendation_tag operation for
--    an application that now supersedes the person's old result
-- ═══════════════════════════════════════════════════════════════════════
--
-- Refuses as every tag enqueue does: a terminal link, a mapping that is not enabled (paused or
-- drift: no outbound operation). The one exception is the admin backfill's `p_include_paused`, which
-- also admits a PAUSED, unarchived screening mapping, as the thin-call backfill does (0204). Refuses
-- an AI Interview mapping or a public booking import (`not_screening`) and a link with no Ashby
-- candidate id (`person_unknown`: the person's other applications cannot be found). Enqueues only
-- when the person's verdict is `superseded_by_new_application` now (else `not_superseded`): a person
-- with one application, or whose newest application already has a result, gets nothing. The key is
-- `ashby:recommendation_tag:<link>:new_application`, one per link, so the live trigger and the
-- backfill converge on one operation. The operation is a trigger: the worker reads the verdict again
-- when it runs. `p_dry_run` makes every check, writes nothing and answers `would_enqueue` (or
-- `duplicate` when the key exists).

create or replace function screening_v2.enqueue_ashby_new_application_tag(
  p_application_link_id uuid,
  p_actor_id            uuid,
  p_include_paused      boolean     default false,
  p_dry_run             boolean     default false,
  p_now                 timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link    screening_v2.ashby_application_links%rowtype;
  v_mapping screening_v2.ashby_job_mappings%rowtype;
  v_verdict jsonb;
  v_key     text;
  v_result  jsonb;
begin
  if p_application_link_id is null or p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  if coalesce(p_dry_run, false) then
    select * into v_link from screening_v2.ashby_application_links
     where id = p_application_link_id and provider = 'ashby';
  else
    select * into v_link from screening_v2.ashby_application_links
     where id = p_application_link_id and provider = 'ashby' for update;
  end if;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'blocked_terminal');
  end if;
  if v_link.intake_type = 'r1_public_booking' then
    return jsonb_build_object('status', 'not_screening');
  end if;

  select * into v_mapping from screening_v2.ashby_job_mappings m
   where m.id = v_link.job_mapping_id;
  if not found or v_mapping.mapping_kind is distinct from 'screening' then
    return jsonb_build_object('status', 'not_screening');
  end if;
  -- A paused or drifted mapping creates no outbound operation, except a paused, unarchived one
  -- when the admin backfill asks for it.
  if not (v_mapping.status = 'enabled'
          or (coalesce(p_include_paused, false)
              and v_mapping.status = 'paused'
              and v_mapping.archived_at is null)) then
    return jsonb_build_object('status', 'mapping_inactive');
  end if;
  if v_link.external_candidate_id is null then
    return jsonb_build_object('status', 'person_unknown');
  end if;

  v_verdict := screening_v2.ashby_candidate_tag_verdict(v_link.id, v_link.external_candidate_id);
  if v_verdict->>'status' is distinct from 'superseded_by_new_application' then
    return jsonb_build_object('status', 'not_superseded');
  end if;

  v_key := 'ashby:recommendation_tag:' || v_link.id::text || ':new_application';
  if coalesce(p_dry_run, false) then
    return jsonb_build_object('status',
      case when exists (
             select 1 from screening_v2.ashby_operations o
              where o.provider = 'ashby' and o.operation_key = v_key)
           then 'duplicate' else 'would_enqueue' end);
  end if;

  v_result := screening_v2.enqueue_ashby_operation(
    v_link.id, 'recommendation_tag', v_key, null, null, p_actor_id);
  return v_result;
end;
$$;

revoke all on function screening_v2.enqueue_ashby_new_application_tag(uuid, uuid, boolean, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.enqueue_ashby_new_application_tag(uuid, uuid, boolean, boolean, timestamptz)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 9. ashby_new_application_tag_backfill_rows: the read-only list behind the
--    admin backfill (one row per person, ids and codes only)
-- ═══════════════════════════════════════════════════════════════════════
--
-- One row per affected person: their newest open application waiting on its own result
-- (`ashby_link_awaits_result`) on a screening mapping that is enabled, or also paused and unarchived when
-- p_include_paused is true, whose verdict is `superseded_by_new_application` now. A person whose only
-- waiting application is terminal, or on a drift or archived mapping, is not listed (an operation
-- there could not run). Each row also says, for the counts only: the mapping status, the old result's
-- status (`ok` or `not_interested`) and raw verdict, and whether this link's operation key already
-- exists (a repeat run enqueues nothing new for it). Order: paused first, then the oldest application,
-- then the link id, so the runbook's canary (`limit: 1`) is the hardest case. p_limit is clamped to
-- 0..1000 (null is 0). Writes nothing.

create or replace function screening_v2.ashby_new_application_tag_backfill_rows(
  p_include_paused boolean,
  p_limit          integer
)
returns table (
  application_link_id uuid,
  mapping_status      text,
  superseded_status   text,
  recommendation      text,
  already_enqueued    boolean
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with cand as (
    select l.id as link_id, l.external_candidate_id as person, l.created_at as imported_at,
           m.status as m_status
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
     where l.provider = 'ashby'
       and l.terminal_state is null
       and l.external_candidate_id is not null
       and m.mapping_kind = 'screening'
       and m.archived_at is null
       and (m.status = 'enabled' or (coalesce(p_include_paused, false) and m.status = 'paused'))
       -- The person has another application.
       and exists (
         select 1 from screening_v2.ashby_application_links o
          where o.provider = 'ashby'
            and o.external_candidate_id = l.external_candidate_id
            and o.id <> l.id)
       and screening_v2.ashby_link_awaits_result(l.id)
  ),
  judged as (
    select c.*, screening_v2.ashby_candidate_tag_verdict(c.link_id, c.person) as v
      from cand c
  ),
  per_person as (
    select distinct on (j.person) j.*
      from judged j
     where j.v->>'status' = 'superseded_by_new_application'
     order by j.person, j.imported_at desc, j.link_id desc
  )
  select p.link_id, p.m_status, p.v->>'superseded_status', p.v->>'recommendation',
         exists (
           select 1 from screening_v2.ashby_operations o
            where o.provider = 'ashby'
              and o.operation_key = 'ashby:recommendation_tag:' || p.link_id::text || ':new_application')
    from per_person p
   order by (p.m_status = 'paused') desc, p.imported_at asc, p.link_id asc
   limit least(greatest(coalesce(p_limit, 0), 0), 1000);
$$;

revoke all on function screening_v2.ashby_new_application_tag_backfill_rows(boolean, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_new_application_tag_backfill_rows(boolean, integer)
  to service_role;

comment on function screening_v2.ashby_new_application_tag_backfill_rows(boolean, integer) is
  '0212: read-only list, one row per person, of the newest open application waiting on its own '
  'result whose Christy verdict is superseded_by_new_application, for the admin backfill route. '
  'Screening mappings only, enabled (paused unarchived too when asked). Paused first, then oldest '
  'first. Ids and codes only. Writes nothing. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 10. ashby_cross_job_hold_release_rows: the read-only list of duplicate
--     holds for the admin backfill (ids and codes only)
-- ═══════════════════════════════════════════════════════════════════════
--
-- Every current duplicate hold (a first-cycle engagement still pending_prereqs with state_reason
-- duplicate_application, not terminal, never released), each with the reason it must NOT be released,
-- or null when it may be:
--   same_job_duplicate       the other application is on the same Ashby job (the 0212 rule still
--                            holds it; never touched);
--   application_closed       the link is terminal, or its lifecycle completed or cancelled;
--   job_not_live             the mapping is not an enabled, unarchived screening mapping;
--   not_active_in_hello_christy  the application is not Active in the job's AI screening stage by
--                            the progress worker's last read (an archived application, one moved on,
--                            or one never read), so it is not called.
-- Releasable rows first, then the oldest hold, then the engagement id. p_limit is clamped to 0..1000
-- (null is 0). Writes nothing.

create or replace function screening_v2.ashby_cross_job_hold_release_rows(
  p_limit integer
)
returns table (
  engagement_id       uuid,
  application_link_id uuid,
  skip_reason         text
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with held as (
    select e.id as eng_id, e.created_at as held_since, l.id as link_id,
           case
             when screening_v2.phone_hold_same_job_blocker(e.id) then 'same_job_duplicate'
             when l.terminal_state is not null or l.lifecycle in ('completed', 'cancelled')
               then 'application_closed'
             when m.id is null or m.status <> 'enabled' or m.archived_at is not null
                  or m.mapping_kind <> 'screening'
               then 'job_not_live'
             when p.status is distinct from 'Active'
                  or p.current_stage_id is distinct from m.ai_screening_stage_id
               then 'not_active_in_hello_christy'
           end as reason
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
      left join screening_v2.ashby_application_progress p on p.application_link_id = l.id
     where e.state = 'pending_prereqs'
       and e.state_reason = 'duplicate_application'
       and e.terminal_at is null
       and l.provider = 'ashby'
       and not exists (
         select 1 from screening_v2.phone_identity_hold_releases h
          where h.engagement_id = e.id)
  )
  select h.eng_id, h.link_id, h.reason
    from held h
   order by (h.reason is null) desc, h.held_since asc, h.eng_id asc
   limit least(greatest(coalesce(p_limit, 0), 0), 1000);
$$;

revoke all on function screening_v2.ashby_cross_job_hold_release_rows(integer)
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_cross_job_hold_release_rows(integer)
  to service_role;

comment on function screening_v2.ashby_cross_job_hold_release_rows(integer) is
  '0212: read-only list of the current duplicate holds, each with the reason it must not be '
  'released (same_job_duplicate, application_closed, job_not_live, not_active_in_hello_christy) or '
  'null when the 0212 rule no longer holds it and it is Active in Hello Christy on a live job. '
  'The admin backfill releases the null ones through release_phone_identity_hold. Ids and codes '
  'only. Writes nothing. Service-role only.';

notify pgrst, 'reload schema';
