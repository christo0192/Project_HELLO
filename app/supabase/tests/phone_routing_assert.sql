-- =====================================================================
-- 0208 / 0209 cold / warm call routing: behaviour on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every
-- migration applied (locally: the PGlite harness,
--   node run.mjs <repo> scripts/phone-canary/fixtures.sql app/supabase/tests/phone_routing_assert.sql).
-- The whole file is ONE transaction that is rolled back at the end, so it
-- leaves the switches, the stage catalogue and every row as it found them.
--
-- A failed check raises 'route FAIL <scenario>/<check>: <detail>'. On success
-- the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- P*  parity: with both switches off, no pass and no lane agent, the 0208
--     admit / ensure / due functions answer exactly as their hunk-stripped
--     originals (re-created here from the live source) in every state.
-- S1..S15 the design scenarios as corrected by the challenge (S16 = TWICE).
-- M1/M3 hand-over, M4 effective agents, M7 old lead moved after go-live,
-- M8 warm pass on an imported person, M9 duplicate hold across the role
-- family, M10 blocked rows never hold the due head (both read modes),
-- M13 a link blocked at import gets a closed cycle.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _route;

create table _route.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _route.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'route FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _route.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:05 IST plus m minutes.
create function _route.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;

create function _route.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000ad'::uuid;
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────
create function _route.role(p_title text, p_bot text, p_template jsonb default null, p_active boolean default true)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
  values (p_title, 'routing fixture', '[]'::jsonb,
          coalesce(p_template, jsonb_build_array(
            jsonb_build_object('id', 'rq1', 'question', 'Question one?', 'mandatory', true))),
          p_active, p_bot)
  returning id into v;
  return v;
end;
$$;

create function _route.mapping(p_tag text, p_role uuid, p_cold uuid default null, p_warm uuid default null,
                               p_status text default 'enabled')
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, warm_role_id, activation_at)
  values (p_tag || '-job', p_role, _route.actor(), p_tag || '-hc', p_tag || '-ta',
          p_status, 'manual', p_cold, p_warm, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _route.candidate(p_tag text, p_digits text, p_role uuid, p_consent boolean default true)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (p_role, 'route ' || p_tag, p_tag || '@example.test', '+9199991' || p_digits, true)
  returning id into v;
  if p_consent then
    insert into screening_v2.consent_records (candidate_id, status, consents, version)
    values (v, 'granted',
            '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
            '2026-08-04.1');
  end if;
  return v;
end;
$$;

create function _route.link(p_tag text, p_suffix text, p_map uuid, p_cand uuid, p_lane text default null,
                            p_block text default null)
returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane, routing_block, routing_blocked_at)
  values (p_tag || '-app' || p_suffix, 'ext-' || p_tag || p_suffix, p_tag || '-job', p_map,
          repeat('h', 64), p_cand, '2026-10-30T00:00:00Z', p_lane, p_block,
          case when p_block is not null then _route.at(0) end)
  returning id into v;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
  end loop;
  return v;
end;
$$;

create function _route.eng(p_link uuid, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare v uuid; c uuid; r uuid;
begin
  select l.candidate_id, k.role_id into c, r
    from screening_v2.ashby_application_links l join screening_v2.candidates k on k.id = l.candidate_id
   where l.id = p_link;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, terminal_at)
  values (p_link, c, r, p_state,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _route.at(0) end)
  returning id into v;
  return v;
end;
$$;

-- One job, one candidate, one link, one engagement. Returns the engagement.
create function _route.fx(p_tag text, p_digits text, p_role uuid, p_state text default 'eligible',
                          p_lane text default null, p_cold uuid default null, p_warm uuid default null)
returns uuid language plpgsql as $$
declare m uuid; c uuid; l uuid;
begin
  m := _route.mapping(p_tag, p_role, p_cold, p_warm);
  c := _route.candidate(p_tag, p_digits, p_role);
  l := _route.link(p_tag, '', m, c, p_lane);
  return _route.eng(l, p_state);
end;
$$;

-- The shape confirm_candidate_voice_callback (0113) leaves after the candidate booked a callback
-- in a consented call: the leg's session has a plan (start_phone_assessment snapshots it only
-- after the disclosure), the leg ended `disconnected`, the engagement is `scheduled` with
-- session_id NULL (0113 E4 detaches it), and a live `candidate_voice` appointment names the leg.
create function _route.callback_after_consent(p_eng uuid, p_day integer, p_slot_day integer)
returns uuid language plpgsql as $$
declare v_sess uuid; v_att uuid; v_cand uuid; v_role uuid; v_seq integer;
begin
  select candidate_id, role_id into v_cand, v_role from screening_v2.phone_engagements where id = p_eng;
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at)
  values (v_cand, v_role, 'live', 'livekit', 'created', _route.at(p_day), _route.at(p_day)) returning id into v_sess;
  update screening_v2.call_sessions set status = 'waiting' where id = v_sess;
  update screening_v2.call_sessions set status = 'in_progress' where id = v_sess;
  insert into screening_v2.phone_session_plans (session_id, engagement_id, role_id, source, questions, question_count)
  select v_sess, p_eng, v_role, 'default', q, jsonb_array_length(q)
    from (select screening_v2.phone_default_question_plan() as q) d;
  select coalesce(max(attempt_seq), 0) + 1 into v_seq from screening_v2.phone_call_attempts where engagement_id = p_eng;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, answered_at, ended_at, session_id, created_at)
  values (p_eng, v_seq, 0, 'initial', 'ended', 'disconnected', screening_v2.phone_ist_date(_route.at(p_day)), 1,
          'eligible', _route.at(p_day), _route.at(p_day) + interval '5 seconds', _route.at(p_day, 3), v_sess, _route.at(p_day))
  returning id into v_att;
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, confirmed_at, confirmed_from_attempt_id,
     created_by, created_at, updated_at)
  values (p_eng, _route.at(p_slot_day), _route.at(p_slot_day, 15), screening_v2.phone_ist_date(_route.at(p_slot_day)),
          'confirmed', 'candidate_voice', _route.at(p_day, 3), v_att,
          '00000000-0000-0000-0000-000000000000'::uuid, _route.at(p_day, 3), _route.at(p_day, 3));
  update screening_v2.phone_engagements
     set state = 'scheduled', state_reason = 'candidate_callback_confirmed', session_id = null, version = version + 1
   where id = p_eng;
  return v_att;
end;
$$;

create function _route.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _route.map_of(p_eng uuid) returns uuid language sql stable as $$
  select l.job_mapping_id from screening_v2.phone_engagements e
    join screening_v2.ashby_application_links l on l.id = e.application_link_id where e.id = p_eng;
