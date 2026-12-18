-- 0217_whatsapp_partner_facts.sql
--
-- WHATSAPP IN ASHBY (M050). partner_phone_facts (0213, its newest declaration) byte for byte plus
-- three hunks marked `-- ▼ 0217 whatsapp` / `-- ▲ 0217 whatsapp`: when the application has a
-- WhatsApp thread (0216) the facts gain one key, `whatsapp` = {lane, state, at, until,
-- needs_team}, read from stored rows only (screening_v2.whatsapp_phone_facts). Without a thread the
-- key is absent and the facts, and so the sha256 digest the sync compares, are exactly 0213's: no
-- Ashby row changes because this migration ran. The API (integrations/ashby-partner/store.ts)
-- accepts the 11th key, parsed closed, and view-phone.ts turns it into the WhatsApp rows of the
-- Ashby assessment ("Asked on WhatsApp", "Said yes on WhatsApp", ...).
--
-- No other function changes. Forward-only and re-runnable (create or replace). ROLLBACK: a forward
-- migration re-declaring the 0213 body (this body with its 0217 hunks stripped, pinned by
-- whatsapp-migration.test.ts); while no thread exists the two answer the same.

set local lock_timeout = '10s';

create or replace function screening_v2.partner_phone_facts(
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_map     screening_v2.ashby_job_mappings%rowtype;
  v_latest  screening_v2.phone_engagements%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_result  jsonb;
  v_cand    uuid;
  v_block   text;
  v_verdict text;
  v_call_at timestamptz;
  -- ▼ 0217 whatsapp declare
  v_out     jsonb;
  v_wa      jsonb;
  -- ▲ 0217 whatsapp declare
begin
  if p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return null;
  end if;
  select * into v_a from screening_v2.partner_assessments where id = p_assessment_id;
  if not found or v_a.product <> 'phone' then
    return null;
  end if;

  if v_a.application_link_id is not null then
    select * into v_link from screening_v2.ashby_application_links where id = v_a.application_link_id;
  end if;
  if v_link.id is null then
    select * into v_link from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;
  end if;
  v_cand := coalesce(v_link.candidate_id, v_a.candidate_id);

  if v_link.id is not null then
    select * into v_latest from screening_v2.phone_engagements e
     where e.application_link_id = v_link.id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_latest.id is not null then
      if (v_latest.state = 'cancelled' and v_latest.state_reason = 'candidate_not_interested')
         or (v_latest.cycle_number > 1 and v_latest.created_at <= v_a.created_at
             and (v_latest.terminal_at is null or v_latest.terminal_at > v_a.created_at))
         or exists (select 1 from screening_v2.assessments s
                     where v_latest.session_id is not null and s.session_id = v_latest.session_id) then
        v_eng := v_latest;
      else
        select e.* into v_eng from screening_v2.phone_engagements e
         where e.application_link_id = v_link.id
           and e.session_id is not null
           and exists (select 1 from screening_v2.assessments s where s.session_id = e.session_id)
         order by e.cycle_number desc, e.created_at desc, e.id desc
         limit 1;
        if v_eng.id is null then
          v_eng := v_latest;
        end if;
      end if;
    end if;
  end if;

  if v_eng.session_id is not null then
    select jsonb_build_object('assessment_id', s.id, 'recommendation', s.recommendation,
                              'overall_score', s.overall_score,
                              'thin', coalesce(s.evidence_grade = 'insufficient', false))
      into v_result
      from screening_v2.assessments s
     where s.session_id = v_eng.session_id
     order by s.created_at desc, s.id desc
     limit 1;
  end if;

  if v_link.id is not null and v_eng.terminal_at is null then
    select * into v_map from screening_v2.ashby_job_mappings where id = v_link.job_mapping_id;
    v_block := case
      when v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then 'link_closed'
      when v_link.routing_block is not null or screening_v2.phone_route_stage_conflict(v_link.id) then 'stage_conflict'
      when v_map.id is null or v_map.archived_at is not null or v_map.status <> 'enabled' then 'job_paused'
      when v_eng.state = 'pending_prereqs' and v_eng.state_reason = 'phone_invalid' then 'no_phone'
      when v_eng.state = 'pending_prereqs' and v_eng.state_reason = 'duplicate_application' then 'duplicate'
      when v_cand is not null and exists (
             select 1 from screening_v2.phone_suppressions ps
              where ps.candidate_id = v_cand
                 or ps.phone_sha256 = (select screening_v2.sha256_hex(c.phone_e164)
                                         from screening_v2.candidates c
                                        where c.id = v_cand and c.phone_e164 is not null)) then 'do_not_call'
    end;
    if v_block is null and v_eng.id is not null then
      v_verdict := screening_v2.phone_route_verdict(
        v_eng.id,
        case v_eng.state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled' else 'initial' end,
        p_now);
      if v_verdict in ('lane_off', 'lane_no_agent', 'lane_agent_type') then
        v_block := v_verdict;
      end if;
    end if;
    if v_eng.id is not null then
      select ap.starts_at into v_call_at from screening_v2.phone_appointments ap
       where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
       order by ap.starts_at, ap.id
       limit 1;
    end if;
  end if;

  -- ▼ 0217 whatsapp
  -- was: return jsonb_build_object(
  v_out := jsonb_build_object(
  -- ▲ 0217 whatsapp
    'linked', v_link.id is not null,
    'late', v_link.id is null and v_a.created_at < p_now - interval '30 minutes',
    'candidate_id', v_cand,
    'block', v_block,
    'engagement', case when v_eng.id is null then null else jsonb_build_object(
      'id', v_eng.id, 'cycle', v_eng.cycle_number, 'state', v_eng.state, 'reason', v_eng.state_reason) end,
    'calls_made', case when v_eng.id is null then 0 else screening_v2.phone_engagement_reached_dials(v_eng.id) end,
    'calls_max', screening_v2.phone_max_dials_per_cycle(),
    'call_at', v_call_at,
    'result', v_result,
    'decision_blocked', coalesce((select c.decision_use_blocked_at is not null
                                    from screening_v2.candidates c where c.id = v_cand), false)
                        or (v_cand is not null and exists (
                              select 1 from screening_v2.data_subject_requests d
                               where d.candidate_id = v_cand
                                 and d.request_type in ('correct', 'restrict', 'delete')
                                 and d.request_status in ('pending', 'in_progress', 'fulfilled'))));
  -- ▼ 0217 whatsapp
  -- WhatsApp (0216): what the WhatsApp side says for this application, stored codes only
  -- ({lane, state, at, until, needs_team}); the key is absent when there is no thread, so every
  -- application without one reads byte for byte as 0213.
  if v_link.id is not null then
    v_wa := screening_v2.whatsapp_phone_facts(v_link.id, v_eng.id);
  end if;
  return v_out || case when v_wa is null then '{}'::jsonb else jsonb_build_object('whatsapp', v_wa) end;
  -- ▲ 0217 whatsapp
end;
$$;

revoke all on function screening_v2.partner_phone_facts(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_phone_facts(uuid, timestamptz)
  to service_role;

comment on function screening_v2.partner_phone_facts(uuid, timestamptz) is
  'Ashby partner API, phone: what the phone lane is doing for one phone assessment (link, chosen '
  'cycle, block, dials, booked call, result, decision block). Read only. Ids, codes, numbers, '
  'booleans and instants only. 0217: plus the WhatsApp codes when the application has a thread.';

notify pgrst, 'reload schema';
