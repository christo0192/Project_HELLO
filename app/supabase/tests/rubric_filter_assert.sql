-- 0183 (M045 rubric filter): the four read-only scorecard functions, proven on real Postgres.
--
-- Executed by scripts/test-rubric-filter.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back, so no fixture row outlives the run. Any failed assertion raises
-- and stops psql.
--
-- What it proves:
--   * rubric_metric_def fingerprints a metric DEFINITION (instruction and rubric): whitespace runs in
--     the instruction do not matter, a changed rubric text or instruction does, a weight never enters;
--   * assessment_rubric maps each result by configMetricId within the row's OWN scorecard version:
--     two roles that share metric keys each get their own role_id and ratings; a metric id that
--     belongs to another version (of the same role or another role) is never mapped; each rating
--     carries the fingerprint of the definition it was scored under, so two versions of ONE role
--     whose Communication rubric text differs give different fingerprints, while a version that only
--     changed a weight keeps it;
--   * a level is given only for evidenceStatus 'scored' with an integer 1..4: not enough evidence, a
--     'scored' claim on an insufficient-evidence entry, a non-integer and a string score are null;
--   * a pre-0093 five-point row and a schema_version 1 row are NULL as a whole;
--   * assessment_rubrics answers per id, ignores unknown ids and refuses more than 500 ids;
--   * role_rubric_metrics answers ONE value: the active version's metrics in display order with their
--     active fingerprint, then the keys only older versions have (retired), named, weighted and
--     fingerprinted as in the newest version that has them; it refuses more than 500 roles;
--   * EXECUTE belongs to service_role only (not public, anon or authenticated); each is SECURITY
--     INVOKER with a pinned search_path; the fingerprint is IMMUTABLE, the rest STABLE.
--
-- Rows are made up ("Rubric filter role A/B"). Nothing here reads a real candidate.

begin;

create schema _rubric_tests;

create function _rubric_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'rubric filter FAIL: % (%)', p_label, p_detail;
  end if;
end;
$$;

-- The default-scorecard trigger (0089) would give each new role a version 1 of its own; this test
-- builds every version itself, so the trigger is off for this transaction only.
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into screening_v2.roles (id, title) values
  ('0f830000-0000-4000-8000-00000000000a', 'Rubric filter role A'),
  ('0f830000-0000-4000-8000-00000000000b', 'Rubric filter role B');

insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  ('0f830000-0000-4000-8000-0000000000a1', '0f830000-0000-4000-8000-00000000000a', 1, repeat('1', 64)),
  ('0f830000-0000-4000-8000-0000000000a2', '0f830000-0000-4000-8000-00000000000a', 2, repeat('2', 64)),
  ('0f830000-0000-4000-8000-0000000000a3', '0f830000-0000-4000-8000-00000000000a', 3, repeat('3', 64)),
  ('0f830000-0000-4000-8000-0000000000b1', '0f830000-0000-4000-8000-00000000000b', 1, repeat('4', 64));

-- The definitions. "OLD" is an earlier Communication rubric (as before 0150): its level 3 text differs.
create table _rubric_tests.defs (name text primary key, instruction text, rubric jsonb);
insert into _rubric_tests.defs
select 'NEW', l.default_instruction, l.rubric from screening_v2.scorecard_metric_library l where l.key = 'communication';
insert into _rubric_tests.defs
select 'OLD', d.instruction, jsonb_set(d.rubric, '{3}', to_jsonb('An earlier wording of level three.'::text))
from _rubric_tests.defs d where d.name = 'NEW';