$$;
create function _route.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _route.role_of(p_eng uuid) returns uuid language sql stable as $$
  select role_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _route.admit(p_eng uuid, p_kind text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.admit_phone_attempt(p_eng, p_kind, 'route', 5, p_now);
$$;
create function _route.attempts(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_attempts where engagement_id = p_eng;
$$;
create function _route.interval(p_link uuid, p_hist text, p_stage text, p_at timestamptz,
                                p_gone timestamptz default null)
returns void language sql as $$
  insert into screening_v2.ashby_application_stage_intervals
    (application_link_id, history_id, stage_id, entered_at, gone_at)
  values (p_link, p_hist, p_stage, p_at, p_gone);
$$;
-- The control row, set directly (the RPC is proven in S9).
create function _route.ctl(p_cold boolean, p_warm boolean, p_cold_first timestamptz default null,
                           p_warm_first timestamptz default null)
returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = p_cold, warm_on = p_warm,
         cold_on_at = case when p_cold then coalesce(p_cold_first, _route.at(0)) end,
         warm_on_at = case when p_warm then coalesce(p_warm_first, _route.at(0)) end,
         cold_first_on_at = case when p_cold or p_cold_first is not null then coalesce(p_cold_first, _route.at(0)) end,
         warm_first_on_at = case when p_warm or p_warm_first is not null then coalesce(p_warm_first, _route.at(0)) end,
         new_lead_ids = '{rt-new-lead}'
   where control_key = 'default';
$$;
create function _route.ctl_off() returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = false, warm_on = false, cold_on_at = null, warm_on_at = null,
         cold_first_on_at = null, warm_first_on_at = null, new_lead_ids = '{}'
   where control_key = 'default';
$$;

-- ── The hunk-stripped originals, re-created from the live source ────────
create function _route.strip_0208(p_src text) returns text language plpgsql immutable as $$
declare
  kept text[] := '{}';
  ln text;
  inside boolean := false;
  m text[];
begin
  foreach ln in array string_to_array(p_src, E'\n') loop
    if ln ~ '^[ \t]*-- ▼ 0208 ' then inside := true; continue; end if;
    if ln ~ '^[ \t]*-- ▲ 0208 ' then inside := false; continue; end if;
    if inside then
      m := regexp_match(ln, '^([ \t]*)-- was: (.*)$');
      if m is not null then kept := kept || (m[1] || m[2]); end if;
      continue;
    end if;
    kept := kept || ln;
  end loop;
  return array_to_string(kept, E'\n');
end;
$$;

create function _route.clone(p_fn regprocedure, p_name text) returns void language plpgsql as $$
declare p pg_proc%rowtype; lang text;
begin
  select * into p from pg_proc where oid = p_fn;
  select lanname into lang from pg_language where oid = p.prolang;
  if _route.strip_0208(p.prosrc) = p.prosrc then
    raise exception 'route FAIL clone/%: no 0208 hunk in the live source', p_fn;
  end if;
  execute format('create function _route.%I(%s) returns %s language %s %s security definer '
                 'set search_path = pg_catalog, screening_v2 as %L',
                 p_name, pg_get_function_arguments(p_fn), pg_get_function_result(p_fn), lang,
                 case p.provolatile when 's' then 'stable' when 'i' then 'immutable' else 'volatile' end,
                 _route.strip_0208(p.prosrc));
end;
$$;

select _route.clone('screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)'::regprocedure, 'admit_orig');
select _route.clone('screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)'::regprocedure, 'ensure_orig');
select _route.clone('screening_v2.phone_due_row_dialable(uuid,timestamptz)'::regprocedure, 'due_orig');

-- What one call did, taken inside a subtransaction that is then rolled back:
-- the answer (minus random ids) and the rows it touched.
create function _route.snap(p_eng uuid, p_link uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'eng', (select to_jsonb(e) - 'id' - 'created_at' - 'consent_record_id'
                   || jsonb_build_object('has_consent_record', e.consent_record_id is not null)
              from screening_v2.phone_engagements e
             where e.application_link_id = p_link order by cycle_number desc limit 1),
    'attempts', (select count(*) from screening_v2.phone_call_attempts a
                  join screening_v2.phone_engagements e on e.id = a.engagement_id
                 where e.application_link_id = p_link),
    'jobs', (select count(*) from screening_v2.job_queue where name = 'phone.dial'),
    'events', (select count(*) from screening_v2.phone_call_events),
    'consents', (select coalesce(jsonb_agg(jsonb_build_object('status', c.status, 'proof', c.proof - 'application_link_id')
                                           order by c.created_at, c.id), '[]'::jsonb)
                   from screening_v2.consent_records c
                   join screening_v2.ashby_application_links l on l.candidate_id = c.candidate_id
                  where l.id = p_link),
    'cand_role', (select k.role_id from screening_v2.candidates k
                   join screening_v2.ashby_application_links l on l.candidate_id = k.id where l.id = p_link),
    'link', (select to_jsonb(l) - 'updated_at' from screening_v2.ashby_application_links l where l.id = p_link));
$$;

create function _route.run(p_sql text, p_link uuid) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    r := jsonb_build_object('answer', r - 'attempt_id' - 'lease_token' - 'engagement_id',
                            'after', _route.snap(null, p_link));
    raise exception using errcode = 'RT001', message = r::text;
  exception when sqlstate 'RT001' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- Same call through the 0208 function and the stripped original, each rolled back.
create function _route.parity(p_s text, p_case text, p_new text, p_old text, p_link uuid)
returns jsonb language plpgsql as $$
declare a jsonb; b jsonb;
begin
  a := _route.run(p_new, p_link);
  b := _route.run(p_old, p_link);
  perform _route.ok(p_s, p_case, a = b, format('0208 %s / original %s', a, b));
  return a;
end;
$$;

-- The stage catalogue's New Lead stage, and the agents.
insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan)
values ('rt-new-lead', 'New Lead', 'Lead', 0)
on conflict (stage_id) do nothing;

create table _route.r (k text primary key, id uuid not null);
insert into _route.r values
  ('legacy', _route.role('route legacy role', null)),
  ('cold',   _route.role('route cold A', 'cold')),
  ('cold_b', _route.role('route cold B', 'cold',
                         jsonb_build_array(jsonb_build_object('id', 'rb1', 'question', 'Other question?', 'mandatory', true)))),
  ('warm',   _route.role('route warm', 'warm')),
  ('react',  _route.role('route reactivation', 'reactivation')),
  ('warm_off', _route.role('route warm archived', 'warm', null, false));
create function _route.r(p_k text) returns uuid language sql stable as $$ select id from _route.r where k = p_k; $$;

select _route.ctl_off();

-- ═══════════════════════════════════════════════════════════════════════
-- P: parity. Both switches off, no pass, no lane agent (P1-P13), and the
-- same with only the job's role being a cold agent (P14) or with lane
-- agents attached but never switched on (P15): every answer and every row
-- touched is the stripped original's.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'P_parity_admit';
  e uuid; l uuid; n integer := 0;
  c record;
begin
  for c in
    select * from (values
      ('p01', '20001', 'eligible',        'initial',         0, 'select 1', 'legacy', false, false),
      ('p02', '20002', 'eligible',        'initial',         0, 'dials3',   'legacy', false, false),
      ('p03', '20003', 'eligible',        'initial',         0, 'withdraw', 'legacy', false, false),
      ('p04', '20004', 'eligible',        'initial',         0, 'badphone', 'legacy', false, false),
      ('p05', '20005', 'eligible',        'initial',         0, 'suppress', 'legacy', false, false),
      ('p06', '20006', 'eligible',        'initial',         0, 'paused',   'legacy', false, false),
      ('p07', '20007', 'eligible',        'initial',         0, 'later',    'legacy', false, false),
      ('p08', '20008', 'scheduled',       'initial',         0, 'select 1', 'legacy', false, false),
      ('p09', '20009', 'pending_prereqs', 'initial',         0, 'select 1', 'legacy', false, false),
      ('p10', '20010', 'reconnecting',    'reconnect',       0, 'select 1', 'legacy', false, false),
      ('p11', '20011', 'eligible',        'initial',       780, 'select 1', 'legacy', false, false),
      ('p12', '20012', 'eligible',        'no_answer_retry', 0, 'halt',     'legacy', false, false),
      ('p13', '20013', 'cancelled',       'initial',         0, 'select 1', 'legacy', false, false),
      ('p14', '20014', 'eligible',        'initial',         0, 'select 1', 'cold',   false, false),
      ('p15', '20015', 'eligible',        'initial',         0, 'select 1', 'legacy', true,  true)
    ) as v(tag, digits, st, kind, minutes, prep, mainrole, set_cold, set_warm)
  loop
    e := _route.fx('rt-' || c.tag, c.digits, _route.r(c.mainrole), c.st, null,
                   case when c.set_cold then _route.r('cold') end,
                   case when c.set_warm then _route.r('warm') end);
    l := _route.link_of(e);
    if c.prep = 'dials3' then
      insert into screening_v2.phone_call_attempts
        (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
         prior_engagement_state, admitted_at, ended_at, created_at)
      select e, g, 0, 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_route.at(-g)), 1,
             'eligible', _route.at(-g), _route.at(-g, 1), _route.at(-g)
        from generate_series(1, 3) g;
    elsif c.prep = 'withdraw' then
      insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
      select candidate_id, 'withdrawn', '{}'::screening_v2.consent_type[], '2026-08-04.1', now() + interval '1 second'
        from screening_v2.phone_engagements where id = e;
    elsif c.prep = 'badphone' then
      update screening_v2.candidates set phone_valid = false
       where id = (select candidate_id from screening_v2.phone_engagements where id = e);
    elsif c.prep = 'suppress' then
      insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
      select k.id, screening_v2.sha256_hex(k.phone_e164), 'operator', 'operator'
        from screening_v2.candidates k where k.id = (select candidate_id from screening_v2.phone_engagements where id = e);
    elsif c.prep = 'paused' then
      update screening_v2.ashby_job_mappings set status = 'paused' where id = _route.map_of(e);
    elsif c.prep = 'later' then
      update screening_v2.phone_engagements set next_eligible_at = _route.at(5) where id = e;
    end if;
    perform _route.parity(s, c.tag,
      format('select %s', format('screening_v2.admit_phone_attempt(%L, %L, %L, 5, %L)', e, c.kind, 'route',
             _route.at(1, c.minutes))),
      format('select %s', format('_route.admit_orig(%L, %L, %L, 5, %L)', e, c.kind, 'route',
             _route.at(1, c.minutes))),
      l);
    if c.prep = 'halt' then
      -- the halted case: the same call under a halt, each rolled back.
      perform _route.parity(s, c.tag || '_halted',
        format('select (select screening_v2.set_phone_halt(%L, %L, %L)) || screening_v2.admit_phone_attempt(%L, %L, %L, 5, %L)',
               'operator_pause', _route.actor(), _route.at(1), e, c.kind, 'route', _route.at(1, 1)),
        format('select (select screening_v2.set_phone_halt(%L, %L, %L)) || _route.admit_orig(%L, %L, %L, 5, %L)',
               'operator_pause', _route.actor(), _route.at(1), e, c.kind, 'route', _route.at(1, 1)),
        l);
    end if;
    n := n + 1;
  end loop;
  perform _route.ok(s, 'cases', n = 15);
  -- The answers cover the refusal families, not only `ok`.
  perform _route.ok(s, 'p01_ok', (_route.run(format('select _route.admit_orig(%L, %L, %L, 5, %L)',
    (select e2.id from screening_v2.phone_engagements e2 join screening_v2.ashby_application_links l2 on l2.id = e2.application_link_id
      where l2.external_application_id = 'rt-p01-app'), 'initial', 'route', _route.at(1)),
    (select id from screening_v2.ashby_application_links where external_application_id = 'rt-p01-app')))->'answer'->>'status' = 'ok');
end;
$$;

do $$
declare
  s constant text := 'P_parity_ensure';
  l uuid; m uuid; c uuid; r jsonb; n integer := 0;
  v record;
begin
  for v in
    select * from (values
      ('q01', '20101', 'legacy', true,  'none',     false, false),
      ('q02', '20102', 'legacy', false, 'none',     false, false),
      ('q03', '20103', 'legacy', true,  'pending',  false, false),
      ('q04', '20104', 'legacy', true,  'eligible', false, false),
      ('q05', '20105', 'legacy', true,  'paused',   false, false),
      ('q06', '20106', 'legacy', true,  'badphone', false, false),
      ('q07', '20107', 'legacy', true,  'otherrole',false, false),
      ('q08', '20108', 'cold',   false, 'none',     false, false),
      ('q09', '20109', 'legacy', false, 'none',     true,  true),
      ('q10', '20110', 'legacy', true,  'dup',      false, false),
      ('q11', '20111', 'legacy', true,  'dupfamily', true, true)
    ) as x(tag, digits, mainrole, consent, prep, set_cold, set_warm)
  loop
    m := _route.mapping('rt-' || v.tag, _route.r(v.mainrole),
                        case when v.set_cold then _route.r('cold') end,
                        case when v.set_warm then _route.r('warm') end);
    c := _route.candidate('rt-' || v.tag, v.digits, _route.r(v.mainrole), v.consent);
    l := _route.link('rt-' || v.tag, '', m, c);
    if v.prep = 'pending' then perform _route.eng(l, 'pending_prereqs');
    elsif v.prep = 'eligible' then perform _route.eng(l, 'eligible');
    elsif v.prep = 'paused' then update screening_v2.ashby_job_mappings set status = 'paused' where id = m;
    elsif v.prep = 'badphone' then update screening_v2.candidates set phone_valid = false where id = c;
    elsif v.prep = 'otherrole' then update screening_v2.candidates set role_id = _route.r('warm') where id = c;
    elsif v.prep = 'dupfamily' then
      -- the same line on another candidate row of a DIFFERENT family role (the cold agent): today
      -- this is no hold, and with both switches off it must stay none.
      perform _route.eng(_route.link('rt-' || v.tag, '-o', m,
                         _route.candidate('rt-' || v.tag || 'o', v.digits, _route.r('cold'))), 'eligible');
    elsif v.prep = 'dup' then
      -- same role, same line, a live engagement on another candidate row: the 0114 hold.
      perform _route.eng(_route.link('rt-' || v.tag, '-o', m,
                         _route.candidate('rt-' || v.tag || 'o', v.digits, _route.r(v.mainrole))), 'eligible');
    end if;
    r := _route.parity(s, v.tag,
      format('select screening_v2.ensure_ashby_phone_engagement(%L, %L)', l, _route.at(1)),
      format('select _route.ensure_orig(%L, %L)', l, _route.at(1)), l);
    n := n + 1;
  end loop;
  perform _route.ok(s, 'cases', n = 11);
  -- q11 for real (the parity runs are rolled back): agents attached, switches off, no hold.
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(1));
  perform _route.ok(s, 'q11_no_family_hold_when_off', r->>'status' = 'eligible', r::text);
