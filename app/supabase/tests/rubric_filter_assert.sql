-- 0183 (M045 rubric filter): the three read-only scorecard functions, proven on real Postgres.
--
-- Executed by scripts/test-rubric-filter.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back, so no fixture row outlives the run. Any failed assertion raises
-- and stops psql.
--
-- What it proves:
--   * assessment_rubric maps each result by configMetricId within the row's OWN scorecard version:
--     two roles that share metric keys each get their own role_id and ratings; a metric id that
--     belongs to another version (of the same role or another role) is never mapped;
--   * an insufficient-evidence metric (score null), a non-integer and a string score are null;
--   * a pre-0093 five-point row and a schema_version 1 row are NULL as a whole;
--   * assessment_rubrics answers per id, ignores unknown ids and refuses more than 500 ids;
--   * role_rubric_metrics lists the active version's metrics in display order, then the keys only
--     older versions have (retired), named and weighted as in the newest version that has them;
--   * EXECUTE belongs to service_role only (not public, anon or authenticated); each is STABLE,
--     SECURITY INVOKER, with a pinned search_path.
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

-- One statement per version: the exact-weights trigger checks each version as a whole.
-- A v1: communication + stability ("Stability v1"); A v2: communication + stability ("Stability v2");
-- A v3 (active): communication 60% then compensation_fit 40% (stability retired);
-- B v1 (active): profile_relevance 70% first, communication 30% (the shared key).
insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id::uuid, x.version_id::uuid, l.id, l.key, x.name, l.default_instruction, l.rubric, x.bps, x.ord
from (values
  ('0f830000-0000-4000-8000-000000001a11', '0f830000-0000-4000-8000-0000000000a1', 'communication', 'Communication', 5000, 0),
  ('0f830000-0000-4000-8000-000000001a12', '0f830000-0000-4000-8000-0000000000a1', 'stability', 'Stability v1', 5000, 1)
) as x(id, version_id, key, name, bps, ord)
join screening_v2.scorecard_metric_library l on l.key = x.key;

insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id::uuid, x.version_id::uuid, l.id, l.key, x.name, l.default_instruction, l.rubric, x.bps, x.ord
from (values
  ('0f830000-0000-4000-8000-000000001a21', '0f830000-0000-4000-8000-0000000000a2', 'communication', 'Communication', 4000, 0),
  ('0f830000-0000-4000-8000-000000001a22', '0f830000-0000-4000-8000-0000000000a2', 'stability', 'Stability v2', 6000, 1)
) as x(id, version_id, key, name, bps, ord)
join screening_v2.scorecard_metric_library l on l.key = x.key;

insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id::uuid, x.version_id::uuid, l.id, l.key, x.name, l.default_instruction, l.rubric, x.bps, x.ord
from (values
  ('0f830000-0000-4000-8000-000000001a31', '0f830000-0000-4000-8000-0000000000a3', 'communication', 'Communication', 6000, 0),
  ('0f830000-0000-4000-8000-000000001a32', '0f830000-0000-4000-8000-0000000000a3', 'compensation_fit', 'Compensation fit', 4000, 1)
) as x(id, version_id, key, name, bps, ord)
join screening_v2.scorecard_metric_library l on l.key = x.key;

insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id::uuid, x.version_id::uuid, l.id, l.key, x.name, l.default_instruction, l.rubric, x.bps, x.ord
from (values
  ('0f830000-0000-4000-8000-000000001b11', '0f830000-0000-4000-8000-0000000000b1', 'profile_relevance', 'Profile relevance', 7000, 0),
  ('0f830000-0000-4000-8000-000000001b12', '0f830000-0000-4000-8000-0000000000b1', 'communication', 'Communication', 3000, 1)
) as x(id, version_id, key, name, bps, ord)
join screening_v2.scorecard_metric_library l on l.key = x.key;

update screening_v2.roles set active_scorecard_version_id = '0f830000-0000-4000-8000-0000000000a3'
where id = '0f830000-0000-4000-8000-00000000000a';
update screening_v2.roles set active_scorecard_version_id = '0f830000-0000-4000-8000-0000000000b1'
where id = '0f830000-0000-4000-8000-00000000000b';