-- One statement per version: the exact-weights trigger checks each version as a whole.
-- A v1: communication on the OLD definition + stability ("Stability v1");
-- A v2: communication on the NEW definition (50%) + stability ("Stability v2", 50%);
-- A v3 (active): communication on the NEW definition, only its weight changed (60%), then
--   compensation_fit 40% (stability retired);
-- B v1 (active): profile_relevance 70% first, communication NEW 30% (the shared key).
create function _rubric_tests.add_version(p_version uuid, p_rows jsonb) returns void language sql as $$
  insert into screening_v2.role_scorecard_version_metrics
    (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
  select (x->>'id')::uuid, p_version, l.id, l.key, x->>'name',
         coalesce(d.instruction, l.default_instruction), coalesce(d.rubric, l.rubric),
         (x->>'bps')::int, (x->>'ord')::int
  from jsonb_array_elements(p_rows) x
  join screening_v2.scorecard_metric_library l on l.key = x->>'metric'
  left join _rubric_tests.defs d on d.name = x->>'def'
$$;

select _rubric_tests.add_version('0f830000-0000-4000-8000-0000000000a1', '[
  {"id":"0f830000-0000-4000-8000-000000001a11","metric":"communication","name":"Communication","def":"OLD","bps":5000,"ord":0},
  {"id":"0f830000-0000-4000-8000-000000001a12","metric":"stability","name":"Stability v1","bps":5000,"ord":1}]');
select _rubric_tests.add_version('0f830000-0000-4000-8000-0000000000a2', '[
  {"id":"0f830000-0000-4000-8000-000000001a21","metric":"communication","name":"Communication","def":"NEW","bps":5000,"ord":0},
  {"id":"0f830000-0000-4000-8000-000000001a22","metric":"stability","name":"Stability v2","bps":5000,"ord":1}]');
select _rubric_tests.add_version('0f830000-0000-4000-8000-0000000000a3', '[
  {"id":"0f830000-0000-4000-8000-000000001a31","metric":"communication","name":"Communication","def":"NEW","bps":6000,"ord":0},
  {"id":"0f830000-0000-4000-8000-000000001a32","metric":"compensation_fit","name":"Compensation fit","bps":4000,"ord":1}]');
select _rubric_tests.add_version('0f830000-0000-4000-8000-0000000000b1', '[
  {"id":"0f830000-0000-4000-8000-000000001b11","metric":"profile_relevance","name":"Profile relevance","bps":7000,"ord":0},
  {"id":"0f830000-0000-4000-8000-000000001b12","metric":"communication","name":"Communication","def":"NEW","bps":3000,"ord":1}]');

update screening_v2.roles set active_scorecard_version_id = '0f830000-0000-4000-8000-0000000000a3'
where id = '0f830000-0000-4000-8000-00000000000a';
update screening_v2.roles set active_scorecard_version_id = '0f830000-0000-4000-8000-0000000000b1'
where id = '0f830000-0000-4000-8000-00000000000b';

-- The fingerprint of one version-metric row, as the functions compute it.
create function _rubric_tests.def_of(p_metric uuid) returns text language sql as $$
  select screening_v2.rubric_metric_def(m.instruction, m.rubric)
  from screening_v2.role_scorecard_version_metrics m where m.id = p_metric
$$;

insert into screening_v2.candidates (id, role_id, name, status) values
  ('0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a', 'Rubric fixture A', 'screened'),
  ('0f830000-0000-4000-8000-0000000cc00b', '0f830000-0000-4000-8000-00000000000b', 'Rubric fixture B', 'screened');

-- One screening session per assessment (assessments carry a session).
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
select ('0f830000-0000-4000-8000-0000000d' || x.tail)::uuid, x.cand::uuid, x.role::uuid, 'browser', 'livekit',
       'rubric-filter-' || x.tail, 'created'
from (values
  ('a001', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a'),
  ('a002', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a'),
  ('a003', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a'),
  ('a005', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a'),
  ('b001', '0f830000-0000-4000-8000-0000000cc00b', '0f830000-0000-4000-8000-00000000000b'),
  ('b002', '0f830000-0000-4000-8000-0000000cc00b', '0f830000-0000-4000-8000-00000000000b'),
  ('c001', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a')
) as x(tail, cand, role);

insert into screening_v2.assessments
  (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
   scoring_status, score_scale_max, overall_score, recommendation, provenance)
select x.id::uuid, x.session_id::uuid, x.candidate_id::uuid, x.schema_version, x.version_id::uuid, x.results::jsonb,
       x.weighted, x.status, x.scale, x.overall, x.rec, '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"phone-scoring-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb
from (values
  -- On A v1 (OLD Communication definition): communication 3, stability not enough evidence; plus an
  -- entry carrying A v2's stability id (another version of the same role): never mapped.
  ('0f830000-0000-4000-8000-00000000a001', '0f830000-0000-4000-8000-0000000da001', '0f830000-0000-4000-8000-0000000cc00a', 2, '0f830000-0000-4000-8000-0000000000a1',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001a11","score":3,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a12","score":null,"evidenceStatus":"insufficient_evidence"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a22","score":4,"evidenceStatus":"scored"}]',
   3, 'complete', 4, 67, 'advance'),
  -- On A v2 (NEW definition, weight 50%): communication 4; stability with a score but an
  -- insufficient_evidence status: null, never trusted.
  ('0f830000-0000-4000-8000-00000000a002', '0f830000-0000-4000-8000-0000000da002', '0f830000-0000-4000-8000-0000000cc00a', 2, '0f830000-0000-4000-8000-0000000000a2',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001a21","score":4,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a22","score":2,"evidenceStatus":"insufficient_evidence"}]',
   4, 'complete', 4, 80, 'advance'),
  -- On A v3 (active): communication 4, compensation_fit 2.
  ('0f830000-0000-4000-8000-00000000a003', '0f830000-0000-4000-8000-0000000da003', '0f830000-0000-4000-8000-0000000cc00a', 2, '0f830000-0000-4000-8000-0000000000a3',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001a31","score":4,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a32","score":2,"evidenceStatus":"scored"}]',
   3.2, 'complete', 4, 73, 'advance'),
  -- On B v1: communication 1, profile_relevance 4; plus an entry carrying ROLE A's communication id
  -- with score 4: never mapped, so B's communication stays 1.
  ('0f830000-0000-4000-8000-00000000b001', '0f830000-0000-4000-8000-0000000db001', '0f830000-0000-4000-8000-0000000cc00b', 2, '0f830000-0000-4000-8000-0000000000b1',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001b12","score":1,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001b11","score":4,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a31","score":4,"evidenceStatus":"scored"}]',
   3.1, 'complete', 4, 70, 'advance'),
  -- On B v1, malformed scores: a string "3" and a fraction 2.5 are both null, never coerced.
  ('0f830000-0000-4000-8000-00000000b002', '0f830000-0000-4000-8000-0000000db002', '0f830000-0000-4000-8000-0000000cc00b', 2, '0f830000-0000-4000-8000-0000000000b1',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001b12","score":"3","evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001b11","score":2.5,"evidenceStatus":"scored"}]',
   2.5, 'complete', 4, 50, 'hold'),
  -- Pre-0093 five-point row on A v3: NULL as a whole.
  ('0f830000-0000-4000-8000-00000000a005', '0f830000-0000-4000-8000-0000000da005', '0f830000-0000-4000-8000-0000000cc00a', 2, '0f830000-0000-4000-8000-0000000000a3',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001a31","score":4,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a32","score":4,"evidenceStatus":"scored"}]',
   4, 'complete', 5, 75, 'advance')
) as x(id, session_id, candidate_id, schema_version, version_id, results, weighted, status, scale, overall, rec);

