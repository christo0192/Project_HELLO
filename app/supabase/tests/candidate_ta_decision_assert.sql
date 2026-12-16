-- 0198: the TA decision sub-status of the Candidates list, proven on real Postgres.
--
-- Executed by scripts/test-candidate-ta-decision.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). ONE transaction, rolled
-- back; any failed assertion raises and stops psql. The page oracle's TA cases (every role, the filter
-- combined with the others, the walk) are in candidate_list_reads_assert.sql.
--
-- What it proves:
--   T1 posture: candidate_list_facts.ta_decision is text, nullable, checked and in no index; the rule is
--      executable by service_role only, the parsing helper by no API role, apply_v3 and apply_v2 by
--      service_role only; apply_v2 (switch off, rollback, an old machine) writes the column as null.
--   T2 the rule (candidate_ta_decisions), one application per case, most reached as production reaches
--      them: through the phone engagement's session. Archived at any stage (also after moving forward,
--      also withdrawn by the candidate) is rejected with the reason; Hired is accepted; Active past the
--      job's Hello Christy stage (a later stage of the plan, or a milestone r1..hired on another plan) is
--      accepted; Active in Christy, at an earlier or equal-order stage, an unplaced, unknown or Archived
--      stage type, Lead, a row not read yet and no row at all are pending; a restriction request, the
--      erasure list, a public booking import and a session with no link answer no row (untracked); with
--      two applications the scored session's application decides; a session's preferred application is
--      picked BEFORE the tracking fences, so a fenced one gives no row and another link never answers
--      for it; a re-screen (two engagements of one application, one session each) answers one row per
--      session, both that application.
--   T3 the query's `ta` is parsed (absent is none; anything outside the closed set is refused 22023).
--   T4 the refresher's apply_v3 writes the decision, refuses a non-string, and the column's checks refuse
--      an unknown value and a decision without a recommendation; a recommendation going to null takes
--      the decision with it in one write (v3), and apply_v2 clears a stored decision, also when the
--      recommendation goes to null in the same write (never tripping the check).
--   T5 freshness: a change of an application's status or current stage marks its candidate; the worker's
--      schedule and a seed row mark nothing; the source stamp moves with the decision (also for a stage
--      catalogue edit, which no trigger sees) and not with the schedule.
--   T6 the reads: the TA filter on page, facets and the walk, combined with the recommendation filter;
--      the facets' TA group per recommendation, whose four counts add up to the recommendation's count.
--
-- Rows are made up ("TA decision candidate N"). Every count is scoped to this test's own job.

begin;

create schema _tad_tests;
create table _tad_tests.passed (label text primary key);

create function _tad_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CANDIDATE TA DECISION FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _tad_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _tad_tests.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _tad_tests.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'CANDIDATE TA DECISION FAIL: % (accepted)', p_label;
end;
$$;

-- Ids: candidate n, its link, its session, its engagement and its assessment.
create function _tad_tests.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f980000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _tad_tests.cid(n integer) returns uuid language sql immutable as $$ select _tad_tests.id(1, n) $$;
create function _tad_tests.lid(n integer) returns uuid language sql immutable as $$ select _tad_tests.id(2, n) $$;
create function _tad_tests.sid(n integer) returns uuid language sql immutable as $$ select _tad_tests.id(3, n) $$;

-- The decision of candidate n's scored session: 'accepted' | 'rejected' | 'pending' | 'untracked'.
create function _tad_tests.dec(n integer) returns text language sql as $$
  select coalesce((select t.ta_decision from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(n)]) t), 'untracked')
$$;

create function _tad_tests.marks(p_candidate uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.candidate_list_dirty where candidate_id = p_candidate
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery).
create function _tad_tests.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', '0f980000-0000-4000-8000-0000000000e3', 'job_state', null,
           'review', null, 'rubric', '[]'::jsonb, 'ta', '[]'::jsonb, 'terms', '[]'::jsonb, 'phone_terms', '[]'::jsonb,
           'whole_phone', null, 'order', 'default') || p_extra
$$;

create function _tad_tests.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.r->>'id'), '') from jsonb_array_elements(v->'rows') e(r)
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email) values ('0f980000-0000-4000-8000-0000000000a1', 'ta-decision-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f980000-0000-4000-8000-0000000000b1', 'TA decision role');

-- Job 1 (the rule's cases) and job 3 (the reads' facts); both screen at 'tad-christy'.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  ('0f980000-0000-4000-8000-0000000000e1', 'tad-job-1', '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1',
   'tad-christy', 'tad-christy', 'enabled', 'manual', 'phone_primary', null),
  -- Job 2 screens at a stage labelled r1: its own screening stage is never past itself.
  ('0f980000-0000-4000-8000-0000000000e2', 'tad-job-2', '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1',
   'tad-r1', 'tad-r1', 'enabled', 'manual', 'phone_primary', null),
  ('0f980000-0000-4000-8000-0000000000e3', 'tad-job-3', '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1',
   'tad-christy', 'tad-christy', 'enabled', 'manual', 'phone_primary', null);

