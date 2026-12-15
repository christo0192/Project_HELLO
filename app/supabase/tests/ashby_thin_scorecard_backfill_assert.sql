-- 0204: the read-only list behind the thin-call scorecard backfill (request 2A), proven on real Postgres.
--
-- Executed by scripts/test-ashby-thin-scorecard-backfill.sh inside scripts/supabase-test.sh's local
-- Supabase stack, against the complete schema (every migration applied; never stubs). ONE transaction,
-- rolled back; any failed assertion raises and stops psql.
--
-- What it proves:
--   T1 posture: executable by service_role only; PUBLIC, anon and authenticated may not (a real call as
--      anon or authenticated is refused 42501, as service_role it answers); stable, security definer.
--   T2 the rule, one link per case: a thin call (evidence insufficient) with a verdict and no card is
--      listed, with the session of its NEWEST assessment (the link's own session or a phone engagement's);
--      each exclusion has one link that must be left out: a decision grade, no verdict, a scorecard_write
--      in any state, a terminal link, an erasure (terminal reason or the erasure list), a public booking
--      import, an appeal block, a restriction or erasure request (pending, in progress or fulfilled; an
--      export or a rejected request does not exclude), an archived, drift, wrong-form or AI Interview
--      mapping, no mapping, no candidate, and a newer decision on another session of the link.
--   T3 scope: paused mappings only when asked; the counts fields (mapping status, verdict, still in the
--      AI screening stage, answered none).
--   T4 order and limit: paused first, then the oldest assessment, then the link id; p_limit takes the
--      first rows, 0 and NULL take none, and a huge one is clamped.
--   T5 read-only: a call writes nothing, and a link that gets a scorecard_write is never listed again.
--
-- Rows are made up ("Thin backfill candidate N"). Every count is scoped to this test's own links.

begin;

create schema _tsb_tests;
create table _tsb_tests.passed (label text primary key);

create function _tsb_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'THIN SCORECARD BACKFILL FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _tsb_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

-- Ids: kind 1 candidate, 2 link, 3 session, 4 engagement, 5 assessment, 6 second session, 7 second assessment.
create function _tsb_tests.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f9a0000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;

-- Mapping ids by name.
create function _tsb_tests.mid(p_name text) returns uuid language sql immutable as $$
  select case p_name
    when 'enabled'  then '0f9a0000-0000-4000-8000-0000000000e1'
    when 'paused'   then '0f9a0000-0000-4000-8000-0000000000e2'
    when 'archived' then '0f9a0000-0000-4000-8000-0000000000e3'
    when 'drift'    then '0f9a0000-0000-4000-8000-0000000000e4'
    when 'wrongform' then '0f9a0000-0000-4000-8000-0000000000e5'
    when 'interview' then '0f9a0000-0000-4000-8000-0000000000e6'
  end::uuid
$$;

-- This test's own rows of the list.
create function _tsb_tests.listed(p_include_paused boolean, p_limit integer default 1000)
returns table (n integer, session_n integer, mapping_status text, recommendation text, in_ai_stage boolean, answered_none boolean, pos bigint)
language sql as $$
  select (right(r.application_link_id::text, 12))::integer,
         case when r.session_id::text like '0f9a0000-0000-4000-8600-%' then -(right(r.session_id::text, 12))::integer
              else (right(r.session_id::text, 12))::integer end,
         r.mapping_status, r.recommendation, r.in_ai_stage, r.answered_none,
         row_number() over ()
    from screening_v2.ashby_thin_scorecard_backfill_rows(p_include_paused, p_limit) r
   where r.application_link_id::text like '0f9a0000-0000-4000-8200-%'
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email) values ('0f9a0000-0000-4000-8000-0000000000a1', 'thin-backfill-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f9a0000-0000-4000-8000-0000000000b1', 'Thin backfill role');

insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
   screening_mode, feedback_form_id, archived_at, mapping_kind)
