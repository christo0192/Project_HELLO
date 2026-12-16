-- 0207: the Candidates page's eight groups and its two date filters, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   G1 posture: the five columns (nullable, in no index, checked); candidate_ashby_positions and
--      apply_v4 executable by service_role only; the filter helper and the catalogue trigger function by no
--      API role; the three catalogue triggers exist.
--   G2 the position rule (candidate_ashby_positions), as production reaches it (the session's application
--      through a phone engagement): in Hello Christy, before it or Lead is christy_or_before; TA Screen and R2
--      are advanced; Reference Check ITSELF and every later stage (Document Submission, Offer, a Hired stage)
--      and status Hired are hired (owner C1, 2026-12-16); Archived (status or stage) is archived; a seed row
--      and no progress row answer null; a restriction and no application answer no row; the scored session's
--      application beats a newer one; with no assessment the newest link decides.
--   G3 the query's filters: groups (closed set, no repeats), the IST day bounds (00:00 IST to the next
--      00:00 IST), malformed, impossible and reversed days refused (22023).
--   G4 apply_v4 writes the groups; refuses a missing or non-string group, an unknown group, a sub-status
--      outside Disconnected and a scorecard date without a recommendation.
--   G5 freshness: a catalogue edit of plan, order, type or milestone marks the candidates whose
--      application sits in that plan (statement trigger); the worker's sync of last_seen_at, and an edit of
--      another plan, mark nothing; the source stamp moves with the position.
--   G6 the reads: every row carries group, group_sub, scorecard_at (the viewer's for a viewer); the eight
--      counts (all present) add up to the list's total with no group or status chosen, and choosing a group
--      or a status never changes them; the group filter; the status filter alone and with groups (the
--      page's matchesGroupAndStatus, archived_unscreened a sub-status only); the date added and the
--      scorecard date at 23:59:59 and 00:00 IST; a null scorecard date never matches; under a date filter
--      the scope counts come from the facts and agree with the list; the walk and the Dashboard run.
--   G7 during a rebuild: a row not yet given a group is counted in group_pending, so the eight plus it
--      still add up to the list's total, and readiness says not ready (the web keeps the legacy list).
--
-- Rows are made up ("Group candidate N"). Every count is scoped to this test's own job.

begin;

create schema _grp_tests;
create table _grp_tests.passed (label text primary key);

create function _grp_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CANDIDATE GROUPS FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _grp_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _grp_tests.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _grp_tests.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'CANDIDATE GROUPS FAIL: % (accepted)', p_label;
end;
$$;

create function _grp_tests.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f990000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _grp_tests.cid(n integer) returns uuid language sql immutable as $$ select _grp_tests.id(1, n) $$;
create function _grp_tests.lid(n integer) returns uuid language sql immutable as $$ select _grp_tests.id(2, n) $$;
create function _grp_tests.sid(n integer) returns uuid language sql immutable as $$ select _grp_tests.id(3, n) $$;

-- Candidate n's position: the value, 'null' (a row with no position) or 'none' (no row).
create function _grp_tests.pos(n integer) returns text language sql as $$
  select coalesce((select coalesce(p.ashby_position, 'null') from screening_v2.candidate_ashby_positions(array[_grp_tests.cid(n)]) p), 'none')
$$;

create function _grp_tests.marks(p_candidate uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.candidate_list_dirty where candidate_id = p_candidate
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery), on job 3.
create function _grp_tests.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', '0f990000-0000-4000-8000-0000000000e3', 'job_state', null,
           'review', null, 'rubric', '[]'::jsonb, 'ta', '[]'::jsonb, 'groups', '[]'::jsonb, 'added_from', null,
           'added_to', null, 'scored_from', null, 'scored_to', null, 'terms', '[]'::jsonb, 'phone_terms', '[]'::jsonb,
           'whole_phone', null, 'order', 'default') || p_extra
$$;

create function _grp_tests.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.r->>'id'), '') from jsonb_array_elements(v->'rows') e(r)
$$;

-- The sum of the eight group counts of a facets answer.
create function _grp_tests.eight(f jsonb) returns integer language sql immutable as $$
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

insert into auth.users (id, email) values ('0f990000-0000-4000-8000-0000000000a1', 'group-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f990000-0000-4000-8000-0000000000b1', 'Group role');