-- The plan (the production shape: Hello Christy at order 4) and another job's plan.
insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source) values
  ('tad-lead',        'tad-plan',  'Lead stage',        'Lead',               0, 'other',    'default'),
  ('tad-review',      'tad-plan',  'Application review', 'PreInterviewScreen', 2, 'other',    'default'),
  ('tad-christy',     'tad-plan',  'Hello Christy',     'PreInterviewScreen', 4, 'christy',  'default'),
  ('tad-christy-two', 'tad-plan',  'Same order stage',  'Active',             4, 'other',    'default'),
  ('tad-ta-screen',   'tad-plan',  'TA Screen',         'Active',             5, 'other',    'default'),
  ('tad-unlabelled',  'tad-plan',  'Unlabelled later',  'Active',             6, null,       null),
  ('tad-christy-late', 'tad-plan', 'Christy again',     'Active',             7, 'christy',  'admin'),
  ('tad-r1',          'tad-plan',  'R1',                'Active',             8, 'r1',       'default'),
  ('tad-archived',    'tad-plan',  'Archived',          'Archived',           16, 'archived', 'default'),
  ('tad-p2-r1',       'tad-plan2', 'Other plan R1',     'Active',             3, 'r1',       'default'),
  ('tad-p2-late',     'tad-plan2', 'Other plan late',   'Active',             9, 'other',    'default');

insert into screening_v2.ashby_archive_reasons (reason_id, text, reason_type) values
  ('tad-reason-org', 'Not a fit', 'RejectedByOrg'),
  ('tad-reason-cand', 'Withdrew', 'RejectedByCandidate');

-- The cases. via: 'eng' = the session reaches its application through a phone engagement (production's
-- main path), 'link' = it is the link's own session, 'none' = no link at all. progress: false = no row.
create table _tad_tests.cases (
  n integer primary key, via text, status text, stage text, reason text, progress boolean, expect text, what text);
insert into _tad_tests.cases values
  (1,  'eng',  'Archived', 'tad-christy',   'tad-reason-org',  true,  'rejected',  'archived in Christy'),
  (2,  'eng',  'Archived', 'tad-r1',        'tad-reason-org',  true,  'rejected',  'archived after moving forward'),
  (3,  'eng',  'Archived', 'tad-christy',   'tad-reason-cand', true,  'rejected',  'withdrawn by the candidate'),
  (4,  'eng',  'Hired',    'tad-christy',   null,              true,  'accepted',  'hired'),
  (5,  'eng',  'Active',   'tad-ta-screen', null,              true,  'accepted',  'a later stage of the plan'),
  (6,  'eng',  'Active',   'tad-christy',   null,              true,  'pending',   'still in Hello Christy'),
  (7,  'eng',  'Active',   'tad-review',    null,              true,  'pending',   'an earlier stage'),
  (8,  'eng',  'Active',   null,            null,              true,  'pending',   'no current stage'),
  (9,  'eng',  'Active',   'tad-unknown',   null,              true,  'pending',   'a stage not in the catalogue'),
  (10, 'eng',  'Lead',     'tad-lead',      null,              true,  'pending',   'status Lead'),
  (11, 'eng',  null,       null,            null,              true,  'pending',   'a seed row not read yet'),
  (12, 'eng',  null,       null,            null,              false, 'pending',   'no progress row'),
  (13, 'eng',  'Active',   'tad-p2-r1',     null,              true,  'accepted',  'moved to another job at R1'),
  (14, 'eng',  'Active',   'tad-p2-late',   null,              true,  'pending',   'moved to another job, not placeable'),
  (15, 'eng',  'Archived', 'tad-christy',   'tad-reason-org',  true,  'untracked', 'a restriction request'),
  (16, 'eng',  'Archived', 'tad-christy',   'tad-reason-org',  true,  'untracked', 'on the erasure list'),
  (17, 'link', 'Active',   'tad-r1',        null,              true,  'untracked', 'a public booking import'),
  (18, 'none', null,       null,            null,              false, 'untracked', 'a session with no link'),
  (19, 'link', 'Active',   'tad-r1',        null,              true,  'accepted',  'the link''s own session'),
  (20, 'eng',  'Active',   'tad-unlabelled', null,             true,  'accepted',  'a later unlabelled stage, by plan order'),
  (21, 'eng',  'Active',   'tad-archived',  null,              true,  'pending',   'an Archived stage type while Active'),
  (22, 'eng',  'Active',   'tad-christy-two', null,            true,  'pending',   'another stage of the same order as Christy'),
  (25, 'eng',  'Active',   'tad-r1',        null,              true,  'pending',   'at its job''s own screening stage (labelled r1)'),
  (26, 'eng',  'Active',   'tad-christy-late', null,           true,  'pending',   'a later stage labelled christy');

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _tad_tests.cid(n), 'TA decision candidate ' || n, 'ta.decision.' || n || '@example.test', 'screened',
       '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1', timestamptz '2026-12-01' + make_interval(mins => n)
  from _tad_tests.cases;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select _tad_tests.sid(n), _tad_tests.cid(n), 'live', 'created' from _tad_tests.cases;
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, session_id, intake_type)
select _tad_tests.lid(n), 'tad-app-' || n, _tad_tests.cid(n), '0f980000-0000-4000-8000-0000000000e1', 'tad-christy',
       case when via = 'link' then _tad_tests.sid(n) end,
       case when n = 17 then 'r1_public_booking' else 'phone_parsing' end
  from _tad_tests.cases where via <> 'none';
