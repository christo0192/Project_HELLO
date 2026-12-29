-- 0262: who may execute the functions and read the tables of screening_v2, on the complete schema. One
-- transaction, rolled back.
begin;

do $$
declare
  v text;
begin
  select string_agg(p.oid::regprocedure::text, ', ') into v
    from pg_proc p
   where p.pronamespace = 'screening_v2'::regnamespace
     and (p.proacl is null
          or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'));
  if v is not null then
    raise exception 'closed_rights FAIL: everyone may execute: %', v;
  end if;

  select string_agg(p.oid::regprocedure::text, ', ') into v
    from pg_proc p
   where p.pronamespace = 'screening_v2'::regnamespace and has_function_privilege('anon', p.oid, 'EXECUTE');
  if v is not null then
    raise exception 'closed_rights FAIL: a visitor without a login may execute: %', v;
  end if;

  -- The helpers of the row rules, which run as the signed-in person. A new one is a decision: add it here.
  select string_agg(p.proname, ', ' order by p.proname) into v
    from pg_proc p
   where p.pronamespace = 'screening_v2'::regnamespace and has_function_privilege('authenticated', p.oid, 'EXECUTE');
  if v is distinct from '_is_admin_or_viewer, _is_interviewer, is_active_recruiter, recruiter_role' then
    raise exception 'closed_rights FAIL: signed-in staff may execute: %', v;
  end if;

  -- What the migration closed stays open to the server.
  select string_agg(n, ', ') into v
    from unnest(array['cagv_question_is_speakable(text)', 'has_consent(uuid,screening_v2.consent_type)',
      'is_scorecard_rubric(jsonb)', 'is_valid_model_provenance(jsonb)', 'missing_assessment_sessions()',
      'sessions_missing_recording()', 'sessions_without_transcripts()', 'stuck_sessions(integer,integer,integer)']) n
   where not has_function_privilege('service_role', ('screening_v2.' || n)::regprocedure, 'EXECUTE');
  if v is not null then
    raise exception 'closed_rights FAIL: the server lost: %', v;
  end if;
end;
$$;

-- Tables: signed-in staff read the three of the live call panel. Everything else goes through the API. A new one
-- is a decision: add it here.
do $$
declare
  v text;
begin
  select string_agg(c.relname, ', ' order by c.relname) into v
    from pg_class c
   where c.relnamespace = 'screening_v2'::regnamespace and c.relkind in ('r', 'v', 'm', 'p')
     and (has_table_privilege('authenticated', c.oid, 'SELECT') or has_any_column_privilege('authenticated', c.oid, 'SELECT'));
  if v is distinct from 'assessments, call_sessions, transcript_turns' then
    raise exception 'closed_rights FAIL: signed-in staff may read: %', v;
  end if;
  select string_agg(c.relname, ', ') into v
    from pg_class c
   where c.relnamespace = 'screening_v2'::regnamespace and c.relkind in ('r', 'v', 'm', 'p')
     and (has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
          or has_table_privilege('authenticated', c.oid, 'INSERT, UPDATE, DELETE'));
  if v is not null then
    raise exception 'closed_rights FAIL: rights nobody should have on: %', v;
  end if;
end;
$$;

-- A function created from now on starts closed, and the server has it without a grant of its own.
create function screening_v2.zz_closed_probe() returns integer language sql as 'select 1';
do $$
begin
  if has_function_privilege('anon', 'screening_v2.zz_closed_probe()', 'EXECUTE')
     or has_function_privilege('authenticated', 'screening_v2.zz_closed_probe()', 'EXECUTE') then
    raise exception 'closed_rights FAIL: a new function starts open';
  end if;
  if not has_function_privilege('service_role', 'screening_v2.zz_closed_probe()', 'EXECUTE') then
    raise exception 'closed_rights FAIL: the server cannot execute a new function';
  end if;
end;
$$;

rollback;
