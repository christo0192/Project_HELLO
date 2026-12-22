-- 0227: a bucket as a filter of the Candidates list, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   F1 posture: candidate_list_bucket executable by no API role and with no SET clause but search_path; the
--      lifted reads keep 0218's settings (search_path and timezone, nothing else) and stay service_role only.
--   F2 the filter's reading: absent or null is none; the owner and a person the bucket is shared with get the id;
--      a stranger, an archived bucket, an unknown id and a missing acting user get the NIL id; a malformed
--      bucket or acting user is refused (22023), by the page, the facets and the walk too.
--   F3 no bucket in the query: the reads answer exactly what they did (the same rows, counts and walk with
--      `bucket` absent, null, or null with a `bucket_user`), and carry bucket_ready.
--   F4 the bucket alone: rows, total, the paging, the keyset, the facets (scope counts from the facts, the eight
--      group counts and the lane counts over the bucket, the TA counts) and the walk.
--   F5 the bucket together with each other filter (status, recommendation, group, date added, lead, a rubric
--      tick and a retired one, search, review, sort, the viewer's view): the list, its total, the facets
--      and the walk agree.
--   F6 a bucket the user cannot open, an archived one and an unknown one answer the same EMPTY list with
--      total 0 on every read, never a wider one; removing a share closes it; `bucket_user` is the only
--      thing that decides.
--   F7 the list's own scope still applies on top (an interviewer sees only their candidates inside it).
--   F8 the Dashboard ignores a bucket key; the cube never sees a bucket.
--
-- Rows are made up ("Bucket filter candidate N"). Every count is scoped to this test's own job.

begin;

-- The one auth column the local stand-in lacks (production has it; 0157 reads it too).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'auth' and table_name = 'users' and column_name = 'is_anonymous') then
    alter table auth.users add column is_anonymous boolean not null default false;
  end if;
end $$;

create schema _bf;
create table _bf.passed (label text primary key);

create function _bf.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'BUCKET FILTER FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _bf.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _bf.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _bf.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'BUCKET FILTER FAIL: % (accepted)', p_label;
end;
$$;

create function _bf.uid(n integer) returns uuid language sql immutable as $$
  select ('02270000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _bf.cid(n integer) returns uuid language sql immutable as $$
  select ('02270000-0000-4000-8100-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _bf.lid(n integer) returns uuid language sql immutable as $$
  select ('02270000-0000-4000-8200-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _bf.bid(n integer) returns uuid language sql immutable as $$
  select ('02270000-0000-4000-8300-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _bf.set_of(variadic p integer[]) returns text language sql immutable as $$
  select coalesce(string_agg(x::text, ',' order by x), '') from unnest(p) x
$$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery), on the test job.
create function _bf.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', '02270000-0000-4000-8000-0000000000e1', 'job_state', null,
           'review', null, 'rubric', '[]'::jsonb, 'ta', '[]'::jsonb, 'groups', '[]'::jsonb, 'added_from', null,
           'added_to', null, 'scored_from', null, 'scored_to', null, 'lead', null, 'terms', '[]'::jsonb,
           'phone_terms', '[]'::jsonb, 'whole_phone', null, 'order', 'default') || p_extra
$$;
-- The same, for one bucket as one user.
create function _bf.qb(p_bucket uuid, p_user uuid, p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select _bf.q(jsonb_build_object('bucket', p_bucket, 'bucket_user', p_user) || p_extra)
$$;

-- The set of the last three digits of the candidates in a page answer, in the list's order.
create function _bf.order_of(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.ord), '')
    from jsonb_array_elements(v->'rows') with ordinality e(r, ord)
$$;
create function _bf.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'id', 3), ',' order by e.r->>'id'), '') from jsonb_array_elements(v->'rows') e(r)
$$;
create function _bf.eight(f jsonb) returns integer language sql immutable as $$
  select coalesce(sum(e.value::integer), 0)::integer from jsonb_each_text(f->'group') e
$$;
-- An answer without what differs between two runs of the same question.
create function _bf.same(v jsonb) returns jsonb language sql immutable as $$
  select v - 'facts_as_of'
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

-- 1 the bucket owner, 2 a colleague the bucket is shared with, 3 a stranger, 4 an interviewer.
create function _bf.mkuser(p_n integer, p_email text, p_name text) returns void language plpgsql as $$
begin
  insert into auth.users (id, email, email_confirmed_at) values (_bf.uid(p_n), p_email, now() - interval '1 day');
  insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at)
  values (_bf.uid(p_n), 'google', 'bf' || p_n, jsonb_build_object('full_name', p_name), now());
end;
$$;
select _bf.mkuser(1, 'bf.owner@interviewkickstart.com', 'Olive Owner');
select _bf.mkuser(2, 'bf.colleague@dexity.com', 'Cole Colleague');
select _bf.mkuser(3, 'bf.stranger@dexity.com', 'Sam Stranger');
select _bf.mkuser(4, 'bf.interviewer@dexity.com', 'Ivy Interviewer');

-- The agent's scorecard (the rubric test's recipe): v1 has communication + stability, v2 (active) has communication +
-- compensation_fit, so stability is a RETIRED metric: its tick is checked against the rows of the scope.
insert into screening_v2.roles (id, title) values ('02270000-0000-4000-8000-0000000000b1', 'Bucket filter role');
insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  ('02270000-0000-4000-8000-0000000000c1', '02270000-0000-4000-8000-0000000000b1', 1, repeat('a', 64)),
  ('02270000-0000-4000-8000-0000000000c2', '02270000-0000-4000-8000-0000000000b1', 2, repeat('b', 64));
insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id, x.ver, l.id, l.key, x.nm, l.default_instruction, l.rubric, x.bps, x.ord
  from (values
    ('02270000-0000-4000-8000-000000000d11'::uuid, '02270000-0000-4000-8000-0000000000c1'::uuid, 'communication', 'Communication', 5000, 0),
    ('02270000-0000-4000-8000-000000000d12'::uuid, '02270000-0000-4000-8000-0000000000c1'::uuid, 'stability', 'Stability', 5000, 1),
    ('02270000-0000-4000-8000-000000000d21'::uuid, '02270000-0000-4000-8000-0000000000c2'::uuid, 'communication', 'Communication', 6000, 0),
    ('02270000-0000-4000-8000-000000000d22'::uuid, '02270000-0000-4000-8000-0000000000c2'::uuid, 'compensation_fit', 'Compensation fit', 4000, 1)
  ) x(id, ver, mkey, nm, bps, ord)
  join screening_v2.scorecard_metric_library l on l.key = x.mkey;
update screening_v2.roles set active_scorecard_version_id = '02270000-0000-4000-8000-0000000000c2'
 where id = '02270000-0000-4000-8000-0000000000b1';

insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode)
values ('02270000-0000-4000-8000-0000000000e1', 'bf-job-1', '02270000-0000-4000-8000-0000000000b1',
        _bf.uid(1), 'bf-christy', 'bf-christy', 'enabled', 'manual', 'phone_primary');

-- Twelve candidates 401..412 on the job; 401..406 belong to the interviewer.
--   status   : screened 403, 404, 405; the rest queued
--   recommend: advance 401, 404; hold 402; reject 403 (a score for each); none for the others
--   group    : select 401, 404; borderline 402; reject 403; the rest in_process
--   added    : 2026-12-<n - 400> at noon India time (401 is 12-01 ... 412 is 12-12)
--   lane     : cold 401, 402, 405; warm 403; none for the rest
--   review   : reviewed 402, 406; the rest not reviewed
--   rubric   : communication [level] on 401 (4), 402 (3), 404 (2); stability 4 (retired metric) on 403
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
select _bf.cid(n), 'Bucket filter candidate ' || n, 'bf.' || n || '@example.test',
       case when n in (403, 404, 405) then 'screened' else 'queued' end,
       '02270000-0000-4000-8000-0000000000b1', case when n <= 406 then _bf.uid(4) end,
       timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n - 401)
  from generate_series(401, 412) n;
insert into screening_v2.ashby_application_links
  (id, external_application_id, candidate_id, job_mapping_id, external_stage_id, intake_type, call_lane, created_at, updated_at)