update screening_v2.ashby_application_links set job_mapping_id = '0f980000-0000-4000-8000-0000000000e2', external_stage_id = 'tad-r1'
 where id = _tad_tests.lid(25);
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id)
select _tad_tests.id(4, n), _tad_tests.lid(n), _tad_tests.cid(n), 'eligible', _tad_tests.sid(n)
  from _tad_tests.cases where via = 'eng';
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, archive_reason_id, last_checked_at)
select _tad_tests.lid(n), status, stage, reason, case when status is not null then now() end
  from _tad_tests.cases where progress and via <> 'none';
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_tad_tests.cid(15), 'restrict', 'pending', '0f980000-0000-4000-8000-0000000000a1');
insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tad_tests.lid(16));
insert into screening_v2.assessments (id, session_id, candidate_id, source, overall_score, recommendation, provenance)
select _tad_tests.id(5, n), _tad_tests.sid(n), _tad_tests.cid(n), 'phone', 50, 'hold',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"ta-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb
  from _tad_tests.cases;

-- Two applications (candidate 23): the older one is scored and archived; the newer one, unscored, still
-- sits in Christy. The scored session's application decides.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
values (_tad_tests.cid(23), 'TA decision candidate 23', 'ta.decision.23@example.test', 'screened',
        '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values
  (_tad_tests.sid(23), _tad_tests.cid(23), 'live', 'created'), (_tad_tests.sid(24), _tad_tests.cid(23), 'live', 'created');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, created_at, updated_at)
values (_tad_tests.lid(23), 'tad-app-23', _tad_tests.cid(23), '0f980000-0000-4000-8000-0000000000e1', 'tad-christy', now() - interval '2 days', now() - interval '2 days'),
       (_tad_tests.lid(24), 'tad-app-24', _tad_tests.cid(23), '0f980000-0000-4000-8000-0000000000e3', 'tad-christy', now(), now());
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id) values
  (_tad_tests.id(4, 23), _tad_tests.lid(23), _tad_tests.cid(23), 'eligible', _tad_tests.sid(23)),
  (_tad_tests.id(4, 24), _tad_tests.lid(24), _tad_tests.cid(23), 'eligible', _tad_tests.sid(24));
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, last_checked_at) values
  (_tad_tests.lid(23), 'Archived', 'tad-christy', now()), (_tad_tests.lid(24), 'Active', 'tad-christy', now());

-- The preferred application is fenced (candidate 27): session 27 is link 27's own session (preferred),
-- and link 27 is on the erasure list; an engagement of ANOTHER link (28, Active at R1, tracked) also
-- carries session 27. The session has no decision: link 28 never answers for link 27.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
values (_tad_tests.cid(27), 'TA decision candidate 27', 'ta.decision.27@example.test', 'screened',
        '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values (_tad_tests.sid(27), _tad_tests.cid(27), 'live', 'created');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, session_id)
values (_tad_tests.lid(27), 'tad-app-27', _tad_tests.cid(27), '0f980000-0000-4000-8000-0000000000e1', 'tad-christy', _tad_tests.sid(27)),
       (_tad_tests.lid(28), 'tad-app-28', _tad_tests.cid(27), '0f980000-0000-4000-8000-0000000000e1', 'tad-christy', null);
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id)
values (_tad_tests.id(4, 28), _tad_tests.lid(28), _tad_tests.cid(27), 'eligible', _tad_tests.sid(27));
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, archive_reason_id, last_checked_at) values
  (_tad_tests.lid(27), 'Archived', 'tad-christy', 'tad-reason-org', now()), (_tad_tests.lid(28), 'Active', 'tad-r1', null, now());
insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tad_tests.lid(27));

-- A re-screen (candidate 29): one application, cycle 1 (ended) and cycle 2, each with its own session.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
values (_tad_tests.cid(29), 'TA decision candidate 29', 'ta.decision.29@example.test', 'screened',
        '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values
  (_tad_tests.sid(29), _tad_tests.cid(29), 'live', 'created'), (_tad_tests.sid(30), _tad_tests.cid(29), 'live', 'created');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id)
