-- 0194 (M045 S10b): the rubric filter of the server-side Candidates list, proven on real Postgres.
--
-- Executed by scripts/test-candidate-list-rubric.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). ONE transaction, rolled
-- back; any failed assertion raises and stops psql. The page oracle's rubric cases (every role, ticks
-- combined with status, search, review and sort, the walk) are in candidate_list_reads_assert.sql.
--
-- What it proves:
--   G1 posture: candidate_list_facts.rubric is jsonb, nullable and in no index; the new helpers are
--      executable by no API role.
--   G2 the Rubric group, over the scope only: per metric the counted ratings per level (the current
--      definition only; another role's rubric and a decision-blocked candidate never), rated_total,
--      earlier_version over the offered metrics; null for no job and for a job whose agent has no rubric.
--   G3 the filter: the agent's own rubric, several ticks on one metric any, several metrics all, a null
--      level and an earlier definition never, an unoffered key dropped, no job ignored, a retired metric
--      offered only when the scope holds a counted rating for it; the walk and its count take the ticks.
--   G4 bounds: malformed ticks are refused (22023).
--   G5 the refresher's apply (candidate_list_apply_v2; 0188's apply is left as it was) writes the rubric,
--      refuses one that is not an object, and writes nothing for an unchanged row; a re-scored assessment
--      marks its candidate and changes its source stamp, and so does a backfill with every trigger off; a
--      decision-use block hides a row's ratings at once, before the refresher runs.
--   G6 a scorecard edit (a new active version whose rubric text for one metric differs) is read on the
--      very next call: those ratings leave the counts and the filter and are counted as earlier, with no
--      refresher pass, no dirty mark and no facts row written.
--
-- Rows are made up ("Rubric list role A/B", "Rubric list candidate N"). Every count is scoped to this
-- test's own jobs or role: the database also holds the seed's and other suites' candidates.

begin;

create schema _rub_tests;
create table _rub_tests.passed (label text primary key);

create function _rub_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CANDIDATE LIST RUBRIC FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _rub_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _rub_tests.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _rub_tests.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'CANDIDATE LIST RUBRIC FAIL: % (accepted)', p_label;
end;
$$;

create function _rub_tests.cid(n integer) returns uuid language sql immutable as $$
  select ('0f940000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

-- The ids of a page answer, sorted (the order is the list's; these assertions are about the set).
create function _rub_tests.ids(v jsonb) returns uuid[] language sql immutable as $$
  select coalesce(array_agg((e.r->>'id')::uuid order by e.r->>'id'), array[]::uuid[]) from jsonb_array_elements(v->'rows') e(r)
$$;

create function _rub_tests.set_of(variadic p integer[]) returns uuid[] language sql immutable as $$
  select coalesce(array_agg(_rub_tests.cid(x) order by _rub_tests.cid(x)::text), array[]::uuid[]) from unnest(p) x
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery).
create function _rub_tests.q(p_owner uuid, p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', p_owner, 'staff', true, 'with_phone', p_owner is null, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', null, 'job_state', null, 'review', null, 'rubric', '[]'::jsonb,
           'terms', '[]'::jsonb, 'phone_terms', '[]'::jsonb, 'whole_phone', null, 'order', 'default') || p_extra
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email) values
  ('0f940000-0000-4000-8000-0000000000a1', 'rubric-owner@example.test'),
  ('0f940000-0000-4000-8000-0000000000a2', 'rubric-other@example.test');

insert into screening_v2.roles (id, title) values
  ('0f940000-0000-4000-8000-0000000000b1', 'Rubric list role A'),
  ('0f940000-0000-4000-8000-0000000000b2', 'Rubric list role B');

insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  ('0f940000-0000-4000-8000-0000000000c1', '0f940000-0000-4000-8000-0000000000b1', 1, repeat('a', 64)),
  ('0f940000-0000-4000-8000-0000000000c2', '0f940000-0000-4000-8000-0000000000b1', 2, repeat('b', 64)),
  ('0f940000-0000-4000-8000-0000000000c3', '0f940000-0000-4000-8000-0000000000b1', 3, repeat('c', 64));

