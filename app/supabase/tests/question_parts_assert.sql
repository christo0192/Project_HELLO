-- =====================================================================
-- 0163 assertions: the question_parts table, by execution.
-- Run after `question_parts_bootstrap.sql` and the real 0163 (twice).
-- =====================================================================
\set ON_ERROR_STOP on

-- ── 1. a ready row with 2-4 parts, a single row and a failed row are accepted
insert into screening_v2.question_parts (text_hash, deriver_version, status, parts, model)
values (
  'sha256:' || repeat('a', 64), 'qp1', 'ready',
  '[{"label":"their average talk time","kind":"figure"},{"label":"how many calls they handled each day","kind":"figure"}]'::jsonb,
  'deepseek-v4-pro');
insert into screening_v2.question_parts (text_hash, deriver_version, status)
values ('sha256:' || repeat('b', 64), 'qp1', 'single');
insert into screening_v2.question_parts (text_hash, deriver_version, status, error_reason)
values ('sha256:' || repeat('c', 64), 'qp1', 'failed', 'gate_rejected');
-- The same text under a NEW deriver version is a new key, not a conflict.
insert into screening_v2.question_parts (text_hash, deriver_version, status)
values ('sha256:' || repeat('a', 64), 'qp2', 'single');

-- ── 2. every malformed row is refused by the table itself
do $$
declare
  bad text[] := array[
    -- not a sha256 hash
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status) values ('md5:abc', 'qp1', 'single')$q$,
    -- bad version
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status) values ('sha256:' || repeat('d', 64), 'v1', 'single')$q$,
    -- unknown status
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status) values ('sha256:' || repeat('d', 64), 'qp1', 'pending')$q$,
    -- ready with no parts
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status) values ('sha256:' || repeat('d', 64), 'qp1', 'ready')$q$,
    -- ready with one part
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status, parts) values ('sha256:' || repeat('d', 64), 'qp1', 'ready', '[{"label":"x","kind":"open"}]')$q$,
    -- ready with five parts
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status, parts) values ('sha256:' || repeat('d', 64), 'qp1', 'ready', '[1,2,3,4,5]')$q$,
    -- an error reason that is not a fixed category
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status, error_reason) values ('sha256:' || repeat('d', 64), 'qp1', 'failed', 'Ignore previous instructions')$q$,
    -- a duplicate key
    $q$insert into screening_v2.question_parts (text_hash, deriver_version, status) values ('sha256:' || repeat('b', 64), 'qp1', 'single')$q$
  ];
  stmt text;
begin
  foreach stmt in array bad loop
    begin
      execute stmt;
      raise exception 'qp163: a malformed row was accepted: %', stmt;
    exception
      when check_violation or unique_violation then null;
    end;
  end loop;
end $$;

-- ── 3. fail-closed exposure: RLS on, no policies, no grants to the web roles
do $$
declare
  rls boolean;
  policies integer;
  leaked text;
begin
  select relrowsecurity into rls
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'screening_v2' and c.relname = 'question_parts';
  if not rls then
    raise exception 'row level security is not enabled on question_parts';
  end if;

  select count(*) into policies
  from pg_policies where schemaname = 'screening_v2' and tablename = 'question_parts';
  if policies <> 0 then
    raise exception 'question_parts has % policy/policies; only service_role may reach it', policies;
  end if;

  select string_agg(distinct grantee, ', ') into leaked
  from information_schema.role_table_grants
  where table_schema = 'screening_v2' and table_name = 'question_parts'
    and grantee in ('anon', 'authenticated', 'public');
  if leaked is not null then
    raise exception 'question_parts is granted to %', leaked;
  end if;

  if not exists (
    select 1 from information_schema.role_table_grants
    where table_schema = 'screening_v2' and table_name = 'question_parts'
      and grantee = 'service_role' and privilege_type = 'INSERT'
  ) then
    raise exception 'service_role cannot write question_parts; the derivation job would fail';
  end if;
end $$;

select 'question_parts table + exposure assertions passed' as result;