values (_tad_tests.lid(29), 'tad-app-29', _tad_tests.cid(29), '0f980000-0000-4000-8000-0000000000e1', 'tad-christy');
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id, cycle_number, terminal_at) values
  (_tad_tests.id(4, 29), _tad_tests.lid(29), _tad_tests.cid(29), 'completed', _tad_tests.sid(29), 1, now() - interval '1 day'),
  (_tad_tests.id(4, 30), _tad_tests.lid(29), _tad_tests.cid(29), 'eligible', _tad_tests.sid(30), 2, null);
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, last_checked_at)
values (_tad_tests.lid(29), 'Active', 'tad-ta-screen', now());
delete from screening_v2.candidate_list_dirty;

-- ═══ T1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
begin
  perform _tad_tests.ok('T1 the column is text and nullable',
    exists (select 1 from information_schema.columns
             where table_schema = 'screening_v2' and table_name = 'candidate_list_facts' and column_name = 'ta_decision'
               and data_type = 'text' and is_nullable = 'YES'));
  perform _tad_tests.ok('T1 the column is in no index',
    not exists (select 1 from pg_index i
                 where i.indrelid = 'screening_v2.candidate_list_facts'::regclass
                   and pg_get_indexdef(i.indexrelid) like '%ta_decision%'));
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    perform _tad_tests.ok('T1 ' || r || ' may not execute candidate_list_ta',
      not has_function_privilege(r, 'screening_v2.candidate_list_ta(jsonb)', 'execute'));
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    perform _tad_tests.ok('T1 ' || r || ' may not execute the rule',
      not has_function_privilege(r, 'screening_v2.candidate_ta_decisions(uuid[])', 'execute'));
    perform _tad_tests.ok('T1 ' || r || ' may not execute apply_v3',
      not has_function_privilege(r, 'screening_v2.candidate_list_apply_v3(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  end loop;
  perform _tad_tests.ok('T1 service_role executes the rule and apply_v3',
    has_function_privilege('service_role', 'screening_v2.candidate_ta_decisions(uuid[])', 'execute')
    and has_function_privilege('service_role', 'screening_v2.candidate_list_apply_v3(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  perform _tad_tests.ok('T1 apply_v2 (redeclared, same signature) writes the decision as null',
    position('ta_decision = null' in pg_get_functiondef('screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])'::regprocedure)) > 0);
  perform _tad_tests.ok('T1 apply_v2 still has one signature',
    (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname = 'candidate_list_apply_v2') = 1);
  perform _tad_tests.ok('T1 service_role executes apply_v2; anon and authenticated do not',
    has_function_privilege('service_role', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute')
    and not has_function_privilege('anon', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.candidate_list_apply_v2(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  perform _tad_tests.ok('T1 three progress triggers',
    (select count(*) from pg_trigger t where t.tgrelid = 'screening_v2.ashby_application_progress'::regclass
       and t.tgname like 'trg_candidate_list_dirty_%' and not t.tgisinternal) = 3);
end;
$$;

-- ═══ T2 the rule ═══════════════════════════════════════════════════════════
do $$
declare
  c record;
  v record;
begin
  for c in select * from _tad_tests.cases order by n loop
    perform _tad_tests.ok('T2 ' || c.n || ' ' || c.what || ': ' || c.expect, _tad_tests.dec(c.n) = c.expect,
      'got ' || _tad_tests.dec(c.n));
  end loop;

  select * into v from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(1)]);
  perform _tad_tests.ok('T2 archived by the organisation: the reason and Ashby''s text',
    v.archive_reason_type = 'rejected_by_org' and v.archive_reason_text = 'Not a fit' and v.application_link_id = _tad_tests.lid(1));
  select * into v from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(3)]);
  perform _tad_tests.ok('T2 withdrawn: rejected_by_candidate and its text',
    v.archive_reason_type = 'rejected_by_candidate' and v.archive_reason_text = 'Withdrew');
  select * into v from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(5)]);
  perform _tad_tests.ok('T2 no reason unless archived', v.archive_reason_type is null and v.archive_reason_text is null);

  perform _tad_tests.ok('T2 two applications: the scored older one decides (rejected)', _tad_tests.dec(23) = 'rejected');
  perform _tad_tests.ok('T2 two applications: the other session reaches the newer one (pending)', _tad_tests.dec(24) = 'pending');
  perform _tad_tests.ok('T2 two applications: each session its own link',
    (select array_agg(t.application_link_id order by t.session_id)
       from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(23), _tad_tests.sid(24)]) t)
    = array[_tad_tests.lid(23), _tad_tests.lid(24)]);
  perform _tad_tests.ok('T2 one call answers many sessions, once each, nulls and repeats ignored',
    (select count(*) from screening_v2.candidate_ta_decisions(
       array[_tad_tests.sid(1), _tad_tests.sid(1), null, _tad_tests.sid(4), _tad_tests.sid(18)])) = 2);
  perform _tad_tests.ok('T2 null and empty input answer nothing',
    (select count(*) from screening_v2.candidate_ta_decisions(null)) = 0
    and (select count(*) from screening_v2.candidate_ta_decisions(array[]::uuid[])) = 0);

  -- N2: the preferred application is picked before the fences.
  perform _tad_tests.ok('T2 a fenced preferred application gives no row; another link never answers for it',
    _tad_tests.dec(27) = 'untracked'
    and (select count(*) from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(27)])) = 0);
  delete from screening_v2.ashby_erased_application_links where application_link_id = _tad_tests.lid(27);
  perform _tad_tests.ok('T2 unfenced, the preferred application (the link''s own session) decides',
    _tad_tests.dec(27) = 'rejected'
    and (select t.application_link_id from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(27)]) t) = _tad_tests.lid(27));
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tad_tests.lid(27));

  -- N8: a re-screen. Each cycle's session reaches the one application, one row per session.
  perform _tad_tests.ok('T2 a re-screen: one row per session, both the one application, the same decision',
    (select count(*) from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(29), _tad_tests.sid(30)])) = 2
    and (select count(*) from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(29), _tad_tests.sid(30)]) t
          where t.application_link_id = _tad_tests.lid(29) and t.ta_decision = 'accepted') = 2);
  perform _tad_tests.ok('T2 a re-screen: the newest cycle''s session decides on its own',
    _tad_tests.dec(30) = 'accepted');

  -- A session that is both the link's own and its engagement's reaches that one link once.
  update screening_v2.ashby_application_links set session_id = _tad_tests.sid(5) where id = _tad_tests.lid(5);
  perform _tad_tests.ok('T2 own session and engagement: one row',
    (select count(*) from screening_v2.candidate_ta_decisions(array[_tad_tests.sid(5)])) = 1 and _tad_tests.dec(5) = 'accepted');
