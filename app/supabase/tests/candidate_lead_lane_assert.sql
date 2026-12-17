-- 0218: cold and warm leads on the Candidates page, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   L1 posture: candidate_lead_lanes executable by service_role only; the rule and the filter helper by no
--      API role; no candidate_list_facts column holds a lane.
--   L2 the rule: the newest Ashby link decides (updated_at, then the lowest id); cold = call_lane cold;
--      warm = any other screening link; null = no link or a public R1 booking import.
--   L3 the `lead` filter: absent or null is none; cold | warm; anything else refused (22023), by the page too.
--   L4 the reads: every row carries lead_lane; the lane filter (rows, total, the walk); the lane counts are
--      over every filter but the lane (a group filter moves them, the lane filter does not); the eight group
--      counts take the lane filter and add up to the list's total; under a lane filter the scope counts
--      come from the facts and agree with the list; lead_ready on page, facets and the walk; the Dashboard.
--
-- Rows are made up ("Lane candidate N"). Every count is scoped to this test's own job.

begin;

create schema _lane_tests;
create table _lane_tests.passed (label text primary key);

create function _lane_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'LEAD LANE FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _lane_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _lane_tests.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _lane_tests.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'LEAD LANE FAIL: % (accepted)', p_label;
end;
$$;

create function _lane_tests.cid(n integer) returns uuid language sql immutable as $$
  select ('0f9a0000-0000-4000-8100-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _lane_tests.lid(n integer) returns uuid language sql immutable as $$
  select ('0f9a0000-0000-4000-8200-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _lane_tests.lane(n integer) returns text language sql as $$
  select coalesce(screening_v2.candidate_lead_lane(_lane_tests.cid(n)), 'null')
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery), on the test job.
create function _lane_tests.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', '0f9a0000-0000-4000-8000-0000000000e1', 'job_state', null,
           'review', null, 'rubric', '[]'::jsonb, 'ta', '[]'::jsonb, 'groups', '[]'::jsonb, 'added_from', null,
           'added_to', null, 'scored_from', null, 'scored_to', null, 'lead', null, 'terms', '[]'::jsonb,
           'phone_terms', '[]'::jsonb, 'whole_phone', null, 'order', 'default') || p_extra
$$;

create function _lane_tests.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.r->>'id'), '') from jsonb_array_elements(v->'rows') e(r)
$$;

create function _lane_tests.eight(f jsonb) returns integer language sql immutable as $$
  select coalesce(sum(e.value::integer), 0)::integer from jsonb_each_text(f->'group') e
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email) values ('0f9a0000-0000-4000-8000-0000000000a1', 'lane-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f9a0000-0000-4000-8000-0000000000b1', 'Lane role');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode)
values ('0f9a0000-0000-4000-8000-0000000000e1', 'lane-job-1', '0f9a0000-0000-4000-8000-0000000000b1',
        '0f9a0000-0000-4000-8000-0000000000a1', 'lane-christy', 'lane-christy', 'enabled', 'manual', 'phone_primary');
insert into screening_v2.ashby_job_mappings (id, external_job_id, owner_id, status, delivery_mode, mapping_kind)
values ('0f9a0000-0000-4000-8000-0000000000e2', 'lane-job-r1', '0f9a0000-0000-4000-8000-0000000000a1', 'enabled', 'manual', 'r1_interview');

-- 201 cold; 202 warm (call_lane null: Hello Christy); 203 no link; 204 a public R1 booking import; 205 older
-- cold, newer warm (the newest decides: warm); 206 older warm, newer cold: cold; 207 two links at one
-- instant, the lower id cold: cold; 208 cold, a Select (for the group counts).
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _lane_tests.cid(n), 'Lane candidate ' || n, 'lane.' || n || '@example.test', 'queued',
       '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1', timestamptz '2026-12-02' + make_interval(mins => n)
  from generate_series(201, 208) n;
insert into screening_v2.ashby_application_links
  (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, intake_type, call_lane, created_at, updated_at)