-- Job 1 (the position cases) and job 3 (the reads' facts); both screen at 'grp-christy'.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  ('0f990000-0000-4000-8000-0000000000e1', 'grp-job-1', '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1',
   'grp-christy', 'grp-christy', 'enabled', 'manual', 'phone_primary', null),
  ('0f990000-0000-4000-8000-0000000000e3', 'grp-job-3', '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1',
   'grp-christy', 'grp-christy', 'enabled', 'manual', 'phone_primary', null);

-- The production plan's shape (stage catalogue on 2026-12-16), and another plan.
insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source) values
  ('grp-lead',    'grp-plan',  'New Lead',              'Lead',               0,  'other',     'default'),
  ('grp-review',  'grp-plan',  'Application Review',    'PreInterviewScreen', 3,  'other',     'default'),
  ('grp-christy', 'grp-plan',  'Hello Christy',         'Active',             4,  'christy',   'default'),
  ('grp-ta',      'grp-plan',  'TA Screen',             'Active',             5,  'other',     'default'),
  ('grp-r2',      'grp-plan',  'R2',                    'Active',             9,  'r2',        'default'),
  ('grp-ref',     'grp-plan',  'Reference Check',       'Offer',              13, 'reference', 'default'),
  ('grp-docs',    'grp-plan',  'Document Submission',   'Offer',              14, 'other',     'default'),
  ('grp-offer',   'grp-plan',  'Offer',                 'Offer',              15, 'offer',     'default'),
  ('grp-arch',    'grp-plan',  'Archived',              'Archived',           16, 'archived',  'default'),
  ('grp-hired',   'grp-plan',  'Hired',                 'Hired',              17, 'hired',     'default'),
  ('grp-p2-x',    'grp-plan2', 'Other plan stage',      'Active',             2,  'other',     'default');

-- The position cases: every candidate's assessed session reaches its application through an engagement.
create table _grp_tests.cases (n integer primary key, link boolean, status text, stage text, progress boolean, expect text, what text);
insert into _grp_tests.cases values
  (1,  true,  'Active',   'grp-christy', true,  'christy_or_before', 'in Hello Christy'),
  (2,  true,  'Active',   'grp-ta',      true,  'advanced',          'TA Screen, after Hello Christy'),
  (3,  true,  'Active',   'grp-r2',      true,  'advanced',          'R2'),
  (4,  true,  'Active',   'grp-ref',     true,  'hired',             'Reference Check itself (owner C1)'),
  (5,  true,  'Active',   'grp-docs',    true,  'hired',             'Document Submission'),
  (6,  true,  'Active',   'grp-offer',   true,  'hired',             'Offer'),
  (7,  true,  'Hired',    'grp-christy', true,  'hired',             'status Hired'),
  (8,  true,  'Archived', 'grp-r2',      true,  'archived',          'archived after moving on'),
  (9,  true,  'Active',   'grp-arch',    true,  'archived',          'an Archived stage'),
  (10, true,  'Lead',     'grp-lead',    true,  'christy_or_before', 'status Lead'),
  (11, true,  null,       null,          true,  'null',              'a seed row not read yet'),
  (12, true,  null,       null,          false, 'null',              'no progress row'),
  (13, true,  'Active',   'grp-r2',      true,  'none',              'a restriction request: not tracked'),
  (14, false, null,       null,          false, 'none',              'no application'),
  (17, true,  'Active',   'grp-review',  true,  'christy_or_before', 'before Hello Christy'),
  (18, true,  'Active',   'grp-hired',   true,  'hired',             'a Hired stage while Active');

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _grp_tests.cid(n), 'Group candidate ' || n, 'group.' || n || '@example.test', 'screened',
       '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1', timestamptz '2026-12-01' + make_interval(mins => n)
  from _grp_tests.cases;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select _grp_tests.sid(n), _grp_tests.cid(n), 'live', 'created' from _grp_tests.cases;
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, intake_type)
select _grp_tests.lid(n), 'grp-app-' || n, _grp_tests.cid(n), '0f990000-0000-4000-8000-0000000000e1', 'grp-christy', 'phone_parsing'
  from _grp_tests.cases where link;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id)
select _grp_tests.id(4, n), _grp_tests.lid(n), _grp_tests.cid(n), 'eligible', _grp_tests.sid(n)
  from _grp_tests.cases where link;
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, last_checked_at)
select _grp_tests.lid(n), status, stage, case when status is not null then now() end
  from _grp_tests.cases where progress and link;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_grp_tests.cid(13), 'restrict', 'pending', '0f990000-0000-4000-8000-0000000000a1');
