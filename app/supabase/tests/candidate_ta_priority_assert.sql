-- 0244 (M058): the review priority of a TA-pending candidate, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   P1 posture: the table has RLS on and no policy, service_role only; the job's functions are executable by
--      service_role only, the read-time helper and the three list builders by no API role; every new function sets
--      search_path and nothing else; definer / invoker as designed; the filter is the array-initplan form.
--   P2 the table's checks: band, basis, the basis / percentile rule (fixed has none; relative and pooled have one),
--      the left trio set together, model version.
--   I  the inputs (run as service_role): the roles of the job's mappings are the main and the warm agent, never the
--      cold one, paused mappings included; blocked, restricted and other-role candidates left out; the latest
--      non-R1 assessment (a newer R1 one ignored, a re-score taken); the metrics carry key, score and evidence
--      status only; the scorecard version number; the stored row; never a partial set (truncated); 22023.
--   S  the store (run as service_role, the non-superuser path): insert; a repeat writes nothing (computed_at does not
--      move); a band change moves band_changed_at; refused for a restricted or blocked candidate; stale entries are
--      ignored and counted; superseding a re-scored candidate's older row; left stamped once with band_at_left; a
--      candidate who returns to pending keeps moving; 22023 on every malformed argument; the advisory lock is taken.
--   M2 two machines interleaved around a re-score: the newest assessment's row ends current, the older superseded,
--      and a wrongly superseded latest row is repaired by the next store.
--   L  the list: `ta_priority` on rows only while TA pending, not decision-blocked and with a current row of the
--      latest assessment (null after a re-score until a new row exists); the B.4.2 truth table through the page,
--      the facets total and candidate_list_ids; `ta=pending` alone gives exactly the facts' pending rows and the
--      same answer with and without priority rows present; queries with no priority code (the old API) answer
--      exactly what they did before any priority row existed (rows compared without the new field); the TA counts
--      ignore the priority; a bad priority is refused (22023).
--
-- Rows are made up ("TA priority candidate N"). Every list count is scoped to this test's own job.

begin;

-- The one auth column the local stand-in lacks (production has it; 0157 reads it too).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'auth' and table_name = 'users' and column_name = 'is_anonymous') then
    alter table auth.users add column is_anonymous boolean not null default false;
  end if;
end $$;

create schema _tp;
create table _tp.passed (label text primary key);
create table _tp.snap (k text primary key, v jsonb);
-- The store and the inputs run as service_role below: it may record what passed.
grant usage on schema _tp to service_role;
grant all on all tables in schema _tp to service_role;

create function _tp.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'TA PRIORITY FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _tp.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _tp.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _tp.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'TA PRIORITY FAIL: % (accepted)', p_label;
end;
$$;

create function _tp.id(p_kind text, n integer) returns uuid language sql immutable as $$
  select ('02440000-0000-4000-' || p_kind || '-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _tp.cid(n integer) returns uuid language sql immutable as $$ select _tp.id('8100', n) $$;
create function _tp.sid(n integer) returns uuid language sql immutable as $$ select _tp.id('8200', n) $$;
create function _tp.aid(n integer) returns uuid language sql immutable as $$ select _tp.id('8300', n) $$;
create function _tp.k(p uuid) returns text language sql immutable as $$ select right(p::text, 3) $$;

-- The roles, versions and job.
create function _tp.role(p text) returns uuid language sql immutable as $$
  select case p when 'main' then '02440000-0000-4000-8000-0000000000b1'::uuid when 'warm' then '02440000-0000-4000-8000-0000000000b2'::uuid
                when 'cold' then '02440000-0000-4000-8000-0000000000b3'::uuid when 'other' then '02440000-0000-4000-8000-0000000000b4'::uuid end
$$;
create function _tp.ver(p text) returns uuid language sql immutable as $$
  select case p when 'main' then '02440000-0000-4000-8000-0000000000c1'::uuid when 'warm' then '02440000-0000-4000-8000-0000000000c2'::uuid
                when 'other' then '02440000-0000-4000-8000-0000000000c4'::uuid end
$$;
create function _tp.job() returns uuid language sql immutable as $$ select '02440000-0000-4000-8000-0000000000e1'::uuid $$;
create function _tp.ashby_job() returns text language sql immutable as $$ select '0244aaaa-0000-4000-8000-000000000198'::text $$;

-- Six criteria as the scorer stores them (with a rationale and evidence the inputs must never return).
create function _tp.metrics(c integer, cf integer, pr integer, sf integer, st integer, wf integer) returns jsonb language sql immutable as $$
  select jsonb_agg(jsonb_build_object(
           'configMetricId', '02440000-0000-4000-8000-00000000d00' || x.i,
           'metric', jsonb_build_object('key', x.k, 'name', initcap(x.k)),
           'score', x.s,
           'evidenceStatus', case when x.s is null then 'insufficient_evidence' else 'scored' end,
           'rationale', 'TPRATIONALE made-up reasoning',
           'evidenceRefs', jsonb_build_array('TPQUOTE made-up quote')) order by x.i)
    from (values (1, 'communication', c), (2, 'compensation_fit', cf), (3, 'profile_relevance', pr),
                 (4, 'shift_fitment', sf), (5, 'stability', st), (6, 'work_from_office_fitment', wf)) x(i, k, s)
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery), on the test job.
create function _tp.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', '02440000-0000-4000-8000-0000000000e1', 'job_state', null,
           'review', null, 'rubric', '[]'::jsonb, 'ta', '[]'::jsonb, 'groups', '[]'::jsonb, 'added_from', null,
           'added_to', null, 'scored_from', null, 'scored_to', null, 'lead', null, 'terms', '[]'::jsonb,
           'phone_terms', '[]'::jsonb, 'whole_phone', null, 'order', 'default') || p_extra
$$;
create function _tp.qt(p_ta text[], p_pr text[]) returns jsonb language sql immutable as $$
  select _tp.q(jsonb_build_object('ta', to_jsonb(p_ta))
               || case when p_pr is null then '{}'::jsonb else jsonb_build_object('ta_priority', to_jsonb(p_pr)) end)
$$;
-- The set of the last three digits of the candidates in a page answer.
create function _tp.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.r->>'id'), '') from jsonb_array_elements(v->'rows') e(r)
$$;
create function _tp.page(p_q jsonb) returns jsonb language sql stable as $$
  select screening_v2.candidate_list_page(p_q, 50)
$$;
create function _tp.page_ids(p_ta text[], p_pr text[]) returns text language sql stable as $$
  select _tp.ids(_tp.page(_tp.qt(p_ta, p_pr)))
$$;
-- A row's ta_priority from a page answer.
create function _tp.prio(v jsonb, p_n integer) returns jsonb language sql immutable as $$
  select e.r->'ta_priority' from jsonb_array_elements(v->'rows') e(r) where (e.r->>'id')::uuid = _tp.cid(p_n)
$$;
-- An answer without what differs between two runs, and without the new row field.
-- (`rows` of the page, `recent` of the Dashboard: both are built by candidate_list_row_sql.)
create function _tp.same(v jsonb) returns jsonb language sql immutable as $$
  select (v - 'facts_as_of')
         || case when jsonb_typeof(v->'rows') = 'array'
                 then jsonb_build_object('rows', coalesce((select jsonb_agg(e.r - 'ta_priority' order by e.o)
                                                            from jsonb_array_elements(v->'rows') with ordinality e(r, o)), '[]'::jsonb))
                 else '{}'::jsonb end
         || case when jsonb_typeof(v->'recent') = 'array'
                 then jsonb_build_object('recent', coalesce((select jsonb_agg(e.r - 'ta_priority' order by e.o)
                                                              from jsonb_array_elements(v->'recent') with ordinality e(r, o)), '[]'::jsonb))
                 else '{}'::jsonb end
