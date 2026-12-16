-- =====================================================================
-- 0215 assertions: Christy's job description cut is PHONE_JD_MAX_CHARS = 1500.
-- By execution, against the real get_phone_assessment_state, in one
-- transaction that is rolled back.
--   * a 2,000-character JD comes back as exactly its first 1,500 characters
--     (multi-byte characters count as one, as left() counts them);
--   * a 556-character JD (today's phone agents) comes back unchanged;
--   * no JD still reads as null.
-- =====================================================================
\set ON_ERROR_STOP on

begin;

do $$
declare
  v_owner uuid := md5('jd1500:owner')::uuid;
  v_role  uuid := md5('jd1500:role')::uuid;
  v_cand  uuid := md5('jd1500:cand')::uuid;
  v_sess  uuid := md5('jd1500:sess')::uuid;
  v_map   uuid := md5('jd1500:map')::uuid;
  v_link  uuid := md5('jd1500:link')::uuid;
  v_eng   uuid := md5('jd1500:eng')::uuid;
  v_long  text;
  v_short text;
  v_state jsonb;
begin
  -- 1,399 characters, a fact starting at character 1,400, then filler past 2,000. The
  -- multi-byte rupee sign sits inside the kept part, so a byte count would differ.
  v_long := repeat('a', 1390) || '₹ 9 lakh.' || 'FACT1400' || repeat('z', 600);
  v_short := repeat('s', 556);
  if char_length(v_long) <= 2000 then
    raise exception 'jd1500: fixture JD is only % characters', char_length(v_long);
  end if;

  insert into auth.users (id, email) values (v_owner, 'jd1500-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id)
  values (v_role, 'JD 1500 fixture', v_long, v_owner);
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, v_role, 'JD fixture', v_owner, 'screened');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (v_map, 'jd1500-job', v_role, v_owner, 'jd1500-stage-christy', 'jd1500-stage-ta', 'paused', 'manual',
          'phone_primary');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id)
  values (v_link, 'jd1500-app', 'jd1500-job', 'jd1500-stage-christy', v_map, v_cand);
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (v_sess, v_cand, v_role, 'live', 'livekit', 'phone-jd1500-' || v_sess::text, 'created');
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, session_id)
  values (v_eng, v_link, v_cand, v_role, 'in_call', v_sess);
  insert into screening_v2.phone_session_plans (session_id, engagement_id, role_id, source, questions, question_count)
  select v_sess, v_eng, v_role, 'default', q, jsonb_array_length(q)
    from (select screening_v2.phone_default_question_plan() as q) s;

  v_state := screening_v2.get_phone_assessment_state(v_sess);
  if v_state ->> 'status' <> 'ok' then
    raise exception 'jd1500: state not ok: %', v_state ->> 'status';
  end if;
  if char_length(v_state ->> 'role_focus') <> 1500 then
    raise exception 'jd1500: a 2,000+ character JD came back as % characters, not 1500',
      char_length(v_state ->> 'role_focus');
  end if;
  if v_state ->> 'role_focus' <> left(v_long, 1500) then
    raise exception 'jd1500: the kept part is not the first 1,500 characters';
  end if;
  if position('FACT1400' in v_state ->> 'role_focus') <> 1400 then
    raise exception 'jd1500: the fact near character 1,400 is not where it should be (%)',
      position('FACT1400' in v_state ->> 'role_focus');
  end if;

  update screening_v2.roles set jd = v_short where id = v_role;
  v_state := screening_v2.get_phone_assessment_state(v_sess);
  if v_state ->> 'role_focus' is distinct from v_short then
    raise exception 'jd1500: a 556-character JD changed (% characters back)', char_length(v_state ->> 'role_focus');
  end if;

  update screening_v2.roles set jd = null where id = v_role;
  v_state := screening_v2.get_phone_assessment_state(v_sess);
  if v_state -> 'role_focus' <> 'null'::jsonb then
    raise exception 'jd1500: no JD did not read as null: %', v_state -> 'role_focus';
  end if;

  raise notice 'jd1500: PASS (2,000+ characters -> 1500, 556 unchanged, none -> null)';
end;
$$;

rollback;