end;
$$;

-- ═══ T3 the query's `ta` ═══════════════════════════════════════════════════
do $$
begin
  perform _tad_tests.ok('T3 absent is none', screening_v2.candidate_list_ta('{}'::jsonb) = array[]::text[]);
  perform _tad_tests.ok('T3 null is none', screening_v2.candidate_list_ta('{"ta": null}'::jsonb) = array[]::text[]);
  perform _tad_tests.ok('T3 values in order', screening_v2.candidate_list_ta('{"ta": ["pending", "accepted"]}'::jsonb) = array['pending', 'accepted']);
  perform _tad_tests.raises('T3 an unknown value is refused', $q$select screening_v2.candidate_list_ta('{"ta": ["untracked"]}'::jsonb)$q$, '22023');
  perform _tad_tests.raises('T3 a repeat is refused', $q$select screening_v2.candidate_list_ta('{"ta": ["pending", "pending"]}'::jsonb)$q$, '22023');
  perform _tad_tests.raises('T3 more than three is refused',
    $q$select screening_v2.candidate_list_ta('{"ta": ["pending", "accepted", "rejected", "pending"]}'::jsonb)$q$, '22023');
  perform _tad_tests.raises('T3 a string is refused', $q$select screening_v2.candidate_list_ta('{"ta": "pending"}'::jsonb)$q$, '22023');
  perform _tad_tests.raises('T3 the page refuses a bad value',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tad_tests.q('{"ta": ["maybe"]}')), '22023');
end;
$$;

-- ═══ T6 seed: the reads' facts (job 3) ═════════════════════════════════════
-- 101..103 advance accepted / rejected / pending, 104 advance untracked, 105 and 106 hold rejected,
-- 107 reject pending, 108 no recommendation.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _tad_tests.cid(n), 'TA decision candidate ' || n, 'ta.decision.' || n || '@example.test', 'screened',
       '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1', timestamptz '2026-12-02' + make_interval(mins => n)
  from generate_series(101, 108) n;
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id, ta_decision,
   facts_version, source_stamp, source_claimed_at)
select _tad_tests.cid(x.n), '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1',
       timestamptz '2026-12-02' + make_interval(mins => x.n), 'screened', 'screened', 'screened', false, 1,
       case when x.rec is null then null else 60 + x.n end, x.rec, case when x.rec is null then null else 'not_reviewed' end,
       false, null, '0f980000-0000-4000-8000-0000000000e3', x.ta, 4, md5(x.n::text), now()
  from (values (101, 'advance', 'accepted'), (102, 'advance', 'rejected'), (103, 'advance', 'pending'),
               (104, 'advance', null), (105, 'hold', 'rejected'), (106, 'hold', 'rejected'),
               (107, 'reject', 'pending'), (108, null, null)) x(n, rec, ta);