-- A schema_version 1 row (no scorecard): NULL.
insert into screening_v2.assessments (id, session_id, candidate_id, schema_version, overall_score, recommendation, provenance)
values ('0f830000-0000-4000-8000-00000000c001', '0f830000-0000-4000-8000-0000000dc001',
        '0f830000-0000-4000-8000-0000000cc00a', 1, 80, 'advance', '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"phone-scoring-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb);

create function _rubric_tests.rubric_of(p_id uuid) returns jsonb language sql as $$
  select screening_v2.assessment_rubric(a) from screening_v2.assessments a where a.id = p_id
$$;

-- The fingerprint itself.
do $$
declare
  r jsonb := '{"1":"a","2":"b","3":"c","4":"d"}';
  d text;
begin
  d := screening_v2.rubric_metric_def('Assess the  answer.', r);
  perform _rubric_tests.ok('fingerprint: 12 hex digits', d ~ '^[0-9a-f]{12}$', d);
  perform _rubric_tests.ok('fingerprint: whitespace runs and ends of the instruction do not matter',
    d = screening_v2.rubric_metric_def(E'  Assess the\n answer.  ', r));
  perform _rubric_tests.ok('fingerprint: a changed instruction changes it',
    d <> screening_v2.rubric_metric_def('Assess the answers.', r));
  perform _rubric_tests.ok('fingerprint: a changed rubric text changes it',
    d <> screening_v2.rubric_metric_def('Assess the answer.', jsonb_set(r, '{3}', '"C"')));
  perform _rubric_tests.ok('fingerprint: jsonb key order does not matter',
    d = screening_v2.rubric_metric_def('Assess the answer.', '{"4":"d","3":"c","2":"b","1":"a"}'));
end;
$$;

-- The fingerprints of the fixture's versions.
do $$
begin
  perform _rubric_tests.ok('two versions of ONE role with a different Communication rubric text: the fingerprints differ',
    _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a11') <> _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a31'));
  perform _rubric_tests.ok('a version that changed only the weight keeps the fingerprint',
    _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a21') = _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a31'));