$$;
-- A store row object.
create function _tp.row(p_n integer, p_a uuid, p_role text, p_band text, p_basis text, p_pct numeric, p_score numeric default 1.0)
returns jsonb language sql immutable as $$
  select jsonb_build_object('candidate_id', _tp.cid(p_n), 'assessment_id', p_a, 'role_id', _tp.role(p_role),
           'scorecard_version_id', _tp.ver(p_role), 'raw_score', p_score, 'scored_keys', 6, 'band', p_band,
           'band_basis', p_basis, 'percentile', p_pct, 'reference_size', 40)
$$;
create function _tp.seen(p_n integer, p_a uuid) returns jsonb language sql immutable as $$
  select jsonb_build_object('candidate_id', _tp.cid(p_n), 'assessment_id', p_a)
$$;
create function _tp.store(p_seen jsonb, p_rows jsonb, p_left jsonb) returns jsonb language sql volatile as $$
  select screening_v2.candidate_ta_priority_store('ta-priority-v1', p_seen, p_rows, p_left)
$$;
create function _tp.counts(v jsonb) returns text language sql immutable as $$
  select format('ins=%s upd=%s same=%s sup=%s left=%s ref=%s stale=%s', v->>'inserted', v->>'updated', v->>'unchanged',
                v->>'superseded', v->>'left', v->>'refused', v->>'stale')
$$;
grant execute on all functions in schema _tp to service_role;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email, email_confirmed_at) values ('02440000-0000-4000-8000-0000000000a1', 'tp.owner@interviewkickstart.com', now() - interval '1 day');
insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at)
values ('02440000-0000-4000-8000-0000000000a1', 'google', 'tp1', jsonb_build_object('full_name', 'Tara Owner'), now());

insert into screening_v2.roles (id, title) values
  (_tp.role('main'), 'TA priority main agent'), (_tp.role('warm'), 'TA priority warm agent'),
  (_tp.role('cold'), 'TA priority cold agent'), (_tp.role('other'), 'TA priority other agent');
insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  (_tp.ver('main'), _tp.role('main'), 7, repeat('a', 64)),
  (_tp.ver('warm'), _tp.role('warm'), 7, repeat('b', 64)),
  (_tp.ver('other'), _tp.role('other'), 1, repeat('c', 64));

-- The job: main + warm + cold agents, PAUSED (every mapping counts); another job on another role.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
   screening_mode, cold_role_id, warm_role_id)
values (_tp.job(), _tp.ashby_job(), _tp.role('main'), '02440000-0000-4000-8000-0000000000a1', 'tp-christy', 'tp-ta',
        'paused', 'manual', 'phone_primary', _tp.role('cold'), _tp.role('warm')),
       ('02440000-0000-4000-8000-0000000000e2', 'tp-other-job', _tp.role('other'), '02440000-0000-4000-8000-0000000000a1',
        'tp-christy-2', 'tp-ta-2', 'enabled', 'manual', 'phone_primary', null, null);

-- Candidates 1..16 (see the header of each block for who is who):
--   1 main pending (High), 2 main pending (Low), 3 main pending (no row), 4 main accepted (a frozen High row),
--   5 main rejected, 6 main untracked, 7 warm pending (Medium), 8 cold, 9 other role, 10 main pending but
--   decision-blocked (a High row from before the block), 11 main with a restriction request, 12 main with a newer
--   R1 assessment, 13 main pending re-scored (a High row on the OLD assessment), 14 main with no assessment,
--   15 main with a v1 assessment, 16 main (the two-machine interleaving).
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at, decision_use_blocked_at)
select _tp.cid(n), 'TA priority candidate ' || n, 'tp.' || n || '@example.test', 'screened',
       case n when 7 then _tp.role('warm') when 8 then _tp.role('cold') when 9 then _tp.role('other') else _tp.role('main') end,
       null, timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n),
       case when n = 10 then now() end
  from generate_series(1, 16) n;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_tp.cid(11), 'restrict', 'pending', '02440000-0000-4000-8000-0000000000a1');

-- One phone session and v2 assessment per candidate (n*10+1), at 2026-12-10 10:00 + n minutes; none for 14; a v1
-- one for 15. 12 also gets a NEWER R1 session and assessment (n*10+2); 13 a NEWER re-score (n*10+2).
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
select _tp.sid(n * 10 + 1), _tp.cid(n), c.role_id, 'browser', 'livekit', 'tp-call-' || n, 'created'
  from generate_series(1, 16) n join screening_v2.candidates c on c.id = _tp.cid(n)
 where n <> 14;
insert into screening_v2.assessments
  (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
   scoring_status, score_scale_max, overall_score, recommendation, provenance, source, created_at)
select _tp.aid(n * 10 + 1), _tp.sid(n * 10 + 1), _tp.cid(n),
       case when n = 15 then 1 else 2 end,
       case when n = 15 then null when n = 7 then _tp.ver('warm') when n = 9 then _tp.ver('other') else _tp.ver('main') end,
       case when n = 15 then null else _tp.metrics(3, 4, 4, 3, 4, case when n = 2 then null else 3 end) end,
       case when n = 15 then null else 3 end,
       case when n = 15 then 'complete' when n = 2 then 'incomplete_evidence' else 'complete' end,
       4, 50, 'hold',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"ta-priority-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb,
       'phone', timestamptz '2026-12-10 10:00+00' + make_interval(mins => n)
  from generate_series(1, 16) n
 where n <> 14;
-- 13's re-score: same session, a later row.
insert into screening_v2.assessments
  (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
   scoring_status, score_scale_max, overall_score, recommendation, provenance, source, created_at, revision)
values (_tp.aid(132), _tp.sid(131), _tp.cid(13), 2, _tp.ver('main'), _tp.metrics(2, 2, 2, 2, 2, 2), 2, 'complete', 4, 30,
        'reject', '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"ta-priority-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb,
        'phone', timestamptz '2026-12-11 10:00+00', 2);
-- 12's R1 round, session and assessment, newer than its phone one.
insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by)
values ('02440000-0000-4000-8400-000000000012', _tp.cid(12), _tp.role('main'), md5('m058-ta-priority-round-12a') || md5('m058-ta-priority-round-12b'), now() + interval '1 day',
        '02440000-0000-4000-8000-0000000000a1');
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id)
values (_tp.sid(122), _tp.cid(12), _tp.role('main'), 'browser', 'livekit', 'tp-call-r1-12', 'created',
        '02440000-0000-4000-8400-000000000012');
insert into screening_v2.assessments
  (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
   scoring_status, score_scale_max, overall_score, recommendation, provenance, source, created_at)
values (_tp.aid(122), _tp.sid(122), _tp.cid(12), 2, _tp.ver('main'), _tp.metrics(1, 1, 1, 1, 1, 1), 1, 'complete', 4, 10,
        'reject', '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"ta-priority-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb,
        'browser', timestamptz '2026-12-12 10:00+00');

-- The read model's rows for the list (all on the test job): 1, 2, 3, 7, 10, 13 pending; 4 accepted; 5 rejected;
-- 6 with no TA decision (no recommendation either).
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, ta_decision, facts_version, source_stamp, source_claimed_at)
select _tp.cid(n), c.role_id, null, c.created_at, 'screened', 'screened', 'screened', n = 10, 0,
       case when n = 6 then null else 50 end, case when n = 6 then null else 'hold' end,
       case when n = 6 then null else 'not_reviewed' end, false, c.created_at, _tp.job(),
       case when n = 6 then 'in_process' else 'borderline' end, case when n = 6 then 'in_process' else 'borderline' end,
       case n when 4 then 'accepted' when 5 then 'rejected' when 6 then null else 'pending' end,
       27, md5(n::text), now()
  from unnest(array[1, 2, 3, 4, 5, 6, 7, 10, 13]) n
  join screening_v2.candidates c on c.id = _tp.cid(n);