values
  (_lane_tests.lid(201), 'lane-app-201', _lane_tests.cid(201), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-lead', 'phone_parsing', 'cold', now(), now()),
  (_lane_tests.lid(202), 'lane-app-202', _lane_tests.cid(202), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-christy', 'phone_parsing', null, now(), now()),
  (_lane_tests.lid(204), 'lane-app-204', _lane_tests.cid(204), '0f9a0000-0000-4000-8000-0000000000e2', null, 'r1_public_booking', null, now(), now()),
  (_lane_tests.lid(205), 'lane-app-205', _lane_tests.cid(205), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-lead', 'phone_parsing', 'cold', now() - interval '2 days', now() - interval '2 days'),
  (_lane_tests.lid(250), 'lane-app-250', _lane_tests.cid(205), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-christy', 'phone_parsing', null, now(), now()),
  (_lane_tests.lid(206), 'lane-app-206', _lane_tests.cid(206), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-christy', 'phone_parsing', null, now() - interval '2 days', now() - interval '2 days'),
  (_lane_tests.lid(260), 'lane-app-260', _lane_tests.cid(206), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-lead', 'phone_parsing', 'cold', now(), now()),
  (_lane_tests.lid(207), 'lane-app-207', _lane_tests.cid(207), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-lead', 'phone_parsing', 'cold', timestamptz '2026-12-10', timestamptz '2026-12-10'),
  (_lane_tests.lid(270), 'lane-app-270', _lane_tests.cid(207), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-christy', 'phone_parsing', null, timestamptz '2026-12-10', timestamptz '2026-12-10'),
  (_lane_tests.lid(208), 'lane-app-208', _lane_tests.cid(208), '0f9a0000-0000-4000-8000-0000000000e1', 'lane-lead', 'phone_parsing', 'cold', now(), now());

-- The read model's rows (every one on the test job, so the counts are this test's own).
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, facts_version, source_stamp, source_claimed_at)
select _lane_tests.cid(n), '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
       timestamptz '2026-12-02' + make_interval(mins => n), 'queued', 'queued', 'queued', false, 0,
       case when n = 208 then 70 end, case when n = 208 then 'advance' end, case when n = 208 then 'not_reviewed' end,
       false, timestamptz '2026-12-10', '0f9a0000-0000-4000-8000-0000000000e1',
       case when n = 208 then 'select' else 'in_process' end, case when n = 208 then 'select' else 'in_process' end,
       27, md5(n::text), now()
  from generate_series(201, 208) n;
update screening_v2.candidate_list_facts set review_state = 'not_reviewed', latest_score = 60, latest_recommendation = 'hold'
 where candidate_id in (_lane_tests.cid(201), _lane_tests.cid(206));
delete from screening_v2.candidate_list_dirty;

-- ═══ L1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    perform _lane_tests.ok('L1 ' || r || ' may not execute candidate_lead_lanes',
      not has_function_privilege(r, 'screening_v2.candidate_lead_lanes(uuid[])', 'execute'));
  end loop;
  perform _lane_tests.ok('L1 service_role may execute candidate_lead_lanes',
    has_function_privilege('service_role', 'screening_v2.candidate_lead_lanes(uuid[])', 'execute'));
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    perform _lane_tests.ok('L1 ' || r || ' may not execute the rule',
      not has_function_privilege(r, 'screening_v2.candidate_lead_lane(uuid)', 'execute'));
    perform _lane_tests.ok('L1 ' || r || ' may not execute candidate_list_lead',
      not has_function_privilege(r, 'screening_v2.candidate_list_lead(jsonb)', 'execute'));
  end loop;
  perform _lane_tests.ok('L1 no facts column holds a lane',
    not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                 and table_name = 'candidate_list_facts' and column_name like '%lane%'));
  perform _lane_tests.ok('L1 candidate_lead_lanes is SECURITY DEFINER with a pinned search_path',
    exists (select 1 from pg_proc p where p.oid = 'screening_v2.candidate_lead_lanes(uuid[])'::regprocedure
             and p.prosecdef and exists (select 1 from unnest(p.proconfig) x where x like 'search_path=%')));
end;
$$;

-- ═══ L2 the rule ═══════════════════════════════════════════════════════════
do $$
begin
  perform _lane_tests.ok('L2 a New Lead link is cold', _lane_tests.lane(201) = 'cold', _lane_tests.lane(201));
  perform _lane_tests.ok('L2 a Hello Christy link is warm', _lane_tests.lane(202) = 'warm', _lane_tests.lane(202));
  perform _lane_tests.ok('L2 no link: no lane', _lane_tests.lane(203) = 'null', _lane_tests.lane(203));
  perform _lane_tests.ok('L2 a public R1 booking import: no lane', _lane_tests.lane(204) = 'null', _lane_tests.lane(204));
  perform _lane_tests.ok('L2 the newest link decides (warm over an older cold)', _lane_tests.lane(205) = 'warm', _lane_tests.lane(205));
  perform _lane_tests.ok('L2 the newest link decides (cold over an older warm)', _lane_tests.lane(206) = 'cold', _lane_tests.lane(206));
  perform _lane_tests.ok('L2 at one instant the lowest id decides', _lane_tests.lane(207) = 'cold', _lane_tests.lane(207));
  perform _lane_tests.ok('L2 the batch answers only candidates with a lane',
    (select string_agg(right(l.candidate_id::text, 3) || '=' || l.lead_lane, ',' order by l.candidate_id)
       from screening_v2.candidate_lead_lanes(array(select _lane_tests.cid(n) from generate_series(201, 208) n)
                                               || _lane_tests.cid(201)) l)
    = '201=cold,202=warm,205=warm,206=cold,207=cold,208=cold');
  perform _lane_tests.ok('L2 null and empty input answer nothing',
    not exists (select 1 from screening_v2.candidate_lead_lanes(null))
    and not exists (select 1 from screening_v2.candidate_lead_lanes(array[]::uuid[])));
end;
$$;

-- ═══ L3 the filter ═════════════════════════════════════════════════════════
do $$
begin
  perform _lane_tests.ok('L3 absent and null are none',
    screening_v2.candidate_list_lead('{}'::jsonb) is null and screening_v2.candidate_list_lead('{"lead": null}'::jsonb) is null);
  perform _lane_tests.ok('L3 cold and warm',
    screening_v2.candidate_list_lead('{"lead": "cold"}'::jsonb) = 'cold' and screening_v2.candidate_list_lead('{"lead": "warm"}'::jsonb) = 'warm');
  perform _lane_tests.raises('L3 an unknown lane', $q$select screening_v2.candidate_list_lead('{"lead": "hot"}'::jsonb)$q$, '22023');
  perform _lane_tests.raises('L3 a number', $q$select screening_v2.candidate_list_lead('{"lead": 1}'::jsonb)$q$, '22023');
  perform _lane_tests.raises('L3 an array', $q$select screening_v2.candidate_list_lead('{"lead": ["cold"]}'::jsonb)$q$, '22023');
  perform _lane_tests.raises('L3 the page refuses a bad lane',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _lane_tests.q('{"lead": "Cold"}')), '22023');
  perform _lane_tests.raises('L3 the facets refuse a bad lane',
    format('select screening_v2.candidate_list_facets(%L::jsonb)', _lane_tests.q('{"lead": "x"}')), '22023');
end;
$$;

-- ═══ L4 the reads ══════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  f0 jsonb;
  r jsonb;
begin
  v := screening_v2.candidate_list_page(_lane_tests.q(), 50);
  perform _lane_tests.ok('L4 no filter: the job''s eight rows, lead_ready', (v->>'total')::integer = 8 and (v->>'lead_ready')::boolean, v::text);
  perform _lane_tests.ok('L4 every row carries lead_lane',
    (select count(*) from jsonb_array_elements(v->'rows') e(r) where e.r ? 'lead_lane') = 8);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '204';
  perform _lane_tests.ok('L4 a row with no lane carries null', r->'lead_lane' = 'null'::jsonb, r::text);

  v := screening_v2.candidate_list_page(_lane_tests.q('{"lead": "cold"}'), 50);
  perform _lane_tests.ok('L4 the cold filter', (v->>'total')::integer = 4 and _lane_tests.ids(v) = '201,206,207,208', v::text);
  v := screening_v2.candidate_list_page(_lane_tests.q('{"lead": "warm"}'), 1);
  perform _lane_tests.ok('L4 the warm filter pages', (v->>'total')::integer = 2 and (v->>'has_more')::boolean, v::text);

  f0 := screening_v2.candidate_list_facets(_lane_tests.q());
  perform _lane_tests.ok('L4 the lane counts', f0->'lead' = '{"all": 8, "warm": 2, "cold": 4}'::jsonb and (f0->>'lead_ready')::boolean, (f0->'lead')::text);
  f := screening_v2.candidate_list_facets(_lane_tests.q('{"lead": "cold"}'));
  perform _lane_tests.ok('L4 the lane filter never changes the lane counts', f->'lead' = f0->'lead', (f->'lead')::text);
  perform _lane_tests.ok('L4 under a lane filter the eight add up to the list''s total',
    _lane_tests.eight(f) = 4 and (f->>'group_total')::integer = 4 and (f->'group'->>'select')::integer = 1, f::text);
  perform _lane_tests.ok('L4 under a lane filter the scope counts agree with the list',
    (f->>'total')::integer = 4 and (f->'recommendation'->>'hold')::integer = 2 and (f->'job_state'->>'all')::integer = 4
    and (f->'review'->>'not_reviewed')::integer = 3, f::text);
  f := screening_v2.candidate_list_facets(_lane_tests.q('{"groups": ["select"]}'));
  perform _lane_tests.ok('L4 a group filter moves the lane counts', f->'lead' = '{"all": 1, "warm": 0, "cold": 1}'::jsonb, (f->'lead')::text);

  v := screening_v2.candidate_list_review_next(_lane_tests.q('{"lead": "cold"}'), _lane_tests.cid(201));
  perform _lane_tests.ok('L4 the walk takes the lane filter', v->>'next_id' in (_lane_tests.cid(206)::text, _lane_tests.cid(208)::text)
    and (v->>'others_not_reviewed')::integer = 2 and (v->>'lead_ready')::boolean, v::text);
  v := screening_v2.candidate_list_review_next(_lane_tests.q('{"lead": "warm"}'), _lane_tests.cid(201));
  perform _lane_tests.ok('L4 the warm walk has nobody to go to', v->'next_id' = 'null'::jsonb and not (v->>'current_open')::boolean, v::text);
  v := screening_v2.candidate_dashboard_summary(jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true));
  perform _lane_tests.ok('L4 the Dashboard runs and its recent rows carry lead_lane',
    jsonb_typeof(v->'recent') = 'array' and (jsonb_array_length(v->'recent') = 0 or (v->'recent'->0) ? 'lead_lane'), v::text);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _lane_tests.passed;
  raise notice 'REPORT LEAD LANE: % assertions passed', n;
end;
$$;

rollback;