values
  (_tsb_tests.mid('enabled'),   'tsb-job-1', '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
   'tsb-christy', 'tsb-christy', 'enabled', 'manual', 'phone_primary', '1c9a92c0-c18f-4bf1-898f-c29e71d7d303', null, 'screening'),
  (_tsb_tests.mid('paused'),    'tsb-job-2', '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
   'tsb-christy', 'tsb-christy', 'paused', 'manual', 'phone_primary', '1c9a92c0-c18f-4bf1-898f-c29e71d7d303', null, 'screening'),
  (_tsb_tests.mid('archived'),  'tsb-job-3', '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
   'tsb-christy', 'tsb-christy', 'paused', 'manual', 'phone_primary', '1c9a92c0-c18f-4bf1-898f-c29e71d7d303', now() - interval '3 days', 'screening'),
  (_tsb_tests.mid('drift'),     'tsb-job-4', '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
   'tsb-christy', 'tsb-christy', 'drift', 'manual', 'phone_primary', '1c9a92c0-c18f-4bf1-898f-c29e71d7d303', null, 'screening'),
  (_tsb_tests.mid('wrongform'), 'tsb-job-5', '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1',
   'tsb-christy', 'tsb-christy', 'enabled', 'manual', 'phone_primary', 'another-form-id', null, 'screening');
-- An AI Interview mapping (0152): no role, no stages, no form, by its shape check. Paused.
insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, status, delivery_mode, mapping_kind)
values (_tsb_tests.mid('interview'), 'tsb-job-6', null, '0f9a0000-0000-4000-8000-0000000000a1', 'paused', 'manual', 'r1_interview');

-- The cases. via: 'eng' = the assessment's session is a phone engagement's, 'link' = the link's own session.
-- grade/reason/answered/planned/rec: the NEWEST assessment. listed_all / listed_enabled: the expectation.
create table _tsb_tests.cases (
  n integer primary key, mapping text, via text, grade text, reason text, answered integer, planned integer,
  rec text, minutes integer, listed_enabled boolean, listed_all boolean, what text);