delete from screening_v2.candidate_list_dirty;

-- ═══ P1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
  f text;
  w text;
begin
  perform _tp.ok('P1 the table has row level security',
    (select relrowsecurity from pg_class where oid = 'screening_v2.candidate_ta_priorities'::regclass));
  perform _tp.ok('P1 the table has no policy',
    not exists (select 1 from pg_policies where schemaname = 'screening_v2' and tablename = 'candidate_ta_priorities'));
  foreach r in array array['anon', 'authenticated'] loop
    foreach f in array array['select', 'insert', 'update', 'delete'] loop
      perform _tp.ok('P1 ' || r || ' has no ' || f || ' on the table',
        not has_table_privilege(r, 'screening_v2.candidate_ta_priorities', f));
    end loop;
  end loop;
  foreach f in array array['select', 'insert', 'update', 'delete'] loop
    perform _tp.ok('P1 service_role has ' || f || ' on the table', has_table_privilege('service_role', 'screening_v2.candidate_ta_priorities', f));
  end loop;
  perform _tp.ok('P1 service_role has no truncate or references on the table',
    not has_table_privilege('service_role', 'screening_v2.candidate_ta_priorities', 'truncate')
    and not has_table_privilege('service_role', 'screening_v2.candidate_ta_priorities', 'references'));
  foreach f in array array['candidate_ta_priority_bands(uuid[])', 'candidate_ta_priority_inputs(text[],integer)',
                           'candidate_ta_priority_store(text,jsonb,jsonb,jsonb)'] loop
    perform _tp.ok('P1 service_role may execute ' || f, has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _tp.ok('P1 ' || r || ' may not execute ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;
  foreach f in array array['candidate_ta_priority_band(uuid)', 'candidate_list_ta(jsonb)',
                           'candidate_list_where_sql(text,text[],integer,boolean)', 'candidate_list_row_sql()'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      perform _tp.ok('P1 ' || r || ' may not execute the helper ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;
  foreach f in array array['candidate_ta_priority_band(uuid)', 'candidate_ta_priority_bands(uuid[])',
                           'candidate_ta_priority_inputs(text[],integer)', 'candidate_ta_priority_store(text,jsonb,jsonb,jsonb)'] loop
    perform _tp.ok('P1 ' || f || ' sets search_path and nothing else',
      (select p.proconfig from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure) = array['search_path=pg_catalog, screening_v2'],
      (select coalesce(p.proconfig::text, 'null') from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure));
  end loop;
  perform _tp.ok('P1 the bands and the inputs are security definer; the store and the helper are not',
    (select p.prosecdef from pg_proc p where p.oid = 'screening_v2.candidate_ta_priority_bands(uuid[])'::regprocedure)
    and (select p.prosecdef from pg_proc p where p.oid = 'screening_v2.candidate_ta_priority_inputs(text[],integer)'::regprocedure)
    and not (select p.prosecdef from pg_proc p where p.oid = 'screening_v2.candidate_ta_priority_store(text,jsonb,jsonb,jsonb)'::regprocedure)
    and not (select p.prosecdef from pg_proc p where p.oid = 'screening_v2.candidate_ta_priority_band(uuid)'::regprocedure));
  perform _tp.ok('P1 the list builders keep their settings (search_path only)',
    (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_where_sql(text,text[],integer,boolean)'::regprocedure) = array['search_path=pg_catalog']
    and (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_row_sql()'::regprocedure) = array['search_path=pg_catalog']
    and (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_ta(jsonb)'::regprocedure) = array['search_path=pg_catalog, screening_v2']);
  -- The filter on the facts: the band list read once (an array initplan), never a per-row sublink under OR.
  w := screening_v2.candidate_list_where_sql('facts', null, 0, false);
  perform _tp.ok('P1 the facts filter reads the bands as one array',
    position('f.candidate_id = any (array(select p.candidate_id from screening_v2.candidate_ta_priorities p ' in w) > 0
    and position('screening_v2.candidate_ta_priority_band(p.candidate_id)' in w) > 0
    and position('screening_v2.candidate_ta_priority_band(f.' in w) = 0, w);
  perform _tp.ok('P1 the cube has no TA dimension still',
    position('(cardinality($29::text[]) = 0)' in screening_v2.candidate_list_where_sql('cube', null, 0, false)) > 0);
  perform _tp.ok('P1 no column or index was added to the facts or the candidates',
    not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                 and table_name in ('candidate_list_facts', 'candidates') and column_name like '%priorit%')
    and (select count(*) from pg_index i where i.indrelid = 'screening_v2.candidate_ta_priorities'::regclass) = 1);
end;
$$;

-- ═══ P2 the table's checks ═════════════════════════════════════════════════
do $$
declare
  ins constant text := 'insert into screening_v2.candidate_ta_priorities (candidate_id, assessment_id, role_id, scorecard_version_id, '
    || 'model_version, raw_score, scored_keys, band, band_basis, percentile, reference_size, left_pending_at, left_pending_as, band_at_left) '
    || 'values (%L, %L, %L, %L, %L, 1.2, 6, %L, %L, %s, 40, %s, %s, %s)';
  c uuid := _tp.cid(3);
  a uuid := gen_random_uuid();
begin
  perform _tp.raises('P2 fixed carries no percentile', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', '0.5', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 relative needs a percentile', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'relative', 'null', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 pooled needs a percentile', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'pooled', 'null', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 a percentile above 1', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'pooled', '1.5', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 an unknown band', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'urgent', 'fixed', 'null', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 an unknown basis', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'guess', '0.5', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 a bad model version', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'v1', 'high', 'fixed', 'null', 'null', 'null', 'null'), '23514');
  perform _tp.raises('P2 left without its decision', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', 'null', 'now()', 'null', '''high'''), '23514');
  perform _tp.raises('P2 left without band_at_left', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', 'null', 'now()', '''accepted''', 'null'), '23514');
  perform _tp.raises('P2 an unknown left decision', format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', 'null', 'now()', '''hired''', '''high'''), '23514');
  perform _tp.raises('P2 an unknown candidate', format(ins, gen_random_uuid(), a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', 'null', 'null', 'null', 'null'), '23503');
  -- Each basis with its rule is accepted (then removed again).
  execute format(ins, c, a, _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'high', 'fixed', 'null', 'null', 'null', 'null');
  execute format(ins, c, gen_random_uuid(), _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'medium', 'pooled', '0.5', 'null', 'null', 'null');
  execute format(ins, c, gen_random_uuid(), _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 'low', 'relative', '0.1', 'now()', '''untracked''', '''low''');
  perform _tp.ok('P2 the three bases with their rules are accepted',
    (select count(*) from screening_v2.candidate_ta_priorities where candidate_id = c) = 3);
  delete from screening_v2.candidate_ta_priorities where candidate_id = c;
end;
$$;

-- ═══ L0 the answers before any priority row exists (the old API's queries) ═
insert into _tp.snap (k, v) values
  ('page all', _tp.same(_tp.page(_tp.q()))),
  ('page pending', _tp.same(_tp.page(_tp.qt(array['pending'], null)))),
  ('page accepted', _tp.same(_tp.page(_tp.qt(array['accepted'], null)))),
  ('page pending accepted', _tp.same(_tp.page(_tp.qt(array['pending', 'accepted'], null)))),
  ('page pending score order', _tp.same(_tp.page(_tp.qt(array['pending'], null) || '{"order": "score_desc"}'::jsonb))),
  ('facets all', screening_v2.candidate_list_facets(_tp.q()) - 'facts_as_of'),
  ('facets pending', screening_v2.candidate_list_facets(_tp.qt(array['pending'], null)) - 'facts_as_of'),
  ('walk pending', screening_v2.candidate_list_review_next(_tp.qt(array['pending'], null), _tp.cid(1)) - 'facts_as_of'),
  ('ids pending', to_jsonb(array(select screening_v2.candidate_list_ids(_tp.qt(array['pending'], null), 100)))),
  ('dashboard', _tp.same(screening_v2.candidate_dashboard_summary(_tp.q())));

do $$
declare
  v jsonb := _tp.page(_tp.q());
begin
  perform _tp.ok('L0 every row carries ta_priority, null while no row exists',
    (select bool_and(e.r ? 'ta_priority' and e.r->'ta_priority' = 'null'::jsonb) from jsonb_array_elements(v->'rows') e(r))
    and (v->>'total')::integer = 9, v::text);
  perform _tp.ok('L0 ta=pending is exactly the facts'' pending rows of the job',
    _tp.page_ids(array['pending'], null) = (select string_agg(right(f.candidate_id::text, 3), ',' order by f.candidate_id::text)
                                              from screening_v2.candidate_list_facts f
                                             where f.ashby_job_mapping_id = _tp.job() and f.ta_decision = 'pending'));
end;
$$;

-- ═══ I the inputs (as service_role) ════════════════════════════════════════
do $$
declare
  v jsonb;
  r jsonb;
begin
  set local role service_role;
  v := screening_v2.candidate_ta_priority_inputs(array[_tp.ashby_job()], 100);
  perform _tp.ok('I the roles are the main and the warm agent, sorted; never the cold one',
    v->'roles' = (select jsonb_agg(x order by x) from unnest(array[_tp.role('main'), _tp.role('warm')]) x), v->>'roles');
  perform _tp.ok('I not truncated', (v->>'truncated')::boolean = false);
  perform _tp.ok('I the candidates: blocked, restricted, cold, other-role and assessment-less left out',
    (select string_agg((e.r->>'candidate_id')::uuid::text, ',' order by e.o) from jsonb_array_elements(v->'rows') with ordinality e(r, o))
      = (select string_agg(_tp.cid(n)::text, ',' order by _tp.cid(n)::text) from unnest(array[1, 2, 3, 4, 5, 6, 7, 12, 13, 15, 16]) n),
    (select string_agg(right(e.r->>'candidate_id', 3), ',') from jsonb_array_elements(v->'rows') e(r)));
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(12);
  perform _tp.ok('I a newer R1 assessment is ignored', (r->>'assessment_id')::uuid = _tp.aid(121), r::text);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(13);
  perform _tp.ok('I a re-score: the newest assessment is taken', (r->>'assessment_id')::uuid = _tp.aid(132), r::text);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(7);
  perform _tp.ok('I the warm agent''s candidate carries its own role and version and the version number',
    (r->>'role_id')::uuid = _tp.role('warm') and (r->>'scorecard_version_id')::uuid = _tp.ver('warm')
    and (r->>'scorecard_version_no')::integer = 7, r::text);
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(1);
  perform _tp.ok('I the row''s shape', r->>'source' = 'phone' and (r->>'schema_version')::integer = 2
    and (r->>'score_scale_max')::integer = 4 and r->>'scoring_status' = 'complete' and (r->>'partial')::boolean = false
    and (r->>'session_id')::uuid = _tp.sid(11) and r->'stored' = 'null'::jsonb
    and (select array_agg(k order by k) from jsonb_object_keys(r) k)
        = array['assessment_id', 'candidate_id', 'metrics', 'partial', 'role_id', 'schema_version', 'score_scale_max',
                'scorecard_version_id', 'scorecard_version_no', 'scoring_status', 'session_id', 'source', 'stored'], r::text);
  perform _tp.ok('I the metrics: key, score and evidence status only, in order',
    r->'metrics' = '[{"key": "communication", "score": 3, "evidence_status": "scored"},
                     {"key": "compensation_fit", "score": 4, "evidence_status": "scored"},
                     {"key": "profile_relevance", "score": 4, "evidence_status": "scored"},
                     {"key": "shift_fitment", "score": 3, "evidence_status": "scored"},
                     {"key": "stability", "score": 4, "evidence_status": "scored"},
                     {"key": "work_from_office_fitment", "score": 3, "evidence_status": "scored"}]'::jsonb, r->>'metrics');
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(2);
  perform _tp.ok('I a not-scored criterion comes as a null score with its status',
    r->'metrics'->5 = '{"key": "work_from_office_fitment", "score": null, "evidence_status": "insufficient_evidence"}'::jsonb
    and r->>'scoring_status' = 'incomplete_evidence', r->>'metrics');
  select e.r into r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(15);
  perform _tp.ok('I a v1 assessment: no metrics, no version', r->'metrics' = 'null'::jsonb and r->'scorecard_version_id' = 'null'::jsonb
    and r->'scorecard_version_no' = 'null'::jsonb and (r->>'schema_version')::integer = 1, r::text);
  perform _tp.ok('I never a rationale, an evidence reference or a quote',
    position('TPRATIONALE' in v::text) = 0 and position('TPQUOTE' in v::text) = 0 and position('rationale' in v::text) = 0
    and position('evidenceRefs' in v::text) = 0 and position('configMetricId' in v::text) = 0);
  perform _tp.ok('I an upper-case or padded job id is the same job',
    screening_v2.candidate_ta_priority_inputs(array[upper(_tp.ashby_job()), ' ' || _tp.ashby_job() || ' '], 100) = v);
  perform _tp.ok('I the limit equal to the count is not truncated',
    (screening_v2.candidate_ta_priority_inputs(array[_tp.ashby_job()], 11)->>'truncated')::boolean = false);
  v := screening_v2.candidate_ta_priority_inputs(array[_tp.ashby_job()], 10);
  perform _tp.ok('I over the limit: truncated, no rows (never a partial set)',
    (v->>'truncated')::boolean and v->'rows' = '[]'::jsonb and jsonb_array_length(v->'roles') = 2, v::text);
  v := screening_v2.candidate_ta_priority_inputs(array['tp-unknown-job'], 100);
  perform _tp.ok('I an unknown job: no roles, no rows', v = '{"roles": [], "truncated": false, "rows": []}'::jsonb, v::text);
  v := screening_v2.candidate_ta_priority_inputs(array[]::text[], 100);
  perform _tp.ok('I no job: no roles, no rows', v = '{"roles": [], "truncated": false, "rows": []}'::jsonb, v::text);
  v := screening_v2.candidate_ta_priority_inputs(array['tp-other-job'], 100);
  perform _tp.ok('I the other job: its own role only',
    v->'roles' = jsonb_build_array(_tp.role('other')) and jsonb_array_length(v->'rows') = 1
    and (v->'rows'->0->>'candidate_id')::uuid = _tp.cid(9) and (v->'rows'->0->>'scorecard_version_no')::integer = 1, v::text);
  perform _tp.raises('I a limit of 0', 'select screening_v2.candidate_ta_priority_inputs(array[''x''], 0)', '22023');
  perform _tp.raises('I a limit over 20000', 'select screening_v2.candidate_ta_priority_inputs(array[''x''], 20001)', '22023');
  perform _tp.raises('I a null limit', 'select screening_v2.candidate_ta_priority_inputs(array[''x''], null)', '22023');
  perform _tp.raises('I more than 20 jobs',
    'select screening_v2.candidate_ta_priority_inputs(array(select ''j'' || g from generate_series(1, 21) g), 10)', '22023');
  reset role;
end;
$$;

-- ═══ S the store (as service_role) ═════════════════════════════════════════
do $$
declare
  v jsonb;
  t timestamptz;
  k bigint := hashtextextended('screening_v2.candidate_ta_priority_store', 0);
begin
  -- Before the job: 10 had a High row from before its block; 13 a High row on its OLD assessment.
  insert into screening_v2.candidate_ta_priorities (candidate_id, assessment_id, session_id, role_id, scorecard_version_id,
    model_version, raw_score, scored_keys, band, band_basis, percentile, reference_size)
  values (_tp.cid(10), _tp.aid(101), _tp.sid(101), _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 1.9, 6, 'high', 'relative', 0.95, 40),
         (_tp.cid(13), _tp.aid(131), _tp.sid(131), _tp.role('main'), _tp.ver('main'), 'ta-priority-v1', 1.8, 6, 'high', 'relative', 0.9, 40);

  set local role service_role;
  v := _tp.store(
    jsonb_build_array(_tp.seen(1, _tp.aid(11)), _tp.seen(2, _tp.aid(21)), _tp.seen(4, _tp.aid(41)), _tp.seen(7, _tp.aid(71))),
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.85, 1.86704),
                      _tp.row(2, _tp.aid(21), 'main', 'low', 'pooled', 0.1),
                      _tp.row(4, _tp.aid(41), 'main', 'high', 'relative', 0.8),
                      _tp.row(7, _tp.aid(71), 'warm', 'medium', 'fixed', null)),
    '[]'::jsonb);
  perform _tp.ok('S insert', _tp.counts(v) = 'ins=4 upd=0 same=0 sup=0 left=0 ref=0 stale=0', _tp.counts(v));
  perform _tp.ok('S the answer has exactly its seven counters',
    (select array_agg(x order by x) from jsonb_object_keys(v) x)
      = array['inserted', 'left', 'refused', 'stale', 'superseded', 'unchanged', 'updated'], v::text);
  perform _tp.ok('S the advisory lock is held for the rest of the transaction',
    exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1
             and ((l.classid::bigint << 32) | l.objid::bigint) = k));
  perform _tp.ok('S the stored values (score to 4 places, the session from the assessment)',
    (select raw_score = 1.8670 and band = 'high' and band_basis = 'relative' and percentile = 0.85 and reference_size = 40
            and scored_keys = 6 and model_version = 'ta-priority-v1' and session_id = _tp.sid(11) and superseded_at is null
            and left_pending_at is null and band_at_left is null
       from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(1)));
  reset role;
  -- As if those rows had been written an hour ago.
  update screening_v2.candidate_ta_priorities set computed_at = now() - interval '1 hour', band_changed_at = now() - interval '1 hour',
         created_at = now() - interval '1 hour'
   where candidate_id in (_tp.cid(1), _tp.cid(2), _tp.cid(4), _tp.cid(7));
  set local role service_role;

  v := _tp.store(
    jsonb_build_array(_tp.seen(1, _tp.aid(11)), _tp.seen(2, _tp.aid(21)), _tp.seen(7, _tp.aid(71))),
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.85, 1.86704),
                      _tp.row(2, _tp.aid(21), 'main', 'low', 'pooled', 0.1),
                      _tp.row(7, _tp.aid(71), 'warm', 'medium', 'fixed', null)),
    '[]'::jsonb);
  perform _tp.ok('S a repeat with the same values writes nothing', _tp.counts(v) = 'ins=0 upd=0 same=3 sup=0 left=0 ref=0 stale=0', _tp.counts(v));
  perform _tp.ok('S computed_at does not move on a repeat',
    (select bool_and(computed_at = now() - interval '1 hour') from screening_v2.candidate_ta_priorities
      where candidate_id in (_tp.cid(1), _tp.cid(2), _tp.cid(7))));

  v := _tp.store(jsonb_build_array(_tp.seen(2, _tp.aid(21))),
                 jsonb_build_array(_tp.row(2, _tp.aid(21), 'main', 'low', 'pooled', 0.12)), '[]'::jsonb);
  perform _tp.ok('S a percentile change alone is an update; band_changed_at stays',
    _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0'
    and (select computed_at = now() and band_changed_at = now() - interval '1 hour' and percentile = 0.12
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(2)), _tp.counts(v));
  reset role;
  update screening_v2.candidate_ta_priorities set computed_at = now() - interval '1 hour' where candidate_id = _tp.cid(2);
  set local role service_role;
  v := _tp.store(jsonb_build_array(_tp.seen(2, _tp.aid(21))),
                 jsonb_build_array(_tp.row(2, _tp.aid(21), 'main', 'medium', 'pooled', 0.4)), '[]'::jsonb);
  perform _tp.ok('S a band change is an update and moves band_changed_at',
    _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0'
    and (select band = 'medium' and computed_at = now() and band_changed_at = now()
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(2)), _tp.counts(v));
  -- Back to Low for the list below.
  v := _tp.store('[]'::jsonb, jsonb_build_array(_tp.row(2, _tp.aid(21), 'main', 'low', 'pooled', 0.1)), '[]'::jsonb);
  perform _tp.ok('S rows alone (no seen) are written', _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0', _tp.counts(v));

  -- Refused: a restricted candidate and a blocked one are never written.
  v := _tp.store(jsonb_build_array(_tp.seen(11, _tp.aid(111)), _tp.seen(10, _tp.aid(101))),
                 jsonb_build_array(_tp.row(11, _tp.aid(111), 'main', 'high', 'relative', 0.9),
                                   _tp.row(10, _tp.aid(101), 'main', 'low', 'relative', 0.1)), '[]'::jsonb);
  perform _tp.ok('S refused for a restriction request and a decision-use block',
    _tp.counts(v) = 'ins=0 upd=0 same=0 sup=0 left=0 ref=2 stale=0'
    and not exists (select 1 from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(11))
    and (select band from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(10)) = 'high', _tp.counts(v));

  -- Stale: entries about an assessment that is not the candidate's latest (13's old one, 12's R1 one, a made-up
  -- one, a candidate that does not exist) are ignored and counted, in every array.
  v := _tp.store(jsonb_build_array(_tp.seen(13, _tp.aid(131)), _tp.seen(12, _tp.aid(122))),
                 jsonb_build_array(_tp.row(13, _tp.aid(131), 'main', 'low', 'relative', 0.1),
                                   _tp.row(12, _tp.aid(122), 'main', 'low', 'relative', 0.1),
                                   _tp.row(99, gen_random_uuid(), 'main', 'low', 'relative', 0.1)),
                 jsonb_build_array(jsonb_build_object('candidate_id', _tp.cid(13), 'assessment_id', _tp.aid(131), 'left_as', 'rejected')));
  perform _tp.ok('S stale entries are ignored and counted',
    _tp.counts(v) = 'ins=0 upd=0 same=0 sup=0 left=0 ref=0 stale=6'
    and (select band = 'high' and superseded_at is null and left_pending_at is null
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(13) and assessment_id = _tp.aid(131))
    and not exists (select 1 from screening_v2.candidate_ta_priorities where candidate_id in (_tp.cid(12), _tp.cid(99))), _tp.counts(v));

  -- Left: 4 was decided (accepted): stamped once, with the band it had.
  reset role;
  update screening_v2.candidate_ta_priorities set computed_at = now() - interval '1 hour' where candidate_id = _tp.cid(4);
  set local role service_role;
  v := _tp.store(jsonb_build_array(_tp.seen(4, _tp.aid(41))), '[]'::jsonb,
                 jsonb_build_array(jsonb_build_object('candidate_id', _tp.cid(4), 'assessment_id', _tp.aid(41), 'left_as', 'accepted')));
  perform _tp.ok('S left is stamped with band_at_left',
    _tp.counts(v) = 'ins=0 upd=0 same=0 sup=0 left=1 ref=0 stale=0'
    and (select left_pending_at = now() and left_pending_as = 'accepted' and band_at_left = 'high' and band = 'high'
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(4)), _tp.counts(v));
  reset role;
  update screening_v2.candidate_ta_priorities set left_pending_at = now() - interval '30 minutes' where candidate_id = _tp.cid(4);
  set local role service_role;
  v := _tp.store('[]'::jsonb, '[]'::jsonb,
                 jsonb_build_array(jsonb_build_object('candidate_id', _tp.cid(4), 'assessment_id', _tp.aid(41), 'left_as', 'rejected')));
  perform _tp.ok('S left is stamped once',
    _tp.counts(v) = 'ins=0 upd=0 same=0 sup=0 left=0 ref=0 stale=0'
    and (select left_pending_at = now() - interval '30 minutes' and left_pending_as = 'accepted' and band_at_left = 'high'
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(4)), _tp.counts(v));
  -- 4 comes back to pending: the row keeps moving (Low now); the record of when and how it left does not.
  v := _tp.store(jsonb_build_array(_tp.seen(4, _tp.aid(41))),
                 jsonb_build_array(_tp.row(4, _tp.aid(41), 'main', 'low', 'relative', 0.2)), '[]'::jsonb);
  perform _tp.ok('S a candidate back in pending keeps moving; left_* and band_at_left stay',
    _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0'
    and (select band = 'low' and left_pending_at = now() - interval '30 minutes' and left_pending_as = 'accepted' and band_at_left = 'high'
           from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(4)), _tp.counts(v));
  -- Back to High (its band for the list below, where it is accepted again).
  v := _tp.store('[]'::jsonb, jsonb_build_array(_tp.row(4, _tp.aid(41), 'main', 'high', 'relative', 0.8)), '[]'::jsonb);
  perform _tp.ok('S back to High', _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0', _tp.counts(v));
  -- The inputs now carry the stored rows.
  v := screening_v2.candidate_ta_priority_inputs(array[_tp.ashby_job()], 100);
  perform _tp.ok('S the inputs carry the stored row (band, basis, percentile, left, superseded)',
    (select e.r->'stored' from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(4))
      = '{"band": "high", "band_basis": "relative", "percentile": 0.8000, "left": true, "superseded": false}'::jsonb
    and (select e.r->'stored' from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(7))
      = '{"band": "medium", "band_basis": "fixed", "percentile": null, "left": false, "superseded": false}'::jsonb
    and (select e.r->'stored' from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _tp.cid(13)) = 'null'::jsonb,
    v::text);

  -- Malformed arguments: 22023 and nothing written.
  perform _tp.raises('S a bad model version', $q$select screening_v2.candidate_ta_priority_store('v1', '[]', '[]', '[]')$q$, '22023');
  perform _tp.raises('S a null model version', $q$select screening_v2.candidate_ta_priority_store(null, '[]', '[]', '[]')$q$, '22023');
  perform _tp.raises('S seen not an array', $q$select screening_v2.candidate_ta_priority_store('ta-priority-v1', '{}', '[]', '[]')$q$, '22023');
  perform _tp.raises('S rows not an array', $q$select screening_v2.candidate_ta_priority_store('ta-priority-v1', '[]', '"x"', '[]')$q$, '22023');
  perform _tp.raises('S a seen entry that is not an object', $q$select screening_v2.candidate_ta_priority_store('ta-priority-v1', '[1]', '[]', '[]')$q$, '22023');
  perform _tp.raises('S a seen entry with a bad id',
    $q$select screening_v2.candidate_ta_priority_store('ta-priority-v1', '[{"candidate_id": "x", "assessment_id": "y"}]', '[]', '[]')$q$, '22023');
  perform _tp.raises('S a bad band', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'urgent', 'relative', 0.5)), '[]'), '22023');
  perform _tp.raises('S a bad basis', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'guess', 0.5)), '[]'), '22023');
  perform _tp.raises('S fixed with a percentile', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'fixed', 0.5)), '[]'), '22023');
  perform _tp.raises('S pooled without a percentile', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'pooled', null)), '[]'), '22023');
  perform _tp.raises('S a percentile above 1', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 1.2)), '[]'), '22023');
  perform _tp.raises('S a score given as text', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.5) || '{"raw_score": "1.2"}'), '[]'), '22023');
  perform _tp.raises('S seven scored keys', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.5) || '{"scored_keys": 7}'), '[]'), '22023');
  perform _tp.raises('S a negative reference size', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.5) || '{"reference_size": -1}'), '[]'), '22023');
  perform _tp.raises('S a row with no role', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.5) - 'role_id'), '[]'), '22023');
  perform _tp.raises('S one candidate twice in the rows', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]',
    jsonb_build_array(_tp.row(1, _tp.aid(11), 'main', 'high', 'relative', 0.5), _tp.row(1, _tp.aid(11), 'main', 'low', 'relative', 0.1)), '[]'), '22023');
  perform _tp.raises('S a bad left decision', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]', '[]',
    jsonb_build_array(jsonb_build_object('candidate_id', _tp.cid(4), 'assessment_id', _tp.aid(41), 'left_as', 'hired'))), '22023');
  perform _tp.raises('S more than 5000 seen entries', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1',
    (select jsonb_agg(_tp.seen(1, _tp.aid(11))) from generate_series(1, 5001)), '[]', '[]'), '22023');
  perform _tp.raises('S more than 5000 left entries', format('select screening_v2.candidate_ta_priority_store(%L, %L, %L, %L)', 'ta-priority-v1', '[]', '[]',
    (select jsonb_agg(jsonb_build_object('candidate_id', _tp.cid(4), 'assessment_id', _tp.aid(41), 'left_as', 'accepted')) from generate_series(1, 5001))), '22023');
  perform _tp.ok('S 5000 seen entries are accepted',
    _tp.counts(_tp.store((select jsonb_agg(_tp.seen(1, _tp.aid(11))) from generate_series(1, 5000)), '[]'::jsonb, '[]'::jsonb))
      = 'ins=0 upd=0 same=0 sup=0 left=0 ref=0 stale=0');
  perform _tp.ok('S null arrays are empty arrays',
    _tp.counts(screening_v2.candidate_ta_priority_store('ta-priority-v1', null, null, null)) = 'ins=0 upd=0 same=0 sup=0 left=0 ref=0 stale=0');
  perform _tp.ok('S nothing was written by a refused call',
    (select band from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(1)) = 'high');
  reset role;
end;
$$;

-- ═══ L the list ════════════════════════════════════════════════════════════
-- Rows now: 1 High, 2 Low, 4 High (accepted, frozen), 7 Medium, 10 High (blocked), 13 High on its OLD assessment.
do $$
declare
  v jsonb;
  f jsonb;
  w jsonb;
begin
  v := _tp.page(_tp.q());
  perform _tp.ok('L ta_priority: the band only while pending, not blocked and on the latest assessment',
    _tp.prio(v, 1) = '"high"' and _tp.prio(v, 2) = '"low"' and _tp.prio(v, 3) = 'null' and _tp.prio(v, 4) = 'null'
    and _tp.prio(v, 5) = 'null' and _tp.prio(v, 6) = 'null' and _tp.prio(v, 7) = '"medium"' and _tp.prio(v, 10) = 'null'
    and _tp.prio(v, 13) = 'null', v::text);
  perform _tp.ok('L the field sits right after lead_lane in every row',
    (select bool_and(e.r ? 'ta_priority' and e.r ? 'lead_lane') from jsonb_array_elements(v->'rows') e(r)));

  -- The B.4.2 truth table (T = ta, P = ta_priority), over 1 H, 2 L, 3 none, 4 accepted, 5 rejected, 6 untracked,
  -- 7 M, 10 blocked (a High row), 13 re-scored (a High row on the old assessment): ids by their last three digits.
  perform _tp.ok('L T={} P={}: everyone', _tp.page_ids(array[]::text[], null) = '001,002,003,004,005,006,007,010,013');
  perform _tp.ok('L T={pending} P={}: every pending row', _tp.page_ids(array['pending'], null) = '001,002,003,007,010,013');
  perform _tp.ok('L T={} P={high}: pending High only (not the blocked, the re-scored or the accepted High)',
    _tp.page_ids(array[]::text[], array['high']) = '001', _tp.page_ids(array[]::text[], array['high']));
  perform _tp.ok('L T={pending} P={high}', _tp.page_ids(array['pending'], array['high']) = '001');
  perform _tp.ok('L T={accepted} P={high}: accepted OR pending High', _tp.page_ids(array['accepted'], array['high']) = '001,004');
  perform _tp.ok('L T={accepted} P={}', _tp.page_ids(array['accepted'], null) = '004');
  perform _tp.ok('L T={pending} P={high,low}', _tp.page_ids(array['pending'], array['high', 'low']) = '001,002');
  perform _tp.ok('L T={} P={medium}: the warm agent''s candidate', _tp.page_ids(array[]::text[], array['medium']) = '007');
  perform _tp.ok('L T={rejected} P={low}', _tp.page_ids(array['rejected'], array['low']) = '002,005');
  perform _tp.ok('L T={} P={high,medium,low}: every pending row with a band', _tp.page_ids(array[]::text[], array['high', 'medium', 'low']) = '001,002,007');
  perform _tp.ok('L T={accepted,rejected} P={}: no pending row', _tp.page_ids(array['accepted', 'rejected'], null) = '004,005');
  perform _tp.ok('L an empty priority list is none', _tp.page_ids(array['pending'], array[]::text[]) = '001,002,003,007,010,013');
  perform _tp.ok('L a null priority is none',
    _tp.ids(_tp.page(_tp.q('{"ta": ["pending"], "ta_priority": null}'))) = '001,002,003,007,010,013');

  -- The totals, the facets and the cap read agree with the rows.
  v := _tp.page(_tp.qt(array[]::text[], array['high', 'low']));
  f := screening_v2.candidate_list_facets(_tp.qt(array[]::text[], array['high', 'low']));
  perform _tp.ok('L a priority: the page total and the facets'' group total agree (the scope total leaves the panel filters out)',
    (v->>'total')::integer = 2 and (f->>'group_total')::integer = 2
    and (f->>'total')::integer = (screening_v2.candidate_list_facets(_tp.q())->>'total')::integer,
    format('%s / %s', v->>'total', f->>'group_total'));
  perform _tp.ok('L the TA counts ignore the priority (as they ignore the TA filter)',
    f->'ta_decision' = screening_v2.candidate_list_facets(_tp.q())->'ta_decision', (f->'ta_decision')::text);
  perform _tp.ok('L candidate_list_ids takes the priority too',
    (select string_agg(right(x::text, 3), ',' order by x::text)
       from screening_v2.candidate_list_ids(_tp.qt(array[]::text[], array['high', 'low']), 100) x) = '001,002');
  w := screening_v2.candidate_list_review_next(_tp.qt(array[]::text[], array['high', 'low']), _tp.cid(1));
  perform _tp.ok('L the walk runs with a priority', w is not null, coalesce(w::text, 'null'));

  -- A bad priority is refused by every read.
  perform _tp.raises('L an unknown priority', format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tp.qt(array[]::text[], array['urgent'])), '22023');
  perform _tp.raises('L a repeated priority', format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tp.qt(array[]::text[], array['high', 'high'])), '22023');
  perform _tp.raises('L four priorities', format('select screening_v2.candidate_list_page(%L::jsonb, 10)',
    _tp.q('{"ta_priority": ["high", "medium", "low", "high"]}')), '22023');
  perform _tp.raises('L a priority that is not a list', format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tp.q('{"ta_priority": "high"}')), '22023');
  perform _tp.raises('L a TA code given as a priority', format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tp.qt(array[]::text[], array['pending'])), '22023');
  perform _tp.raises('L a priority code given as a TA code', format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _tp.qt(array['pending_high'], null)), '22023');
  perform _tp.raises('L the facets refuse a bad priority', format('select screening_v2.candidate_list_facets(%L::jsonb)', _tp.qt(array[]::text[], array['urgent'])), '22023');
  perform _tp.raises('L the walk refuses a bad priority',
    format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', _tp.qt(array[]::text[], array['urgent']), _tp.cid(1)), '22023');

  -- The parse: the TA codes first, then pending_<band> in the order given; none gives the old array exactly.
  perform _tp.ok('L candidate_list_ta: no priority is the old array',
    screening_v2.candidate_list_ta('{"ta": ["pending", "accepted"]}'::jsonb) = array['pending', 'accepted']
    and screening_v2.candidate_list_ta('{}'::jsonb) = array[]::text[]
    and screening_v2.candidate_list_ta('{"ta": ["rejected"], "ta_priority": null}'::jsonb) = array['rejected']);
  perform _tp.ok('L candidate_list_ta: the priority codes follow, in order',
    screening_v2.candidate_list_ta('{"ta": ["pending"], "ta_priority": ["low", "high"]}'::jsonb) = array['pending', 'pending_low', 'pending_high']
    and screening_v2.candidate_list_ta('{"ta_priority": ["medium"]}'::jsonb) = array['pending_medium']);
end;
$$;

-- No priority code (the old API): the same answers as before any priority row existed.
do $$
begin
  perform _tp.ok('L old: page, every row', _tp.same(_tp.page(_tp.q())) = (select v from _tp.snap where k = 'page all'));
  perform _tp.ok('L old: page, ta=pending (rows and total)', _tp.same(_tp.page(_tp.qt(array['pending'], null))) = (select v from _tp.snap where k = 'page pending'));
  perform _tp.ok('L old: page, ta=accepted', _tp.same(_tp.page(_tp.qt(array['accepted'], null))) = (select v from _tp.snap where k = 'page accepted'));
  perform _tp.ok('L old: page, ta=pending,accepted', _tp.same(_tp.page(_tp.qt(array['pending', 'accepted'], null))) = (select v from _tp.snap where k = 'page pending accepted'));
  perform _tp.ok('L old: page, ta=pending by score', _tp.same(_tp.page(_tp.qt(array['pending'], null) || '{"order": "score_desc"}'::jsonb))
    = (select v from _tp.snap where k = 'page pending score order'));
  perform _tp.ok('L old: facets', (screening_v2.candidate_list_facets(_tp.q()) - 'facts_as_of') = (select v from _tp.snap where k = 'facets all'));
  perform _tp.ok('L old: facets, ta=pending', (screening_v2.candidate_list_facets(_tp.qt(array['pending'], null)) - 'facts_as_of') = (select v from _tp.snap where k = 'facets pending'));
  perform _tp.ok('L old: the walk, ta=pending', (screening_v2.candidate_list_review_next(_tp.qt(array['pending'], null), _tp.cid(1)) - 'facts_as_of')
    = (select v from _tp.snap where k = 'walk pending'));
  perform _tp.ok('L old: candidate_list_ids (the automatic buckets'' read), ta=pending',
    to_jsonb(array(select screening_v2.candidate_list_ids(_tp.qt(array['pending'], null), 100))) = (select v from _tp.snap where k = 'ids pending'));
  perform _tp.ok('L old: the Dashboard (its recent rows compared without the new field)',
    _tp.same(screening_v2.candidate_dashboard_summary(_tp.q())) = (select v from _tp.snap where k = 'dashboard'));
  perform _tp.ok('L the Dashboard''s recent rows carry ta_priority too (the same row builder)',
    (select bool_and(e.r ? 'ta_priority') from jsonb_array_elements(screening_v2.candidate_dashboard_summary(_tp.q())->'recent') e(r))
    and (select e.r->>'ta_priority' from jsonb_array_elements(screening_v2.candidate_dashboard_summary(_tp.q())->'recent') e(r)
          where (e.r->>'id')::uuid = _tp.cid(7)) = 'medium');
  perform _tp.ok('L old: ta=pending total is the facts'' pending count',
    (_tp.page(_tp.qt(array['pending'], null))->>'total')::integer
      = (select count(*) from screening_v2.candidate_list_facts f where f.ashby_job_mapping_id = _tp.job() and f.ta_decision = 'pending'));
end;
$$;

-- A re-score the job has seen: 13's new assessment gets its row; the old one is superseded; the tag shows again.
do $$
declare
  v jsonb;
begin
  set local role service_role;
  v := _tp.store(jsonb_build_array(_tp.seen(13, _tp.aid(132))),
                 jsonb_build_array(_tp.row(13, _tp.aid(132), 'main', 'low', 'relative', 0.05)), '[]'::jsonb);
  reset role;
  perform _tp.ok('L re-score: the new row is inserted and the old one superseded',
    _tp.counts(v) = 'ins=1 upd=0 same=0 sup=1 left=0 ref=0 stale=0'
    and (select superseded_at is not null from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(13) and assessment_id = _tp.aid(131))
    and (select superseded_at is null from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(13) and assessment_id = _tp.aid(132)),
    _tp.counts(v));
  perform _tp.ok('L re-score: the list shows the new band', _tp.prio(_tp.page(_tp.q()), 13) = '"low"'
    and _tp.page_ids(array[]::text[], array['low']) = '002,013' and _tp.page_ids(array[]::text[], array['high']) = '001');
  perform _tp.ok('L the batch read: current rows only',
    (select string_agg(right(b.candidate_id::text, 3) || ':' || b.band, ',' order by b.candidate_id)
       from screening_v2.candidate_ta_priority_bands(array[_tp.cid(1), _tp.cid(13), _tp.cid(3)]) b) = '001:high,013:low');
  perform _tp.ok('L the batch read of nothing is nothing',
    (select count(*) from screening_v2.candidate_ta_priority_bands(array[]::uuid[])) = 0
    and (select count(*) from screening_v2.candidate_ta_priority_bands(null)) = 0);
  perform _tp.raises('L the batch read refuses more than 1000 ids',
    'select * from screening_v2.candidate_ta_priority_bands(array(select gen_random_uuid() from generate_series(1, 1001)))', '22023');
end;
$$;

-- ═══ M2 two machines around a re-score ════════════════════════════════════
-- A reads 16 (latest a161) and is slow. 16 is re-scored (a162). B reads, stores (16, a162). Then A stores (16, a161).
do $$
declare
  v jsonb;
begin
  set local role service_role;
  v := _tp.store(jsonb_build_array(_tp.seen(16, _tp.aid(161))), jsonb_build_array(_tp.row(16, _tp.aid(161), 'main', 'medium', 'relative', 0.5)), '[]'::jsonb);
  perform _tp.ok('M2 the first pass stores (16, a161)', _tp.counts(v) = 'ins=1 upd=0 same=0 sup=0 left=0 ref=0 stale=0', _tp.counts(v));
  reset role;
  insert into screening_v2.assessments
    (id, session_id, candidate_id, schema_version, scorecard_version_id, metric_results, weighted_score_5,
     scoring_status, score_scale_max, overall_score, recommendation, provenance, source, created_at, revision)
  values (_tp.aid(162), _tp.sid(161), _tp.cid(16), 2, _tp.ver('main'), _tp.metrics(4, 4, 4, 4, 4, 4), 4, 'complete', 4, 100,
          'advance', '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"ta-priority-fixture","timestamp":"2026-12-01T10:00:00Z"}'::jsonb,
          'phone', timestamptz '2026-12-13 10:00+00', 2);
  set local role service_role;
  -- Machine B (read after the re-score).
  v := _tp.store(jsonb_build_array(_tp.seen(16, _tp.aid(162))), jsonb_build_array(_tp.row(16, _tp.aid(162), 'main', 'high', 'relative', 0.9)), '[]'::jsonb);
  perform _tp.ok('M2 machine B: (16, a162) inserted, (16, a161) superseded', _tp.counts(v) = 'ins=1 upd=0 same=0 sup=1 left=0 ref=0 stale=0', _tp.counts(v));
  -- Machine A (read before the re-score) stores late.
  v := _tp.store(jsonb_build_array(_tp.seen(16, _tp.aid(161))), jsonb_build_array(_tp.row(16, _tp.aid(161), 'main', 'medium', 'relative', 0.5)), '[]'::jsonb);
  perform _tp.ok('M2 machine A''s late store is stale and changes nothing', _tp.counts(v) = 'ins=0 upd=0 same=0 sup=0 left=0 ref=0 stale=2', _tp.counts(v));
  reset role;
  perform _tp.ok('M2 the newest assessment''s row is current, the older one superseded',
    (select superseded_at is null and band = 'high' from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(16) and assessment_id = _tp.aid(162))
    and (select superseded_at is not null from screening_v2.candidate_ta_priorities where candidate_id = _tp.cid(16) and assessment_id = _tp.aid(161))
    and screening_v2.candidate_ta_priority_band(_tp.cid(16)) = 'high');
  -- A latest row that was wrongly superseded (by an older build) is repaired by the next store, with no new value.
  update screening_v2.candidate_ta_priorities set superseded_at = now() where candidate_id = _tp.cid(16) and assessment_id = _tp.aid(162);
  perform _tp.ok('M2 a superseded latest row shows no tag', screening_v2.candidate_ta_priority_band(_tp.cid(16)) is null);
  set local role service_role;
  v := _tp.store(jsonb_build_array(_tp.seen(16, _tp.aid(162))), jsonb_build_array(_tp.row(16, _tp.aid(162), 'main', 'high', 'relative', 0.9)), '[]'::jsonb);
  reset role;
  perform _tp.ok('M2 the next store makes it current again',
    _tp.counts(v) = 'ins=0 upd=1 same=0 sup=0 left=0 ref=0 stale=0'
    and screening_v2.candidate_ta_priority_band(_tp.cid(16)) = 'high', _tp.counts(v));
end;
$$;

-- ═══ Done ══════════════════════════════════════════════════════════════════
do $$
declare
  n integer;
begin
  select count(*) into n from _tp.passed;
  if n < 120 then
    raise exception 'TA PRIORITY FAIL: only % assertions ran', n;
  end if;
  raise notice 'candidate_ta_priority_assert: % assertions passed', n;
end;
$$;

rollback;
