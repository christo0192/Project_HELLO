-- 0240 interviewers read company-wide, proven on real Postgres. Raises 'iw FAIL ...' on the first broken check.
-- One transaction, rolled back. Runs on the complete chain (supabase-check) and on the local PGlite harness.
--
-- What it proves:
--   A  the call_sessions read rule as each real database role with a real token, never as the table's owner: an
--      admin, a viewer, two interviewers, an inactive one, a login with no role (the shared viewer), a role nobody
--      defined, no token, anon and service_role. The same principals are read again under 0007's rule: everyone but
--      the two active interviewers gets exactly the same rows before and after.
--   B  what the change does not open: an interviewer still cannot write call_sessions, and still reads only their
--      own rows of roles and candidates.
--   C  candidate_bucket_rule_eval per role: an admin's and a viewer's answers as before, an interviewer's equal to an
--      admin's, no access = paused; only service_role can execute it.

begin;

-- The auth columns the local stand-in may lack (production has them; candidate_bucket_owner_role reads them).
do $$
declare c record;
begin
  for c in select * from (values ('is_anonymous', 'boolean not null default false'), ('banned_until', 'timestamptz'),
                                 ('deleted_at', 'timestamptz'), ('raw_app_meta_data', 'jsonb')) v(col, typ) loop
    if not exists (select 1 from information_schema.columns
                    where table_schema = 'auth' and table_name = 'users' and column_name = c.col) then
      execute format('alter table auth.users add column %I %s', c.col, c.typ);
    end if;
  end loop;
end $$;

-- 0262 took this right away. The row rules of roles and candidates stay, and are tested with the right given back.
grant select on screening_v2.roles, screening_v2.candidates to authenticated;

create schema _iw;

create function _iw.ok(p_cond boolean, p_msg text) returns void language plpgsql as $$
begin
  if p_cond is not true then raise exception 'iw FAIL: %', p_msg; end if;