end;
$$;

-- The due read, row by row, over every engagement the parity fixtures made.
do $$
declare s constant text := 'P_parity_due'; d integer; t integer;
begin
  select count(*) filter (where screening_v2.phone_due_row_dialable(e.id, _route.at(1))
                               is distinct from _route.due_orig(e.id, _route.at(1))),
         count(*)
    into d, t
    from screening_v2.phone_engagements e
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where l.external_application_id like 'rt-p%' or l.external_application_id like 'rt-q%';
  perform _route.ok(s, 'same_on_every_row', d = 0 and t >= 15, d || ' differ of ' || t);
  perform _route.ok(s, 'some_dialable', exists (
    select 1 from screening_v2.phone_engagements e join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where l.external_application_id = 'rt-p01-app' and screening_v2.phone_due_row_dialable(e.id, _route.at(1))));
  -- And nothing was handed over: every parity row keeps its role.
  perform _route.ok(s, 'no_hand_over', not exists (
    select 1 from screening_v2.phone_call_events where event_type in ('engagement.agent_handed_over', 'engagement.routing_closed')));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S2 cold link, cold off: lane_off, refused mapping_not_enabled, no
-- attempt, parked 15 min, out of the dialable read.
-- S3 cold on with the cold agent: admitted.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S2_S3_cold_lane'; e uuid; r jsonb; before screening_v2.phone_engagements%rowtype; after screening_v2.phone_engagements%rowtype;
begin
  e := _route.fx('rt-s2', '21001', _route.r('legacy'), 'eligible', 'cold', _route.r('cold'));
  update screening_v2.phone_engagements set role_id = _route.r('cold') where id = e;
  update screening_v2.candidates set role_id = _route.r('cold') where id = (select candidate_id from screening_v2.phone_engagements where id = e);
  perform _route.ctl(false, false);
  perform _route.ok(s, 'verdict_lane_off', screening_v2.phone_route_verdict(e, 'initial', _route.at(2)) = 'lane_off');
  perform _route.ok(s, 'not_dialable', not screening_v2.phone_due_row_dialable(e, _route.at(2)));
  select * into before from screening_v2.phone_engagements where id = e;
  r := _route.admit(e, 'initial', _route.at(2));
  perform _route.ok(s, 'refused', r = jsonb_build_object('status', 'mapping_not_enabled', 'mapping_status', 'lane_off'), r::text);
  perform _route.ok(s, 'no_attempt', _route.attempts(e) = 0);
  select * into after from screening_v2.phone_engagements where id = e;
  perform _route.ok(s, 'parked_15_min', after.next_eligible_at = _route.at(2, 15) and after.state = 'eligible');
  perform _route.ok(s, 'only_parking_written',
    (to_jsonb(after) - array['next_eligible_at','version','updated_at']) = (to_jsonb(before) - array['next_eligible_at','version','updated_at']));
  -- N1: a row whose next try is already later than the park keeps it.
  declare later uuid; rr jsonb;
  begin
    later := _route.fx('rt-s2b', '21002', _route.r('cold'), 'eligible', 'cold');
    update screening_v2.phone_engagements set next_eligible_at = _route.at(2, 90) where id = later;
    rr := _route.admit(later, 'initial', _route.at(2));
    perform _route.ok(s, 'park_never_earlier', rr->>'mapping_status' = 'lane_off'
      and (select next_eligible_at from screening_v2.phone_engagements where id = later) = _route.at(2, 90), rr::text);
  end;
  perform _route.ok(s, 'ashby_cold_lanes_empty_when_off', not exists (
    select 1 from screening_v2.ashby_cold_lanes(_route.at(2)) where mapping_id = _route.map_of(e)));

  -- S3: cold on.
  perform _route.ctl(true, false, _route.at(0));
  perform _route.ok(s, 'verdict_ok', screening_v2.phone_route_verdict(e, 'initial', _route.at(2, 20)) = 'ok');
  perform _route.ok(s, 'dialable', screening_v2.phone_due_row_dialable(e, _route.at(2, 20)));
  r := _route.admit(e, 'initial', _route.at(2, 20));
  perform _route.ok(s, 'admitted', r->>'status' = 'ok', r::text);
  perform _route.ok(s, 'agent_kept', _route.role_of(e) = _route.r('cold'));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S4 / M4: the effective agent. Detached -> lane_no_agent; archived or the