insert into screening_v2.candidates (id, role_id, name, status) values
  ('0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a', 'Rubric fixture A', 'screened'),
  ('0f830000-0000-4000-8000-0000000cc00b', '0f830000-0000-4000-8000-00000000000b', 'Rubric fixture B', 'screened');

-- One screening session per assessment (assessments carry a session).
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
select ('0f830000-0000-4000-8000-0000000d' || x.tail)::uuid, x.cand::uuid, x.role::uuid, 'browser', 'livekit',
       'rubric-filter-' || x.tail, 'created'
from (values
  ('a001', '0f830000-0000-4000-8000-0000000cc00a', '0f830000-0000-4000-8000-00000000000a'),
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
  -- On A v1: communication 3, stability not enough evidence; plus an entry carrying A v2's stability id
  -- (another version of the same role): never mapped, so v1's own null stability stands.
  ('0f830000-0000-4000-8000-00000000a001', '0f830000-0000-4000-8000-0000000da001', '0f830000-0000-4000-8000-0000000cc00a', 2, '0f830000-0000-4000-8000-0000000000a1',
   '[{"configMetricId":"0f830000-0000-4000-8000-000000001a11","score":3,"evidenceStatus":"scored"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a12","score":null,"evidenceStatus":"insufficient_evidence"},
     {"configMetricId":"0f830000-0000-4000-8000-000000001a22","score":4,"evidenceStatus":"scored"}]',
   3, 'complete', 4, 67, 'advance'),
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

do $$
declare
  v jsonb;
begin
  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a001');
  perform _rubric_tests.ok('A v1 maps its own metrics, null for not enough evidence, never another version''s id',
    v = '{"role_id":"0f830000-0000-4000-8000-00000000000a","scores":{"communication":3,"stability":null}}'::jsonb, v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000a003');
  perform _rubric_tests.ok('A v3 (active) ratings',
    v = '{"role_id":"0f830000-0000-4000-8000-00000000000a","scores":{"communication":4,"compensation_fit":2}}'::jsonb, v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000b001');
  perform _rubric_tests.ok('B shares the communication key with A but keeps its own role and rating',
    v = '{"role_id":"0f830000-0000-4000-8000-00000000000b","scores":{"communication":1,"profile_relevance":4}}'::jsonb, v::text);

  v := _rubric_tests.rubric_of('0f830000-0000-4000-8000-00000000b002');
  perform _rubric_tests.ok('a string or fractional score is null',
    v = '{"role_id":"0f830000-0000-4000-8000-00000000000b","scores":{"communication":null,"profile_relevance":null}}'::jsonb, v::text);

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

-- Role metrics: active first in display order, then retired keys named as their newest version.
do $$
declare
  got text;
begin
  select string_agg(format('%s|%s|%s|%s|%s', right(m.role_id::text, 1), m.metric_key,
                           m.name, m.weight_bps, m.retired), ';' order by m.role_id, ord)
    into got
  from (select r.*, row_number() over () as ord
        from screening_v2.role_rubric_metrics(array['0f830000-0000-4000-8000-00000000000a',
                                                    '0f830000-0000-4000-8000-00000000000b']::uuid[]) r) m;
  perform _rubric_tests.ok('role_rubric_metrics: active in order, then retired from the newest version',
    got = 'a|communication|Communication|6000|f;a|compensation_fit|Compensation fit|4000|f;a|stability|Stability v2|6000|t;'
       || 'b|profile_relevance|Profile relevance|7000|f;b|communication|Communication|3000|f', got);
end;
$$;

-- Grants and shape.
do $$
declare
  fn text;
begin
  foreach fn in array array[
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
    perform _rubric_tests.ok(fn || ': stable, invoker, pinned search_path', exists (
      select 1 from pg_proc p
      where p.oid = fn::regprocedure and p.provolatile = 's' and not p.prosecdef
        and p.proconfig @> array['search_path=pg_catalog, screening_v2']));
  end loop;
end;
$$;

select 'rubric filter assertions: PASS' as result;

rollback;
