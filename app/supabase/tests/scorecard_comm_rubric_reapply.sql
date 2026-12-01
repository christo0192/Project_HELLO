-- 0150 re-apply safety. Run AFTER scorecard_comm_rubric_assert.sql:
--   step 'save'   — a recruiter saves 'Night ops' again (a new max+1 version
--                   copied from the active one, then repointed), as the
--                   PUT /roles/:roleId/scorecard route does;
--   (the test script then applies 0150 a THIRD time)
--   step 'assert' — the re-apply created no version and did not move the role
--                   back to its 0150 marker version.
\set ON_ERROR_STOP on

\if :{?step}
\else
  \set step assert
\endif

select :'step' = 'save' as is_save \gset
\if :is_save
insert into screening_v2.role_scorecard_versions(role_id, version, configuration_hash)
select r.id, (select max(v.version) from screening_v2.role_scorecard_versions v where v.role_id = r.id) + 1, repeat('d', 64)
from screening_v2.roles r where r.title = 'Night ops';

insert into screening_v2.role_scorecard_version_metrics
  (scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select nv.id, m.library_metric_id, m.metric_key, m.name, m.instruction, m.rubric, m.weight_bps, m.display_order
from screening_v2.roles r
join screening_v2.role_scorecard_versions nv on nv.role_id = r.id and nv.configuration_hash = repeat('d', 64)
join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id
where r.title = 'Night ops';

update screening_v2.roles r set active_scorecard_version_id = nv.id
from screening_v2.role_scorecard_versions nv
where nv.role_id = r.id and r.title = 'Night ops' and nv.configuration_hash = repeat('d', 64);

create table public.saved_state as
select (select count(*) from screening_v2.role_scorecard_versions) as versions,
       (select active_scorecard_version_id from screening_v2.roles where title = 'Night ops') as night_ops_active;
\else
do $$
declare n integer;
begin
  select count(*) into n from screening_v2.role_scorecard_versions;
  if n <> (select versions from public.saved_state) then
    raise exception 're-apply after a recruiter save created % new versions', n - (select versions from public.saved_state);
  end if;
  select count(*) into n from screening_v2.roles r
   where r.title = 'Night ops' and r.active_scorecard_version_id = (select night_ops_active from public.saved_state);
  if n <> 1 then raise exception 're-apply moved the role off the recruiter''s later version'; end if;
  raise notice 'PASS — 0150 re-apply leaves a later recruiter save in place.';
end $$;
\endif