insert into screening_v2.assessments (id, session_id, candidate_id, source, overall_score, recommendation, provenance)
select _grp_tests.id(5, n), _grp_tests.sid(n), _grp_tests.cid(n), 'phone', 50, 'hold',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"grp-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb
  from _grp_tests.cases;

-- Candidate 15: two applications. The older one is scored and archived; the newer one, unscored, sits at TA
-- Screen. The scored session's application decides: archived.
-- Candidate 16: no assessment at all, two applications: the older archived, the newer (newest updated_at)
-- at R2. The newest link decides: advanced.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id) values
  (_grp_tests.cid(15), 'Group candidate 15', 'group.15@example.test', 'screened', '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1'),
  (_grp_tests.cid(16), 'Group candidate 16', 'group.16@example.test', 'queued', '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values
  (_grp_tests.sid(15), _grp_tests.cid(15), 'live', 'created'), (_grp_tests.sid(150), _grp_tests.cid(15), 'live', 'created');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, created_at, updated_at) values
  (_grp_tests.lid(15), 'grp-app-15', _grp_tests.cid(15), '0f990000-0000-4000-8000-0000000000e1', 'grp-christy', now() - interval '2 days', now() - interval '2 days'),
  (_grp_tests.lid(150), 'grp-app-150', _grp_tests.cid(15), '0f990000-0000-4000-8000-0000000000e1', 'grp-christy', now(), now()),
  (_grp_tests.lid(16), 'grp-app-16', _grp_tests.cid(16), '0f990000-0000-4000-8000-0000000000e1', 'grp-christy', now() - interval '2 days', now() - interval '2 days'),
  (_grp_tests.lid(160), 'grp-app-160', _grp_tests.cid(16), '0f990000-0000-4000-8000-0000000000e1', 'grp-christy', now(), now());
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id) values
  (_grp_tests.id(4, 15), _grp_tests.lid(15), _grp_tests.cid(15), 'eligible', _grp_tests.sid(15)),
  (_grp_tests.id(4, 150), _grp_tests.lid(150), _grp_tests.cid(15), 'eligible', _grp_tests.sid(150));
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, last_checked_at) values
  (_grp_tests.lid(15), 'Archived', 'grp-christy', now()), (_grp_tests.lid(150), 'Active', 'grp-ta', now()),
  (_grp_tests.lid(16), 'Archived', 'grp-christy', now()), (_grp_tests.lid(160), 'Active', 'grp-r2', now());
insert into screening_v2.assessments (id, session_id, candidate_id, source, overall_score, recommendation, provenance)
values (_grp_tests.id(5, 15), _grp_tests.sid(15), _grp_tests.cid(15), 'phone', 70, 'advance',
        '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"grp-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb);
delete from screening_v2.candidate_list_dirty;

-- The reads' facts (job 3). One candidate per group, three Disconnected ones, and the IST day edges:
-- 101 added at 00:00:00 IST on 2026-12-16, 104 at 23:59:59 IST on 2026-12-15; 102 scored at 23:59:59 IST on
-- 2026-12-16, 103 at 00:00:00 IST on 2026-12-17. 108 hung up: Disconnected for staff, No response for a viewer.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _grp_tests.cid(n), 'Group candidate ' || n, 'group.' || n || '@example.test', 'queued',
       '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1', timestamptz '2026-12-02' + make_interval(mins => n)
  from generate_series(101, 111) n;
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id, ta_decision,
   candidate_group, candidate_group_viewer, group_sub, group_sub_viewer, scorecard_at,
   facts_version, source_stamp, source_claimed_at)
