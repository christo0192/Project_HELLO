-- Behavioural assertions for 0150 (new communication instruction + rubric),
-- run against a real Postgres that has had 0088, 0089, 0093, the fixture and
-- 0150 (twice) applied.
--
-- The invariants protected:
--   * the mutable library row carries the new text and bumped its version once;
--   * every role whose active version had `communication` gets ONE new version
--     (max+1, marker hash) and is repointed to it;
--   * in that version every metric other than communication is a byte-identical
--     copy, and communication keeps its name, weight, order and library id;
--   * a role without communication is untouched;
--   * every pre-existing version, metric row and assessment is untouched;
--   * a second apply changes nothing; a role created afterwards gets the new
--     text from the library.
\set ON_ERROR_STOP on

do $$
declare
  n integer;
  lib record;
  pre_lib_version integer;
  marker constant text := '|communication-rubric-2026-12-01';
begin
  -- 1. Library: new text, version bumped exactly once (two applies).
  select * into lib from screening_v2.scorecard_metric_library where key = 'communication';
  select version into pre_lib_version from public.pre_library where key = 'communication';
  if lib.version <> pre_lib_version + 1 then
    raise exception 'library version % (expected % — bumped exactly once)', lib.version, pre_lib_version + 1;
  end if;
  if lib.default_instruction not like 'Assess how clearly and professionally the candidate communicates in the recorded conversation:%'
     or lib.default_instruction not like '%The amount of speech does not count%'
     or lib.default_instruction not like '%at least three screening questions; brief answers count.%'
     or lib.default_instruction not like '%are insufficient evidence, never a score.' then
    raise exception 'library instruction is not the new text';
  end if;
  if char_length(lib.default_instruction) > 1000 then raise exception 'instruction over the 1000-char limit'; end if;
  if lib.rubric->>'3' <> 'Speaks clearly in decent English; answers are on the question and easy to follow. Minor slips are fine.'
     or lib.rubric->>'2' not like 'Understandable, but with frequent grammar errors%'
     or lib.rubric->>'1' not like 'Very poor grammar or broken sentences throughout%'
     or lib.rubric->>'4' not like 'Very clear, well organised and articulate throughout%'
     or lib.rubric ? '5' then
    raise exception 'library rubric is not the new four-level text';
  end if;
  if lib.rubric::text ~ '\m(Poor|Average|Good|Excellent)\M' then
    raise exception 'rubric text depends on a level label';
  end if;
  -- Other library rows untouched.
  select count(*) into n
    from screening_v2.scorecard_metric_library l join public.pre_library p using (key)
   where l.key <> 'communication'
     and (l.version <> p.version or l.default_instruction <> p.default_instruction or l.rubric <> p.rubric);
  if n <> 0 then raise exception '% other library rows changed', n; end if;

  -- 2. Every pre-existing version and metric row is byte-identical.
  select count(*) into n from public.pre_metrics p
   where not exists (select 1 from screening_v2.role_scorecard_version_metrics m where to_jsonb(m) = to_jsonb(p));
  if n <> 0 then raise exception '% pre-existing metric rows changed or vanished', n; end if;
  select count(*) into n from public.pre_versions p
   where not exists (select 1 from screening_v2.role_scorecard_versions v where to_jsonb(v) = to_jsonb(p));
  if n <> 0 then raise exception '% pre-existing versions changed or vanished', n; end if;

  -- 3. Exactly two new versions (Night ops, Sales advisor) after TWO applies.
  select count(*) into n from screening_v2.role_scorecard_versions;
  if n <> (select count(*) from public.pre_versions) + 2 then
    raise exception 'expected exactly 2 new versions after two applies, got %', n - (select count(*) from public.pre_versions);
  end if;

  -- 4. Each role with communication: repointed to max+1 with the marker hash.
  select count(*) into n
    from screening_v2.roles r
    join public.pre_active pa on pa.role_id = r.id
    join screening_v2.role_scorecard_versions nv on nv.id = r.active_scorecard_version_id
   where pa.title in ('Night ops', 'Sales advisor')
     and nv.id <> pa.active_scorecard_version_id
     and nv.configuration_hash = encode(extensions.digest(r.id::text || marker, 'sha256'), 'hex')
     and nv.version = (select max(p.version) from public.pre_versions p where p.role_id = r.id) + 1;
  if n <> 2 then raise exception 'only % of 2 roles were repointed to a new marker version', n; end if;

  -- 5. The new version copies every metric; only communication's text changed.
  select count(*) into n
    from screening_v2.roles r
    join public.pre_active pa on pa.role_id = r.id and pa.title in ('Night ops', 'Sales advisor')
    join public.pre_metrics om on om.scorecard_version_id = pa.active_scorecard_version_id
    left join screening_v2.role_scorecard_version_metrics nm
      on nm.scorecard_version_id = r.active_scorecard_version_id and nm.metric_key = om.metric_key
   where nm.id is null
      or nm.id = om.id
      or nm.library_metric_id <> om.library_metric_id
      or nm.name <> om.name
      or nm.weight_bps <> om.weight_bps
      or nm.display_order <> om.display_order
      or (om.metric_key <> 'communication' and (nm.instruction <> om.instruction or nm.rubric <> om.rubric))
      or (om.metric_key = 'communication' and (nm.instruction <> lib.default_instruction or nm.rubric <> lib.rubric));
  if n <> 0 then raise exception '% metrics were not copied correctly into the new version', n; end if;
  select count(*) into n
    from screening_v2.roles r
    join public.pre_active pa on pa.role_id = r.id and pa.title in ('Night ops', 'Sales advisor')
   where (select count(*) from screening_v2.role_scorecard_version_metrics m where m.scorecard_version_id = r.active_scorecard_version_id)
      <> (select count(*) from public.pre_metrics m where m.scorecard_version_id = pa.active_scorecard_version_id);
  if n <> 0 then raise exception 'a new version has a different metric count'; end if;
  -- The recruiter-typed ceiling survives verbatim.
  select count(*) into n
    from screening_v2.roles r
    join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id
   where r.title = 'Sales advisor' and m.metric_key = 'compensation_fit'
     and m.instruction like 'The role''s stated ceiling is 10LPA CTC. %';
  if n <> 1 then raise exception 'recruiter-typed compensation instruction was not preserved'; end if;

  -- 6. A role without communication is untouched.
  select count(*) into n
    from screening_v2.roles r join public.pre_active pa on pa.role_id = r.id
   where pa.title = 'Stability only' and r.active_scorecard_version_id = pa.active_scorecard_version_id;
  if n <> 1 then raise exception 'the role without communication was repointed'; end if;

  -- 7. Historical assessments untouched (still on the old snapshot).
  select count(*) into n from public.pre_assessments p
   where not exists (select 1 from screening_v2.assessments a where to_jsonb(a) = to_jsonb(p));
  if n <> 0 then raise exception '% historical assessments changed', n; end if;

  -- 8. A role created after 0150 gets the new text from the library (0089 trigger).
  insert into screening_v2.roles(title) values ('Created after 0150');
  select count(*) into n
    from screening_v2.roles r
    join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id
   where r.title = 'Created after 0150' and m.metric_key = 'communication'
     and m.instruction = lib.default_instruction and m.rubric = lib.rubric;
  if n <> 1 then raise exception 'a new role did not receive the new communication text'; end if;

  raise notice 'PASS — 0150 communication rubric verified (library, new versions, byte-identical copies, history, idempotency).';
end $$;