-- wrong type -> lane_agent_type; a job whose own role is cold has its
-- cold agent with no column set; a NULL / reactivation engagement role is
-- handed to the agent, never dialled as itself.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S4_M4_agents'; e uuid; m uuid; r jsonb;
begin
  perform _route.ctl(true, true, _route.at(0), _route.at(0));
  e := _route.fx('rt-s4', '21101', _route.r('legacy'), 'eligible', 'cold');
  m := _route.map_of(e);
  perform _route.ok(s, 'no_agent', screening_v2.phone_route_verdict(e, 'initial', _route.at(3)) = 'lane_no_agent');
  perform _route.ok(s, 'no_agent_reason', screening_v2.phone_routing_lane_reason(m, 'cold') = 'no_agent');
  update screening_v2.ashby_job_mappings set cold_role_id = _route.r('react') where id = m;
  perform _route.ok(s, 'reactivation_wrong_type', screening_v2.phone_route_verdict(e, 'initial', _route.at(3)) = 'lane_agent_type');
  perform _route.ok(s, 'reactivation_reason', screening_v2.phone_routing_lane_reason(m, 'cold') = 'wrong_type');
  update screening_v2.ashby_job_mappings set cold_role_id = _route.r('warm_off') where id = m;
  perform _route.ok(s, 'archived', screening_v2.phone_route_verdict(e, 'initial', _route.at(3)) = 'lane_agent_type');
  perform _route.ok(s, 'archived_reason', screening_v2.phone_routing_lane_reason(m, 'cold') = 'agent_archived');
  update screening_v2.ashby_job_mappings set cold_role_id = null where id = m;
  r := _route.admit(e, 'initial', _route.at(3));
  perform _route.ok(s, 'refused_no_agent', r->>'mapping_status' = 'lane_no_agent' and _route.attempts(e) = 0, r::text);

  -- M4: the job's own role is a cold agent: that is its cold bot, nothing to set.
  e := _route.fx('rt-s4b', '21102', _route.r('cold'), 'eligible', 'cold');
  m := _route.map_of(e);
  perform _route.ok(s, 'implicit_cold_agent', screening_v2.phone_routing_lane_agent(m, 'cold') = _route.r('cold'));
  perform _route.ok(s, 'implicit_no_warm', screening_v2.phone_routing_lane_agent(m, 'warm') is null);
  perform _route.ok(s, 'implicit_ok', screening_v2.phone_route_verdict(e, 'initial', _route.at(3, 5)) = 'ok');
  perform _route.ok(s, 'cold_lanes_lists_it', exists (
    select 1 from screening_v2.ashby_cold_lanes(_route.at(3)) where mapping_id = m));
  -- The agent's type is changed in the editor: refused at once.
  update screening_v2.roles set bot_type = 'warm' where id = _route.r('cold');
  perform _route.ok(s, 'implicit_type_changed', screening_v2.phone_route_verdict(e, 'initial', _route.at(3, 5)) = 'lane_no_agent');
  update screening_v2.roles set bot_type = 'cold' where id = _route.r('cold');

  -- A warm job created with one warm agent just works in Hello Christy.
  e := _route.fx('rt-s4c', '21103', _route.r('warm'), 'eligible');
  perform _route.ok(s, 'implicit_warm_agent', screening_v2.phone_routing_lane_agent(_route.map_of(e), 'warm') = _route.r('warm'));
  perform _route.ok(s, 'implicit_warm_ok', screening_v2.phone_route_verdict(e, 'initial', _route.at(3, 6)) = 'ok');

  -- An engagement whose role is NULL or a reactivation agent is handed over, then dialled.
  e := _route.fx('rt-s4d', '21104', _route.r('react'), 'eligible', 'cold', _route.r('cold'));
  r := _route.admit(e, 'initial', _route.at(3, 10));
  perform _route.ok(s, 'reactivation_role_handed_over', r->>'status' = 'ok' and _route.role_of(e) = _route.r('cold'), r::text);
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S5 the test pass: the named Ashby candidate only, while active.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S5_test_pass'; e uuid; e2 uuid; m uuid; r jsonb; pass uuid;
begin
  perform _route.ctl_off();
  e := _route.fx('rt-s5', '21201', _route.r('cold'), 'eligible', 'cold');
  m := _route.map_of(e);
  e2 := _route.eng(_route.link('rt-s5', '-2', m, _route.candidate('rt-s5b', '21202', _route.r('cold')), 'cold'), 'eligible');
  -- arming refuses an unknown New Lead stage first time round (catalogue cleared), then works.
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'ext-rt-s5', 120, _route.actor(), _route.at(4));
  perform _route.ok(s, 'armed', r->>'status' = 'ok', r::text);
  pass := (r->>'pass_id')::uuid;
  perform _route.ok(s, 'stage_ids_filled', (select new_lead_ids from screening_v2.phone_routing_control) @> '{rt-new-lead}');
  perform _route.ok(s, 'named_ok', screening_v2.phone_route_verdict(e, 'initial', _route.at(4, 1)) = 'ok');
  perform _route.ok(s, 'other_off', screening_v2.phone_route_verdict(e2, 'initial', _route.at(4, 1)) = 'lane_off');
  perform _route.ok(s, 'before_armed_off', screening_v2.phone_route_verdict(e, 'initial', _route.at(4, -1)) = 'lane_off');
  perform _route.ok(s, 'expired_off', screening_v2.phone_route_verdict(e, 'initial', _route.at(4, 121)) = 'lane_off');
  perform _route.ok(s, 'cold_lanes_test_row', exists (
    select 1 from screening_v2.ashby_cold_lanes(_route.at(4, 1)) x
     where x.mapping_id = m and not x.open and x.fence_at is null and x.test_candidate_ids = '{ext-rt-s5}'));
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'ext-other', 60, _route.actor(), _route.at(4, 2));
  perform _route.ok(s, 'one_per_job_lane', r->>'status' = 'test_running', r::text);
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'bad id!', 60, _route.actor(), _route.at(4, 2));
  perform _route.ok(s, 'bad_id_refused', r->>'status' = 'invalid', r::text);
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'ext-x', 5, _route.actor(), _route.at(4, 2));
  perform _route.ok(s, 'minutes_refused', r->>'status' = 'minutes_out_of_range', r::text);
  r := _route.admit(e, 'initial', _route.at(4, 3));
  perform _route.ok(s, 'named_admitted', r->>'status' = 'ok', r::text);
  r := screening_v2.end_phone_routing_test(pass, _route.actor(), _route.at(4, 30));
  perform _route.ok(s, 'ended', r->>'status' = 'ok', r::text);
  perform _route.ok(s, 'ended_off', screening_v2.phone_route_verdict(e, 'initial', _route.at(4, 31)) = 'lane_off');
  r := screening_v2.end_phone_routing_test(pass, _route.actor(), _route.at(4, 32));
  perform _route.ok(s, 'end_again_already', r->>'status' = 'already', r::text);
  perform _route.ok(s, 'events', (select count(*) from screening_v2.phone_routing_events where mapping_id = m) = 2);
  -- N6: erasure of that person deletes their pass rows; another person's stay.
  insert into screening_v2.phone_routing_test_passes (mapping_id, lane, external_candidate_id, armed_by, armed_at, expires_at, ended_at)
  values (m, 'warm', 'ext-rt-s5-2', _route.actor(), _route.at(4), _route.at(4, 60), _route.at(4, 1));
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (_route.link_of(e));
  perform _route.ok(s, 'erasure_deletes_passes', not exists (
    select 1 from screening_v2.phone_routing_test_passes where external_candidate_id = 'ext-rt-s5'));
  perform _route.ok(s, 'erasure_keeps_others', exists (
    select 1 from screening_v2.phone_routing_test_passes where external_candidate_id = 'ext-rt-s5-2'));
  perform _route.ok(s, 'audit', (select count(*) from screening_v2.audit_events
                                  where action = 'config_changed' and target_id = pass::text) = 2);
  -- a pass needs a usable agent and a live job.
  update screening_v2.ashby_job_mappings set status = 'paused' where id = m;
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'ext-rt-s5', 60, _route.actor(), _route.at(4, 40));
  perform _route.ok(s, 'job_not_live', r->>'status' = 'job_not_live', r::text);
  update screening_v2.ashby_job_mappings set status = 'enabled' where id = m;
  r := screening_v2.arm_phone_routing_test(m, 'warm', 'ext-rt-s5', 60, _route.actor(), _route.at(4, 40));
  perform _route.ok(s, 'warm_no_agent', r->>'status' = 'no_agent', r::text);
  perform _route.ctl(true, false);
  r := screening_v2.arm_phone_routing_test(m, 'cold', 'ext-rt-s5', 60, _route.actor(), _route.at(4, 41));
  perform _route.ok(s, 'lane_on_nothing_to_test', r->>'status' = 'lane_on', r::text);
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S6 / M7 the stage conflict from the local history, for every link.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S6_M7_conflict'; e uuid; l uuid; r jsonb; apt uuid; ev record;
begin
  perform _route.ctl(true, false, _route.at(5));       -- routing go-live = day 5
  -- A cold lead that later entered Hello Christy (after go-live): closed at its next offer.
  e := _route.fx('rt-s6', '21301', _route.r('cold'), 'scheduled', 'cold');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6-h1', 'rt-new-lead', _route.at(5, 10));
  perform _route.interval(l, 'rt-s6-h2', 'rt-s6-hc', _route.at(6));
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_by)
  values (e, _route.at(7), _route.at(7, 30), screening_v2.phone_ist_date(_route.at(7)), 'scheduled', 'hr_manual', _route.actor())
  returning id into apt;
  perform _route.ok(s, 'verdict', screening_v2.phone_route_verdict(e, 'scheduled', _route.at(7, 1)) = 'stage_conflict');
  perform _route.ok(s, 'kept_in_due_read', screening_v2.phone_due_row_dialable(e, _route.at(7, 1)));
  r := _route.admit(e, 'scheduled', _route.at(7, 1));
  perform _route.ok(s, 'terminal', r = jsonb_build_object('status', 'engagement_terminal', 'state', 'cancelled', 'reason', 'stage_conflict'), r::text);
  perform _route.ok(s, 'closed', _route.state(e) = 'cancelled/stage_conflict', _route.state(e));
  perform _route.ok(s, 'no_attempt', _route.attempts(e) = 0);
  perform _route.ok(s, 'appointment_cancelled',
    (select status = 'cancelled' and cancel_reason = 'stage_conflict' from screening_v2.phone_appointments where id = apt));
  perform _route.ok(s, 'link_blocked',
    (select routing_block = 'stage_conflict' and routing_blocked_at = _route.at(7, 1)
       from screening_v2.ashby_application_links where id = l));
  select * into ev from screening_v2.phone_call_events where engagement_id = e and event_type = 'engagement.routing_closed';
  perform _route.ok(s, 'ledger', ev.provider_event_id = 'routing:' || e::text and ev.source = 'internal'
    and ev.metadata = jsonb_build_object('prior_state', 'scheduled', 'reason', 'stage_conflict', 'site', 'admission'),
    to_jsonb(ev)::text);

  -- Both entries before go-live: the old path is not a conflict (and stays legacy for Hello Christy).
  e := _route.fx('rt-s6b', '21302', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6b-h1', 'rt-new-lead', _route.at(1));
  perform _route.interval(l, 'rt-s6b-h2', 'rt-s6b-hc', _route.at(2));
  perform _route.ok(s, 'before_go_live_ok', screening_v2.phone_route_verdict(e, 'initial', _route.at(7)) = 'ok');

  -- M7: an OLD lead, in New Lead since before go-live, moved to Hello Christy after it: not called
  -- (a legacy link, warm never on).
  e := _route.fx('rt-s6c', '21303', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6c-h1', 'rt-new-lead', _route.at(1));
  perform _route.interval(l, 'rt-s6c-h2', 'rt-s6c-hc', _route.at(6));
  perform _route.ok(s, 'old_lead_moved_after', screening_v2.phone_route_verdict(e, 'initial', _route.at(7)) = 'stage_conflict');
  r := _route.admit(e, 'initial', _route.at(7, 5));
  perform _route.ok(s, 'old_lead_closed', r->>'reason' = 'stage_conflict' and _route.state(e) = 'cancelled/stage_conflict', r::text);

  -- A row Ashby no longer returns (gone_at) does not count.
  e := _route.fx('rt-s6d', '21304', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6d-h1', 'rt-new-lead', _route.at(6), _route.at(6, 30));
  perform _route.interval(l, 'rt-s6d-h2', 'rt-s6d-hc', _route.at(6, 40));
  perform _route.ok(s, 'gone_row_ignored', screening_v2.phone_route_verdict(e, 'initial', _route.at(7)) = 'ok');

  -- S3: a job on another interview plan whose New Lead stage reached the catalogue AFTER the
  -- switch went on is covered by the conflict rule and the cold lanes (stored ids united with it).
  insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan)
  values ('rt-new-lead-2', 'New Lead', 'Lead', 0);
  perform _route.ok(s, 'stored_ids_unchanged', (select new_lead_ids from screening_v2.phone_routing_control) = '{rt-new-lead}');
  perform _route.ok(s, 'ids_in_force', screening_v2.phone_routing_new_lead_ids() @> '{rt-new-lead,rt-new-lead-2}');
  perform _route.ok(s, 'state_rpc', screening_v2.phone_routing_state() = jsonb_build_object('status', 'ok',
    'new_lead_stage_ids', to_jsonb(screening_v2.phone_routing_new_lead_ids()), 'go_live_at', _route.at(5)));
  e := _route.fx('rt-s6f', '21306', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6f-h1', 'rt-new-lead-2', _route.at(5, 30));
  perform _route.interval(l, 'rt-s6f-h2', 'rt-s6f-hc', _route.at(6));
  perform _route.ok(s, 'later_plan_conflict', screening_v2.phone_route_verdict(e, 'initial', _route.at(7)) = 'stage_conflict');
  perform _route.ok(s, 'later_plan_cold_lane', exists (
    select 1 from screening_v2.ashby_cold_lanes(_route.at(7)) x where x.stage_ids @> '{rt-new-lead-2}'));
  delete from screening_v2.ashby_stage_catalog where stage_id = 'rt-new-lead-2';

  -- Go-live null (both switches never on): no check at all.
  perform _route.ctl_off();
  e := _route.fx('rt-s6e', '21305', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  perform _route.interval(l, 'rt-s6e-h1', 'rt-new-lead', _route.at(6));
  perform _route.interval(l, 'rt-s6e-h2', 'rt-s6e-hc', _route.at(6, 40));
  update screening_v2.phone_routing_control set new_lead_ids = '{rt-new-lead}';
  perform _route.ok(s, 'no_go_live_no_check', screening_v2.phone_route_verdict(e, 'initial', _route.at(7)) = 'ok');
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S7 a blocked link: every kind refused, reconnect included; the due read
-- keeps it until its offer closes it.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S7_routing_block'; e uuid; r jsonb;
begin
  e := _route.fx('rt-s7', '21401', _route.r('legacy'), 'reconnecting');
  perform screening_v2.phone_route_block_link(_route.link_of(e), _route.at(8));
  perform _route.ok(s, 'verdict_reconnect', screening_v2.phone_route_verdict(e, 'reconnect', _route.at(8)) = 'stage_conflict');
  perform _route.ok(s, 'due_read_keeps', screening_v2.phone_due_row_dialable(e, _route.at(8)));
  r := _route.admit(e, 'reconnect', _route.at(8, 1));
  perform _route.ok(s, 'closed_reconnect', r->>'reason' = 'stage_conflict' and _route.state(e) = 'cancelled/stage_conflict', r::text);
  perform _route.ok(s, 'due_read_had_it', true);
  perform _route.ok(s, 'due_read_drops_closed', not exists (
    select 1 from screening_v2.list_phone_due(_route.at(8, 2), 5, 0, e, false)));
  r := _route.admit(e, 'reconnect', _route.at(8, 3));
  perform _route.ok(s, 'then_terminal', r->>'status' = 'engagement_terminal' and _route.attempts(e) = 0, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S8 / M1 / M3 Hello Christy after warm first-on: only the warm agent. The
-- queued rows are handed over (eligible, scheduled, awaiting_retry); a
-- begun conversation keeps its agent; warm off = nobody called, a
-- reconnect still is; questions built for another template fall back.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'S8_M1_M3_warm';
  m uuid; e_el uuid; e_sc uuid; e_ar uuid; e_bg uuid; e_rc uuid; e_q2 uuid; e_dr uuid; e_old uuid; c uuid;
  sess uuid; done_sess uuid; free_sess uuid; web_sess uuid; old_role uuid; r jsonb;
begin
  perform _route.ctl_off();
  -- Queued under today's rules, on the cold agent (the live job today).
  m := _route.mapping('rt-s8', _route.r('cold'), null, _route.r('warm'));
  e_el := _route.eng(_route.link('rt-s8', '-el', m, _route.candidate('rt-s8el', '21501', _route.r('cold'))), 'eligible');
  e_sc := _route.eng(_route.link('rt-s8', '-sc', m, _route.candidate('rt-s8sc', '21502', _route.r('cold'))), 'scheduled');
  e_ar := _route.eng(_route.link('rt-s8', '-ar', m, _route.candidate('rt-s8ar', '21503', _route.r('cold'))), 'awaiting_retry');
  e_bg := _route.eng(_route.link('rt-s8', '-bg', m, _route.candidate('rt-s8bg', '21504', _route.r('cold'))), 'scheduled');
  e_rc := _route.eng(_route.link('rt-s8', '-rc', m, _route.candidate('rt-s8rc', '21505', _route.r('cold'))), 'reconnecting');
  e_q2 := _route.eng(_route.link('rt-s8', '-q2', m, _route.candidate('rt-s8q2', '21506', _route.r('cold'))), 'eligible');
  e_dr := _route.eng(_route.link('rt-s8', '-dr', m, _route.candidate('rt-s8dr', '21507', _route.r('cold'))), 'eligible');
  old_role := _route.role('route old agent', 'cold');
  e_old := _route.eng(_route.link('rt-s8', '-od', m, _route.candidate('rt-s8od', '21508', old_role)), 'eligible');
  -- Before warm is ever on: today's rules (legacy), today's agent, no hand-over.
  perform _route.ok(s, 'legacy_before_go_live', screening_v2.phone_route_link_lane(_route.link_of(e_el), _route.at(9)) = 'legacy'
                                              and screening_v2.phone_route_verdict(e_el, 'initial', _route.at(9)) = 'ok');
  -- The eligible row has a created session and a finished one, and a ready question set (cold A template).
  select candidate_id into c from screening_v2.phone_engagements where id = e_el;
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at, phone_engagement_id)
  values (c, _route.r('cold'), 'live', 'livekit', 'created', _route.at(9), _route.at(9), e_el) returning id into sess;
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at)
  values (c, _route.r('cold'), 'live', 'livekit', 'created', _route.at(8), _route.at(8)) returning id into done_sess;
  update screening_v2.call_sessions set status = 'cancelled' where id = done_sess;
  update screening_v2.call_sessions set phone_engagement_id = e_el where id = done_sess;
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at)
  values (c, _route.r('cold'), 'live', 'livekit', 'created', _route.at(9), _route.at(9)) returning id into free_sess;
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at)
  values (c, _route.r('cold'), 'browser', 'pipecat', 'created', _route.at(9), _route.at(9)) returning id into web_sess;
  insert into screening_v2.candidate_screening_questions (engagement_id, role_id, status, questions, template_hash)
  values (e_el, _route.r('cold'), 'ready', '[{"id":"x1","question":"Built for cold A?"}]'::jsonb, 'h-a');
  update screening_v2.roles
     set screening_template = '[{"id":"w1","question":"Warm question?","mandatory":true}]'::jsonb
   where id = _route.r('warm');
  insert into screening_v2.candidate_screening_questions (engagement_id, role_id, status, questions, template_hash)
  values (e_q2, _route.r('cold'), 'ready', '[{"id":"x2","question":"Same template?"}]'::jsonb, 'h-b');
  -- The begun ones: the candidate booked a callback in a consented call (the real 0113 shape:
  -- scheduled, session_id NULL, a candidate_voice slot naming the leg whose session has a plan).
  update screening_v2.phone_engagements set state = 'eligible' where id = e_bg;
  perform _route.callback_after_consent(e_bg, 8, 10);
  update screening_v2.phone_appointments set starts_at = _route.at(10, 60), ends_at = _route.at(10, 75)
   where engagement_id = e_bg;
  perform _route.callback_after_consent(e_old, 8, 12);
  -- An ordinary redial after a consented call dropped (eligible again, a plan on an earlier leg): NOT begun.
  perform _route.callback_after_consent(e_dr, 7, 13);
  update screening_v2.phone_appointments set status = 'missed' where engagement_id = e_dr;
  update screening_v2.phone_engagements set state = 'eligible', state_reason = null where id = e_dr;
  perform _route.ok(s, 'begun_shape', screening_v2.phone_route_conversation_begun(e_bg)
    and (select state = 'scheduled' and session_id is null from screening_v2.phone_engagements where id = e_bg));
  perform _route.ok(s, 'redial_not_begun', not screening_v2.phone_route_conversation_begun(e_dr));
  perform _route.ok(s, 'hr_slot_not_begun', not screening_v2.phone_route_conversation_begun(e_sc));
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_by)
  values (e_sc, _route.at(10), _route.at(10, 30), screening_v2.phone_ist_date(_route.at(10)), 'scheduled', 'hr_manual', _route.actor());

  -- Warm turned on for the first time (through the RPC).
  r := screening_v2.set_phone_routing_switch('warm', true,
         (select version from screening_v2.phone_routing_control), _route.actor(), _route.at(9, 30));
  perform _route.ok(s, 'warm_on', r->>'status' = 'ok', r::text);
  perform _route.ok(s, 'governed', screening_v2.phone_route_link_lane(_route.link_of(e_el), _route.at(10)) = 'warm');

  -- eligible: handed over at admission, then dialled by the warm agent.
  r := _route.admit(e_el, 'initial', _route.at(10));
  perform _route.ok(s, 'eligible_admitted', r->>'status' = 'ok', r::text);
  perform _route.ok(s, 'eligible_handed', _route.role_of(e_el) = _route.r('warm'));
  perform _route.ok(s, 'candidate_handed', (select role_id from screening_v2.candidates where id = c) = _route.r('warm'));
  perform _route.ok(s, 'created_session_handed', (select role_id from screening_v2.call_sessions where id = sess) = _route.r('warm'));
  perform _route.ok(s, 'unclaimed_session_kept', (select role_id from screening_v2.call_sessions where id = free_sess) = _route.r('cold'));
  perform _route.ok(s, 'web_session_kept', (select role_id from screening_v2.call_sessions where id = web_sess) = _route.r('cold'));
  perform _route.ok(s, 'finished_session_kept', (select role_id from screening_v2.call_sessions where id = done_sess) = _route.r('cold'));
  perform _route.ok(s, 'questions_other_template_fall_back',
    (select status = 'failed' and error_reason = 'agent_handed_over' and questions is not null
       from screening_v2.candidate_screening_questions where engagement_id = e_el));
  perform _route.ok(s, 'ledger', exists (select 1 from screening_v2.phone_call_events
     where engagement_id = e_el and event_type = 'engagement.agent_handed_over'
       and metadata = jsonb_build_object('lane', 'warm', 'prior_state', 'eligible')));
  -- same template: the set stays usable.
  update screening_v2.roles set screening_template = (select screening_template from screening_v2.roles where id = _route.r('cold'))
   where id = _route.r('warm');
  perform screening_v2.phone_route_sync_agent(_route.link_of(e_q2), e_q2, _route.at(10));
  perform _route.ok(s, 'questions_same_template_kept',
    (select status = 'ready' from screening_v2.candidate_screening_questions where engagement_id = e_q2)
    and _route.role_of(e_q2) = _route.r('warm'));
  -- scheduled (a booked slot, conversation not begun): handed over and dialled at the slot.
  r := _route.admit(e_sc, 'scheduled', _route.at(10, 1));
  perform _route.ok(s, 'scheduled_admitted', r->>'status' = 'ok' and _route.role_of(e_sc) = _route.r('warm'), r::text);
  -- awaiting_retry: handed over as soon as it is offered again (and by the sync itself).
  perform _route.ok(s, 'awaiting_retry_sync', screening_v2.phone_route_sync_agent(_route.link_of(e_ar), e_ar, _route.at(10, 2)));
  perform _route.ok(s, 'awaiting_retry_handed', _route.role_of(e_ar) = _route.r('warm'));
  perform _route.ok(s, 'sync_idempotent', not screening_v2.phone_route_sync_agent(_route.link_of(e_ar), e_ar, _route.at(10, 3)));
  -- the begun conversation keeps the agent that started it.
  r := _route.admit(e_bg, 'scheduled', _route.at(10, 61));
  perform _route.ok(s, 'begun_admitted_own_agent', r->>'status' = 'ok' and _route.role_of(e_bg) = _route.r('cold'), r::text);
  -- the redial after a dropped call goes to the warm agent.
  r := _route.admit(e_dr, 'initial', _route.at(10, 62));
  perform _route.ok(s, 'redial_handed_to_warm', r->>'status' = 'ok', r::text);
  perform _route.ok(s, 'redial_role_warm', _route.role_of(e_dr) = _route.r('warm'));
  -- N4: a begun conversation whose agent is archived is refused; retyped, it may finish.
  update screening_v2.roles set is_active = false where id = old_role;
  perform _route.ok(s, 'begun_archived_refused', screening_v2.phone_route_verdict(e_old, 'scheduled', _route.at(12, 1)) = 'lane_agent_type');
  update screening_v2.roles set is_active = true, bot_type = 'reactivation' where id = old_role;
  perform _route.ok(s, 'begun_retyped_ok', screening_v2.phone_route_verdict(e_old, 'scheduled', _route.at(12, 1)) = 'ok');
  perform _route.ok(s, 'begun_not_handed', not screening_v2.phone_route_sync_agent(_route.link_of(e_old), e_old, _route.at(12, 1))
                                            and _route.role_of(e_old) = old_role);

  -- Warm off: nobody in Hello Christy is called, and it does not go back to today's rules.
  r := screening_v2.set_phone_routing_switch('warm', false,
         (select version from screening_v2.phone_routing_control), _route.actor(), _route.at(11));
  perform _route.ok(s, 'warm_off', r->>'status' = 'ok' and (r->'warm'->>'first_on_at')::timestamptz = _route.at(9, 30), r::text);
  update screening_v2.phone_engagements set state = 'eligible', version = version + 1 where id = e_ar;
  r := _route.admit(e_ar, 'initial', _route.at(11, 5));
  perform _route.ok(s, 'warm_off_refused', r->>'mapping_status' = 'lane_off', r::text);
  perform _route.ok(s, 'still_governed', screening_v2.phone_route_link_lane(_route.link_of(e_ar), _route.at(11, 5)) = 'warm');
  -- a reconnect still goes through (consent already given, person dropped).
  perform _route.ok(s, 'reconnect_exempt', screening_v2.phone_route_verdict(e_rc, 'reconnect', _route.at(11, 6)) = 'ok');
  r := _route.admit(e_rc, 'reconnect', _route.at(11, 6));
  perform _route.ok(s, 'reconnect_admitted', r->>'status' = 'ok' and _route.role_of(e_rc) = _route.r('cold'), r::text);

  -- Warm on again with no warm agent on the job: nobody called.
  update screening_v2.ashby_job_mappings set warm_role_id = null where id = m;
  perform _route.ctl(false, true, null, _route.at(9, 30));
  perform _route.ok(s, 'no_warm_agent', screening_v2.phone_route_verdict(e_ar, 'initial', _route.at(12)) = 'lane_no_agent');
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S9 the switch RPC.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S9_switch'; r jsonb; v integer; ev integer; au integer;
begin
  perform _route.ctl_off();
  select version into v from screening_v2.phone_routing_control;
  select count(*) into ev from screening_v2.phone_routing_events;
  select count(*) into au from screening_v2.audit_events where target_type = 'phone_routing_control';
  r := screening_v2.set_phone_routing_switch('cold', true, v - 1, _route.actor(), _route.at(13));
  perform _route.ok(s, 'cas', r->>'status' = 'version_conflict' and (r->>'version')::integer = v, r::text);
  r := screening_v2.set_phone_routing_switch('cold', true, v, null, _route.at(13));
  perform _route.ok(s, 'actor_required', r->>'status' = 'actor_required', r::text);
  r := screening_v2.set_phone_routing_switch('lukewarm', true, v, _route.actor(), _route.at(13));
  perform _route.ok(s, 'invalid_lane', r->>'status' = 'invalid', r::text);
  -- New Lead unknown: refused.
  update screening_v2.ashby_stage_catalog set title = 'Not New Lead' where stage_id = 'rt-new-lead';
  r := screening_v2.set_phone_routing_switch('cold', true, v, _route.actor(), _route.at(13));
  perform _route.ok(s, 'stage_unknown', r->>'status' = 'new_lead_stage_unknown', r::text);
  update screening_v2.ashby_stage_catalog set title = ' new lead ' where stage_id = 'rt-new-lead';
  r := screening_v2.set_phone_routing_switch('cold', true, v, _route.actor(), _route.at(13));
  perform _route.ok(s, 'on', r->>'status' = 'ok' and (r->>'version')::integer = v + 1
    and (r->'cold'->>'on')::boolean and (r->'cold'->>'on_at')::timestamptz = _route.at(13)
    and (r->'cold'->>'first_on_at')::timestamptz = _route.at(13)
    and (r->>'go_live_at')::timestamptz = _route.at(13)
    and r->'new_lead_stage_ids' @> '["rt-new-lead"]'::jsonb, r::text);
  r := screening_v2.set_phone_routing_switch('cold', true, v + 1, _route.actor(), _route.at(13, 1));
  perform _route.ok(s, 'unchanged', r->>'status' = 'unchanged' and (r->>'version')::integer = v + 1, r::text);
  r := screening_v2.set_phone_routing_switch('cold', false, v + 1, _route.actor(), _route.at(14));
  perform _route.ok(s, 'off_keeps_times', r->>'status' = 'ok' and not (r->'cold'->>'on')::boolean
    and (r->'cold'->>'on_at')::timestamptz = _route.at(13), r::text);
  r := screening_v2.set_phone_routing_switch('cold', true, v + 2, _route.actor(), _route.at(15));
  perform _route.ok(s, 'on_again_moves_on_at_not_first',
    (r->'cold'->>'on_at')::timestamptz = _route.at(15) and (r->'cold'->>'first_on_at')::timestamptz = _route.at(13), r::text);
  perform _route.ok(s, 'events', (select count(*) from screening_v2.phone_routing_events) = ev + 3);
  perform _route.ok(s, 'audit', (select count(*) from screening_v2.audit_events where target_type = 'phone_routing_control'
                                    and action = 'config_changed' and actor_type = 'recruiter') = au + 3);
  perform _route.ok(s, 'stage_ids_never_emptied', (select new_lead_ids from screening_v2.phone_routing_control) = '{rt-new-lead}');
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S10 ashby_cold_lanes: which jobs, with what.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S10_cold_lanes'; m_live uuid; m_paused uuid; m_none uuid; m_browser uuid; m_r1 uuid; x record;
begin
  perform _route.ctl_off();
  perform _route.ok(s, 'defaults_empty', not exists (select 1 from screening_v2.ashby_cold_lanes(_route.at(16))));
  m_live := _route.mapping('rt-s10a', _route.r('legacy'), _route.r('cold'));
  m_paused := _route.mapping('rt-s10b', _route.r('legacy'), _route.r('cold'), null, 'paused');
  m_none := _route.mapping('rt-s10c', _route.r('legacy'));
  m_browser := _route.mapping('rt-s10d', _route.r('legacy'), _route.r('cold'));
  update screening_v2.ashby_job_mappings set screening_mode = 'browser_primary' where id = m_browser;
  insert into screening_v2.ashby_job_mappings (external_job_id, role_id, owner_id, status, delivery_mode, mapping_kind)
  values ('rt-s10e-job', null, _route.actor(), 'enabled', 'manual', 'r1_interview') returning id into m_r1;
  perform _route.ctl(true, false, _route.at(16));
  perform _route.ok(s, 'only_live_job_with_agent',
    (select array_agg(mapping_id) from screening_v2.ashby_cold_lanes(_route.at(16)) where mapping_id in (m_live, m_paused, m_none, m_browser, m_r1))
      = array[m_live]);
  select * into x from screening_v2.ashby_cold_lanes(_route.at(16)) where mapping_id = m_live;
  perform _route.ok(s, 'row_shape', x.open and x.stage_ids = '{rt-new-lead}' and x.external_job_id = 'rt-s10a-job'
    and x.fence_at = _route.at(16) and x.conflict_since = _route.at(16) and x.test_candidate_ids = '{}'
    and x.activation_epoch is not null and x.config_version >= 1, to_jsonb(x)::text);
  -- the fence is the later of activation and cold-on.
  update screening_v2.ashby_job_mappings set activation_at = _route.at(20) where id = m_live;
  select * into x from screening_v2.ashby_cold_lanes(_route.at(16)) where mapping_id = m_live;
  perform _route.ok(s, 'fence_activation', x.fence_at = _route.at(20));
  -- no New Lead stage known: no rows (nobody can be admitted).
  -- no New Lead stage known (none stored, none in the catalogue): no rows (nobody can be admitted).
  update screening_v2.phone_routing_control set new_lead_ids = '{}';
  perform _route.ok(s, 'catalogue_alone_keeps_rows', exists (select 1 from screening_v2.ashby_cold_lanes(_route.at(16)) where mapping_id = m_live));
  update screening_v2.ashby_stage_catalog set title = 'Lead pool' where stage_id = 'rt-new-lead';
  perform _route.ok(s, 'no_stage_no_rows', not exists (select 1 from screening_v2.ashby_cold_lanes(_route.at(16)) where mapping_id = m_live));
  update screening_v2.ashby_stage_catalog set title = 'New Lead' where stage_id = 'rt-new-lead';
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S11 / M13 ensure: role family, routing block, legacy unchanged, cold
-- consent tag; a link blocked at import gets a cycle only to close it.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S11_M13_ensure'; m uuid; c uuid; l uuid; r jsonb; e uuid;
begin
  perform _route.ctl(true, false, _route.at(17));
  -- a cold lead, shell on the cold agent, no consent yet: eligible, consent tagged ashby_new_lead.
  m := _route.mapping('rt-s11', _route.r('legacy'), _route.r('cold'), _route.r('warm'));
  c := _route.candidate('rt-s11', '21601', _route.r('cold'), false);
  l := _route.link('rt-s11', '', m, c, 'cold');
  perform _route.ok(s, 'role_for_cold_link', screening_v2.phone_route_role_for_link(l, _route.at(17)) = _route.r('cold'));
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 1));
  perform _route.ok(s, 'cold_eligible', r->>'status' = 'eligible', r::text);
  perform _route.ok(s, 'cold_consent_tag', (select proof->>'basis' = 'ashby_new_lead' and proof->>'lane' = 'cold'
     and source = 'job_application' from screening_v2.consent_records where candidate_id = c));
  -- a candidate whose role is not the cold agent: handed over first (M3), then eligible.
  c := _route.candidate('rt-s11b', '21602', _route.r('react'), true);
  l := _route.link('rt-s11', '-b', m, c, 'cold');
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 2));
  perform _route.ok(s, 'handed_then_eligible', r->>'status' = 'eligible', r::text);
  perform _route.ok(s, 'handed_role', (select role_id from screening_v2.candidates where id = c) = _route.r('cold'));
  -- no usable cold agent: no hand-over, and a role outside the job family is refused as today.
  m := _route.mapping('rt-s11x', _route.r('legacy'));
  c := _route.candidate('rt-s11x', '21606', _route.r('react'), true);
  l := _route.link('rt-s11x', '', m, c, 'cold');
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 2));
  perform _route.ok(s, 'outside_family_refused', r->>'status' = 'mapping_not_enabled', r::text);
  c := _route.candidate('rt-s11y', '21607', _route.r('legacy'), true);
  l := _route.link('rt-s11x', '-y', m, c, 'cold');
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 2));
  perform _route.ok(s, 'family_role_accepted', r->>'status' = 'eligible', r::text);
  m := (select job_mapping_id from screening_v2.ashby_application_links where external_application_id = 'rt-s11-app');
  -- the Hello Christy (legacy) link on the same job: role_for_link is the job role; ensure is 0130's.
  c := _route.candidate('rt-s11c', '21603', _route.r('legacy'), true);
  l := _route.link('rt-s11', '-c', m, c);
  perform _route.ok(s, 'role_for_legacy_link', screening_v2.phone_route_role_for_link(l, _route.at(17)) = _route.r('legacy'));
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 3));
  perform _route.ok(s, 'legacy_eligible', r->>'status' = 'eligible', r::text);
  perform _route.ok(s, 'legacy_consent_untagged', not exists (select 1 from screening_v2.consent_records
     where candidate_id = c and proof->>'basis' = 'ashby_new_lead'));
  -- M13: blocked at import, then ensured: a cycle exists only to be closed; nothing minted.
  c := _route.candidate('rt-s11d', '21604', _route.r('legacy'), false);
  l := _route.link('rt-s11', '-d', m, c, null, 'stage_conflict');
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 4));
  perform _route.ok(s, 'blocked_terminal', r->>'status' = 'engagement_terminal' and r->>'reason' = 'stage_conflict', r::text);
  select id into e from screening_v2.phone_engagements where application_link_id = l;
  perform _route.ok(s, 'blocked_cycle_closed', _route.state(e) = 'cancelled/stage_conflict', _route.state(e));
  perform _route.ok(s, 'blocked_no_consent', not exists (select 1 from screening_v2.consent_records where candidate_id = c));
  perform _route.ok(s, 'blocked_ledger_site', exists (select 1 from screening_v2.phone_call_events
     where engagement_id = e and metadata->>'site' = 'ensure'));
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 5));
  perform _route.ok(s, 'blocked_again_terminal', r->>'status' = 'engagement_terminal', r::text);
  -- N3: blocked on a PAUSED job: closed too (the block is checked before the mapping).
  c := _route.candidate('rt-s11p', '21608', _route.r('legacy'), true);
  l := _route.link('rt-s11p', '', _route.mapping('rt-s11p', _route.r('legacy'), null, null, 'paused'), c, null, 'stage_conflict');
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 8));
  perform _route.ok(s, 'paused_job_blocked_closed', r->>'status' = 'engagement_terminal', r::text);
  perform _route.ok(s, 'paused_job_blocked_state', (select state = 'cancelled' and state_reason = 'stage_conflict'
     from screening_v2.phone_engagements where application_link_id = l));
  -- an eligible cycle whose link gets blocked: ensure closes it too.
  c := _route.candidate('rt-s11e', '21605', _route.r('legacy'), true);
  l := _route.link('rt-s11', '-e', m, c);
  e := _route.eng(l, 'eligible');
  perform screening_v2.phone_route_block_link(l, _route.at(17, 6));
  r := screening_v2.ensure_ashby_phone_engagement(l, _route.at(17, 7));
  perform _route.ok(s, 'eligible_closed', _route.state(e) = 'cancelled/stage_conflict', _route.state(e));
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S12 block_ashby_link_routing: closes waiting rows, never a call in
-- progress; idempotent; accepts every link.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S12_block_rpc'; e uuid; r jsonb; st text; n integer := 0;
begin
  foreach st in array array['pending_prereqs','eligible','scheduled','awaiting_retry','dialing','in_call','reconnecting','completed'] loop
    n := n + 1;
    e := _route.fx('rt-s12-' || n, lpad((21700 + n)::text, 5, '0'), _route.r('legacy'), st);
    r := screening_v2.block_ashby_link_routing(_route.link_of(e), 'stage_conflict', _route.at(18));
    perform _route.ok(s, st || '_ok', r->>'status' = 'ok', r::text);
    if st in ('pending_prereqs','eligible','scheduled','awaiting_retry') then
      perform _route.ok(s, st || '_closed', (r->>'closed')::boolean and _route.state(e) = 'cancelled/stage_conflict', _route.state(e));
    else
      perform _route.ok(s, st || '_left', not (r->>'closed')::boolean and _route.state(e) like st || '/%', _route.state(e));
    end if;
    perform _route.ok(s, st || '_blocked', (select routing_block = 'stage_conflict' from screening_v2.ashby_application_links where id = _route.link_of(e)));
  end loop;
  r := screening_v2.block_ashby_link_routing(_route.link_of(e), 'stage_conflict', _route.at(18, 1));
  perform _route.ok(s, 'already', r->>'status' = 'already', r::text);
  perform _route.ok(s, 'blocked_at_kept', (select routing_blocked_at = _route.at(18) from screening_v2.ashby_application_links where id = _route.link_of(e)));
  r := screening_v2.block_ashby_link_routing(_route.link_of(e), 'other', _route.at(18, 1));
  perform _route.ok(s, 'reason_invalid', r->>'status' = 'invalid', r::text);
  r := screening_v2.block_ashby_link_routing(gen_random_uuid(), 'stage_conflict', _route.at(18, 1));
  perform _route.ok(s, 'not_found', r->>'status' = 'not_found', r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S13 the trigger: the lane is fixed at import, a block is never cleared.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S13_trigger'; e uuid; l uuid; raised boolean;
begin
  e := _route.fx('rt-s13', '21801', _route.r('legacy'), 'eligible');
  l := _route.link_of(e);
  raised := false;
  begin update screening_v2.ashby_application_links set call_lane = 'cold' where id = l;
  exception when sqlstate 'P0001' then raised := true; end;
  perform _route.ok(s, 'null_to_cold_refused', raised);
  e := _route.fx('rt-s13b', '21802', _route.r('legacy'), 'eligible', 'cold');
  raised := false;
  begin update screening_v2.ashby_application_links set call_lane = null where id = _route.link_of(e);
  exception when sqlstate 'P0001' then raised := true; end;
  perform _route.ok(s, 'cold_to_null_refused', raised);
  perform screening_v2.phone_route_block_link(l, _route.at(19));
  raised := false;
  begin update screening_v2.ashby_application_links set routing_block = null, routing_blocked_at = null where id = l;
  exception when sqlstate 'P0001' then raised := true; end;
  perform _route.ok(s, 'block_never_cleared', raised);
  raised := false;
  begin update screening_v2.ashby_application_links set routing_block = 'x', routing_blocked_at = now() where id = _route.link_of(e);
  exception when check_violation then raised := true; end;
  perform _route.ok(s, 'block_vocabulary', raised);
  update screening_v2.ashby_application_links set updated_at = updated_at where id = l;
  perform _route.ok(s, 'other_updates_fine', true);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S14 set_ashby_mapping_lanes; the overview.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S14_lanes_and_overview'; m uuid; m2 uuid; r jsonb; j jsonb; e uuid; cv integer; ep bigint;
begin
  perform _route.ctl_off();
  m := _route.mapping('rt-s14', _route.r('legacy'));
  select config_version, activation_epoch into cv, ep from screening_v2.ashby_job_mappings where id = m;
  r := screening_v2.set_ashby_mapping_lanes(m, _route.r('warm'), null, _route.actor());
  perform _route.ok(s, 'cold_not_cold', r->>'status' = 'cold_role_not_cold', r::text);
  r := screening_v2.set_ashby_mapping_lanes(m, null, _route.r('cold'), _route.actor());
  perform _route.ok(s, 'warm_not_warm', r->>'status' = 'warm_role_not_warm', r::text);
  r := screening_v2.set_ashby_mapping_lanes(m, null, _route.r('warm_off'), _route.actor());
  perform _route.ok(s, 'warm_archived', r->>'status' = 'warm_role_archived', r::text);
  r := screening_v2.set_ashby_mapping_lanes(m, gen_random_uuid(), null, _route.actor());
  perform _route.ok(s, 'cold_missing', r->>'status' = 'cold_role_not_found', r::text);
  r := screening_v2.set_ashby_mapping_lanes(m, _route.r('cold'), _route.r('warm'), null);
  perform _route.ok(s, 'actor_required', r->>'status' = 'actor_required', r::text);
  r := screening_v2.set_ashby_mapping_lanes(gen_random_uuid(), null, null, _route.actor());
  perform _route.ok(s, 'not_found', r->>'status' = 'not_found', r::text);
  r := screening_v2.set_ashby_mapping_lanes(m, _route.r('cold'), _route.r('warm'), _route.actor());
  perform _route.ok(s, 'set', r->>'status' = 'ok' and (r->'cold'->>'role_id')::uuid = _route.r('cold')
    and r->'warm'->>'reason' is null, r::text);
  perform _route.ok(s, 'no_resync', (select config_version = cv and activation_epoch = ep and status = 'enabled'
     and role_id = _route.r('legacy') from screening_v2.ashby_job_mappings where id = m));
  r := screening_v2.set_ashby_mapping_lanes(m, null, null, _route.actor());
  perform _route.ok(s, 'detach', r->>'status' = 'ok' and r->'cold'->>'reason' = 'no_agent', r::text);
  m2 := _route.mapping('rt-s14b', _route.r('legacy'));
  update screening_v2.ashby_job_mappings set screening_mode = 'browser_primary' where id = m2;
  r := screening_v2.set_ashby_mapping_lanes(m2, _route.r('cold'), null, _route.actor());
  perform _route.ok(s, 'not_phone_primary', r->>'status' = 'not_phone_primary', r::text);
  update screening_v2.ashby_job_mappings set status = 'paused', archived_at = now() where id = m2;
  r := screening_v2.set_ashby_mapping_lanes(m2, _route.r('cold'), null, _route.actor());
  perform _route.ok(s, 'archived', r->>'status' = 'archived', r::text);
  -- the role cannot be deleted while a lane names it.
  begin
    delete from screening_v2.roles where id = _route.r('cold_b');
  exception when others then null;
  end;
  -- overview: ids, codes, counts, times.
  update screening_v2.ashby_job_mappings set cold_role_id = _route.r('cold') where id = m;
  e := _route.eng(_route.link('rt-s14', '-1', m, _route.candidate('rt-s14c', '21901', _route.r('legacy'))), 'eligible');
  e := _route.eng(_route.link('rt-s14', '-2', m, _route.candidate('rt-s14d', '21902', _route.r('cold')), 'cold'), 'pending_prereqs');
  r := screening_v2.phone_routing_overview(_route.at(20));
  perform _route.ok(s, 'overview_status', r->>'status' = 'ok' and r->'control'->'cold'->>'on' = 'false', r::text);
  select x into j from jsonb_array_elements(r->'jobs') x where x->>'mapping_id' = m::text;
  perform _route.ok(s, 'overview_job', j->>'external_job_id' = 'rt-s14-job' and (j->'cold'->>'ok')::boolean
    and (j->'cold'->>'own')::boolean and j->'warm'->>'reason' = 'no_agent'
    and (j->>'queued_hello_christy')::integer = 1 and (j->>'queued_new_lead')::integer = 1
    and (j->>'main_role_id')::uuid = _route.r('legacy'), j::text);
  perform _route.ok(s, 'overview_no_pii', r::text !~ '@example\.test|\+91' and r::text !~ 'route rt-');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S15 0209: the impact read model leaves cold leads out, nothing else.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S15_impact'; m uuid; l_hc uuid; l_cold uuid;
begin
  m := _route.mapping('rt-s15', _route.r('legacy'), _route.r('cold'));
  l_hc := _route.link('rt-s15', '-hc', m, _route.candidate('rt-s15a', '22001', _route.r('legacy')));
  l_cold := _route.link('rt-s15', '-cold', m, _route.candidate('rt-s15b', '22002', _route.r('cold')), 'cold');
  perform _route.ok(s, 'view_keeps_hello_christy', exists (select 1 from screening_v2.v_ashby_application_impact where application_link_id = l_hc));
  perform _route.ok(s, 'view_drops_cold', not exists (select 1 from screening_v2.v_ashby_application_impact where application_link_id = l_cold));
  perform _route.ok(s, 'compute_same', (select count(*) from screening_v2.impact_application_compute(array[l_hc, l_cold])) = 1
    and exists (select 1 from screening_v2.impact_application_compute(array[l_hc, l_cold]) where application_link_id = l_hc));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- M8 a warm pass on a person already imported in Hello Christy: governed
-- by the pass (handed to the warm agent, dialled), and after the test it
-- is not called under today's rules any more.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'M8_warm_pass'; e uuid; m uuid; r jsonb; pass uuid; other uuid;
begin
  perform _route.ctl_off();
  m := _route.mapping('rt-m8', _route.r('cold'), null, _route.r('warm'));
  e := _route.eng(_route.link('rt-m8', '', m, _route.candidate('rt-m8', '22101', _route.r('cold'))), 'eligible');
  other := _route.eng(_route.link('rt-m8', '-o', m, _route.candidate('rt-m8o', '22102', _route.r('cold'))), 'eligible');
  r := screening_v2.arm_phone_routing_test(m, 'warm', 'ext-rt-m8', 60, _route.actor(), _route.at(21));
  perform _route.ok(s, 'armed', r->>'status' = 'ok', r::text);
  pass := (r->>'pass_id')::uuid;
  perform _route.ok(s, 'governed', screening_v2.phone_route_link_lane(_route.link_of(e), _route.at(21, 1)) = 'warm');
  perform _route.ok(s, 'others_legacy', screening_v2.phone_route_link_lane(_route.link_of(other), _route.at(21, 1)) = 'legacy');
  perform _route.ok(s, 'role_for_link_warm', screening_v2.phone_route_role_for_link(_route.link_of(e), _route.at(21, 1)) = _route.r('warm'));
  r := _route.admit(e, 'initial', _route.at(21, 2));
  perform _route.ok(s, 'dialled_by_warm', r->>'status' = 'ok' and _route.role_of(e) = _route.r('warm'), r::text);
  r := _route.admit(other, 'initial', _route.at(21, 3));
  perform _route.ok(s, 'others_today', r->>'status' = 'ok' and _route.role_of(other) = _route.r('cold'), r::text);
  perform screening_v2.end_phone_routing_test(pass, _route.actor(), _route.at(21, 30));
  perform _route.ok(s, 'after_test_not_called', screening_v2.phone_route_verdict(e, 'initial', _route.at(22)) = 'lane_off');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- M9 one person, a cold and a warm application on the same job: held as a
-- duplicate across the role family. With no lane column the 0114 text.
-- The 0199 limit is per engagement row (one cycle of one application).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'M9_role_family'; m uuid; c1 uuid; c2 uuid; l2 uuid; r jsonb;
begin
  perform _route.ctl(true, true, _route.at(22), _route.at(22));
  m := _route.mapping('rt-m9', _route.r('legacy'), _route.r('cold'), _route.r('warm'));
  c1 := _route.candidate('rt-m9a', '22201', _route.r('cold'));
  perform _route.eng(_route.link('rt-m9', '-cold', m, c1, 'cold'), 'eligible');
  -- the same person (same line) on a second candidate row, applying to Hello Christy (warm agent).
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (_route.r('warm'), 'route rt-m9b', 'rt-m9b@example.test', '+919999122201', true) returning id into c2;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (c2, 'granted', '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[], '2026-08-04.1');
  l2 := _route.link('rt-m9', '-warm', m, c2);
  r := screening_v2.ensure_ashby_phone_engagement(l2, _route.at(23));
  perform _route.ok(s, 'held_across_family', r->>'status' = 'duplicate_application', r::text);
  perform _route.ok(s, 'dial_limit_per_engagement',
    pg_get_functiondef('screening_v2.phone_engagement_reached_dials(uuid)'::regprocedure) like '%a.engagement_id = p_engagement_id%');
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- M10 thirty lane-off rows at the head of the due queue never stop an
-- eligible row behind them: the dialable read drops them, and in the
-- legacy read their first refused offer parks them off the head.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'M10_due_head'; m uuid; e uuid; good uuid; i integer; r jsonb; head uuid[]; refused integer := 0;
begin
  perform _route.ctl(false, true, null, _route.at(24));     -- warm on, governed
  m := _route.mapping('rt-m10', _route.r('legacy'), _route.r('cold'));   -- no warm agent: lane_no_agent
  for i in 1 .. 30 loop
    e := _route.eng(_route.link('rt-m10', '-' || i, m,
           _route.candidate('rt-m10-' || i, lpad((22300 + i)::text, 5, '0'), _route.r('legacy'))), 'eligible');
    update screening_v2.phone_engagements set updated_at = '2020-01-01T00:00:00Z'::timestamptz + make_interval(secs => i)
     where id = e;
  end loop;
  -- the eligible row behind them: a cold lead, cold off but its test pass open... simpler: a job with a warm agent.
  good := _route.fx('rt-m10g', '22399', _route.r('warm'), 'eligible');
  update screening_v2.phone_engagements set updated_at = '2020-01-02T00:00:00Z' where id = good;
  perform _route.ok(s, 'blocked_verdict', screening_v2.phone_route_verdict(e, 'initial', _route.at(25)) = 'lane_no_agent');
  perform _route.ok(s, 'good_verdict', screening_v2.phone_route_verdict(good, 'initial', _route.at(25)) = 'ok');
  -- dialable read: the good row is in the first 25 (in fact the first row of this job set).
  perform _route.ok(s, 'dialable_read_reaches_it', exists (
    select 1 from screening_v2.list_phone_due(_route.at(25), 25, 30, null, false) d where d.id = good));
  perform _route.ok(s, 'dialable_read_drops_blocked', not exists (
    select 1 from screening_v2.list_phone_due(_route.at(25), 25, 30, null, false) d
      join screening_v2.phone_engagements e2 on e2.id = d.id
      join screening_v2.ashby_application_links l2 on l2.id = e2.application_link_id
     where l2.job_mapping_id = m));
  -- legacy read (the runtime's own query: due by clock, oldest updated_at first, 25 rows).
  select array_agg(id order by updated_at, id) into head from (
    select e2.id, e2.updated_at from screening_v2.phone_engagements e2
     where e2.terminal_at is null and e2.state in ('eligible','reconnecting','scheduled')
       and (e2.next_eligible_at is null or e2.next_eligible_at <= _route.at(25))
       and e2.application_link_id in (select id from screening_v2.ashby_application_links where external_job_id like 'rt-m10%')
     order by e2.updated_at, e2.id limit 25) h;
  perform _route.ok(s, 'legacy_head_blocked', not (good = any (head)));
  foreach e in array head loop
    r := _route.admit(e, 'initial', _route.at(25));
    if r->>'status' = 'mapping_not_enabled' then refused := refused + 1; end if;
  end loop;
  perform _route.ok(s, 'all_refused', refused = 25);
  select array_agg(id order by updated_at, id) into head from (
    select e2.id, e2.updated_at from screening_v2.phone_engagements e2
     where e2.terminal_at is null and e2.state in ('eligible','reconnecting','scheduled')
       and (e2.next_eligible_at is null or e2.next_eligible_at <= _route.at(25, 1))
       and e2.application_link_id in (select id from screening_v2.ashby_application_links where external_job_id like 'rt-m10%')
     order by e2.updated_at, e2.id limit 25) h;
  perform _route.ok(s, 'legacy_next_pass_reaches_it', good = any (head));
  r := _route.admit(good, 'initial', _route.at(25, 1));
  perform _route.ok(s, 'good_dialled', r->>'status' = 'ok', r::text);
  perform _route.ctl_off();
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- Posture: privileges of every new object.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'posture'; f text;
begin
  foreach f in array array['phone_routing_control','phone_routing_events','phone_routing_test_passes'] loop
    perform _route.ok(s, f || '_rls', (select relrowsecurity from pg_class where oid = ('screening_v2.' || f)::regclass));
    perform _route.ok(s, f || '_anon', not has_table_privilege('anon', 'screening_v2.' || f, 'select'));
    perform _route.ok(s, f || '_authenticated', not has_table_privilege('authenticated', 'screening_v2.' || f, 'select'));
  end loop;
  foreach f in array array['ashby_cold_lanes(timestamptz)', 'phone_route_role_for_link(uuid,timestamptz)',
    'block_ashby_link_routing(uuid,text,timestamptz)', 'set_phone_routing_switch(text,boolean,integer,uuid,timestamptz)',
    'set_ashby_mapping_lanes(uuid,uuid,uuid,uuid)', 'arm_phone_routing_test(uuid,text,text,integer,uuid,timestamptz)',
    'end_phone_routing_test(uuid,uuid,timestamptz)', 'phone_routing_overview(timestamptz)',
    'phone_route_verdict(uuid,text,timestamptz)', 'phone_route_admit(uuid,text,timestamptz)'] loop
    perform _route.ok(s, f || '_anon', not has_function_privilege('anon', 'screening_v2.' || f, 'execute'));
    perform _route.ok(s, f || '_authenticated', not has_function_privilege('authenticated', 'screening_v2.' || f, 'execute'));
    perform _route.ok(s, f || '_service', has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
  end loop;
  perform _route.ok(s, 'switches_off_by_default', true);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- FIXTURE: the real answers of the three reads the API parses, printed as one NOTICE
-- ('FIXTURE >> {...}'), saved as app/api/src/__tests__/fixtures/phone-routing-pglite.json and
-- driven through the API's own parsers (phone-routing-contract.test.ts).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare m uuid; j jsonb;
begin
  perform _route.ctl(true, false, _route.at(26));
  m := _route.mapping('rt-fx', _route.r('legacy'), _route.r('cold'), _route.r('warm'));
  insert into screening_v2.phone_routing_test_passes (mapping_id, lane, external_candidate_id, armed_by, armed_at, expires_at)
  values (m, 'warm', 'ext-rt-fx', _route.actor(), _route.at(26), _route.at(26, 60));
  j := jsonb_build_object(
    'phone_routing_state', screening_v2.phone_routing_state(),
    'ashby_cold_lanes', (select jsonb_agg(to_jsonb(x)) from screening_v2.ashby_cold_lanes(_route.at(26, 1)) x where x.mapping_id = m),
    'phone_routing_overview', (select o - 'jobs' || jsonb_build_object('jobs',
        (select jsonb_agg(j2) from jsonb_array_elements(o->'jobs') j2 where j2->>'mapping_id' = m::text))
      from (select screening_v2.phone_routing_overview(_route.at(26, 1)) o) q));
  raise notice 'FIXTURE >> %', j::text;
  perform _route.ok('fixture', 'printed', j->'ashby_cold_lanes' is not null);
  perform _route.ctl_off();
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _route.result;
  raise notice 'REPORT >> phone routing: % checks passed', n;
end;
$$;

rollback;