select _grp_tests.cid(x.n), '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1',
       timestamptz '2026-12-02' + make_interval(mins => x.n), x.status, x.k, x.kv, false, 1,
       case when x.rec is null then null else 60 end, x.rec, case when x.rec is null then null else 'not_reviewed' end,
       false, x.added, '0f990000-0000-4000-8000-0000000000e3', null,
       x.g, x.gv, x.sub, x.subv, x.scored, 27, md5(x.n::text), now()
  from (values
    (101, 'queued',   'queued',              'queued',              null,      'in_process',   'in_process',   null,                  null,                  timestamptz '2026-12-15T18:30:00Z', null::timestamptz),
    (102, 'screened', 'screened',            'screened',            'advance', 'select',       'select',       null,                  null,                  timestamptz '2026-12-10T00:00:00Z', timestamptz '2026-12-16T18:29:59Z'),
    (103, 'screened', 'screened',            'screened',            'hold',    'borderline',   'borderline',   null,                  null,                  timestamptz '2026-12-10T00:00:00Z', timestamptz '2026-12-16T18:30:00Z'),
    (104, 'rejected', 'rejected',            'rejected',            null,      'reject',       'reject',       null,                  null,                  timestamptz '2026-12-15T18:29:59Z', null),
    (105, 'queued',   'abandoned_no_answer', 'abandoned_no_answer', null,      'no_response',  'no_response',  null,                  null,                  timestamptz '2026-12-10T00:00:00Z', null),
    (106, 'queued',   'phone_failed',        'phone_failed',        null,      'disconnected', 'disconnected', 'phone_failed',        'phone_failed',        timestamptz '2026-12-10T00:00:00Z', null),
    (107, 'queued',   'queued',              'queued',              null,      'disconnected', 'disconnected', 'archived_unscreened', 'archived_unscreened', timestamptz '2026-12-10T00:00:00Z', null),
    (108, 'queued',   'abandoned_hung_up',   'abandoned_no_answer', null,      'disconnected', 'no_response',  'abandoned_hung_up',   null,                  timestamptz '2026-12-10T00:00:00Z', null),
    (109, 'screened', 'screened',            'screened',            'advance', 'advanced',     'advanced',     null,                  null,                  timestamptz '2026-12-10T00:00:00Z', timestamptz '2026-12-01T00:00:00Z'),
    (110, 'advanced', 'advanced',            'advanced',            null,      'hired',        'hired',        null,                  null,                  timestamptz '2026-12-10T00:00:00Z', null)
  ) as x(n, status, k, kv, rec, g, gv, sub, subv, added, scored);
delete from screening_v2.candidate_list_dirty;

-- ═══ G1 posture ════════════════════════════════════════════════════════════
do $$
declare
  c text;
  r text;