end $$;
create function _iw.uid(p_n int) returns uuid language sql immutable as $$
  select ('02400000-0000-4000-a000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function _iw.xid(p_n int) returns uuid language sql immutable as $$
  select ('02400000-0000-4000-b000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function _iw.set_of(variadic p int[]) returns uuid[] language sql immutable as $$
  select coalesce(array_agg(_iw.xid(x) order by _iw.xid(x)), array[]::uuid[]) from unnest(p) x $$;

create function _iw.mkuser(p_n int, p_email text, p_role text, p_active boolean) returns void language plpgsql as $$
begin
  insert into auth.users (id, email, email_confirmed_at) values (_iw.uid(p_n), p_email, now() - interval '1 day');
  if p_role is not null then
    insert into screening_v2.email_allowlist (email, email_normalized, role, active, linked_user_id, linked_at)
    values (p_email, p_email, p_role, p_active, _iw.uid(p_n), now());
    insert into screening_v2.recruiter_memberships (user_id, role, active) values (_iw.uid(p_n), p_role, p_active);
  end if;
end $$;

-- This file's rows of a table (the ids in the 02400000 range), read as a database role with a user's token, as
-- PostgREST and Realtime do. p_n null = a request without a token.
create function _iw.reads(p_table text, p_role text, p_n int) returns uuid[] language plpgsql as $$
declare v uuid[];
begin
  perform set_config('request.jwt.claims', case when p_n is null then ''
            else jsonb_build_object('sub', _iw.uid(p_n), 'role', p_role)::text end, true);
  perform set_config('request.jwt.claim.sub', case when p_n is null then '' else _iw.uid(p_n)::text end, true);
  execute format('set local role %I', p_role);
  execute format('select coalesce(array_agg(t.id order by t.id), array[]::uuid[]) from screening_v2.%I t where t.id between $1 and $2', p_table)
    into v using '02400000-0000-4000-b000-000000000000'::uuid, '02400000-0000-4000-b000-ffffffffffff'::uuid;
  reset role;
  return v;
end $$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
-- 1 admin, 2 viewer, 3 interviewer, 4 another interviewer, 5 an inactive interviewer, 6 no role at all (the shared
-- viewer), 7 a role nobody defined (the role checks are lifted for it, inside this transaction only).
do $$
declare c record;
begin
  for c in select conrelid::regclass as tab, conname from pg_constraint
            where contype = 'c' and conrelid in ('screening_v2.recruiter_memberships'::regclass, 'screening_v2.email_allowlist'::regclass)
              and pg_get_constraintdef(oid) like '%interviewer%' loop
    execute format('alter table %s drop constraint %I', c.tab, c.conname);
  end loop;
end $$;
select _iw.mkuser(1, 'iw.admin@interviewkickstart.com', 'admin', true);
select _iw.mkuser(2, 'iw.viewer@interviewkickstart.com', 'viewer', true);
select _iw.mkuser(3, 'iw.ivy@interviewkickstart.com', 'interviewer', true);
select _iw.mkuser(4, 'iw.col@interviewkickstart.com', 'interviewer', true);
select _iw.mkuser(5, 'iw.gone@interviewkickstart.com', 'interviewer', false);
select _iw.mkuser(6, 'iw.shared@dexity.com', null, null);
select _iw.mkuser(7, 'iw.odd@interviewkickstart.com', 'superuser', true);

do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end $$;

-- Of each kind: one row owned by interviewer 3, one by interviewer 4, one by nobody (every phone session).
insert into screening_v2.roles (id, title, owner_id) values
  (_iw.xid(11), 'Company wide A', _iw.uid(3)), (_iw.xid(12), 'Company wide B', _iw.uid(4)), (_iw.xid(13), 'Company wide C', null);
insert into screening_v2.candidates (id, name, email, status, role_id, owner_id) values
  (_iw.xid(21), 'Iw Cand 1', 'iw.cand1@example.test', 'new', _iw.xid(11), _iw.uid(3)),
  (_iw.xid(22), 'Iw Cand 2', 'iw.cand2@example.test', 'new', _iw.xid(12), _iw.uid(4)),
  (_iw.xid(23), 'Iw Cand 3', 'iw.cand3@example.test', 'new', _iw.xid(13), null);
insert into screening_v2.call_sessions (id, candidate_id, mode, status, owner_id) values
  (_iw.xid(31), _iw.xid(21), 'simulation', 'created', _iw.uid(3)),
  (_iw.xid(32), _iw.xid(22), 'simulation', 'created', _iw.uid(4)),
  (_iw.xid(33), _iw.xid(23), 'simulation', 'created', null);
-- A job the other interviewer mapped.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode)
values (_iw.xid(41), 'iw-job-1', _iw.xid(12), _iw.uid(4), 'iw-stage-ai', 'iw-stage-ta', 'enabled', 'manual', 'phone_primary');

-- ═══ A. The call_sessions read rule, per principal, before and after ═════════════
do $$
begin
  perform _iw.ok((select count(*) = 1 and bool_and(policyname = 'scoped recruiter read call_sessions' and cmd = 'SELECT'
                                                   and permissive = 'PERMISSIVE' and roles = array['authenticated'::name]
                                                   and with_check is null and qual !~ 'owner_id')
                    from pg_policies where schemaname = 'screening_v2' and tablename = 'call_sessions'),
                 'call_sessions has one policy: the same name, SELECT, authenticated, and no owner in it');
  perform _iw.ok((select relrowsecurity from pg_class where oid = 'screening_v2.call_sessions'::regclass), 'row security is on');
end $$;

create table _iw.seen (rule text, who text, ids uuid[], primary key (rule, who));
create function _iw.measure(p_rule text) returns void language plpgsql as $$
begin
  insert into _iw.seen
  select p_rule, w.who, _iw.reads('call_sessions', w.db_role, w.n)
    from (values ('admin', 'authenticated', 1), ('viewer', 'authenticated', 2), ('interviewer', 'authenticated', 3),
                 ('other interviewer', 'authenticated', 4), ('inactive interviewer', 'authenticated', 5),
                 ('no role (shared viewer)', 'authenticated', 6), ('unknown role', 'authenticated', 7),
                 ('no token', 'authenticated', null::int), ('service_role', 'service_role', null::int)) w(who, db_role, n);
end $$;

select _iw.measure('0240');
-- The rule it replaced (0007), put back for the comparison; the transaction is rolled back.
alter policy "scoped recruiter read call_sessions" on screening_v2.call_sessions
  using ((select screening_v2._is_admin_or_viewer())
         or ((select screening_v2._is_interviewer()) and owner_id = (select auth.uid())));
select _iw.measure('0007');

do $$
declare
  w record;
  v_denied boolean := false;
begin
  for w in select * from (values ('admin', _iw.set_of(31, 32, 33)), ('viewer', _iw.set_of(31, 32, 33)),
                                 ('interviewer', _iw.set_of(31, 32, 33)), ('other interviewer', _iw.set_of(31, 32, 33)),
                                 ('inactive interviewer', array[]::uuid[]), ('no role (shared viewer)', array[]::uuid[]),
                                 ('unknown role', array[]::uuid[]), ('no token', array[]::uuid[]),
                                 ('service_role', _iw.set_of(31, 32, 33))) v(who, ids) loop
    perform _iw.ok((select s.ids = w.ids from _iw.seen s where s.rule = '0240' and s.who = w.who),
                   w.who || ' reads ' || (select s.ids::text from _iw.seen s where s.rule = '0240' and s.who = w.who));
    if w.who not in ('interviewer', 'other interviewer') then
      perform _iw.ok((select s.ids = w.ids from _iw.seen s where s.rule = '0007' and s.who = w.who), w.who || ' reads what they read before');
    end if;
  end loop;
  -- The comparison is real: under 0007 an interviewer read their own row and no phone session.
  perform _iw.ok((select s.ids = _iw.set_of(31) from _iw.seen s where s.rule = '0007' and s.who = 'interviewer')
             and (select s.ids = _iw.set_of(32) from _iw.seen s where s.rule = '0007' and s.who = 'other interviewer'), '0007 limited both');
  begin
    perform _iw.reads('call_sessions', 'anon', null);
  exception when insufficient_privilege then
    v_denied := true;
  end;
  perform _iw.ok(v_denied, 'anon is refused at the table');
end $$;

-- Back to the 0240 rule for the rest of the file.
alter policy "scoped recruiter read call_sessions" on screening_v2.call_sessions
  using ((select screening_v2._is_admin_or_viewer()) or (select screening_v2._is_interviewer()));

-- ═══ B. What stays closed to an interviewer ═════════════════════════════════════
do $$
declare
  st text;
  v_denied boolean;
begin
  perform _iw.ok(_iw.reads('roles', 'authenticated', 3) = _iw.set_of(11) and _iw.reads('candidates', 'authenticated', 3) = _iw.set_of(21),
                 'roles and candidates: their own rows only, as before');
  perform _iw.ok(_iw.reads('roles', 'authenticated', 1) = _iw.set_of(11, 12, 13) and _iw.reads('candidates', 'authenticated', 2) = _iw.set_of(21, 22, 23),
                 'roles and candidates: all rows for an admin and a viewer, as before');
  foreach st in array array[
      format('insert into screening_v2.call_sessions (candidate_id, mode, status) values (%L, ''simulation'', ''created'')', _iw.xid(21)),
      format('update screening_v2.call_sessions set owner_id = %L where id = %L', _iw.uid(3), _iw.xid(31)),
      format('delete from screening_v2.call_sessions where id = %L', _iw.xid(31))] loop
    v_denied := false;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', _iw.uid(3), 'role', 'authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', _iw.uid(3)::text, true);
    begin
      set local role authenticated;
      execute st;
    exception when insufficient_privilege then
      v_denied := true;
    end;
    reset role;
    perform _iw.ok(v_denied, 'an interviewer cannot write: ' || st);
  end loop;
end $$;

-- ═══ C. The automatic bucket's rule, per role ═══════════════════════════════════
do $$
declare
  f constant regprocedure := 'screening_v2.candidate_bucket_rule_eval(uuid,jsonb,date)';
  d constant date := date '2026-12-10';
  rule jsonb;
  v_admin jsonb;
  r text;
  v_denied boolean;
begin
  foreach rule in array array['{"statuses": ["auto_new"]}'::jsonb, '{"added": {"preset": "7d"}, "resume": ["unparsed"]}'::jsonb,
                              jsonb_build_object('job_id', _iw.xid(41))] loop
    v_admin := screening_v2.candidate_bucket_rule_eval(_iw.uid(1), rule, d);
    perform _iw.ok(v_admin ? 'query' and v_admin->'query'->'owner_id' = 'null'::jsonb and v_admin->'query'->'staff' = 'true'::jsonb
                   and v_admin->'query'->'with_phone' = 'false'::jsonb, 'admin: staff, unscoped, no phone: ' || v_admin::text);
    perform _iw.ok(screening_v2.candidate_bucket_rule_eval(_iw.uid(2), rule, d) = jsonb_set(v_admin, '{query,staff}', 'false'),
                   'viewer: unscoped, not staff, all else an admin''s: ' || rule::text);
    -- Both interviewers, so also the one who does not own the job.
    perform _iw.ok(screening_v2.candidate_bucket_rule_eval(_iw.uid(3), rule, d) = v_admin
               and screening_v2.candidate_bucket_rule_eval(_iw.uid(4), rule, d) = v_admin, 'interviewer = admin: ' || rule::text);
    perform _iw.ok(screening_v2.candidate_bucket_rule_eval(_iw.uid(5), rule, d) = '{"paused": true}'::jsonb
               and screening_v2.candidate_bucket_rule_eval(_iw.uid(6), rule, d) = '{"paused": true}'::jsonb
               and screening_v2.candidate_bucket_rule_eval(_iw.uid(7), rule, d) = '{"paused": true}'::jsonb
               and screening_v2.candidate_bucket_rule_eval(null, rule, d) = '{"paused": true}'::jsonb,
                   'inactive, no role, an unknown role, nobody: paused');
  end loop;

  perform _iw.ok((select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=pg_catalog, screening_v2']
                         and p.pronargs = 3 and p.pronargdefaults = 1 from pg_proc p where p.oid = f), 'posture as 0228 declared it');
  perform _iw.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'screening_v2' and p.proname = 'candidate_bucket_rule_eval') = 1, 'no overload');
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    v_denied := false;
    begin
      execute format('set local role %I', r);
      perform screening_v2.candidate_bucket_rule_eval('02400000-0000-4000-a000-000000000001', '{"statuses": ["auto_new"]}', d);
    exception when insufficient_privilege then
      v_denied := true;
    end;
    reset role;
    perform _iw.ok(v_denied = (r <> 'service_role'), r || case when r = 'service_role' then ' can' else ' cannot' end || ' execute the rule reader');
  end loop;
  perform _iw.ok(not has_function_privilege('public', f, 'execute'), 'PUBLIC cannot execute it');
end $$;

drop schema _iw cascade;
rollback;