insert into _tsb_tests.cases values
  (1,  'enabled',   'eng',  'insufficient', 'partial_thin',        2,    10,   'reject',  100, true,  true,  'a thin Reject, 2 of 10'),
  (2,  'enabled',   'eng',  'insufficient', 'no_candidate_speech', 0,    10,   'advance', 200, true,  true,  'a thin Select that answered none'),
  (3,  'paused',    'eng',  'insufficient', 'infra_interrupted',   1,    5,    'hold',    300, false, true,  'a thin Borderline on a paused job'),
  (4,  'enabled',   'eng',  'decision',     'complete_call',       5,    5,    'reject',  400, false, false, 'a decision grade'),
  (5,  'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    null,      410, false, false, 'a thin call with no verdict'),
  (6,  'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  420, false, false, 'a failed scorecard_write already there'),
  (7,  'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  430, false, false, 'a terminal (withdrawn) link'),
  (8,  'enabled',   'link', 'insufficient', 'partial_thin',        1,    5,    'reject',  440, false, false, 'ended by a subject erasure'),
  (9,  'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  450, false, false, 'on the erasure list'),
  (10, 'enabled',   'link', 'insufficient', 'partial_thin',        1,    5,    'reject',  460, false, false, 'a public booking import'),
  (11, 'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  470, false, false, 'decision use blocked by an appeal'),
  (12, 'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  480, false, false, 'a pending restriction request'),
  (13, 'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  490, false, false, 'a fulfilled erasure request'),
  (14, 'enabled',   'eng',  'insufficient', 'partial_thin',        3,    8,    'hold',    500, true,  true,  'an export request does not exclude'),
  (15, 'enabled',   'eng',  'insufficient', 'no_plan',             null, null, 'advance', 510, true,  true,  'a rejected restriction does not exclude'),
  (16, 'archived',  'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  520, false, false, 'an archived (paused) mapping'),
  (17, 'drift',     'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  530, false, false, 'a drift mapping'),
  (18, 'wrongform', 'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  540, false, false, 'another feedback form'),
  (19, 'interview', 'link', 'insufficient', 'partial_thin',        1,    5,    'reject',  550, false, false, 'an AI Interview mapping'),
  (20, 'enabled',   'two',  'decision',     'complete_call',       4,    4,    'hold',    560, false, false, 'an older thin session, a newer decision'),
  (21, 'enabled',   'two',  'insufficient', 'partial_thin',        2,    6,    'reject',  570, true,  true,  'an older decision, a newer thin session'),
  (22, 'enabled',   'link', 'insufficient', 'evidence_read_failed', null, null, 'reject', 580, true,  true,  'the link''s own session'),
  (23, 'enabled',   'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  590, true,  true,  'left Hello Christy'),
  (24, 'none',      'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  600, false, false, 'no mapping'),
  (25, 'paused',    'eng',  'insufficient', 'partial_thin',        1,    5,    'reject',  50,  false, true,  'the oldest, on a paused job');

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
select _tsb_tests.id(1, n), 'Thin backfill candidate ' || n, 'thin.backfill.' || n || '@example.test', 'screened',
       '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1'
  from _tsb_tests.cases;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select _tsb_tests.id(3, n), _tsb_tests.id(1, n), 'live', 'created' from _tsb_tests.cases;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select _tsb_tests.id(6, n), _tsb_tests.id(1, n), 'live', 'created' from _tsb_tests.cases where via = 'two';

insert into screening_v2.ashby_application_links
  (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, session_id, intake_type)
select _tsb_tests.id(2, n), 'tsb-app-' || n, _tsb_tests.id(1, n),
       case when mapping = 'none' then null else _tsb_tests.mid(mapping) end, 'tsb-christy',
       case when via = 'link' then _tsb_tests.id(3, n) when via = 'two' then _tsb_tests.id(6, n) end,
       case when n = 10 then 'r1_public_booking' else 'phone_parsing' end
  from _tsb_tests.cases;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state, session_id)
select _tsb_tests.id(4, n), _tsb_tests.id(2, n), _tsb_tests.id(1, n), 'eligible', _tsb_tests.id(3, n)
  from _tsb_tests.cases where via in ('eng', 'two');

-- The newest assessment of each case, on session 3.n.
insert into screening_v2.assessments
  (id, session_id, candidate_id, source, overall_score, recommendation, provenance,
   evidence_grade, evidence_reason, evidence_answered, evidence_planned, created_at)
select _tsb_tests.id(5, n), _tsb_tests.id(3, n), _tsb_tests.id(1, n), 'phone', 40, rec,
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"thin-assert","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
       grade, reason, answered, planned, timestamptz '2026-10-01' + make_interval(mins => minutes)
  from _tsb_tests.cases;
-- The older assessment of the two-session cases, on the link's own session 6.n: 20 older thin with a
-- verdict (a newer decision wins), 21 older decision (a newer thin call wins).
insert into screening_v2.assessments
  (id, session_id, candidate_id, source, overall_score, recommendation, provenance,
   evidence_grade, evidence_reason, evidence_answered, evidence_planned, created_at)
select _tsb_tests.id(7, n), _tsb_tests.id(6, n), _tsb_tests.id(1, n), 'phone', 40, 'reject',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"thin-assert","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
       case when n = 20 then 'insufficient' else 'decision' end,
       case when n = 20 then 'partial_thin' else 'complete_call' end,
       case when n = 20 then 1 else 5 end, 5,
       timestamptz '2026-10-01' + make_interval(mins => minutes - 30)
  from _tsb_tests.cases where via = 'two';

-- Hello Christy intervals: open for every enabled/paused case but 23, which left it.
insert into screening_v2.ashby_application_stage_intervals (application_link_id, history_id, stage_id, entered_at, left_at)
select _tsb_tests.id(2, n), 'tsb-hist-' || n, 'tsb-christy', timestamptz '2026-09-30', case when n = 23 then timestamptz '2026-10-05' end
  from _tsb_tests.cases where mapping in ('enabled', 'paused');

-- The exclusions' own rows.
insert into screening_v2.ashby_operations (application_link_id, provider, operation_type, operation_key, state, error_code)
values (_tsb_tests.id(2, 6), 'ashby', 'scorecard_write', 'ashby:scorecard:link:' || _tsb_tests.id(2, 6), 'failed', 'evidence_insufficient');
update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _tsb_tests.id(2, 7);
update screening_v2.ashby_application_links set terminal_reason = 'subject_erasure' where id = _tsb_tests.id(2, 8);
insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tsb_tests.id(2, 9));
update screening_v2.candidates set decision_use_blocked_at = now() where id = _tsb_tests.id(1, 11);
insert into screening_v2.data_subject_requests
  (candidate_id, request_type, request_status, requested_by, fulfilled_at, rejection_reason) values
  (_tsb_tests.id(1, 12), 'restrict', 'pending',   '0f9a0000-0000-4000-8000-0000000000a1', null,  null),
  (_tsb_tests.id(1, 13), 'delete',   'fulfilled', '0f9a0000-0000-4000-8000-0000000000a1', now(), null),
  (_tsb_tests.id(1, 14), 'export',   'pending',   '0f9a0000-0000-4000-8000-0000000000a1', null,  null),
  (_tsb_tests.id(1, 15), 'restrict', 'rejected',  '0f9a0000-0000-4000-8000-0000000000a1', null,  'Not applicable');

-- A link with no candidate (26): its thin assessment is reached through its own session.
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
values (_tsb_tests.id(1, 26), 'Thin backfill candidate 26', 'thin.backfill.26@example.test', 'screened',
        '0f9a0000-0000-4000-8000-0000000000b1', '0f9a0000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values (_tsb_tests.id(3, 26), _tsb_tests.id(1, 26), 'live', 'created');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, session_id)
values (_tsb_tests.id(2, 26), 'tsb-app-26', null, _tsb_tests.mid('enabled'), 'tsb-christy', _tsb_tests.id(3, 26));
insert into screening_v2.assessments
  (id, session_id, candidate_id, source, overall_score, recommendation, provenance,
   evidence_grade, evidence_reason, evidence_answered, evidence_planned)
values (_tsb_tests.id(5, 26), _tsb_tests.id(3, 26), _tsb_tests.id(1, 26), 'phone', 40, 'reject',
        '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"thin-assert","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
        'insufficient', 'partial_thin', 1, 5);

-- ═══ T1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
  v_state text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    perform _tsb_tests.ok('T1 ' || r || ' may not execute the list',
      not has_function_privilege(r, 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)', 'execute'));
  end loop;
  perform _tsb_tests.ok('T1 service_role may execute the list',
    has_function_privilege('service_role', 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)', 'execute'));
  -- A NULL acl is the default, which grants PUBLIC execute: the revoke must have made it explicit.
  perform _tsb_tests.ok('T1 PUBLIC holds no execute grant',
    (select p.proacl is not null from pg_proc p
      where p.oid = 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)'::regprocedure)
    and not exists (
      select 1 from pg_proc p, aclexplode(p.proacl) a
       where p.oid = 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)'::regprocedure
         and a.grantee = 0 and a.privilege_type = 'EXECUTE'));
  perform _tsb_tests.ok('T1 stable and security definer',
    exists (select 1 from pg_proc p
             where p.oid = 'screening_v2.ashby_thin_scorecard_backfill_rows(boolean, integer)'::regprocedure
               and p.provolatile = 's' and p.prosecdef));

  foreach r in array array['anon', 'authenticated'] loop
    v_state := null;
    begin
      execute format('set local role %I', r);
      perform 1 from screening_v2.ashby_thin_scorecard_backfill_rows(true, 10);
      raise exception 'accepted';
    exception when others then
      get stacked diagnostics v_state = returned_sqlstate;
    end;
    perform _tsb_tests.ok('T1 a call as ' || r || ' is refused (42501)', v_state = '42501', coalesce(v_state, 'null'));
  end loop;
end;
$$;

set local role service_role;
select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 10);
reset role;

-- ═══ T2 the rule ═══════════════════════════════════════════════════════════
do $$
declare
  c record;
  v_listed boolean;
begin
  for c in select * from _tsb_tests.cases order by n loop
    v_listed := exists (select 1 from _tsb_tests.listed(true) l where l.n = c.n);
    perform _tsb_tests.ok(format('T2 case %s (%s): scope all', c.n, c.what), v_listed = c.listed_all,
      format('listed %s, expected %s', v_listed, c.listed_all));
    v_listed := exists (select 1 from _tsb_tests.listed(false) l where l.n = c.n);
    perform _tsb_tests.ok(format('T2 case %s (%s): scope enabled', c.n, c.what), v_listed = c.listed_enabled,
      format('listed %s, expected %s', v_listed, c.listed_enabled));
  end loop;
  perform _tsb_tests.ok('T2 a link with no candidate is left out',
    not exists (select 1 from _tsb_tests.listed(true) l where l.n = 26));
  -- The session of the NEWEST assessment: an engagement's, the link's own, the newer of two.
  perform _tsb_tests.ok('T2 case 1 lists its engagement session',
    (select l.session_n from _tsb_tests.listed(true) l where l.n = 1) = 1);
  perform _tsb_tests.ok('T2 case 22 lists the link''s own session',
    (select l.session_n from _tsb_tests.listed(true) l where l.n = 22) = 22);
  perform _tsb_tests.ok('T2 case 21 lists the newer (engagement) session, not the link''s older one',
    (select l.session_n from _tsb_tests.listed(true) l where l.n = 21) = 21);
end;
$$;

-- ═══ T3 scope and the count fields ════════════════════════════════════════
do $$
begin
  perform _tsb_tests.ok('T3 scope all lists 9 of this test''s links',
    (select count(*) from _tsb_tests.listed(true)) = 9, (select count(*)::text from _tsb_tests.listed(true)));
  perform _tsb_tests.ok('T3 scope enabled lists 7',
    (select count(*) from _tsb_tests.listed(false)) = 7, (select count(*)::text from _tsb_tests.listed(false)));
  perform _tsb_tests.ok('T3 scope enabled lists no paused row',
    not exists (select 1 from _tsb_tests.listed(false) l where l.mapping_status <> 'enabled'));
  perform _tsb_tests.ok('T3 paused rows say paused',
    (select string_agg(l.n::text, ',' order by l.n) from _tsb_tests.listed(true) l where l.mapping_status = 'paused') = '3,25');
  perform _tsb_tests.ok('T3 the verdict is the newest assessment''s',
    (select string_agg(l.n || ':' || l.recommendation, ',' order by l.n) from _tsb_tests.listed(true) l)
      = '1:reject,2:advance,3:hold,14:hold,15:advance,21:reject,22:reject,23:reject,25:reject',
    (select string_agg(l.n || ':' || l.recommendation, ',' order by l.n) from _tsb_tests.listed(true) l));
  perform _tsb_tests.ok('T3 answered none is a MEASURED 0 only',
    (select string_agg(l.n::text, ',' order by l.n) from _tsb_tests.listed(true) l where l.answered_none) = '2');
  perform _tsb_tests.ok('T3 in the AI stage is an open Hello Christy interval',
    (select string_agg(l.n::text, ',' order by l.n) from _tsb_tests.listed(true) l where not l.in_ai_stage) = '23');
end;
$$;

-- ═══ T4 order and limit ═══════════════════════════════════════════════════
do $$
begin
  perform _tsb_tests.ok('T4 paused first (oldest first), then enabled oldest first',
    (select string_agg(l.n::text, ',' order by l.pos) from _tsb_tests.listed(true) l) = '25,3,1,2,14,15,21,22,23',
    (select string_agg(l.n::text, ',' order by l.pos) from _tsb_tests.listed(true) l));
  -- The canary (`limit: 1`) is the first row of that order. Compared on the whole list, not only this
  -- test's rows, so another seed row can never make it vacuous.
  perform _tsb_tests.ok('T4 limit 1 takes the first row of the full order',
    (select r.application_link_id from screening_v2.ashby_thin_scorecard_backfill_rows(true, 1) r)
      = (select r.application_link_id from screening_v2.ashby_thin_scorecard_backfill_rows(true, 1000) r limit 1)
    and (select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 1)) = 1);
  perform _tsb_tests.ok('T4 limit 3 is the first three rows of the full order',
    (select array_agg(r.application_link_id) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 3) r)
      = (select array_agg(x.application_link_id) from (select r.application_link_id from screening_v2.ashby_thin_scorecard_backfill_rows(true, 1000) r limit 3) x));
  perform _tsb_tests.ok('T4 limit 0 and NULL take none',
    (select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 0)) = 0
    and (select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, null)) = 0);
  perform _tsb_tests.ok('T4 a negative limit takes none, a huge one is clamped',
    (select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, -5)) = 0
    and (select count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 2000000000)) <= 1000);
  perform _tsb_tests.ok('T4 a NULL scope lists enabled mappings only',
    not exists (select 1 from screening_v2.ashby_thin_scorecard_backfill_rows(null, 1000) r
                 where r.application_link_id::text like '0f9a0000-0000-4000-8200-%' and r.mapping_status <> 'enabled'));
end;
$$;

-- ═══ T5 read-only, and listed once ════════════════════════════════════════
do $$
declare
  v_ops bigint;
  v_audit bigint;
begin
  select count(*) into v_ops from screening_v2.ashby_operations;
  select count(*) into v_audit from screening_v2.audit_events;
  perform count(*) from screening_v2.ashby_thin_scorecard_backfill_rows(true, 1000);
  perform _tsb_tests.ok('T5 a call writes no operation and no audit row',
    (select count(*) from screening_v2.ashby_operations) = v_ops and (select count(*) from screening_v2.audit_events) = v_audit);
  -- The seam enqueues the canary: the link gets its scorecard_write, and is never listed again.
  insert into screening_v2.ashby_operations (application_link_id, provider, operation_type, operation_key, state)
  values (_tsb_tests.id(2, 25), 'ashby', 'scorecard_write', 'ashby:scorecard:link:' || _tsb_tests.id(2, 25), 'pending');
  perform _tsb_tests.ok('T5 a link with a scorecard_write is not listed again',
    not exists (select 1 from _tsb_tests.listed(true) l where l.n = 25)
    and (select count(*) from _tsb_tests.listed(true)) = 8);
  perform _tsb_tests.ok('T5 the next canary is the next paused row',
    (select l.n from _tsb_tests.listed(true) l order by l.pos limit 1) = 3);
end;
$$;

-- ═══ T6 the evidence_grade column comment is current ═════════════════════
do $$
declare
  v_comment text := col_description('screening_v2.assessments'::regclass,
    (select attnum from pg_attribute
      where attrelid = 'screening_v2.assessments'::regclass and attname = 'evidence_grade')::integer);
begin
  perform _tsb_tests.ok('T6 the evidence_grade comment names the thin line and drops "never written to Ashby"',
    v_comment like '%"Thin call" line%' and v_comment not like '%never written to Ashby%', coalesce(v_comment, 'null'));
end;
$$;

do $$
begin
  raise notice 'thin scorecard backfill: % assertions passed', (select count(*) from _tsb_tests.passed);
end;
$$;

rollback;
