-- M047 slice M / migration 0202: Ask Hiku's hiring memory and "My Hiku agents", on real Postgres.
--
-- One transaction, rolled back: nothing is left behind. Sections:
--   1. posture: RLS on every new table with no policy, no privilege for anon / authenticated / PUBLIC,
--      service_role may read and write (no truncate); the guard functions SECURITY INVOKER with a pinned
--      search_path and no browser execute; the one key is chat agent -> agent (cascade), none to an existing
--      table; exactly one guard trigger per table;
--   2. every CHECK constraint rejects a bad value (by constraint name);
--   3. the name is unique per owner among agents in use, case ignored; an archived one frees it;
--   4. the limits: 200 memories, 50 agents in use, 100 agents in all, a restore past 50 refused;
--   5. owner_id and created_at cannot change; updated_at moves forward on its own;
--   6. the chat-agent guard: another owner's chat, another owner's agent (the composite key), an archived
--      agent; deleting the agent removes its chat rows.
--
-- Real parallel sessions racing the limits run in scripts/test-hiku-mine.sh. Runs in CI on the local Supabase
-- stack (inside scripts/supabase-test.sh, after the complete migration chain) and on the local PGlite harness.

begin;

create schema _hkm;
create table _hkm.exercised (name text);

create function _hkm.id(p_kind int, p_n int) returns uuid language sql immutable as $$
  select ('02020000-0000-4000-' || lpad(p_kind::text, 4, '0') || '-' || lpad(p_n::text, 12, '0'))::uuid
$$;

create function _hkm.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    raise exception '%: got %, want %', p_label, p_got, p_want;
  end if;
end $$;

-- Expects p_sql to fail with p_state naming p_constraint.
create function _hkm.rejects(p_label text, p_sql text, p_state text, p_constraint text) returns void
language plpgsql as $$
declare
  v_constraint text;
  v_state      text;
  v_want       text := case p_state when 'check_violation' then '23514' when 'unique_violation' then '23505'
                                    when 'foreign_key_violation' then '23503' else p_state end;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_constraint = constraint_name, v_state = returned_sqlstate;
    if v_state <> v_want then
      raise exception '%: expected %, got % (%)', p_label, p_state, v_state, sqlerrm;
    end if;
    if p_constraint is not null and v_constraint is distinct from p_constraint then
      raise exception '%: expected constraint %, got %', p_label, p_constraint, v_constraint;
    end if;
    if p_constraint is not null then
      insert into _hkm.exercised values (p_constraint);
    end if;
    return;
  end;
  raise exception '%: was accepted', p_label;
end $$;

-- Expects p_sql to be refused by a guard with a message starting p_rule.
create function _hkm.refused(p_label text, p_sql text, p_rule text) returns void
language plpgsql as $$
declare
  v_state text;
  v_msg   text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    if v_state <> 'P0001' or position(p_rule in v_msg) <> 1 then
      raise exception '%: expected % (P0001), got % (%)', p_label, p_rule, v_state, v_msg;
    end if;
    insert into _hkm.exercised values (p_rule);
    return;
  end;
  raise exception '%: was accepted', p_label;
end $$;

-- An agent row with defaults (owner p_owner, number p_n).
create function _hkm.agent(p_owner int, p_n int, p_name text default null, p_archived boolean default false) returns void
language sql as $$
  insert into screening_v2.hiku_user_agents (id, owner_id, name, instructions, archived_at)
  values (_hkm.id(2, p_owner * 1000 + p_n), _hkm.id(9, p_owner), coalesce(p_name, 'Agent ' || p_n), 'Keep it short.',
          case when p_archived then now() else null end)
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Posture
-- ═══════════════════════════════════════════════════════════════════════
create table _hkm.tables (name text primary key, trg text);
insert into _hkm.tables values
  ('hiku_memories', 'trg_hiku_memories_guard'),
  ('hiku_user_agents', 'trg_hiku_user_agents_guard'),
  ('hiku_chat_agents', 'trg_hiku_chat_agents_guard');

do $$
declare
  r record;
  v_fn text;