end;
$$;

do $$
declare
  v jsonb;
  d_old text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a11');
  d_new text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a31');
  d_st1 text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a12');
  d_st2 text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a22');
  d_comp text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a32');
  d_prof text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001b11');
  d_bcomm text := _rubric_tests.def_of('0f830000-0000-4000-8000-000000001b12');
begin
  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a001');
  perform _rubric_tests.ok('A v1 maps its own metrics under the OLD definition, null for not enough evidence, never another version''s id',
    v = jsonb_build_object('role_id', '0f830000-0000-4000-8000-00000000000a', 'ratings',
          jsonb_build_object('communication', jsonb_build_array(3, d_old), 'stability', jsonb_build_array(null, d_st1))), v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a002');
  perform _rubric_tests.ok('A v2: the NEW definition''s fingerprint; a score on an insufficient-evidence entry is null',
    v = jsonb_build_object('role_id', '0f830000-0000-4000-8000-00000000000a', 'ratings',
          jsonb_build_object('communication', jsonb_build_array(4, d_new), 'stability', jsonb_build_array(null, d_st2))), v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a003');
  perform _rubric_tests.ok('A v3 (active) ratings',
    v = jsonb_build_object('role_id', '0f830000-0000-4000-8000-00000000000a', 'ratings',
          jsonb_build_object('communication', jsonb_build_array(4, d_new), 'compensation_fit', jsonb_build_array(2, d_comp))), v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000b001');
  perform _rubric_tests.ok('B shares the communication key with A but keeps its own role and rating',
    v = jsonb_build_object('role_id', '0f830000-0000-4000-8000-00000000000b', 'ratings',
          jsonb_build_object('communication', jsonb_build_array(1, d_bcomm), 'profile_relevance', jsonb_build_array(4, d_prof))), v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000b002');
  perform _rubric_tests.ok('a string or fractional score is null',
    v = jsonb_build_object('role_id', '0f830000-0000-4000-8000-00000000000b', 'ratings',
          jsonb_build_object('communication', jsonb_build_array(null, d_bcomm), 'profile_relevance', jsonb_build_array(null, d_prof))), v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a005');
  perform _rubric_tests.ok('a five-point (pre-0093) row is NULL', v is null, coalesce(v::text, 'null'));

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000c001');
  perform _rubric_tests.ok('a schema_version 1 row is NULL', v is null, coalesce(v::text, 'null'));
end;
$$;

-- The batch form: one row per known id, unknown ids ignored, the five-point row present with NULL.
do $$
declare
  n integer;
  v jsonb;
begin
  select count(*) into n from screening_v2.assessment_rubrics(array[
    '0f830000-0000-4000-8000-00000000a003', '0f830000-0000-4000-8000-00000000b001',
    '0f830000-0000-4000-8000-00000000a005', '0f830000-0000-4000-8000-0000000fffff']::uuid[]);
  perform _rubric_tests.ok('assessment_rubrics: one row per known id', n = 3, n::text);

  select r.rubric into v from screening_v2.assessment_rubrics(array['0f830000-0000-4000-8000-00000000b001']::uuid[]) r;
  perform _rubric_tests.ok('assessment_rubrics equals assessment_rubric',
    v = _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000b001'), v::text);

  select count(*) into n from screening_v2.assessment_rubrics(array[]::uuid[]);
  perform _rubric_tests.ok('assessment_rubrics: an empty list answers nothing', n = 0, n::text);

  begin
    perform screening_v2.assessment_rubrics(array(select gen_random_uuid() from generate_series(1, 501)));
    perform _rubric_tests.ok('assessment_rubrics refuses 501 ids', false);
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform screening_v2.role_rubric_metrics(array(select gen_random_uuid() from generate_series(1, 501)));
    perform _rubric_tests.ok('role_rubric_metrics refuses 501 roles', false);
  exception when sqlstate '22023' then
    null;
  end;
end;
$$;

-- Role metrics: ONE value; active first in display order with the active definition, then retired
-- keys named, weighted and fingerprinted as their newest version.
do $$
declare
  got jsonb := screening_v2.role_rubric_metrics(array['0f830000-0000-4000-8000-00000000000a',
                                                      '0f830000-0000-4000-8000-00000000000b',
                                                      '0f830000-0000-4000-8000-0000000fffff']::uuid[]);
  want jsonb := jsonb_build_object(
    '0f830000-0000-4000-8000-00000000000a', jsonb_build_array(
      jsonb_build_object('key', 'communication', 'name', 'Communication', 'weight_bps', 6000, 'retired', false,
                         'def', _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a31')),
      jsonb_build_object('key', 'compensation_fit', 'name', 'Compensation fit', 'weight_bps', 4000, 'retired', false,
                         'def', _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a32')),
      jsonb_build_object('key', 'stability', 'name', 'Stability v2', 'weight_bps', 5000, 'retired', true,
                         'def', _rubric_tests.def_of('0f830000-0000-4000-8000-000000001a22'))),
    '0f830000-0000-4000-8000-00000000000b', jsonb_build_array(
      jsonb_build_object('key', 'profile_relevance', 'name', 'Profile relevance', 'weight_bps', 7000, 'retired', false,
                         'def', _rubric_tests.def_of('0f830000-0000-4000-8000-000000001b11')),
      jsonb_build_object('key', 'communication', 'name', 'Communication', 'weight_bps', 3000, 'retired', false,
                         'def', _rubric_tests.def_of('0f830000-0000-4000-8000-000000001b12'))));
begin
  perform _rubric_tests.ok('role_rubric_metrics: one value, active in order, then retired from the newest version',
    got = want, got::text);
  perform _rubric_tests.ok('role_rubric_metrics: an empty list is an empty object',
    screening_v2.role_rubric_metrics(array[]::uuid[]) = '{}'::jsonb);
end;
$$;

-- Grants and shape.
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'screening_v2.rubric_metric_def(text, jsonb)',
    'screening_v2.assessment_rubric(screening_v2.assessments)',
    'screening_v2.assessment_rubrics(uuid[])',
    'screening_v2.role_rubric_metrics(uuid[])'
  ] loop
    perform _rubric_tests.ok(fn || ': service_role may execute', has_function_privilege('service_role', fn, 'execute'));
    perform _rubric_tests.ok(fn || ': anon may not', not has_function_privilege('anon', fn, 'execute'));
    perform _rubric_tests.ok(fn || ': authenticated may not', not has_function_privilege('authenticated', fn, 'execute'));
    perform _rubric_tests.ok(fn || ': no grant to public', not exists (
      select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      where p.oid = fn::regprocedure and acl.grantee = 0));
    perform _rubric_tests.ok(fn || ': invoker, pinned search_path', exists (
      select 1 from pg_proc p
      where p.oid = fn::regprocedure and not p.prosecdef
        and p.proconfig @> array['search_path=pg_catalog, screening_v2']));
    perform _rubric_tests.ok(fn || ': volatility', exists (
      select 1 from pg_proc p
      where p.oid = fn::regprocedure
        and p.provolatile = case when fn like '%rubric_metric_def%' then 'i' else 's' end));
  end loop;
end;
$$;

select 'rubric filter assertions: PASS' as result;

rollback;