select _bf.lid(n), 'bf-app-' || n, _bf.cid(n), '02270000-0000-4000-8000-0000000000e1', 'bf-lead', 'phone_parsing',
       case when n in (401, 402, 405) then 'cold' end, now(), now()
  from generate_series(401, 405) n;
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, rubric, facts_version, source_stamp, source_claimed_at)
select _bf.cid(n), '02270000-0000-4000-8000-0000000000b1', case when n <= 406 then _bf.uid(4) end,
       timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n - 401),
       case when n in (403, 404, 405) then 'screened' else 'queued' end,
       case when n in (403, 404, 405) then 'screened' else 'queued' end,
       case when n in (403, 404, 405) then 'screened' else 'queued' end, false, 0,
       case n when 401 then 80 when 402 then 60 when 403 then 20 when 404 then 90 end,
       case n when 401 then 'advance' when 402 then 'hold' when 403 then 'reject' when 404 then 'advance' end,
       case when n in (402, 406) then 'reviewed' else 'not_reviewed' end,
       false, timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n - 401), '02270000-0000-4000-8000-0000000000e1',
       case n when 401 then 'select' when 404 then 'select' when 402 then 'borderline' when 403 then 'reject' else 'in_process' end,
       case n when 401 then 'select' when 404 then 'select' when 402 then 'borderline' when 403 then 'reject' else 'in_process' end,
       case n
         when 401 then jsonb_build_object('role_id', '02270000-0000-4000-8000-0000000000b1', 'ratings',
           jsonb_build_object('communication', jsonb_build_array(4, screening_v2.rubric_metric_def(
             (select m.instruction from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21'),
             (select m.rubric from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21')))))
         when 402 then jsonb_build_object('role_id', '02270000-0000-4000-8000-0000000000b1', 'ratings',
           jsonb_build_object('communication', jsonb_build_array(3, screening_v2.rubric_metric_def(
             (select m.instruction from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21'),
             (select m.rubric from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21')))))
         when 403 then jsonb_build_object('role_id', '02270000-0000-4000-8000-0000000000b1', 'ratings',
           jsonb_build_object('stability', jsonb_build_array(4, screening_v2.rubric_metric_def(
             (select m.instruction from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d12'),
             (select m.rubric from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d12')))))
         when 404 then jsonb_build_object('role_id', '02270000-0000-4000-8000-0000000000b1', 'ratings',
           jsonb_build_object('communication', jsonb_build_array(2, screening_v2.rubric_metric_def(
             (select m.instruction from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21'),
             (select m.rubric from screening_v2.role_scorecard_version_metrics m where m.id = '02270000-0000-4000-8000-000000000d21')))))
       end,
       27, md5(n::text), now()
  from generate_series(401, 412) n;
delete from screening_v2.candidate_list_dirty;

-- The buckets (made as the owner would: through the real function): Alpha (owner) 401, 402, 403, 404, 407;
-- Shared (owner, shared with the colleague) 402, 404, 409; Archived (owner) 405, 406; Other (the stranger's) 408;
-- Empty (owner) nobody.
select screening_v2.candidate_bucket_create(_bf.uid(1), 'Alpha', null,
  array[_bf.cid(401), _bf.cid(402), _bf.cid(403), _bf.cid(404), _bf.cid(407)], null);
select screening_v2.candidate_bucket_create(_bf.uid(1), 'Shared', 'blue', array[_bf.cid(402), _bf.cid(404), _bf.cid(409)], null);
select screening_v2.candidate_bucket_create(_bf.uid(1), 'Archived', null, array[_bf.cid(405), _bf.cid(406)], null);
select screening_v2.candidate_bucket_create(_bf.uid(3), 'Other', null, array[_bf.cid(408)], null);
select screening_v2.candidate_bucket_create(_bf.uid(1), 'Empty', null, array[]::uuid[], null);
create table _bf.b (k text primary key, id uuid);
insert into _bf.b select b.name, b.id from screening_v2.candidate_buckets b where b.owner_id in (_bf.uid(1), _bf.uid(3));
select screening_v2.candidate_bucket_share(_bf.uid(1), (select id from _bf.b where k = 'Shared'), 'bf.colleague@dexity.com');
select screening_v2.candidate_bucket_archive(_bf.uid(1), (select id from _bf.b where k = 'Archived'));
create function _bf.b_id(p text) returns uuid language sql stable as $$ select id from _bf.b where k = p $$;

-- ═══ F1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
  f record;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    perform _bf.ok('F1 ' || r || ' may not execute candidate_list_bucket',
      not has_function_privilege(r, 'screening_v2.candidate_list_bucket(jsonb)', 'execute'));
    perform _bf.ok('F1 ' || r || ' may not execute the where builder',
      not has_function_privilege(r, 'screening_v2.candidate_list_where_sql(text,text[],integer,boolean)', 'execute'));
  end loop;
  perform _bf.ok('F1 candidate_list_bucket sets nothing but search_path',
    (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_bucket(jsonb)'::regprocedure) = array['search_path=pg_catalog']);
  for f in select p.oid::regprocedure as sig, p.proconfig, p.prosecdef
             from pg_proc p where p.oid in (
               'screening_v2.candidate_list_page(jsonb,integer,integer,uuid,uuid)'::regprocedure,
               'screening_v2.candidate_list_facets(jsonb)'::regprocedure,
               'screening_v2.candidate_list_review_next(jsonb,uuid)'::regprocedure,
               'screening_v2.candidate_dashboard_summary(jsonb)'::regprocedure) loop
    perform _bf.ok('F1 ' || f.sig || ' keeps 0218''s settings only (search_path, timezone), definer, service_role only',
      f.prosecdef and lower(f.proconfig::text) = lower('{"search_path=pg_catalog, screening_v2",TimeZone=UTC}')
      and has_function_privilege('service_role', f.sig, 'execute')
      and not has_function_privilege('anon', f.sig, 'execute') and not has_function_privilege('authenticated', f.sig, 'execute'),
      coalesce(f.proconfig::text, 'null'));
  end loop;
  perform _bf.ok('F1 the where builder and the rubric resolver keep search_path only',
    (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_where_sql(text,text[],integer,boolean)'::regprocedure) = array['search_path=pg_catalog']
    and (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_rubric_resolve(jsonb,uuid,uuid,uuid,text)'::regprocedure)
        = array['search_path=pg_catalog, screening_v2']);
  perform _bf.ok('F1 no table, column or index was added for the filter',
    not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                 and table_name = 'candidate_list_facts' and column_name like '%bucket%'));
end;
$$;

-- ═══ F2 the filter's reading ═══════════════════════════════════════════════
do $$
declare
  nil constant uuid := '00000000-0000-0000-0000-000000000000';
  alpha uuid := _bf.b_id('Alpha');
begin
  perform _bf.ok('F2 absent and null are none',
    screening_v2.candidate_list_bucket('{}'::jsonb) is null and screening_v2.candidate_list_bucket('{"bucket": null}'::jsonb) is null
    and screening_v2.candidate_list_bucket(null) is null
    and screening_v2.candidate_list_bucket(jsonb_build_object('bucket_user', _bf.uid(1))) is null);
  perform _bf.ok('F2 the owner gets the id',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', alpha, 'bucket_user', _bf.uid(1))) = alpha);
  perform _bf.ok('F2 upper case is read as the same bucket',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', upper(alpha::text), 'bucket_user', _bf.uid(1))) = alpha);
  perform _bf.ok('F2 the colleague of a shared bucket gets the id',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', _bf.b_id('Shared'), 'bucket_user', _bf.uid(2))) = _bf.b_id('Shared'));
  perform _bf.ok('F2 the colleague gets nothing of a bucket that is not shared with them',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', alpha, 'bucket_user', _bf.uid(2))) = nil);
  perform _bf.ok('F2 a stranger gets the nil id',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', alpha, 'bucket_user', _bf.uid(3))) = nil);
  perform _bf.ok('F2 an archived bucket gives the nil id even to its owner',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', _bf.b_id('Archived'), 'bucket_user', _bf.uid(1))) = nil);
  perform _bf.ok('F2 an unknown bucket gives the nil id',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', gen_random_uuid(), 'bucket_user', _bf.uid(1))) = nil);
  perform _bf.ok('F2 no acting user gives the nil id',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', alpha)) = nil
    and screening_v2.candidate_list_bucket(jsonb_build_object('bucket', alpha, 'bucket_user', null)) = nil);
  perform _bf.ok('F2 the nil id as a bucket is just another unknown bucket',
    screening_v2.candidate_list_bucket(jsonb_build_object('bucket', nil, 'bucket_user', _bf.uid(1))) = nil);
  perform _bf.raises('F2 a bucket that is not a uuid', $q$select screening_v2.candidate_list_bucket('{"bucket": "nope"}'::jsonb)$q$, '22023');
  perform _bf.raises('F2 a bucket that is a number', $q$select screening_v2.candidate_list_bucket('{"bucket": 1}'::jsonb)$q$, '22023');
  perform _bf.raises('F2 a bucket that is an array', $q$select screening_v2.candidate_list_bucket('{"bucket": ["a"]}'::jsonb)$q$, '22023');
  perform _bf.raises('F2 a bucket with a trailing space',
    format($q$select screening_v2.candidate_list_bucket(jsonb_build_object('bucket', %L || ' ', 'bucket_user', %L))$q$, alpha::text, _bf.uid(1)::text), '22023');
  perform _bf.raises('F2 an acting user that is not a uuid',
    format($q$select screening_v2.candidate_list_bucket(jsonb_build_object('bucket', %L, 'bucket_user', 'x'))$q$, alpha::text), '22023');
  perform _bf.raises('F2 an acting user that is a number',
    format($q$select screening_v2.candidate_list_bucket(jsonb_build_object('bucket', %L, 'bucket_user', 7))$q$, alpha::text), '22023');
  perform _bf.raises('F2 the page refuses a bad bucket',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _bf.q('{"bucket": "x"}')), '22023');
  perform _bf.raises('F2 the facets refuse a bad bucket',
    format('select screening_v2.candidate_list_facets(%L::jsonb)', _bf.q('{"bucket": "x"}')), '22023');
  perform _bf.raises('F2 the walk refuses a bad bucket',
    format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', _bf.q('{"bucket": "x"}'), _bf.cid(401)), '22023');
  perform _bf.raises('F2 the page refuses a bad acting user',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10)', _bf.q(jsonb_build_object('bucket', alpha, 'bucket_user', 'x'))), '22023');
end;
$$;

-- ═══ F3 no bucket: the answers are the ones before ═════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  w jsonb;
begin
  v := screening_v2.candidate_list_page(_bf.q(), 50);
  perform _bf.ok('F3 no filter: the job''s twelve rows; both ready flags', (v->>'total')::integer = 12 and (v->>'lead_ready')::boolean and (v->>'bucket_ready')::boolean, v::text);
  perform _bf.ok('F3 bucket null, or null with a user, is the same answer',
    _bf.same(v) = _bf.same(screening_v2.candidate_list_page(_bf.q('{"bucket": null}'), 50))
    and _bf.same(v) = _bf.same(screening_v2.candidate_list_page(_bf.q(jsonb_build_object('bucket', null, 'bucket_user', _bf.uid(1))), 50))
    and _bf.same(v) = _bf.same(screening_v2.candidate_list_page(_bf.q(jsonb_build_object('bucket_user', _bf.uid(1))), 50)));
  f := screening_v2.candidate_list_facets(_bf.q());
  perform _bf.ok('F3 the facets: twelve, the eight add up, bucket_ready',
    (f->>'total')::integer = 12 and _bf.eight(f) = 12 and (f->>'group_total')::integer = 12 and (f->>'bucket_ready')::boolean
    and f->'lead' = '{"all": 12, "warm": 2, "cold": 3}'::jsonb, f::text);
  perform _bf.ok('F3 the facets are the same with bucket null',
    _bf.same(f) = _bf.same(screening_v2.candidate_list_facets(_bf.q(jsonb_build_object('bucket', null, 'bucket_user', _bf.uid(1))))));
  w := screening_v2.candidate_list_review_next(_bf.q(), _bf.cid(401));
  perform _bf.ok('F3 the walk: nine others not reviewed (ten not reviewed, less the current one)',
    (w->>'others_not_reviewed')::integer = 9 and (w->>'bucket_ready')::boolean and (w->>'lead_ready')::boolean, w::text);
  perform _bf.ok('F3 the walk is the same with bucket null',
    _bf.same(w) = _bf.same(screening_v2.candidate_list_review_next(_bf.q('{"bucket": null}'), _bf.cid(401))));
  w := screening_v2.candidate_list_review_next(_bf.q('{"review": "reviewed"}'), _bf.cid(401));
  perform _bf.ok('F3 the reviewed walk carries bucket_ready too', (w->>'bucket_ready')::boolean and w->'next_id' = 'null'::jsonb, w::text);
end;
$$;

-- ═══ F4 the bucket alone ═══════════════════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  w jsonb;
  u uuid := _bf.uid(1);
  a uuid := _bf.b_id('Alpha');
begin
  v := screening_v2.candidate_list_page(_bf.qb(a, u), 50);
  perform _bf.ok('F4 the bucket''s people', (v->>'total')::integer = 5 and _bf.ids(v) = _bf.set_of(401, 402, 403, 404, 407), v::text);
  perform _bf.ok('F4 the answer says this database reads buckets', (v->>'bucket_ready')::boolean and not (v->>'has_more')::boolean, v::text);
  perform _bf.ok('F4 the same people with the bucket given in upper case',
    _bf.same(v) = _bf.same(screening_v2.candidate_list_page(_bf.qb(a, u) || jsonb_build_object('bucket', upper(a::text)), 50)));
  v := screening_v2.candidate_list_page(_bf.qb(a, u), 2, 0);
  perform _bf.ok('F4 paging inside the bucket: two rows, more to come, the total is the bucket''s',
    jsonb_array_length(v->'rows') = 2 and (v->>'has_more')::boolean and (v->>'total')::integer = 5, v::text);
  v := screening_v2.candidate_list_page(_bf.qb(a, u), 2, 4);
  perform _bf.ok('F4 the last page of the bucket holds one row', jsonb_array_length(v->'rows') = 1 and not (v->>'has_more')::boolean, v::text);
  v := screening_v2.candidate_list_page(_bf.qb(a, u), 50);
  w := screening_v2.candidate_list_page(_bf.qb(a, u), 2, 0, p_after => (v->'rows'->0->>'id')::uuid);
  perform _bf.ok('F4 the keyset after the first row stays inside the bucket',
    jsonb_array_length(w->'rows') = 2 and _bf.order_of(w) = split_part(_bf.order_of(v), ',', 2) || ',' || split_part(_bf.order_of(v), ',', 3), w::text);
  w := screening_v2.candidate_list_page(_bf.qb(a, u), 2, 0, p_before => (v->'rows'->3->>'id')::uuid);
  perform _bf.ok('F4 the keyset before the fourth row stays inside the bucket',
    _bf.order_of(w) = '404,403', w::text);

  f := screening_v2.candidate_list_facets(_bf.qb(a, u));
  perform _bf.ok('F4 the scope counts come from the facts and agree with the list',
    (f->>'total')::integer = 5 and (f->'status'->>'queued')::integer = 3 and (f->'status'->>'screened')::integer = 2
    and (f->'recommendation'->>'advance')::integer = 2 and (f->'recommendation'->>'hold')::integer = 1
    and (f->'job_state'->>'all')::integer = 5 and (f->'review'->>'not_reviewed')::integer = 4 and (f->'review'->>'reviewed')::integer = 1
    and (f->>'bucket_ready')::boolean, f::text);
  perform _bf.ok('F4 the eight group counts add up to the bucket''s total',
    _bf.eight(f) = 5 and (f->>'group_total')::integer = 5 and (f->'group'->>'select')::integer = 2
    and (f->'group'->>'borderline')::integer = 1 and (f->'group'->>'reject')::integer = 1 and (f->'group'->>'in_process')::integer = 1, f::text);
  perform _bf.ok('F4 the lane counts are over the bucket', f->'lead' = '{"all": 5, "warm": 2, "cold": 2}'::jsonb, (f->'lead')::text);
  perform _bf.ok('F4 the TA counts and the phone flags are over the bucket',
    f->'ta_decision' is not null and (f->>'phone_progress_unknown')::boolean is not null, f::text);

  -- Every population of the walk's own count is the bucket's: not reviewed, bucket members, not the current one.
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u), _bf.cid(401));
  perform _bf.ok('F4 the walk stays in the bucket: three others not reviewed, the next one a member',
    (w->>'others_not_reviewed')::integer = 3 and (w->>'bucket_ready')::boolean and (w->>'current_open')::boolean
    and right(w->>'next_id', 3) in ('403', '404', '407'), w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u), _bf.cid(407));
  perform _bf.ok('F4 the walk from the newest one goes on to the next member', w->>'next_id' = _bf.cid(404)::text and (w->>'others_not_reviewed')::integer = 3, w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u), _bf.cid(405));
  perform _bf.ok('F4 the walk from a candidate outside the bucket still lands inside it',
    right(w->>'next_id', 3) in ('401', '403', '404', '407') and not (w->>'current_open')::boolean and (w->>'others_not_reviewed')::integer = 4, w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u, '{"review": "reviewed"}'), _bf.cid(401));
  perform _bf.ok('F4 the reviewed walk of a bucket has nobody to walk to', w->'next_id' = 'null'::jsonb and (w->>'bucket_ready')::boolean, w::text);
end;
$$;

-- ═══ F5 the bucket together with each other filter ═════════════════════════
create function _bf.both(p_label text, p_extra jsonb, p_expect text, p_bucket text default 'Alpha', p_user integer default 1)
returns void language plpgsql as $$
declare
  v jsonb;
  f jsonb;
  n integer := case when p_expect = '' then 0 else cardinality(string_to_array(p_expect, ',')) end;
begin
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id(p_bucket), _bf.uid(p_user), p_extra), 50);
  perform _bf.ok('F5 ' || p_label || ': the list', _bf.ids(v) = p_expect and (v->>'total')::integer = n, v::text);
  f := screening_v2.candidate_list_facets(_bf.qb(_bf.b_id(p_bucket), _bf.uid(p_user), p_extra));
  perform _bf.ok('F5 ' || p_label || ': the facets'' visible count is the list''s total', (f->>'visible')::integer = n, f::text);
end;
$$;

do $$
declare
  w jsonb;
  v jsonb;
  f jsonb;
  a uuid := _bf.b_id('Alpha');
  u uuid := _bf.uid(1);
begin
  perform _bf.both('status', '{"statuses": ["screened"]}', _bf.set_of(403, 404));
  perform _bf.both('recommendation', '{"recommendations": ["advance"]}', _bf.set_of(401, 404));
  perform _bf.both('status and recommendation', '{"statuses": ["screened"], "recommendations": ["advance"]}', _bf.set_of(404));
  perform _bf.both('group', '{"groups": ["select"]}', _bf.set_of(401, 404));
  perform _bf.both('two groups', '{"groups": ["select", "reject"]}', _bf.set_of(401, 403, 404));
  perform _bf.both('date added (India days, inclusive)', '{"added_from": "2026-12-02", "added_to": "2026-12-03"}', _bf.set_of(402, 403));
  perform _bf.both('date added, open end', '{"added_from": "2026-12-04"}', _bf.set_of(404, 407));
  perform _bf.both('lead cold', '{"lead": "cold"}', _bf.set_of(401, 402));
  perform _bf.both('lead warm', '{"lead": "warm"}', _bf.set_of(403, 404));
  perform _bf.both('review', '{"review": "not_reviewed"}', _bf.set_of(401, 403, 404, 407));
  perform _bf.both('assessed', '{"assessed": true}', _bf.set_of(401, 402, 403, 404));
  perform _bf.both('a rubric tick', '{"rubric": [{"key": "communication", "levels": [3, 4]}]}', _bf.set_of(401, 402));
  perform _bf.both('a retired rubric tick the scope holds a rating for', '{"rubric": [{"key": "stability", "levels": [4]}]}', _bf.set_of(403));
  perform _bf.both('a retired rubric tick nobody in the bucket holds', '{"rubric": [{"key": "stability", "levels": [1]}]}', '');
  perform _bf.both('search', '{"terms": ["candidate 40"], "phone_terms": [null]}', _bf.set_of(401, 402, 403, 404, 407));
  perform _bf.both('a search that names one of them', '{"terms": ["candidate 403"], "phone_terms": [null]}', _bf.set_of(403));
  perform _bf.both('a search that names someone outside', '{"terms": ["candidate 405"], "phone_terms": [null]}', '');
  perform _bf.both('everything at once', '{"statuses": ["screened"], "recommendations": ["reject"], "groups": ["select", "reject"],
    "added_from": "2026-12-03", "added_to": "2026-12-10", "lead": "warm", "review": "not_reviewed", "terms": ["bucket"], "phone_terms": [null]}', _bf.set_of(403));
  perform _bf.both('the shared bucket as the colleague', '{"recommendations": ["advance"]}', _bf.set_of(404), 'Shared', 2);

  -- Sorts: the bucket's rows come in the list's order.
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"order": "score_desc"}'), 50);
  perform _bf.ok('F5 score, highest first, unscored last', _bf.order_of(v) = '404,401,402,403,407', _bf.order_of(v));
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"order": "score_asc"}'), 50);
  perform _bf.ok('F5 score, lowest first, unscored last', _bf.order_of(v) = '403,402,401,404,407', _bf.order_of(v));
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"order": "waiting_asc"}'), 50);
  perform _bf.ok('F5 date added, newest first', _bf.order_of(v) = '407,404,403,402,401', _bf.order_of(v));
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"order": "waiting_desc"}'), 50);
  perform _bf.ok('F5 date added, oldest first', _bf.order_of(v) = '401,402,403,404,407', _bf.order_of(v));
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"order": "waiting_asc", "terms": ["bucket"], "phone_terms": [null]}'), 50);
  perform _bf.ok('F5 a search keeps the sort inside the bucket', _bf.order_of(v) = '407,404,403,402,401', _bf.order_of(v));

  -- The counts keep adding up under every other filter: the eight (without status and group) are the list's total
  -- without those two, and the lane counts are over every filter but the lane.
  f := screening_v2.candidate_list_facets(_bf.qb(a, u, '{"recommendations": ["advance"]}'));
  perform _bf.ok('F5 a recommendation filter inside the bucket moves the group counts',
    _bf.eight(f) = 2 and (f->>'visible')::integer = 2 and f->'lead' = '{"all": 2, "warm": 1, "cold": 1}'::jsonb, f::text);
  f := screening_v2.candidate_list_facets(_bf.qb(a, u, '{"groups": ["select"]}'));
  perform _bf.ok('F5 a group filter inside the bucket: the eight stay the bucket''s, the list is the group''s',
    _bf.eight(f) = 5 and (f->>'visible')::integer = 2 and (f->>'group_total')::integer = 5, f::text);
  f := screening_v2.candidate_list_facets(_bf.qb(a, u, '{"lead": "cold"}'));
  perform _bf.ok('F5 the lane filter inside the bucket never changes the lane counts',
    f->'lead' = '{"all": 5, "warm": 2, "cold": 2}'::jsonb and (f->>'visible')::integer = 2 and _bf.eight(f) = 2, f::text);
  f := screening_v2.candidate_list_facets(_bf.qb(a, u, '{"terms": ["candidate 403"], "phone_terms": [null]}'));
  perform _bf.ok('F5 a search inside the bucket: the matched count is the list''s', (f->>'visible')::integer = 1 and _bf.eight(f) = 1, f::text);

  -- The walk with other filters.
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u, '{"recommendations": ["advance"]}'), _bf.cid(401));
  perform _bf.ok('F5 the walk with a recommendation filter: the one other advance', w->>'next_id' = _bf.cid(404)::text and (w->>'others_not_reviewed')::integer = 1, w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u, '{"lead": "warm"}'), _bf.cid(403));
  perform _bf.ok('F5 the walk with a lane filter: the one other warm one', w->>'next_id' = _bf.cid(404)::text and (w->>'others_not_reviewed')::integer = 1 and (w->>'current_open')::boolean, w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u, '{"lead": "cold"}'), _bf.cid(403));
  perform _bf.ok('F5 the walk with a lane filter from outside it: the cold one not reviewed', w->>'next_id' = _bf.cid(401)::text and (w->>'others_not_reviewed')::integer = 1 and not (w->>'current_open')::boolean, w::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, u, '{"terms": ["candidate 40"], "phone_terms": [null]}'), _bf.cid(401));
  perform _bf.ok('F5 the walk with a search inside the bucket', (w->>'others_not_reviewed')::integer = 3 and right(w->>'next_id', 3) in ('403', '404', '407'), w::text);

  -- The viewer's own view: the same people, the viewer's group names.
  update screening_v2.candidate_list_facts set candidate_group_viewer = 'no_response' where candidate_id = _bf.cid(407);
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"staff": false, "with_phone": false, "groups": ["no_response"]}'), 50);
  perform _bf.ok('F5 the viewer''s group vocabulary applies inside the bucket', _bf.ids(v) = _bf.set_of(407) and (v->>'total')::integer = 1, v::text);
  v := screening_v2.candidate_list_page(_bf.qb(a, u, '{"staff": true, "groups": ["no_response"]}'), 50);
  perform _bf.ok('F5 and the staff''s does not', _bf.ids(v) = '' , v::text);
end;
$$;

-- ═══ F6 a bucket the user cannot open ══════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  w jsonb;
  one jsonb;
  one_f jsonb;
  one_w jsonb;
  k text;
  who uuid;
  bkt uuid;
begin
  -- The stranger's bucket as the owner, Alpha as the stranger, the archived one as its owner, an unknown id, no user: the same.
  foreach k in array array['other_as_owner', 'alpha_as_stranger', 'archived_as_owner', 'unknown', 'no_user', 'colleague_on_unshared', 'empty_bucket'] loop
    bkt := case k when 'other_as_owner' then _bf.b_id('Other') when 'alpha_as_stranger' then _bf.b_id('Alpha')
                  when 'archived_as_owner' then _bf.b_id('Archived') when 'unknown' then gen_random_uuid()
                  when 'no_user' then _bf.b_id('Alpha') when 'colleague_on_unshared' then _bf.b_id('Alpha')
                  when 'empty_bucket' then _bf.b_id('Empty') end;
    who := case k when 'other_as_owner' then _bf.uid(1) when 'alpha_as_stranger' then _bf.uid(3) when 'archived_as_owner' then _bf.uid(1)
                  when 'unknown' then _bf.uid(1) when 'no_user' then null when 'colleague_on_unshared' then _bf.uid(2)
                  when 'empty_bucket' then _bf.uid(1) end;
    v := screening_v2.candidate_list_page(_bf.qb(bkt, who), 50);
    perform _bf.ok('F6 ' || k || ': an empty list with total 0, not a wider one',
      (v->>'total')::integer = 0 and jsonb_array_length(v->'rows') = 0 and not (v->>'has_more')::boolean and (v->>'bucket_ready')::boolean, v::text);
    f := screening_v2.candidate_list_facets(_bf.qb(bkt, who));
    perform _bf.ok('F6 ' || k || ': the facets count nobody',
      (f->>'total')::integer = 0 and _bf.eight(f) = 0 and (f->>'group_total')::integer = 0
      and f->'lead' = '{"all": 0, "warm": 0, "cold": 0}'::jsonb and f->'status' = '{}'::jsonb and (f->'review'->>'all')::integer = 0
      and (f->'job_state'->>'all')::integer = 0, f::text);
    w := screening_v2.candidate_list_review_next(_bf.qb(bkt, who), _bf.cid(401));
    perform _bf.ok('F6 ' || k || ': the walk has nobody to go to',
      w->'next_id' = 'null'::jsonb and (w->>'others_not_reviewed')::integer = 0 and not (w->>'current_open')::boolean and (w->>'bucket_ready')::boolean, w::text);
    -- With other filters the answer is still empty (a filter never turns "nobody" into "everybody").
    v := screening_v2.candidate_list_page(_bf.qb(bkt, who, '{"recommendations": ["advance"], "lead": "cold"}'), 50);
    perform _bf.ok('F6 ' || k || ': empty under other filters too', (v->>'total')::integer = 0 and jsonb_array_length(v->'rows') = 0, v::text);
    if one is null then
      one := _bf.same(screening_v2.candidate_list_page(_bf.qb(bkt, who), 50));
      one_f := _bf.same(f);
      one_w := _bf.same(w);
    end if;
    perform _bf.ok('F6 ' || k || ': the very same answer as every other kind of no access',
      k = 'empty_bucket' or one = _bf.same(screening_v2.candidate_list_page(_bf.qb(bkt, who), 50)));
    -- The whole facets and walk answers too, so a field this file does not name cannot leak.
    perform _bf.ok('F6 ' || k || ': the very same facets as every other kind of no access',
      k = 'empty_bucket' or one_f = _bf.same(f), f::text);
    perform _bf.ok('F6 ' || k || ': the very same walk as every other kind of no access',
      k = 'empty_bucket' or one_w = _bf.same(w), w::text);
  end loop;

  -- A person the bucket is shared with sees it; once the share is removed they see nothing of it.
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Shared'), _bf.uid(2)), 50);
  perform _bf.ok('F6 the colleague sees the shared bucket''s people', _bf.ids(v) = _bf.set_of(402, 404, 409), v::text);
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Shared'), _bf.uid(3)), 50);
  perform _bf.ok('F6 a stranger sees none of them', (v->>'total')::integer = 0, v::text);
  perform screening_v2.candidate_bucket_unshare(_bf.uid(1), _bf.b_id('Shared'),
    (select s.id from screening_v2.candidate_bucket_shares s where s.bucket_id = _bf.b_id('Shared')));
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Shared'), _bf.uid(2)), 50);
  perform _bf.ok('F6 after the share is removed the colleague sees nobody', (v->>'total')::integer = 0 and jsonb_array_length(v->'rows') = 0, v::text);
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Shared'), _bf.uid(1)), 50);
  perform _bf.ok('F6 the owner still sees them', _bf.ids(v) = _bf.set_of(402, 404, 409), v::text);
  -- Archiving closes it for its owner as well; the owner's other bucket is untouched.
  perform screening_v2.candidate_bucket_archive(_bf.uid(1), _bf.b_id('Shared'));
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Shared'), _bf.uid(1)), 50);
  perform _bf.ok('F6 an archived bucket lists nobody', (v->>'total')::integer = 0, v::text);
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Alpha'), _bf.uid(1)), 50);
  perform _bf.ok('F6 the owner''s other bucket is untouched', (v->>'total')::integer = 5, v::text);
  -- A person who is no longer in the bucket leaves the list at once; a person added joins it.
  perform screening_v2.candidate_bucket_edit_members(_bf.uid(1), _bf.b_id('Alpha'), array[_bf.cid(412)], array[_bf.cid(407)], null);
  v := screening_v2.candidate_list_page(_bf.qb(_bf.b_id('Alpha'), _bf.uid(1)), 50);
  perform _bf.ok('F6 the bucket''s edits show on the very next read', _bf.ids(v) = _bf.set_of(401, 402, 403, 404, 412), v::text);
  perform screening_v2.candidate_bucket_edit_members(_bf.uid(1), _bf.b_id('Alpha'), array[_bf.cid(407)], array[_bf.cid(412)], null);
end;
$$;

-- ═══ F7 the list's own scope, on top ═══════════════════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  w jsonb;
  a uuid := _bf.b_id('Alpha');
begin
  v := screening_v2.candidate_list_page(_bf.qb(a, _bf.uid(1), jsonb_build_object('owner_id', _bf.uid(4), 'with_phone', false)), 50);
  perform _bf.ok('F7 an interviewer sees only their own candidates inside the bucket (not 407)',
    _bf.ids(v) = _bf.set_of(401, 402, 403, 404) and (v->>'total')::integer = 4, v::text);
  f := screening_v2.candidate_list_facets(_bf.qb(a, _bf.uid(1), jsonb_build_object('owner_id', _bf.uid(4), 'with_phone', false)));
  perform _bf.ok('F7 the facets agree', (f->>'total')::integer = 4 and _bf.eight(f) = 4, f::text);
  w := screening_v2.candidate_list_review_next(_bf.qb(a, _bf.uid(1), jsonb_build_object('owner_id', _bf.uid(4), 'with_phone', false)), _bf.cid(401));
  perform _bf.ok('F7 the walk agrees: two others, none of them 407', (w->>'others_not_reviewed')::integer = 2 and right(w->>'next_id', 3) in ('403', '404'), w::text);
  -- Another interviewer holds none of them: the bucket gives them nothing more than they already see.
  v := screening_v2.candidate_list_page(_bf.qb(a, _bf.uid(1), jsonb_build_object('owner_id', _bf.uid(3), 'with_phone', false)), 50);
  perform _bf.ok('F7 an interviewer who owns none of them sees nobody', (v->>'total')::integer = 0, v::text);
  -- The bucket's owner as an interviewer: the bucket does not widen their scope past their own candidates.
  v := screening_v2.candidate_list_page(_bf.qb(a, _bf.uid(1), jsonb_build_object('owner_id', _bf.uid(1), 'with_phone', false)), 50);
  perform _bf.ok('F7 an owner scoped to their own candidates (none) sees nobody even in their own bucket', (v->>'total')::integer = 0, v::text);
end;
$$;

-- ═══ F8 the Dashboard and the cube ═════════════════════════════════════════
do $$
declare
  d0 jsonb;
  d1 jsonb;
begin
  d0 := screening_v2.candidate_dashboard_summary(jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true));
  d1 := screening_v2.candidate_dashboard_summary(jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', true,
          'bucket', _bf.b_id('Alpha'), 'bucket_user', _bf.uid(1)));
  perform _bf.ok('F8 the Dashboard has no filter: a bucket key changes nothing',
    d0->'total' = d1->'total' and d0->'status' = d1->'status' and jsonb_typeof(d1->'recent') = 'array', d1::text);
  perform _bf.ok('F8 the cube holds no bucket column',
    not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                 and table_name = 'candidate_list_cube' and column_name like '%bucket%'));
  perform _bf.ok('F8 the where builder gives the cube "no bucket filter"',
    position('$36::uuid is null)' in screening_v2.candidate_list_where_sql('cube', null, 0, false)) > 0
    and position('candidate_bucket_member_ids' in screening_v2.candidate_list_where_sql('cube', null, 0, false)) = 0);
  perform _bf.ok('F8 and the facts the members, by key, read once',
    position('f.candidate_id = any (array(select screening_v2.candidate_bucket_member_ids($36::uuid)))'
             in screening_v2.candidate_list_where_sql('facts', null, 0, false)) > 0);
  perform _bf.ok('F8 a skip of bucket leaves $36 out of the statement',
    position('$36' in screening_v2.candidate_list_where_sql('facts', array['bucket'], 0, false)) = 0);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _bf.passed;
  raise notice 'REPORT BUCKET FILTER: % assertions passed', n;
end;
$$;

rollback;
