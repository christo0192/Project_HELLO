-- 0183 (M045 rubric filter): read-only functions that let the Candidates list filter by the
-- per-metric ratings of each candidate's latest phone scorecard.
--
-- WHY. Recruiters filter the Candidates page by the AI recommendation and now also by the rating each
-- rubric metric got (Poor / Average / Good / Excellent, 1..4). The ratings live in
-- assessments.metric_results (0088), a jsonb array of {configMetricId, score, evidenceStatus,
-- rationale, evidenceRefs, metric}, about 5 to 8 KB a row. Reading that column for every candidate
-- on every list load would move megabytes; these functions return only {metric_key: score}.
--
-- WHAT. Two STABLE SQL functions, no table, column, row, index or policy change:
--   assessment_rubric(assessments) -> jsonb
--       One assessment row as {"role_id": <uuid>, "scores": {<metric_key>: 1..4 | null}}, or NULL.
--       Only for schema_version = 2 rows scored on the four-level scale (score_scale_max = 4) that
--       name a scorecard_version_id; every other row (v1 dimension scorecards, pre-0093 five-level
--       rows) is NULL, so it can never match a four-level rating. Each result entry is mapped by its
--       configMetricId to the role_scorecard_version_metrics row with THAT id AND the assessment's own
--       scorecard_version_id: exact and immutable (0088 versions cannot be updated), never by name.
--       An entry whose id belongs to another version, or to no metric, is left out. A score that is
--       not an integer 1..4 (insufficient_evidence stores null) is null. role_id is the role that
--       owns the scorecard version, so a rating is only ever read against that role's rubric.
--   assessment_rubrics(uuid[]) -> table(assessment_id, rubric)
--       The same for a bounded list of assessment ids (at most 500 per call; more is an error), for
--       the API's id-batched list read.
--   role_rubric_metrics(uuid[]) -> table(role_id, metric_key, name, weight_bps, display_order, retired)
--       Per role (at most 500 per call): the metrics of its ACTIVE scorecard version in display
--       order (retired = false), then every metric key that only an OLDER version of the role has
--       (retired = true), named and weighted as in the newest version that has it, newest first.
--
-- ACCESS. SECURITY INVOKER, search_path pinned, EXECUTE for service_role only (revoked from public,
-- anon and authenticated). The API calls them with the service role and applies its own role and
-- owner rules before anything leaves.
--
-- WAY BACK. Additive and idempotent (create or replace). Nothing reads them but the new API code,
-- which leaves the rubric fields off when a call fails, so dropping them changes no other behaviour.
set local lock_timeout = '10s';

create or replace function screening_v2.assessment_rubric(p_assessment screening_v2.assessments)
returns jsonb
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select case
    when p_assessment.schema_version = 2
     and p_assessment.score_scale_max = 4
     and p_assessment.scorecard_version_id is not null
     and jsonb_typeof(p_assessment.metric_results) = 'array'
    then (
      select jsonb_build_object(
        'role_id', v.role_id,
        'scores', coalesce((
          select jsonb_object_agg(
                   m.metric_key,
                   case when jsonb_typeof(e -> 'score') = 'number' and (e ->> 'score') in ('1', '2', '3', '4')
                        then to_jsonb((e ->> 'score')::int)
                        else 'null'::jsonb end)
          from jsonb_array_elements(p_assessment.metric_results) as e
          join screening_v2.role_scorecard_version_metrics m
            on m.scorecard_version_id = p_assessment.scorecard_version_id
           and m.id::text = (e ->> 'configMetricId')
          where jsonb_typeof(e) = 'object'
        ), '{}'::jsonb))
      from screening_v2.role_scorecard_versions v
      where v.id = p_assessment.scorecard_version_id
    )
    else null
  end
$$;

comment on function screening_v2.assessment_rubric(screening_v2.assessments) is
  '0183: one assessment as {role_id, scores: {metric_key: 1..4 | null}}; NULL unless schema_version 2 '
  'on the four-level scale. Results map by configMetricId within the row''s own scorecard version only.';

create or replace function screening_v2.assessment_rubrics(p_assessment_ids uuid[])
returns table (assessment_id uuid, rubric jsonb)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
begin
  if coalesce(cardinality(p_assessment_ids), 0) > 500 then
    raise exception 'assessment_rubrics: at most 500 ids per call' using errcode = '22023';
  end if;
  return query
    select a.id, screening_v2.assessment_rubric(a)
    from screening_v2.assessments a
    where a.id = any(p_assessment_ids);
end;
$$;

comment on function screening_v2.assessment_rubrics(uuid[]) is
  '0183: assessment_rubric for at most 500 assessment ids (the Candidates list rubric filter).';

create or replace function screening_v2.role_rubric_metrics(p_role_ids uuid[])
returns table (role_id uuid, metric_key text, name text, weight_bps integer, display_order integer, retired boolean)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
begin
  if coalesce(cardinality(p_role_ids), 0) > 500 then
    raise exception 'role_rubric_metrics: at most 500 roles per call' using errcode = '22023';
  end if;
  return query
    with active as (
      select r.id as role_id, m.metric_key, m.name, m.weight_bps, m.display_order
      from screening_v2.roles r
      join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id
      where r.id = any(p_role_ids)
    ),
    older as (
      select distinct on (v.role_id, m.metric_key)
             v.role_id, m.metric_key, m.name, m.weight_bps, v.version, m.display_order
      from screening_v2.role_scorecard_versions v
      join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = v.id
      where v.role_id = any(p_role_ids)
        and not exists (select 1 from active a where a.role_id = v.role_id and a.metric_key = m.metric_key)
      order by v.role_id, m.metric_key, v.version desc
    )
    select x.role_id, x.metric_key, x.name, x.weight_bps, x.display_order, x.retired
    from (
      select a.role_id, a.metric_key, a.name, a.weight_bps, a.display_order, false as retired,
             0 as tier, 0 as version
      from active a
      union all
      select o.role_id, o.metric_key, o.name, o.weight_bps, o.display_order, true, 1, o.version
      from older o
    ) x
    order by x.role_id, x.tier, x.version desc, x.display_order, x.metric_key;
end;
$$;

comment on function screening_v2.role_rubric_metrics(uuid[]) is
  '0183: per role, the active scorecard''s metrics in display order, then metric keys only older '
  'versions have (retired), named as in the newest version that has them.';

revoke all on function screening_v2.assessment_rubric(screening_v2.assessments) from public, anon, authenticated;
revoke all on function screening_v2.assessment_rubrics(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.role_rubric_metrics(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.assessment_rubric(screening_v2.assessments) to service_role;
grant execute on function screening_v2.assessment_rubrics(uuid[]) to service_role;
grant execute on function screening_v2.role_rubric_metrics(uuid[]) to service_role;

notify pgrst, 'reload schema';
