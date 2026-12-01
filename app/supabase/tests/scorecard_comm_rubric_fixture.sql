-- Pre-0150 world for the communication-rubric migration test. Applied AFTER the
-- real 0088 + 0089 + 0093 (bootstrap role 'Night ops' then holds the default
-- four-level scorecard as its active version 2) and BEFORE 0150.
--
-- Adds:
--   * 'Sales advisor': a recruiter-edited active version (custom weights and a
--     typed compensation instruction), so the test can prove every metric other
--     than communication is copied byte-identically;
--   * 'Stability only': an active version WITHOUT communication, which 0150
--     must leave alone;
--   * an assessment already scored against 'Night ops' (must stay untouched);
--   * snapshots of every version, metric row, active pointer and library row.
\set ON_ERROR_STOP on

insert into screening_v2.roles(title) values ('Sales advisor'), ('Stability only');

insert into screening_v2.role_scorecard_versions(role_id, version, configuration_hash)
select r.id, 2, repeat('b', 64) from screening_v2.roles r where r.title = 'Sales advisor';

insert into screening_v2.role_scorecard_version_metrics
  (scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select v.id, l.id, l.key, l.name,
       case when l.key = 'compensation_fit'
            then 'The role''s stated ceiling is 10LPA CTC. ' || l.default_instruction
            else l.default_instruction end,
       l.rubric,
       case l.key when 'communication' then 5000 when 'night_shift_fit' then 2000 else 1000 end,
       case l.key when 'communication' then 0 when 'compensation_fit' then 1 when 'profile_relevance' then 2
                  when 'stability' then 3 else 4 end
from screening_v2.role_scorecard_versions v
join screening_v2.roles r on r.id = v.role_id and r.title = 'Sales advisor'
join screening_v2.scorecard_metric_library l
  on l.key in ('communication', 'compensation_fit', 'profile_relevance', 'stability', 'night_shift_fit')
where v.version = 2;

update screening_v2.roles r set active_scorecard_version_id = v.id
from screening_v2.role_scorecard_versions v
where v.role_id = r.id and r.title = 'Sales advisor' and v.version = 2;

insert into screening_v2.role_scorecard_versions(role_id, version, configuration_hash)
select r.id, 2, repeat('c', 64) from screening_v2.roles r where r.title = 'Stability only';

insert into screening_v2.role_scorecard_version_metrics
  (scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select v.id, l.id, l.key, l.name, l.default_instruction, l.rubric, 10000, 0
from screening_v2.role_scorecard_versions v
join screening_v2.roles r on r.id = v.role_id and r.title = 'Stability only'
join screening_v2.scorecard_metric_library l on l.key = 'stability'
where v.version = 2;

update screening_v2.roles r set active_scorecard_version_id = v.id
from screening_v2.role_scorecard_versions v
where v.role_id = r.id and r.title = 'Stability only' and v.version = 2;

insert into screening_v2.assessments
  (schema_version, metric_results, weighted_score_5, scoring_status, overall_score, recommendation, scorecard_version_id)
select 2, '[{"configMetricId":"x","score":2}]'::jsonb, 2.5, 'complete', 50, 'hold', r.active_scorecard_version_id
from screening_v2.roles r where r.title = 'Night ops';

create table public.pre_metrics as select * from screening_v2.role_scorecard_version_metrics;
create table public.pre_versions as select * from screening_v2.role_scorecard_versions;
create table public.pre_active as select id as role_id, title, active_scorecard_version_id from screening_v2.roles;
create table public.pre_library as select key, version, default_instruction, rubric from screening_v2.scorecard_metric_library;
create table public.pre_assessments as select * from screening_v2.assessments;