-- T4's own rows (job 1, so outside T6's counts): a recommendation with a decision stored.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _tad_tests.cid(n), 'TA decision candidate ' || n, 'ta.decision.' || n || '@example.test', 'screened',
       '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1', timestamptz '2026-12-02' + make_interval(mins => n)
  from generate_series(109, 110) n;
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id, ta_decision,
   facts_version, source_stamp, source_claimed_at)
select _tad_tests.cid(n), '0f980000-0000-4000-8000-0000000000b1', '0f980000-0000-4000-8000-0000000000a1',
       timestamptz '2026-12-02' + make_interval(mins => n), 'screened', 'screened', 'screened', false, 1,
       70, 'advance', 'not_reviewed', false, null, '0f980000-0000-4000-8000-0000000000e1', 'pending', 4, md5(n::text), now()
  from generate_series(109, 110) n;
delete from screening_v2.candidate_list_dirty;

-- ═══ T4 the refresher's write and the column's checks ═════════════════════
do $$
declare
  v_claim jsonb;
  v_row jsonb;
  v jsonb;
begin
  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(103)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _tad_tests.cid(103);
  v := screening_v2.candidate_list_apply_v3((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || '{"ta_decision": "accepted"}'::jsonb));
  perform _tad_tests.ok('T4 apply_v3 writes a changed decision', (v->>'written')::integer = 1
    and (select ta_decision from screening_v2.candidate_list_facts where candidate_id = _tad_tests.cid(103)) = 'accepted', v::text);

  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(103)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _tad_tests.cid(103);
  v := screening_v2.candidate_list_apply_v3((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row));
  perform _tad_tests.ok('T4 an unchanged row is not written', (v->>'written')::integer = 0, v::text);

  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(103)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _tad_tests.raises('T4 a decision that is not a string refuses the batch',
    format('select screening_v2.candidate_list_apply_v3(%L::uuid, %L::timestamptz, 4::smallint, %L::jsonb)',
      v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"ta_decision": 1}'::jsonb)), '22023');
  perform _tad_tests.raises('T4 an unknown decision is refused by the check',
    format('select screening_v2.candidate_list_apply_v3(%L::uuid, %L::timestamptz, 4::smallint, %L::jsonb)',
      v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"ta_decision": "untracked"}'::jsonb)), '23514');
  perform _tad_tests.raises('T4 a decision without a recommendation is refused by the check',
    format('select screening_v2.candidate_list_apply_v3(%L::uuid, %L::timestamptz, 4::smallint, %L::jsonb)',
      v_claim->>'token', v_claim->>'claimed_at',
      jsonb_build_array(v_row || '{"ta_decision": "pending", "latest_recommendation": null}'::jsonb)), '23514');
  v := screening_v2.candidate_list_apply_v3((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || '{"ta_decision": "pending"}'::jsonb));
  perform _tad_tests.ok('T4 the decision written back', (v->>'written')::integer = 1
    and (select ta_decision from screening_v2.candidate_list_facts where candidate_id = _tad_tests.cid(103)) = 'pending', v::text);
  delete from screening_v2.candidate_list_dirty;

  -- A recommendation going to null (a decision-use block, an unreadable newer assessment), with a
  -- decision stored. Candidates 109 and 110 sit in job 1, outside T6's job 3.
  -- v3: the refresher computes no decision without a recommendation; one write clears both.
  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(109)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _tad_tests.cid(109);
  v := screening_v2.candidate_list_apply_v3((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || '{"latest_recommendation": null, "latest_score": null, "ta_decision": null}'::jsonb));
  perform _tad_tests.ok('T4 v3: recommendation to null takes the decision with it, in one write',
    (v->>'written')::integer = 1
    and (select latest_recommendation is null and ta_decision is null from screening_v2.candidate_list_facts
          where candidate_id = _tad_tests.cid(109)), v::text);
  delete from screening_v2.candidate_list_dirty;

  -- v2 (switch off, rollback, an old machine): its rows carry no decision at all.
  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(110)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) - 'ta_decision' into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _tad_tests.cid(110);
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row || '{"latest_recommendation": null, "latest_score": null}'::jsonb));
  perform _tad_tests.ok('T4 v2: recommendation to null with a decision stored is written, both end null',
    (v->>'written')::integer = 1 and (v->>'marks_cleared')::integer = 1
    and (select latest_recommendation is null and ta_decision is null from screening_v2.candidate_list_facts
          where candidate_id = _tad_tests.cid(110)), v::text);
  delete from screening_v2.candidate_list_dirty;

  update screening_v2.candidate_list_facts set latest_recommendation = 'hold', ta_decision = 'rejected'
   where candidate_id = _tad_tests.cid(110);
  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(110)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) - 'ta_decision' into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _tad_tests.cid(110);
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row));
  perform _tad_tests.ok('T4 v2: a row equal but for its stored decision is written, and the decision cleared',
    (v->>'written')::integer = 1
    and (select ta_decision is null and latest_recommendation = 'hold' from screening_v2.candidate_list_facts
          where candidate_id = _tad_tests.cid(110)), v::text);
  delete from screening_v2.candidate_list_dirty;

  perform screening_v2.candidate_list_mark_dirty(array[_tad_tests.cid(110)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  v := screening_v2.candidate_list_apply_v2((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 4::smallint,
    jsonb_build_array(v_row));
  perform _tad_tests.ok('T4 v2: once cleared, an unchanged row is not written', (v->>'written')::integer = 0, v::text);
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ T5 freshness ══════════════════════════════════════════════════════════
do $$
declare
  v_stamp text;
  v_stamp2 text;
begin
  delete from screening_v2.candidate_list_dirty;
  select s.source_stamp into v_stamp from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(6)]) s;

  update screening_v2.ashby_application_progress set next_check_at = now() + interval '3 hours', attempts = attempts + 1,
         last_checked_at = now() + interval '1 minute'
   where application_link_id = _tad_tests.lid(6);
  perform _tad_tests.ok('T5 the worker''s schedule marks nothing', _tad_tests.marks(_tad_tests.cid(6)) = 0);
  select s.source_stamp into v_stamp2 from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(6)]) s;
  perform _tad_tests.ok('T5 the worker''s schedule leaves the stamp', v_stamp2 = v_stamp);

  update screening_v2.ashby_application_progress set current_stage_id = 'tad-ta-screen' where application_link_id = _tad_tests.lid(6);
  perform _tad_tests.ok('T5 a stage change marks the candidate', _tad_tests.marks(_tad_tests.cid(6)) = 1);
  select s.source_stamp into v_stamp2 from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(6)]) s;
  perform _tad_tests.ok('T5 a stage change that decides moves the stamp', v_stamp2 <> v_stamp and _tad_tests.dec(6) = 'accepted');
  delete from screening_v2.candidate_list_dirty;

  update screening_v2.ashby_application_progress set status = 'Archived' where application_link_id = _tad_tests.lid(6);
  perform _tad_tests.ok('T5 a status change marks the candidate', _tad_tests.marks(_tad_tests.cid(6)) = 1);
  delete from screening_v2.candidate_list_dirty;

  update screening_v2.ashby_application_progress set archive_reason_id = 'tad-reason-cand' where application_link_id = _tad_tests.lid(6);
  perform _tad_tests.ok('T5 the archive reason marks nothing (the list does not show it)', _tad_tests.marks(_tad_tests.cid(6)) = 0);

  -- A seed row (status and stage null) marks nothing; a read row does.
  delete from screening_v2.ashby_application_progress where application_link_id = _tad_tests.lid(12);
  perform _tad_tests.ok('T5 no row to delete marks nothing', _tad_tests.marks(_tad_tests.cid(12)) = 0);
  insert into screening_v2.ashby_application_progress (application_link_id) values (_tad_tests.lid(12));
  perform _tad_tests.ok('T5 a seed row marks nothing', _tad_tests.marks(_tad_tests.cid(12)) = 0);
  delete from screening_v2.ashby_application_progress where application_link_id = _tad_tests.lid(12);
  perform _tad_tests.ok('T5 a deleted row marks its candidate', _tad_tests.marks(_tad_tests.cid(12)) = 1);
  delete from screening_v2.candidate_list_dirty;
  insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id)
  values (_tad_tests.lid(12), 'Active', 'tad-christy');
  perform _tad_tests.ok('T5 a read row marks its candidate', _tad_tests.marks(_tad_tests.cid(12)) = 1);
  delete from screening_v2.candidate_list_dirty;

  -- A catalogue edit (an admin labels the unlabelled stage Christy): the stamp moves, so the hourly drift
  -- check finds the candidate; since 0207 the catalogue's own trigger marks it at once too (its application
  -- sits in the edited plan).
  select s.source_stamp into v_stamp from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(20)]) s;
  update screening_v2.ashby_stage_catalog set milestone = 'christy', milestone_source = 'admin' where stage_id = 'tad-unlabelled';
  select s.source_stamp into v_stamp2 from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(20)]) s;
  perform _tad_tests.ok('T5 a catalogue edit that changes the decision moves the stamp',
    v_stamp2 <> v_stamp and _tad_tests.dec(20) = 'pending' and _tad_tests.marks(_tad_tests.cid(20)) = 1);
  perform _tad_tests.ok('T5 a candidate with no Ashby application keeps a stamp',
    (select s.source_stamp is not null from screening_v2.candidate_list_source_stamps(array[_tad_tests.cid(18)]) s));