begin
  foreach c in array array['candidate_group', 'candidate_group_viewer', 'group_sub', 'group_sub_viewer', 'scorecard_at'] loop
    perform _grp_tests.ok('G1 ' || c || ' is nullable',
      exists (select 1 from information_schema.columns
               where table_schema = 'screening_v2' and table_name = 'candidate_list_facts' and column_name = c and is_nullable = 'YES'));
    perform _grp_tests.ok('G1 ' || c || ' is in no index',
      not exists (select 1 from pg_index i where i.indrelid = 'screening_v2.candidate_list_facts'::regclass
                   and pg_get_indexdef(i.indexrelid) like '%' || c || '%'));
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    perform _grp_tests.ok('G1 ' || r || ' may not execute candidate_ashby_positions',
      not has_function_privilege(r, 'screening_v2.candidate_ashby_positions(uuid[])', 'execute'));
    perform _grp_tests.ok('G1 ' || r || ' may not execute apply_v4',
      not has_function_privilege(r, 'screening_v2.candidate_list_apply_v4(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  end loop;
  perform _grp_tests.ok('G1 service_role may execute candidate_ashby_positions',
    has_function_privilege('service_role', 'screening_v2.candidate_ashby_positions(uuid[])', 'execute'));
  perform _grp_tests.ok('G1 service_role may execute apply_v4',
    has_function_privilege('service_role', 'screening_v2.candidate_list_apply_v4(uuid,timestamptz,smallint,jsonb,uuid[],uuid[])', 'execute'));
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    perform _grp_tests.ok('G1 ' || r || ' may not execute candidate_list_groups',
      not has_function_privilege(r, 'screening_v2.candidate_list_groups(jsonb)', 'execute'));
    perform _grp_tests.ok('G1 ' || r || ' may not execute the catalogue trigger function',
      not has_function_privilege(r, 'screening_v2.candidate_list_dirty_stage_catalog()', 'execute'));
  end loop;
  perform _grp_tests.ok('G1 positions is SECURITY DEFINER with a pinned search_path',
    exists (select 1 from pg_proc p where p.oid = 'screening_v2.candidate_ashby_positions(uuid[])'::regprocedure
             and p.prosecdef and exists (select 1 from unnest(p.proconfig) x where x like 'search_path=%')));
  perform _grp_tests.ok('G1 three catalogue triggers',
    (select count(*) from pg_trigger where tgrelid = 'screening_v2.ashby_stage_catalog'::regclass
      and tgname in ('trg_candidate_list_dirty_stage_ins', 'trg_candidate_list_dirty_stage_upd', 'trg_candidate_list_dirty_stage_del')) = 3);
end;
$$;

-- ═══ G2 the position rule ══════════════════════════════════════════════════
do $$
declare
  c record;
begin
  for c in select * from _grp_tests.cases order by n loop
    perform _grp_tests.ok('G2 ' || c.n || ' ' || c.what, _grp_tests.pos(c.n) = c.expect, 'got ' || _grp_tests.pos(c.n));
  end loop;
  perform _grp_tests.ok('G2 the scored session''s application beats a newer one', _grp_tests.pos(15) = 'archived', _grp_tests.pos(15));
  perform _grp_tests.ok('G2 with no assessment the newest link decides', _grp_tests.pos(16) = 'advanced', _grp_tests.pos(16));
  perform _grp_tests.ok('G2 the application answered is that one',
    (select application_link_id from screening_v2.candidate_ashby_positions(array[_grp_tests.cid(16)])) = _grp_tests.lid(160));
  perform _grp_tests.ok('G2 one call, one row per tracked candidate',
    (select count(*) from screening_v2.candidate_ashby_positions(array(select _grp_tests.cid(n) from _grp_tests.cases))) = 14);
  perform _grp_tests.ok('G2 null and empty input answer nothing',
    not exists (select 1 from screening_v2.candidate_ashby_positions(null))
    and not exists (select 1 from screening_v2.candidate_ashby_positions(array[]::uuid[])));
end;
$$;

-- ═══ G3 the query's filters ════════════════════════════════════════════════
do $$
declare
  g record;
begin
  select * into g from screening_v2.candidate_list_groups('{}'::jsonb);
  perform _grp_tests.ok('G3 absent is none', g.groups = array[]::text[] and g.added_lo is null and g.added_hi is null
    and g.scored_lo is null and g.scored_hi is null);
  select * into g from screening_v2.candidate_list_groups('{"groups": ["select", "hired"], "added_from": "2026-12-16", "added_to": "2026-12-16"}'::jsonb);
  perform _grp_tests.ok('G3 groups kept in order', g.groups = array['select', 'hired']);
  perform _grp_tests.ok('G3 an IST day starts at 00:00 IST (18:30 UTC the day before)', g.added_lo = timestamptz '2026-12-15T18:30:00Z', g.added_lo::text);
  perform _grp_tests.ok('G3 and ends at the next 00:00 IST', g.added_hi = timestamptz '2026-12-16T18:30:00Z', g.added_hi::text);
  select * into g from screening_v2.candidate_list_groups('{"scored_to": "2026-12-17"}'::jsonb);
  perform _grp_tests.ok('G3 an open start', g.scored_lo is null and g.scored_hi = timestamptz '2026-12-17T18:30:00Z');
  perform _grp_tests.raises('G3 an unknown group', $q$select screening_v2.candidate_list_groups('{"groups": ["queued"]}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a repeated group', $q$select screening_v2.candidate_list_groups('{"groups": ["select", "select"]}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a string, not an array', $q$select screening_v2.candidate_list_groups('{"groups": "select"}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a malformed day', $q$select screening_v2.candidate_list_groups('{"added_from": "16-12-2026"}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a day that does not exist', $q$select screening_v2.candidate_list_groups('{"scored_from": "2026-02-30"}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a reversed range', $q$select screening_v2.candidate_list_groups('{"added_from": "2026-12-17", "added_to": "2026-12-16"}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 a number', $q$select screening_v2.candidate_list_groups('{"added_to": 20261216}'::jsonb)$q$, '22023');
  perform _grp_tests.raises('G3 the page refuses a bad group',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _grp_tests.q('{"groups": ["maybe"]}')), '22023');
end;
$$;

-- ═══ G4 apply_v4 ═══════════════════════════════════════════════════════════
do $$
declare
  v_claim jsonb;
  v_row jsonb;
  v jsonb;
  v_sql text := 'select screening_v2.candidate_list_apply_v4(%L::uuid, %L::timestamptz, 27::smallint, %L::jsonb)';
begin
  perform screening_v2.candidate_list_mark_dirty(array[_grp_tests.cid(101)]);
  v_claim := screening_v2.candidate_list_claim_dirty(10, 60, null);
  select to_jsonb(f) into v_row from screening_v2.candidate_list_facts f where f.candidate_id = _grp_tests.cid(101);
  perform _grp_tests.raises('G4 a row without a group refuses the batch',
    format(v_sql, v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row - 'candidate_group')), '22023');
  perform _grp_tests.raises('G4 a group that is not a string refuses the batch',
    format(v_sql, v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"candidate_group_viewer": 1}'::jsonb)), '22023');
  perform _grp_tests.raises('G4 an unknown group is refused by the check',
    format(v_sql, v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"candidate_group": "queued"}'::jsonb)), '23514');
  perform _grp_tests.raises('G4 a sub-status outside Disconnected is refused by the check',
    format(v_sql, v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"group_sub": "phone_failed"}'::jsonb)), '23514');
  perform _grp_tests.raises('G4 a scorecard date without a recommendation is refused by the check',
    format(v_sql, v_claim->>'token', v_claim->>'claimed_at', jsonb_build_array(v_row || '{"scorecard_at": "2026-12-16T00:00:00Z"}'::jsonb)), '23514');
  v := screening_v2.candidate_list_apply_v4((v_claim->>'token')::uuid, (v_claim->>'claimed_at')::timestamptz, 27::smallint,
    jsonb_build_array(v_row || '{"candidate_group": "disconnected", "candidate_group_viewer": "disconnected", "group_sub": "opted_out", "group_sub_viewer": "opted_out"}'::jsonb));
  perform _grp_tests.ok('G4 apply_v4 writes the group and its sub-status', (v->>'written')::integer = 1
    and (select candidate_group = 'disconnected' and group_sub = 'opted_out' from screening_v2.candidate_list_facts
          where candidate_id = _grp_tests.cid(101)), v::text);
  delete from screening_v2.candidate_list_dirty;
  -- Back as the reads expect it.
  update screening_v2.candidate_list_facts set candidate_group = 'in_process', candidate_group_viewer = 'in_process',
         group_sub = null, group_sub_viewer = null where candidate_id = _grp_tests.cid(101);
end;
$$;

-- ═══ G5 freshness ══════════════════════════════════════════════════════════
do $$
declare
  v_stamp text;
  v_stamp2 text;
begin
  delete from screening_v2.candidate_list_dirty;
  update screening_v2.ashby_stage_catalog set last_seen_at = now() + interval '1 minute', updated_at = now()
   where interview_plan_id in ('grp-plan', 'grp-plan2');
  perform _grp_tests.ok('G5 the worker''s catalogue sync marks nothing', _grp_tests.marks(_grp_tests.cid(5)) = 0
    and _grp_tests.marks(_grp_tests.cid(2)) = 0);

  update screening_v2.ashby_stage_catalog set title = 'Other plan stage, renamed', order_in_plan = 3 where stage_id = 'grp-p2-x';
  perform _grp_tests.ok('G5 an edit of another plan marks nobody of this one', _grp_tests.marks(_grp_tests.cid(5)) = 0);

  select s.source_stamp into v_stamp from screening_v2.candidate_list_source_stamps(array[_grp_tests.cid(5)]) s;
  -- Document Submission moved before Reference Check: it is now advanced, not hired.
  update screening_v2.ashby_stage_catalog set order_in_plan = 12 where stage_id = 'grp-docs';
  perform _grp_tests.ok('G5 a reorder moves the position', _grp_tests.pos(5) = 'advanced', _grp_tests.pos(5));
  perform _grp_tests.ok('G5 a reorder marks the candidates in that plan',
    _grp_tests.marks(_grp_tests.cid(5)) = 1 and _grp_tests.marks(_grp_tests.cid(2)) = 1 and _grp_tests.marks(_grp_tests.cid(14)) = 0);
  select s.source_stamp into v_stamp2 from screening_v2.candidate_list_source_stamps(array[_grp_tests.cid(5)]) s;
  perform _grp_tests.ok('G5 the stamp moves with the position', v_stamp2 <> v_stamp);
  update screening_v2.ashby_stage_catalog set order_in_plan = 14 where stage_id = 'grp-docs';
  delete from screening_v2.candidate_list_dirty;

  insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source)
  values ('grp-new', 'grp-plan', 'A new stage', 'Active', 6, 'other', 'default');
  perform _grp_tests.ok('G5 a new stage marks the plan''s candidates', _grp_tests.marks(_grp_tests.cid(3)) = 1);
  delete from screening_v2.candidate_list_dirty;
  delete from screening_v2.ashby_stage_catalog where stage_id = 'grp-new';
  perform _grp_tests.ok('G5 a removed stage marks them too', _grp_tests.marks(_grp_tests.cid(3)) = 1);
  delete from screening_v2.candidate_list_dirty;

  update screening_v2.ashby_application_progress set current_stage_id = 'grp-ref' where application_link_id = _grp_tests.lid(3);
  perform _grp_tests.ok('G5 a stage move marks the candidate (0198''s trigger)', _grp_tests.marks(_grp_tests.cid(3)) = 1);
  perform _grp_tests.ok('G5 and moves it to hired at Reference Check', _grp_tests.pos(3) = 'hired');
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ G6 the reads ══════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  f0 jsonb;
  r jsonb;
begin
  v := screening_v2.candidate_list_page(_grp_tests.q(), 50);
  perform _grp_tests.ok('G6 no filter: the job''s ten rows', (v->>'total')::integer = 10, v::text);
  perform _grp_tests.ok('G6 every row carries group, group_sub and scorecard_at',
    (select count(*) from jsonb_array_elements(v->'rows') e(r) where e.r ? 'group' and e.r ? 'group_sub' and e.r ? 'scorecard_at') = 10);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '107';
  perform _grp_tests.ok('G6 a Disconnected row carries its sub-status', r->>'group' = 'disconnected' and r->>'group_sub' = 'archived_unscreened', r::text);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '102';
  perform _grp_tests.ok('G6 a row carries its scorecard date', (r->>'scorecard_at')::timestamptz = timestamptz '2026-12-16T18:29:59Z'
    and r->'group_sub' = 'null'::jsonb, r::text);

  f0 := screening_v2.candidate_list_facets(_grp_tests.q());
  perform _grp_tests.ok('G6 all eight groups, zeros included',
    f0->'group' = '{"in_process": 1, "select": 1, "borderline": 1, "reject": 1, "no_response": 1, "disconnected": 3, "advanced": 1, "hired": 1}'::jsonb,
    (f0->'group')::text);
  perform _grp_tests.ok('G6 the eight add up to the list''s total and to group_total',
    _grp_tests.eight(f0) = 10 and (f0->>'group_total')::integer = 10 and (f0->>'group_pending')::integer = 0
    and (f0->>'total')::integer = 10, f0::text);
  perform _grp_tests.ok('G6 the sub-statuses add up to Disconnected',
    f0->'group_sub' = '{"phone_failed": 1, "archived_unscreened": 1, "abandoned_hung_up": 1}'::jsonb, (f0->'group_sub')::text);

  f := screening_v2.candidate_list_facets(_grp_tests.q('{"groups": ["select"], "statuses": ["phone_failed"]}'));
  perform _grp_tests.ok('G6 choosing a group or a status never changes the bar',
    f->'group' = f0->'group' and f->'group_sub' = f0->'group_sub' and f->'group_total' = f0->'group_total', f::text);

  f := screening_v2.candidate_list_facets(_grp_tests.q('{"staff": false, "with_phone": false}'));
  perform _grp_tests.ok('G6 a viewer counts the viewer''s groups',
    (f->'group'->>'no_response')::integer = 2 and (f->'group'->>'disconnected')::integer = 2 and _grp_tests.eight(f) = 10
    and not (f->'group_sub' ? 'abandoned_hung_up'), f::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"staff": false, "with_phone": false}'), 50);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where right(e.r->>'id', 3) = '108';
  perform _grp_tests.ok('G6 a viewer''s row carries the viewer''s group', r->>'group' = 'no_response' and r->'group_sub' = 'null'::jsonb, r::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"staff": false, "with_phone": false, "groups": ["no_response"]}'), 50);
  perform _grp_tests.ok('G6 a viewer''s group filter takes the viewer''s group', _grp_tests.ids(v) = '105,108', v::text);

  v := screening_v2.candidate_list_page(_grp_tests.q('{"groups": ["select", "reject"]}'), 50);
  perform _grp_tests.ok('G6 the group filter', (v->>'total')::integer = 2 and _grp_tests.ids(v) = '102,104', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"groups": ["disconnected"]}'), 2);
  perform _grp_tests.ok('G6 the group filter pages', (v->>'total')::integer = 3 and (v->>'has_more')::boolean, v::text);

  v := screening_v2.candidate_list_page(_grp_tests.q('{"statuses": ["phone_failed"]}'), 50);
  perform _grp_tests.ok('G6 a status alone: by its key', _grp_tests.ids(v) = '106', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"statuses": ["archived_unscreened"]}'), 50);
  perform _grp_tests.ok('G6 a sub-status that is no key: by the sub-status', (v->>'total')::integer = 1 and _grp_tests.ids(v) = '107', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"statuses": ["queued"]}'), 50);
  perform _grp_tests.ok('G6 a status key keeps every row of that key', _grp_tests.ids(v) = '101,107', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"groups": ["select", "disconnected"], "statuses": ["phone_failed"]}'), 50);
  perform _grp_tests.ok('G6 with groups, a status narrows Disconnected only', (v->>'total')::integer = 2 and _grp_tests.ids(v) = '102,106', v::text);

  v := screening_v2.candidate_list_page(_grp_tests.q('{"added_from": "2026-12-16", "added_to": "2026-12-16"}'), 50);
  perform _grp_tests.ok('G6 added today: 00:00:00 IST is in', (v->>'total')::integer = 1 and _grp_tests.ids(v) = '101', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"added_from": "2026-12-15", "added_to": "2026-12-15"}'), 50);
  perform _grp_tests.ok('G6 added the day before: 23:59:59 IST is in', _grp_tests.ids(v) = '104', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"scored_from": "2026-12-16", "scored_to": "2026-12-16"}'), 50);
  perform _grp_tests.ok('G6 scored on the 16th: 23:59:59 IST is in, 00:00 IST the next day is not', _grp_tests.ids(v) = '102', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"scored_from": "2026-12-17"}'), 50);
  perform _grp_tests.ok('G6 scored from the 17th', _grp_tests.ids(v) = '103', v::text);
  v := screening_v2.candidate_list_page(_grp_tests.q('{"scored_from": "2000-01-01"}'), 50);
  perform _grp_tests.ok('G6 a null scorecard date never matches', (v->>'total')::integer = 3 and _grp_tests.ids(v) = '102,103,109', v::text);

  f := screening_v2.candidate_list_facets(_grp_tests.q('{"scored_from": "2000-01-01"}'));
  perform _grp_tests.ok('G6 under a date filter the counts agree with the list',
    (f->>'total')::integer = 3 and _grp_tests.eight(f) = 3 and (f->'recommendation'->>'advance')::integer = 2
    and (f->'job_state'->>'all')::integer = 3, f::text);

  v := screening_v2.candidate_list_review_next(_grp_tests.q('{"groups": ["select", "borderline"]}'), _grp_tests.cid(102));
  perform _grp_tests.ok('G6 the walk takes the group filter', v->>'next_id' = _grp_tests.cid(103)::text
    and (v->>'others_not_reviewed')::integer = 1, v::text);
  v := screening_v2.candidate_dashboard_summary(jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true));
  perform _grp_tests.ok('G6 the Dashboard runs and its recent rows carry the groups',
    jsonb_typeof(v->'recent') = 'array' and (jsonb_array_length(v->'recent') = 0 or (v->'recent'->0) ? 'group'), v::text);
end;
$$;

-- ═══ G7 during a rebuild ═══════════════════════════════════════════════════
-- A row an older API wrote (version 23, no group): readiness says not ready, so the web keeps the legacy
-- list; the counts still add up (the row is in group_pending), nobody missing, nobody twice.
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   in_flight_shell, waiting_since, ashby_job_mapping_id, facts_version, source_stamp, source_claimed_at)
values (_grp_tests.cid(111), '0f990000-0000-4000-8000-0000000000b1', '0f990000-0000-4000-8000-0000000000a1',
        timestamptz '2026-12-02', 'queued', 'queued', 'queued', false, 0, false, timestamptz '2026-12-10', '0f990000-0000-4000-8000-0000000000e3',
        23, md5('111'), now());
delete from screening_v2.candidate_list_dirty;
do $$
declare
  f jsonb;
  v jsonb;
begin
  f := screening_v2.candidate_list_facets(_grp_tests.q());
  v := screening_v2.candidate_list_page(_grp_tests.q(), 50);
  perform _grp_tests.ok('G7 a row not yet grouped is pending, and the counts still add up to the list',
    (f->>'group_pending')::integer = 1 and _grp_tests.eight(f) = 10 and (f->>'group_total')::integer = 11
    and (v->>'total')::integer = 11, f::text);
  perform _grp_tests.ok('G7 readiness is not ready while such a row exists',
    (screening_v2.candidate_list_readiness(27::smallint)->>'other_version')::boolean);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _grp_tests.passed;
  raise notice 'REPORT CANDIDATE GROUPS: % assertions passed', n;
end;
$$;

rollback;