begin
  for r in select name, trg from _hkm.tables loop
    if not exists (
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'screening_v2' and c.relname = r.name and c.relkind = 'r' and c.relrowsecurity
    ) then
      raise exception 'posture: % missing or RLS off', r.name;
    end if;
    if exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = r.name) then
      raise exception 'posture: % has a policy', r.name;
    end if;
    if has_table_privilege('anon', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger')
       or has_table_privilege('authenticated', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger') then
      raise exception 'posture: a browser role has a privilege on %', r.name;
    end if;
    if exists (
      select 1 from information_schema.role_table_grants g
       where g.table_schema = 'screening_v2' and g.table_name = r.name and g.grantee = 'PUBLIC'
    ) then
      raise exception 'posture: PUBLIC has a privilege on %', r.name;
    end if;
    if not has_table_privilege('service_role', 'screening_v2.' || r.name, 'select, insert, update, delete') then
      raise exception 'posture: service_role cannot read and write %', r.name;
    end if;
    if has_table_privilege('service_role', 'screening_v2.' || r.name, 'truncate, references, trigger') then
      raise exception 'posture: service_role has truncate, references or trigger on %', r.name;
    end if;
    -- One guard each: BEFORE INSERT OR UPDATE, FOR EACH ROW (tgtype 23 = ROW 1 + BEFORE 2 + INSERT 4 + UPDATE 16).
    if (select coalesce(string_agg(t.tgname || ':' || t.tgtype::text || ':' || t.tgenabled::text, ','), '')
          from pg_trigger t where t.tgrelid = ('screening_v2.' || r.name)::regclass and not t.tgisinternal)
       <> r.trg || ':23:O' then
      raise exception 'posture: unexpected trigger set on %', r.name;
    end if;
  end loop;

  -- The one key: chat agent -> agent, on delete cascade; nothing to an existing table.
  if (select string_agg(x, ',' order by x) from (
        select format('%s->%s:%s', src.relname, dst.relname, k.confdeltype) as x
          from pg_constraint k
          join pg_class src on src.oid = k.conrelid
          join pg_class dst on dst.oid = k.confrelid
         where k.contype = 'f'
           and k.conrelid in (select ('screening_v2.' || name)::regclass from _hkm.tables)) keys)
     is distinct from 'hiku_chat_agents->hiku_user_agents:c' then
    raise exception 'posture: unexpected key set';
  end if;
  if exists (
    select 1 from pg_trigger t
     where t.tgconstrrelid in (select ('screening_v2.' || name)::regclass from _hkm.tables)
       and t.tgrelid not in (select ('screening_v2.' || name)::regclass from _hkm.tables)
  ) then
    raise exception 'posture: an existing table has a constraint trigger toward a new table';
  end if;

  foreach v_fn in array array[
    'screening_v2.hiku_memories_guard()',
    'screening_v2.hiku_user_agents_guard()',
    'screening_v2.hiku_chat_agents_guard()'
  ] loop
    if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute') then
      raise exception 'posture: a browser role may execute %', v_fn;
    end if;
    if exists (select 1 from pg_proc p where p.oid = v_fn::regprocedure and (p.prosecdef or p.proacl is null)) then
      raise exception 'posture: % is SECURITY DEFINER or has default (PUBLIC) execute', v_fn;
    end if;
    if not exists (
      select 1 from pg_proc p
       where p.oid = v_fn::regprocedure and 'search_path=pg_catalog, screening_v2' = any (p.proconfig)
    ) then
      raise exception 'posture: % has no pinned search_path', v_fn;
    end if;
  end loop;
  raise notice 'hiku 0202: posture holds';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. CHECK constraints
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  v_mem text := 'insert into screening_v2.hiku_memories (owner_id, kind, subject, text) values (''' || _hkm.id(9, 1) || ''', ';
  v_ag  text := 'insert into screening_v2.hiku_user_agents (owner_id, name, instructions, %s) values (''' || _hkm.id(9, 1) || ''', ''X'', ''Y'', %s)';
begin
  perform _hkm.rejects('memory kind', v_mem || '''secret'', ''general'', ''x'')', 'check_violation', 'chk_hiku_memories_kind');
  perform _hkm.rejects('memory subject blank', v_mem || '''note'', ''  '', ''x'')', 'check_violation', 'chk_hiku_memories_subject');
  perform _hkm.rejects('memory subject long', v_mem || '''note'', repeat(''s'', 81), ''x'')', 'check_violation', 'chk_hiku_memories_subject');
  perform _hkm.rejects('memory text 401', v_mem || '''note'', ''general'', repeat(''t'', 401))', 'check_violation', 'chk_hiku_memories_text');
  perform _hkm.rejects('memory text blank', v_mem || '''note'', ''general'', '' '')', 'check_violation', 'chk_hiku_memories_text');
  perform _hkm.rejects('memory text newline', v_mem || '''note'', ''general'', ''a'' || chr(10) || ''b'')', 'check_violation', 'chk_hiku_memories_text');
  perform _hkm.rejects('memory times', 'insert into screening_v2.hiku_memories (owner_id, kind, text, created_at, updated_at) values ('''
    || _hkm.id(9, 1) || ''', ''note'', ''x'', now(), now() - interval ''1 day'')', 'check_violation', 'chk_hiku_memories_times');

  perform _hkm.rejects('agent name long', 'insert into screening_v2.hiku_user_agents (owner_id, name, instructions) values ('''
    || _hkm.id(9, 1) || ''', repeat(''n'', 41), ''Y'')', 'check_violation', 'chk_hiku_user_agents_name');
  perform _hkm.rejects('agent name tab', 'insert into screening_v2.hiku_user_agents (owner_id, name, instructions) values ('''
    || _hkm.id(9, 1) || ''', ''a'' || chr(9) || ''b'', ''Y'')', 'check_violation', 'chk_hiku_user_agents_name');
  perform _hkm.rejects('agent instructions 4001', 'insert into screening_v2.hiku_user_agents (owner_id, name, instructions) values ('''
    || _hkm.id(9, 1) || ''', ''X'', repeat(''i'', 4001))', 'check_violation', 'chk_hiku_user_agents_instructions');
  perform _hkm.rejects('agent icon', format(v_ag, 'icon', '''skull'''), 'check_violation', 'chk_hiku_user_agents_icon');
  perform _hkm.rejects('agent colour', format(v_ag, 'colour', '''red'''), 'check_violation', 'chk_hiku_user_agents_colour');
  perform _hkm.rejects('agent description', format(v_ag, 'description', 'repeat(''d'', 121)'), 'check_violation', 'chk_hiku_user_agents_description');
  perform _hkm.rejects('agent inputs five', format(v_ag, 'inputs', '''[{},{},{},{},{}]''::jsonb'), 'check_violation', 'chk_hiku_user_agents_inputs');
  perform _hkm.rejects('agent inputs object', format(v_ag, 'inputs', '''{}''::jsonb'), 'check_violation', 'chk_hiku_user_agents_inputs');
  perform _hkm.rejects('agent style', format(v_ag, 'answer_style', '''poem'''), 'check_violation', 'chk_hiku_user_agents_style');
  perform _hkm.rejects('agent areas extra key', format(v_ag, 'areas',
    '''{"candidates":true,"agents":true,"calling":true,"ashby":true,"reports":true,"actions":true,"admin":true}''::jsonb'),
    'check_violation', 'chk_hiku_user_agents_areas');
  perform _hkm.rejects('agent areas missing key', format(v_ag, 'areas',
    '''{"candidates":true,"agents":true,"calling":true,"ashby":true,"reports":true}''::jsonb'),
    'check_violation', 'chk_hiku_user_agents_areas');
  perform _hkm.rejects('agent areas not boolean', format(v_ag, 'areas',
    '''{"candidates":"yes","agents":true,"calling":true,"ashby":true,"reports":true,"actions":true}''::jsonb'),
    'check_violation', 'chk_hiku_user_agents_areas');
  perform _hkm.rejects('agent starter', format(v_ag, 'starter', 'repeat(''s'', 201)'), 'check_violation', 'chk_hiku_user_agents_starter');
  perform _hkm.rejects('agent version', format(v_ag, 'version', '0'), 'check_violation', 'chk_hiku_user_agents_version');
  perform _hkm.rejects('agent times', format(v_ag, 'created_at, updated_at', 'now(), now() - interval ''1 day'''), 'check_violation', 'chk_hiku_user_agents_times');
  raise notice 'hiku 0202: every CHECK refuses a bad value';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. Names
-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  perform _hkm.agent(1, 1, 'Weekly brief');
  perform _hkm.rejects('same name, other case', 'select _hkm.agent(1, 2, ''WEEKLY BRIEF'')', 'unique_violation', 'uq_hiku_user_agents_owner_name');
  perform _hkm.agent(2, 1, 'Weekly brief');
  update screening_v2.hiku_user_agents set archived_at = now() where id = _hkm.id(2, 1001);
  perform _hkm.agent(1, 3, 'Weekly brief');
  perform _hkm.eq('archived frees the name', (select count(*)::text from screening_v2.hiku_user_agents where owner_id = _hkm.id(9, 1)), '2');
  delete from screening_v2.hiku_user_agents where owner_id in (_hkm.id(9, 1), _hkm.id(9, 2));
  raise notice 'hiku 0202: one name per owner among agents in use';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. Limits
-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  insert into screening_v2.hiku_memories (owner_id, kind, text)
    select _hkm.id(9, 3), 'note', 'memory ' || g from generate_series(1, 200) g;
  perform _hkm.refused('201st memory',
    'insert into screening_v2.hiku_memories (owner_id, kind, text) values (''' || _hkm.id(9, 3) || ''', ''note'', ''one more'')',
    'hiku_memory_limit');
  insert into screening_v2.hiku_memories (owner_id, kind, text) values (_hkm.id(9, 4), 'note', 'another owner is not counted');
  perform _hkm.rejects('the same memory twice, other case',
    'insert into screening_v2.hiku_memories (owner_id, kind, text) values (''' || _hkm.id(9, 4) || ''', ''note'', ''ANOTHER owner is not counted'')',
    'unique_violation', 'uq_hiku_memories_owner_text');

  perform _hkm.agent(5, g) from generate_series(1, 50) g;
  perform _hkm.refused('51st agent in use', 'select _hkm.agent(5, 51)', 'hiku_agent_limit');
  perform _hkm.agent(5, 51, null, true);
  perform _hkm.refused('restore past 50', 'update screening_v2.hiku_user_agents set archived_at = null where id = '''
    || _hkm.id(2, 5051) || '''', 'hiku_agent_limit');
  update screening_v2.hiku_user_agents set archived_at = now() where id = _hkm.id(2, 5001);
  update screening_v2.hiku_user_agents set archived_at = null where id = _hkm.id(2, 5051);
  perform _hkm.agent(5, g, null, true) from generate_series(52, 100) g;
  perform _hkm.eq('100 rows', (select count(*)::text from screening_v2.hiku_user_agents where owner_id = _hkm.id(9, 5)), '100');
  perform _hkm.refused('101st agent in all', 'select _hkm.agent(5, 101, null, true)', 'hiku_agent_total_limit');
  -- An ordinary edit of an agent in use is never counted.
  update screening_v2.hiku_user_agents set instructions = 'Changed.', version = version + 1 where id = _hkm.id(2, 5002);
  raise notice 'hiku 0202: 200 memories, 50 agents in use and 100 in all per owner';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Frozen owner, moving updated_at
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  v_id uuid;
begin
  insert into screening_v2.hiku_memories (owner_id, kind, text, created_at, updated_at)
  values (_hkm.id(9, 6), 'note', 'x', now() - interval '2 days', now() - interval '2 days') returning id into v_id;
  perform _hkm.refused('memory owner', 'update screening_v2.hiku_memories set owner_id = ''' || _hkm.id(9, 7) || ''' where id = ''' || v_id || '''', 'hiku_owner_frozen');
  perform _hkm.refused('memory created_at', 'update screening_v2.hiku_memories set created_at = now() where id = ''' || v_id || '''', 'hiku_owner_frozen');
  update screening_v2.hiku_memories set text = 'y', updated_at = now() - interval '9 days' where id = v_id;
  perform _hkm.eq('updated_at moved forward', (select (updated_at >= now() - interval '1 minute')::text from screening_v2.hiku_memories where id = v_id), 'true');
  perform _hkm.agent(6, 1);
  -- Marking an agent used never moves updated_at; an edit does (review N7).
  insert into screening_v2.hiku_user_agents (id, owner_id, name, instructions, created_at, updated_at)
  values (_hkm.id(2, 6002), _hkm.id(9, 6), 'Older', 'x', now() - interval '3 days', now() - interval '2 days');
  update screening_v2.hiku_user_agents set last_used_at = now() where id = _hkm.id(2, 6002);
  perform _hkm.eq('touch keeps updated_at',
    (select (updated_at = now() - interval '2 days')::text from screening_v2.hiku_user_agents where id = _hkm.id(2, 6002)), 'true');
  update screening_v2.hiku_user_agents set description = 'edited', version = version + 1 where id = _hkm.id(2, 6002);
  perform _hkm.eq('an edit moves updated_at',
    (select (updated_at = now())::text from screening_v2.hiku_user_agents where id = _hkm.id(2, 6002)), 'true');
  perform _hkm.refused('agent owner', 'update screening_v2.hiku_user_agents set owner_id = ''' || _hkm.id(9, 7) || ''' where id = ''' || _hkm.id(2, 6001) || '''', 'hiku_owner_frozen');
  raise notice 'hiku 0202: owner and creation time frozen';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 6. Chat agents
-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  insert into screening_v2.hiku_conversations (id, owner_id) values (_hkm.id(1, 1), _hkm.id(9, 8)), (_hkm.id(1, 2), _hkm.id(9, 9));
  perform _hkm.agent(8, 1);
  perform _hkm.agent(9, 1);
  insert into screening_v2.hiku_chat_agents (conversation_id, owner_id, agent_id) values (_hkm.id(1, 1), _hkm.id(9, 8), _hkm.id(2, 8001));
  perform _hkm.refused('another owner''s chat',
    'insert into screening_v2.hiku_chat_agents (conversation_id, owner_id, agent_id) values (''' || _hkm.id(1, 2) || ''', '''
    || _hkm.id(9, 8) || ''', ''' || _hkm.id(2, 8001) || ''')', 'hiku_chat_agent_not_owner');
  perform _hkm.refused('a chat that does not exist',
    'insert into screening_v2.hiku_chat_agents (conversation_id, owner_id, agent_id) values (''' || _hkm.id(1, 3) || ''', '''
    || _hkm.id(9, 8) || ''', ''' || _hkm.id(2, 8001) || ''')', 'hiku_chat_agent_not_owner');
  perform _hkm.rejects('another owner''s agent',
    'insert into screening_v2.hiku_chat_agents (conversation_id, owner_id, agent_id) values (''' || _hkm.id(1, 2) || ''', '''
    || _hkm.id(9, 9) || ''', ''' || _hkm.id(2, 8001) || ''')', 'foreign_key_violation', 'fk_hiku_chat_agents_agent');
  perform _hkm.agent(9, 2, null, true);
  perform _hkm.refused('an archived agent',
    'insert into screening_v2.hiku_chat_agents (conversation_id, owner_id, agent_id) values (''' || _hkm.id(1, 2) || ''', '''
    || _hkm.id(9, 9) || ''', ''' || _hkm.id(2, 9002) || ''')', 'hiku_chat_agent_archived');
  perform _hkm.refused('switching to another owner''s chat',
    'update screening_v2.hiku_chat_agents set conversation_id = ''' || _hkm.id(1, 2) || ''' where conversation_id = ''' || _hkm.id(1, 1) || '''',
    'hiku_chat_agent_not_owner');
  delete from screening_v2.hiku_user_agents where id = _hkm.id(2, 8001);
  perform _hkm.eq('deleting the agent removes its chat rows',
    (select count(*)::text from screening_v2.hiku_chat_agents where conversation_id = _hkm.id(1, 1)), '0');
  raise notice 'hiku 0202: a chat''s agent is the owner''s own and in use';
end $$;

-- Every named constraint above was exercised.
do $$
declare
  v_missing text;
begin
  select string_agg(c.conname, ', ') into v_missing
    from pg_constraint c
   where c.conrelid in ('screening_v2.hiku_memories'::regclass, 'screening_v2.hiku_user_agents'::regclass)
     and c.contype = 'c'
     and c.conname not in (select name from _hkm.exercised);
  if v_missing is not null then
    raise exception 'unexercised CHECK constraints: %', v_missing;
  end if;
end $$;

do $$ begin raise notice 'hiku 0202: ALL ASSERTIONS PASSED'; end $$;

rollback;