end;
$$;

-- ═══ T6 the reads ══════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  rc text;
begin
  v := screening_v2.candidate_list_page(_tad_tests.q(), 50);
  perform _tad_tests.ok('T6 no filter: the job''s eight rows', (v->>'total')::integer = 8 and _tad_tests.ids(v) = '101,102,103,104,105,106,107,108', v::text);
  perform _tad_tests.ok('T6 rows carry ta_decision',
    (select count(*) from jsonb_array_elements(v->'rows') e(r) where e.r ? 'ta_decision') = 8
    and (select e.r->>'ta_decision' from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '102') = 'rejected'
    and (select e.r->'ta_decision' from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '104') = 'null'::jsonb);

  v := screening_v2.candidate_list_page(_tad_tests.q('{"ta": ["rejected"]}'), 50);
  perform _tad_tests.ok('T6 ta rejected', (v->>'total')::integer = 3 and _tad_tests.ids(v) = '102,105,106', v::text);
  v := screening_v2.candidate_list_page(_tad_tests.q('{"ta": ["rejected"], "recommendations": ["hold"]}'), 50);
  perform _tad_tests.ok('T6 ta rejected and Borderline', (v->>'total')::integer = 2 and _tad_tests.ids(v) = '105,106', v::text);
  v := screening_v2.candidate_list_page(_tad_tests.q('{"ta": ["accepted", "pending"]}'), 50);
  perform _tad_tests.ok('T6 ta accepted or pending', (v->>'total')::integer = 3 and _tad_tests.ids(v) = '101,103,107', v::text);
  v := screening_v2.candidate_list_page(_tad_tests.q('{"ta": ["pending"]}'), 1);
  perform _tad_tests.ok('T6 ta filter pages', (v->>'total')::integer = 2 and (v->>'has_more')::boolean, v::text);

  f := screening_v2.candidate_list_facets(_tad_tests.q());
  perform _tad_tests.ok('T6 the TA group per recommendation',
    f->'ta_decision' = '{"advance": {"accepted": 1, "rejected": 1, "pending": 1, "untracked": 1},
                         "hold": {"accepted": 0, "rejected": 2, "pending": 0, "untracked": 0},
                         "reject": {"accepted": 0, "rejected": 0, "pending": 1, "untracked": 0}}'::jsonb, (f->'ta_decision')::text);
  foreach rc in array array['advance', 'hold', 'reject'] loop
    perform _tad_tests.ok('T6 the four add up to the ' || rc || ' count',
      coalesce((f->'recommendation'->>rc)::integer, 0)
        = (select sum(e.value::integer) from jsonb_each_text(f->'ta_decision'->rc) e));
  end loop;

  f := screening_v2.candidate_list_facets(_tad_tests.q('{"ta": ["rejected"]}'));
  perform _tad_tests.ok('T6 the TA filter does not narrow the TA group or the scope counts',
    f->'ta_decision'->'hold'->>'rejected' = '2' and f->'ta_decision'->'advance'->>'accepted' = '1'
    and (f->>'total')::integer = 8 and (f->'recommendation'->>'advance')::integer = 4, f::text);
  perform _tad_tests.ok('T6 the TA filter narrows visible and the review counts',
    (f->>'visible')::integer = 3 and (f->'review'->>'not_reviewed')::integer = 3, f::text);

  f := screening_v2.candidate_list_facets(_tad_tests.q('{"recommendations": ["advance"]}'));
  perform _tad_tests.ok('T6 the recommendation filter narrows the TA group',
    f->'ta_decision'->'advance' = '{"accepted": 1, "rejected": 1, "pending": 1, "untracked": 1}'::jsonb
    and f->'ta_decision'->'hold' = '{"accepted": 0, "rejected": 0, "pending": 0, "untracked": 0}'::jsonb, (f->'ta_decision')::text);

  v := screening_v2.candidate_list_review_next(_tad_tests.q('{"ta": ["pending"]}'), _tad_tests.cid(103));
  perform _tad_tests.ok('T6 the walk takes the TA filter',
    v->>'next_id' = _tad_tests.cid(107)::text and (v->>'others_not_reviewed')::integer = 1 and (v->>'current_open')::boolean, v::text);
  v := screening_v2.candidate_list_review_next(_tad_tests.q('{"ta": ["accepted"]}'), _tad_tests.cid(103));
  perform _tad_tests.ok('T6 the walk: the current one outside the filter',
    v->>'next_id' = _tad_tests.cid(101)::text and not (v->>'current_open')::boolean, v::text);

  v := screening_v2.candidate_dashboard_summary(jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true));
  perform _tad_tests.ok('T6 the Dashboard runs and its recent rows carry ta_decision',
    jsonb_typeof(v->'recent') = 'array' and (jsonb_array_length(v->'recent') = 0 or (v->'recent'->0) ? 'ta_decision'), v::text);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _tad_tests.passed;
  raise notice 'REPORT CANDIDATE TA DECISION: % assertions passed', n;
end;
$$;

rollback;