-- The definitions: NEW is the library's Communication; OLD an earlier wording of its level 3; EDITED
-- the scorecard edit of G6 (level 2 reworded).
create table _rub_tests.defs (name text primary key, instruction text, rubric jsonb);
insert into _rub_tests.defs
select 'NEW', l.default_instruction, l.rubric from screening_v2.scorecard_metric_library l where l.key = 'communication';
insert into _rub_tests.defs
select 'OLD', d.instruction, jsonb_set(d.rubric, '{3}', to_jsonb('An earlier wording of level three.'::text))
from _rub_tests.defs d where d.name = 'NEW';
insert into _rub_tests.defs
select 'EDITED', d.instruction, jsonb_set(d.rubric, '{2}', to_jsonb('An edited wording of level two.'::text))
from _rub_tests.defs d where d.name = 'NEW';

create function _rub_tests.add_version(p_version uuid, p_rows jsonb) returns void language sql as $$
  insert into screening_v2.role_scorecard_version_metrics
    (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
  select (x->>'id')::uuid, p_version, l.id, l.key, x->>'name',
         coalesce(d.instruction, l.default_instruction), coalesce(d.rubric, l.rubric),
         (x->>'bps')::int, (x->>'ord')::int
  from jsonb_array_elements(p_rows) x
  join screening_v2.scorecard_metric_library l on l.key = x->>'metric'
  left join _rub_tests.defs d on d.name = x->>'def'
$$;

-- A v1: communication OLD + stability; A v2 (active): communication NEW + compensation_fit (stability retired).
select _rub_tests.add_version('0f940000-0000-4000-8000-0000000000c1', '[
  {"id":"0f940000-0000-4000-8000-000000000d11","metric":"communication","name":"Communication","def":"OLD","bps":5000,"ord":0},
  {"id":"0f940000-0000-4000-8000-000000000d12","metric":"stability","name":"Stability","bps":5000,"ord":1}]');
select _rub_tests.add_version('0f940000-0000-4000-8000-0000000000c2', '[
  {"id":"0f940000-0000-4000-8000-000000000d21","metric":"communication","name":"Communication","def":"NEW","bps":6000,"ord":0},
  {"id":"0f940000-0000-4000-8000-000000000d22","metric":"compensation_fit","name":"Compensation fit","bps":4000,"ord":1}]');
update screening_v2.roles set active_scorecard_version_id = '0f940000-0000-4000-8000-0000000000c2'
where id = '0f940000-0000-4000-8000-0000000000b1';

create function _rub_tests.def_of(p_metric uuid) returns text language sql as $$
  select screening_v2.rubric_metric_def(m.instruction, m.rubric)
  from screening_v2.role_scorecard_version_metrics m where m.id = p_metric
$$;

-- Job A (role A, owned by the owner) and job B (role B, which has no scorecard).
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  ('0f940000-0000-4000-8000-0000000000e1', 'rubric-job-a', '0f940000-0000-4000-8000-0000000000b1', '0f940000-0000-4000-8000-0000000000a1',
   'rubric-stage-ai', 'rubric-stage-ta', 'enabled', 'manual', 'phone_primary', null),
  ('0f940000-0000-4000-8000-0000000000e2', 'rubric-job-b', '0f940000-0000-4000-8000-0000000000b2', '0f940000-0000-4000-8000-0000000000a1',
   'rubric-stage-ai', 'rubric-stage-ta', 'enabled', 'manual', 'phone_primary', null);

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _rub_tests.cid(n), 'Rubric list candidate ' || n, 'rubric.list.' || n || '@example.test', 'screened',
       '0f940000-0000-4000-8000-0000000000b1'::uuid,
       case when n = 4 then '0f940000-0000-4000-8000-0000000000a2'::uuid else '0f940000-0000-4000-8000-0000000000a1'::uuid end,
       timestamptz '2026-11-01' + make_interval(mins => n)
  from generate_series(1, 8) n;

-- The ratings (each [level, the fingerprint it was scored under]):
--   1: communication 4, compensation_fit 3          5: ROLE B's rubric, communication 4
--   2: communication 3, compensation_fit null       6: decision-blocked: no rubric
--   3: communication 3 under OLD, compensation_fit 2 7: communication 1, compensation_fit 4
--   4: communication 2, stability 4 (retired; another owner)  8: on job B, communication 3
create table _rub_tests.ratings (n integer primary key, rubric jsonb);
insert into _rub_tests.ratings (n, rubric)
select x.n, case when x.r is null then null else jsonb_build_object('role_id', x.role, 'ratings', x.r) end
from (values
  (1, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(4, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21')),
        'compensation_fit', jsonb_build_array(3, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d22')))),
  (2, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(3, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21')),
        'compensation_fit', jsonb_build_array(null, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d22')))),
  (3, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(3, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d11')),
        'compensation_fit', jsonb_build_array(2, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d22')))),
  (4, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(2, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21')),
        'stability', jsonb_build_array(4, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d12')))),
  (5, '0f940000-0000-4000-8000-0000000000b2', jsonb_build_object(
        'communication', jsonb_build_array(4, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21')))),
  (6, null, null),
  (7, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(1, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21')),
        'compensation_fit', jsonb_build_array(4, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d22')))),
  (8, '0f940000-0000-4000-8000-0000000000b1', jsonb_build_object(
        'communication', jsonb_build_array(3, _rub_tests.def_of('0f940000-0000-4000-8000-000000000d21'))))
) as x(n, role, r);

insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id, rubric,
   facts_version, source_stamp, source_claimed_at)
select c.id, c.role_id, c.owner_id, c.created_at, 'screened', 'screened', 'screened', r.n = 6, 1,
       case when r.n = 6 then null else 50 + r.n end, case when r.n = 6 then null else 'hold' end, 'not_reviewed', false, null,
       case when r.n = 8 then '0f940000-0000-4000-8000-0000000000e2'::uuid else '0f940000-0000-4000-8000-0000000000e1'::uuid end,
       r.rubric, 4, md5(c.id::text), now()
  from screening_v2.candidates c join _rub_tests.ratings r on _rub_tests.cid(r.n) = c.id;
delete from screening_v2.candidate_list_dirty;

-- ═══ G1 posture ════════════════════════════════════════════════════════════
do $$
declare
  f text;
  r text;
begin
  perform _rub_tests.ok('G1 the rubric column is jsonb and nullable',
    exists (select 1 from information_schema.columns
             where table_schema = 'screening_v2' and table_name = 'candidate_list_facts' and column_name = 'rubric'
               and data_type = 'jsonb' and is_nullable = 'YES'));
  perform _rub_tests.ok('G1 the rubric column is in no index',
    not exists (select 1 from pg_index i
                 where i.indrelid = 'screening_v2.candidate_list_facts'::regclass
                   and (exists (select 1 from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any(i.indkey) and a.attname = 'rubric')
                        or pg_get_indexdef(i.indexrelid) like '%rubric%')));
  foreach f in array array['candidate_list_rubric_scope(uuid)', 'candidate_list_rubric_ticks(jsonb,jsonb)',
    'candidate_list_rubric_resolve(jsonb,uuid,uuid,uuid,text)', 'candidate_list_total_sql(integer,boolean,boolean)',
    'candidate_list_where_sql(text,text[],integer,boolean)', 'candidate_list_row_sql()',
    'candidate_list_rubric_group_sql()',
    -- 0198's TA filter parser, revoked like the rubric's (it is read only inside the definer reads).
    'candidate_list_ta(jsonb)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      perform _rub_tests.ok('G1 ' || r || ' may not execute ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;
  perform _rub_tests.ok('G1 the two-argument total of 0191 is gone',
    to_regprocedure('screening_v2.candidate_list_total_sql(integer,boolean)') is null);
  perform _rub_tests.ok('G1 the rubric apply is executable by service_role only',
    has_function_privilege('service_role', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute')
    and not has_function_privilege('anon', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  perform _rub_tests.ok('G1 0188''s apply is left as it was: it does not write the rubric',
    position('rubric' in pg_get_functiondef('screening_v2.candidate_list_apply(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])'::regprocedure)) = 0);
  perform _rub_tests.ok('G1 the assessments trigger was replaced, not dropped: it watches metric_results',
    pg_get_triggerdef((select t.oid from pg_trigger t where t.tgname = 'trg_candidate_list_dirty_upd'
                        and t.tgrelid = 'screening_v2.assessments'::regclass)) like '%metric_results%');
end;
$$;

-- ═══ G2 the Rubric group ═══════════════════════════════════════════════════
do $$
declare
  v jsonb;
  exp jsonb;
begin
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, '{"job_id": "0f940000-0000-4000-8000-0000000000e1"}'));
  exp := jsonb_build_object('role_id', '0f940000-0000-4000-8000-0000000000b1', 'rated_total', 5, 'earlier_version', 1,
    'metrics', jsonb_build_array(
      jsonb_build_object('key', 'communication', 'counts', jsonb_build_array(1, 1, 1, 1)),
      jsonb_build_object('key', 'compensation_fit', 'counts', jsonb_build_array(0, 1, 1, 1)),
      jsonb_build_object('key', 'stability', 'counts', jsonb_build_array(0, 0, 0, 1))));
  perform _rub_tests.ok('G2 the group of job A, every metric in the jobs order, current definitions only', v->'rubric' = exp, (v->'rubric')::text);
  -- The ticks, the other filters and the search never narrow the group.
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, jsonb_build_object('job_id', '0f940000-0000-4000-8000-0000000000e1',
    'statuses', jsonb_build_array('queued'), 'review', 'reviewed', 'terms', jsonb_build_array('zzz'), 'phone_terms', jsonb_build_array(null),
    'rubric', jsonb_build_array(jsonb_build_object('key', 'communication', 'levels', jsonb_build_array(4))))));
  perform _rub_tests.ok('G2 not narrowed by ticks, status, review or search', v->'rubric' = exp, (v->'rubric')::text);
  perform _rub_tests.ok('G2 while the visible count is', (v->>'visible')::integer = 0, v::text);
  v := screening_v2.candidate_list_facets(_rub_tests.q(null));
  perform _rub_tests.ok('G2 no job: null, present', v ? 'rubric' and v->'rubric' = 'null'::jsonb, v::text);
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, '{"job_id": "0f940000-0000-4000-8000-0000000000e1", "rubric_group": false}'));
  perform _rub_tests.ok('G2 rubric_group false: the agent only, skipped',
    v->'rubric' = '{"role_id": "0f940000-0000-4000-8000-0000000000b1", "skipped": true}'::jsonb, (v->'rubric')::text);
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, '{"job_id": "0f940000-0000-4000-8000-0000000000e1", "rubric_group": true}'));
  perform _rub_tests.ok('G2 rubric_group true: the group', v->'rubric' = exp, (v->'rubric')::text);
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, '{"rubric_group": false}'));
  perform _rub_tests.ok('G2 rubric_group false with no job: still null', v->'rubric' = 'null'::jsonb, v::text);
  perform _rub_tests.raises('G2 rubric_group that is not a boolean',
    format('select screening_v2.candidate_list_facets(%L::jsonb)', _rub_tests.q(null, '{"rubric_group": "0"}')), '22023');
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, '{"job_id": "0f940000-0000-4000-8000-0000000000e2"}'));
  perform _rub_tests.ok('G2 a job whose agent has no rubric: null', v->'rubric' = 'null'::jsonb, v::text);
  -- An interviewer's scope leaves out candidate 4 (another owner): stability has no counted rating, is
  -- listed with zeros, and is not offered (so its earlier ratings would not count either).
  v := screening_v2.candidate_list_facets(_rub_tests.q('0f940000-0000-4000-8000-0000000000a1', '{"job_id": "0f940000-0000-4000-8000-0000000000e1"}'));
  perform _rub_tests.ok('G2 the interviewer''s scope',
    v->'rubric'->'rated_total' = '4'::jsonb
    and v->'rubric'->'metrics'->0->'counts' = '[1, 0, 1, 1]'::jsonb
    and v->'rubric'->'metrics'->2->'counts' = '[0, 0, 0, 0]'::jsonb, (v->'rubric')::text);
end;
$$;

-- ═══ G3 the filter ═════════════════════════════════════════════════════════
create function _rub_tests.page(p_owner uuid, p_job text, p_ticks jsonb, p_extra jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select screening_v2.candidate_list_page(_rub_tests.q(p_owner, jsonb_build_object('job_id', p_job, 'rubric', p_ticks) || p_extra), 50, 0)
$$;

do $$
declare
  v jsonb;
  j constant text := '0f940000-0000-4000-8000-0000000000e1';
begin
  v := _rub_tests.page(null, j, '[{"key": "communication", "levels": [3, 4]}]');
  perform _rub_tests.ok('G3 one metric, two levels: either, the current definition, the agent''s own rubric',
    _rub_tests.ids(v) = _rub_tests.set_of(1, 2) and (v->>'total')::integer = 2, v::text);
  v := _rub_tests.page(null, j, '[{"key": "communication", "levels": [3, 4]}, {"key": "compensation_fit", "levels": [3, 4]}]');
  perform _rub_tests.ok('G3 two metrics: both (a null level never matches)', _rub_tests.ids(v) = _rub_tests.set_of(1), v::text);
  v := _rub_tests.page(null, j, '[{"key": "compensation_fit", "levels": [1, 2, 3, 4]}]');
  perform _rub_tests.ok('G3 every level: still not a null level', _rub_tests.ids(v) = _rub_tests.set_of(1, 3, 7), v::text);
  v := _rub_tests.page(null, j, '[{"key": "stability", "levels": [4]}]');
  perform _rub_tests.ok('G3 a retired metric the scope holds a rating for', _rub_tests.ids(v) = _rub_tests.set_of(4), v::text);
  v := _rub_tests.page('0f940000-0000-4000-8000-0000000000a1', j, '[{"key": "stability", "levels": [4]}]');
  perform _rub_tests.ok('G3 a retired metric nobody in the scope holds is not offered: the tick is dropped',
    _rub_tests.ids(v) = _rub_tests.set_of(1, 2, 3, 5, 6, 7), v::text);
  v := _rub_tests.page(null, j, '[{"key": "objection_handling", "levels": [1]}]');
  perform _rub_tests.ok('G3 a key the agent does not have is dropped', jsonb_array_length(v->'rows') = 7, v::text);
  -- (Scoped to this test's role: the database may hold other suites' candidates.)
  v := _rub_tests.page(null, null, '[{"key": "communication", "levels": [3]}]', '{"role_id": "0f940000-0000-4000-8000-0000000000b1"}');
  perform _rub_tests.ok('G3 no job: the ticks change nothing', (v->>'total')::integer = 8, v::text);
  v := _rub_tests.page(null, '0f940000-0000-4000-8000-0000000000e2', '[{"key": "communication", "levels": [1]}]');
  perform _rub_tests.ok('G3 a job whose agent has no rubric: nothing to filter', _rub_tests.ids(v) = _rub_tests.set_of(8), v::text);
  v := _rub_tests.page(null, j, '[{"key": "communication", "levels": [3, 4]}]', '{"order": "score_asc"}');
  perform _rub_tests.ok('G3 with a sort (score ascending: 51 then 52)',
    (select array_agg(t.r->>'id' order by t.i) from jsonb_array_elements(v->'rows') with ordinality t(r, i))
    = array[_rub_tests.cid(1)::text, _rub_tests.cid(2)::text], v::text);
  perform _rub_tests.ok('G3 every row carries its rubric (null when blocked)',
    (select bool_and(r ? 'rubric') from jsonb_array_elements(_rub_tests.page(null, j, '[]')->'rows') r)
    and (select r->'rubric' from jsonb_array_elements(_rub_tests.page(null, j, '[]')->'rows') r where r->>'id' = _rub_tests.cid(6)::text) = 'null'::jsonb);
  -- The visible count and the walk take the ticks.
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, jsonb_build_object('job_id', j,
    'rubric', '[{"key": "communication", "levels": [3, 4]}]'::jsonb)));
  perform _rub_tests.ok('G3 facets: visible and the review counts take the ticks, the scope counts do not',
    (v->>'visible')::integer = 2 and v->'review'->>'not_reviewed' = '2' and (v->>'total')::integer = 7, v::text);
  v := screening_v2.candidate_list_review_next(_rub_tests.q(null, jsonb_build_object('job_id', j,
    'rubric', '[{"key": "communication", "levels": [3, 4]}]'::jsonb)), _rub_tests.cid(2));
  perform _rub_tests.ok('G3 the walk: from 2 to 1, one other',
    v->>'next_id' = _rub_tests.cid(1)::text and (v->>'others_not_reviewed')::integer = 1 and (v->>'current_open')::boolean, v::text);
  v := screening_v2.candidate_list_review_next(_rub_tests.q(null, jsonb_build_object('job_id', j,
    'rubric', '[{"key": "communication", "levels": [3, 4]}]'::jsonb)), _rub_tests.cid(3));
  perform _rub_tests.ok('G3 a candidate the ticks leave out is not open', not (v->>'current_open')::boolean, v::text);
end;
$$;

-- ═══ G4 bounds ═════════════════════════════════════════════════════════════
do $$
declare
  base constant jsonb := _rub_tests.q(null, '{"job_id": "0f940000-0000-4000-8000-0000000000e1"}');
begin
  perform _rub_tests.raises('G4 ticks that are not an array',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', base || '{"rubric": {"communication": [3]}}'), '22023');
  perform _rub_tests.raises('G4 a level outside 1..4',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', base || '{"rubric": [{"key": "communication", "levels": [5]}]}'), '22023');
  perform _rub_tests.raises('G4 no level',
    format('select screening_v2.candidate_list_facets(%L::jsonb)', base || '{"rubric": [{"key": "communication", "levels": []}]}'), '22023');
  perform _rub_tests.raises('G4 a repeated metric',
    format('select screening_v2.candidate_list_facets(%L::jsonb)', base
      || '{"rubric": [{"key": "communication", "levels": [3]}, {"key": "communication", "levels": [4]}]}'), '22023');
  perform _rub_tests.raises('G4 a malformed metric name',
    format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', base || '{"rubric": [{"key": "Bad; drop", "levels": [3]}]}',
      _rub_tests.cid(1)), '22023');
  perform _rub_tests.raises('G4 more than 64 ticks',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', base || jsonb_build_object('rubric',
      (select jsonb_agg(jsonb_build_object('key', 'm' || lpad(n::text, 3, '0'), 'levels', '[1]'::jsonb)) from generate_series(1, 65) n))), '22023');
  perform _rub_tests.raises('G4 a malformed tick is refused even with no job',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', _rub_tests.q(null) || '{"rubric": [{"key": "communication", "levels": ["3"]}]}'), '22023');
end;
$$;

-- ═══ G5 the refresher's writes and a re-scored assessment ════════════════════════
do $$
declare
  v_claim jsonb;
  v_row jsonb;
  v jsonb;
  v_new constant jsonb := '{"role_id": "0f940000-0000-4000-8000-0000000000b1", "ratings": {"communication": [2, "abcdefabcdef"]}}';
  v_stamp text;
  v_updated timestamptz;
begin
  perform screening_v2.candidate_list_mark_dirty(array[_rub_tests.cid(1)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _rub_tests.cid(1);
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || jsonb_build_object('rubric', v_new)));
  perform _rub_tests.ok('G5 apply writes a changed rubric', (v->>'written')::integer = 1
    and (select rubric from screening_v2.candidate_list_facts where candidate_id = _rub_tests.cid(1)) = v_new, v::text);

  perform screening_v2.candidate_list_mark_dirty(array[_rub_tests.cid(1)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _rub_tests.cid(1);
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row));
  perform _rub_tests.ok('G5 an unchanged row is not written', (v->>'written')::integer = 0, v::text);

  perform screening_v2.candidate_list_mark_dirty(array[_rub_tests.cid(1)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _rub_tests.raises('G5 a rubric that is not an object refuses the batch',
    format('select screening_v2.candidate_list_apply_v2(%L::uuid, %L::timestamptz, 4::smallint, %L::jsonb)',
      v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"rubric": "4"}'::jsonb)), '22023');
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || '{"rubric": null}'::jsonb));
  perform _rub_tests.ok('G5 a rubric written as JSON null is stored as null',
    (v->>'written')::integer = 1
    and (select rubric is null from screening_v2.candidate_list_facts where candidate_id = _rub_tests.cid(1)), v::text);
  delete from screening_v2.candidate_list_dirty;

  -- A re-scored assessment (its metric_results updated in place) marks its candidate and moves its stamp.
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values ('0f940000-0000-4000-8000-0000000000f1', _rub_tests.cid(7), '0f940000-0000-4000-8000-0000000000b1',
          'browser', 'livekit', 'rubric-list-1', 'created');
  insert into screening_v2.assessments
    (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
     scoring_status, score_scale_max, overall_score, recommendation, provenance)
  values ('0f940000-0000-4000-8000-0000000000f2', '0f940000-0000-4000-8000-0000000000f1', _rub_tests.cid(7), 2,
          '0f940000-0000-4000-8000-0000000000c2',
          '[{"configMetricId":"0f940000-0000-4000-8000-000000000d21","score":1,"evidenceStatus":"scored"}]', 1, 'complete', 4, 40, 'reject',
          '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"phone-scoring-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb);
  delete from screening_v2.candidate_list_dirty;
  select s.source_stamp into v_stamp from screening_v2.candidate_list_source_stamps(array[_rub_tests.cid(7)]) s;
  select updated_at into v_updated from screening_v2.assessments where id = '0f940000-0000-4000-8000-0000000000f2';
  -- A re-score is its own later transaction; here, a subtransaction (its own transaction id, as a later
  -- transaction has). As a backfill might, it runs with 0004's updated_at trigger off: the stamp must
  -- move anyway (it holds the row's xmin, which every UPDATE changes).
  alter table screening_v2.assessments disable trigger trg_v2_assess_updated;
  begin
    update screening_v2.assessments
       set metric_results = '[{"configMetricId":"0f940000-0000-4000-8000-000000000d21","score":2,"evidenceStatus":"scored"}]'
     where id = '0f940000-0000-4000-8000-0000000000f2';
  exception when others then
    raise;
  end;
  alter table screening_v2.assessments enable trigger trg_v2_assess_updated;
  perform _rub_tests.ok('G5 (that update left updated_at as it was)',
    (select updated_at from screening_v2.assessments where id = '0f940000-0000-4000-8000-0000000000f2') = v_updated, v_updated::text);
  perform _rub_tests.ok('G5 a re-scored assessment marks its candidate',
    exists (select 1 from screening_v2.candidate_list_dirty d where d.candidate_id = _rub_tests.cid(7)));
  perform _rub_tests.ok('G5 and its source stamp moves, though updated_at did not (never skipped as unchanged)',
    (select s.source_stamp from screening_v2.candidate_list_source_stamps(array[_rub_tests.cid(7)]) s) is distinct from v_stamp);
  delete from screening_v2.candidate_list_dirty;
  update screening_v2.assessments set summary = 'a note' where id = '0f940000-0000-4000-8000-0000000000f2';
  perform _rub_tests.ok('G5 an update of nothing the list reads marks nobody',
    not exists (select 1 from screening_v2.candidate_list_dirty d where d.candidate_id = _rub_tests.cid(7)));
  delete from screening_v2.assessments where id = '0f940000-0000-4000-8000-0000000000f2';
  delete from screening_v2.candidate_list_dirty;
  -- Candidate 1's rubric back as seeded.
  update screening_v2.candidate_list_facts f set rubric = r.rubric
    from _rub_tests.ratings r where f.candidate_id = _rub_tests.cid(r.n) and r.n = 1;

  -- A decision-use block hides the row's ratings at once (the facts still hold them until refreshed).
  update screening_v2.candidates set decision_use_blocked_at = now() where id = _rub_tests.cid(1);
  v := _rub_tests.page(null, '0f940000-0000-4000-8000-0000000000e1', '[]');
  perform _rub_tests.ok('G5 a just-blocked candidate''s row carries no ratings before the refresh',
    (select r->'rubric' from jsonb_array_elements(v->'rows') r where r->>'id' = _rub_tests.cid(1)::text) = 'null'::jsonb
    and (select rubric is not null from screening_v2.candidate_list_facts where candidate_id = _rub_tests.cid(1)), v::text);
  update screening_v2.candidates set decision_use_blocked_at = null where id = _rub_tests.cid(1);
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ G6 a scorecard edit is read at once ═════════════════════════════════════════
do $$
declare
  j constant text := '0f940000-0000-4000-8000-0000000000e1';
  v jsonb;
  v_facts_before text;
begin
  select md5(string_agg(to_jsonb(f)::text, ',' order by f.candidate_id)) into v_facts_before
    from screening_v2.candidate_list_facts f where f.candidate_id::text like '0f940000-%';
  v := screening_v2.candidate_list_facets(_rub_tests.q(null, jsonb_build_object('job_id', j)));
  perform _rub_tests.ok('G6 before: communication counted under its definition',
    v->'rubric'->'metrics'->0->'counts' = '[1, 1, 1, 1]'::jsonb and v->'rubric'->'earlier_version' = '1'::jsonb, (v->'rubric')::text);

  -- The edit: version 3, Communication's level 2 reworded, compensation_fit unchanged; it becomes active.
  perform _rub_tests.add_version('0f940000-0000-4000-8000-0000000000c3', '[
    {"id":"0f940000-0000-4000-8000-000000000d31","metric":"communication","name":"Communication","def":"EDITED","bps":6000,"ord":0},
    {"id":"0f940000-0000-4000-8000-000000000d32","metric":"compensation_fit","name":"Compensation fit","bps":4000,"ord":1}]');
  update screening_v2.roles set active_scorecard_version_id = '0f940000-0000-4000-8000-0000000000c3'
   where id = '0f940000-0000-4000-8000-0000000000b1';
  perform _rub_tests.ok('G6 the edit itself marks nobody (asserted before anything is cleared)',
    not exists (select 1 from screening_v2.candidate_list_dirty d));

  v := screening_v2.candidate_list_facets(_rub_tests.q(null, jsonb_build_object('job_id', j)));
  perform _rub_tests.ok('G6 the very next read: communication ratings leave the counts',
    v->'rubric'->'metrics'->0->'counts' = '[0, 0, 0, 0]'::jsonb, (v->'rubric')::text);
  perform _rub_tests.ok('G6 and are counted as earlier (candidates 1, 2, 3, 4, 7)',
    v->'rubric'->'earlier_version' = '5'::jsonb, (v->'rubric')::text);
  perform _rub_tests.ok('G6 the unchanged metric keeps its counts',
    v->'rubric'->'metrics'->1->'counts' = '[0, 1, 1, 1]'::jsonb and v->'rubric'->'metrics'->2->'counts' = '[0, 0, 0, 1]'::jsonb, (v->'rubric')::text);
  v := _rub_tests.page(null, j, '[{"key": "communication", "levels": [1, 2, 3, 4]}]');
  perform _rub_tests.ok('G6 and leave the filter', jsonb_array_length(v->'rows') = 0 and (v->>'total')::integer = 0, v::text);
  v := _rub_tests.page(null, j, '[{"key": "compensation_fit", "levels": [4]}]');
  perform _rub_tests.ok('G6 the unchanged metric still filters', _rub_tests.ids(v) = _rub_tests.set_of(7), v::text);
  perform _rub_tests.ok('G6 with no refresher pass: still no dirty mark after the reads',
    not exists (select 1 from screening_v2.candidate_list_dirty d));
  perform _rub_tests.ok('G6 and no facts row written',
    (select md5(string_agg(to_jsonb(f)::text, ',' order by f.candidate_id)) from screening_v2.candidate_list_facts f
      where f.candidate_id::text like '0f940000-%') = v_facts_before);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _rub_tests.passed;
  raise notice 'CANDIDATE LIST RUBRIC: % assertions passed', n;
end;
$$;

rollback;
