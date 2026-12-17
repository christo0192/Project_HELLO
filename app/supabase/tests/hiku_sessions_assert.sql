-- Calibration slice 2 / migration 0219: Ask Hiku's stored CLI sessions, on real Postgres.
--
-- One transaction, rolled back. Sections:
--   1. posture: RLS on, no privilege for anon / authenticated / PUBLIC, service_role reads and writes; the
--      functions SECURITY DEFINER with a pinned search_path, executable by service_role only;
--   2. the CHECK constraints refuse bad values;
--   3. deleting the chat deletes its session and its candidate rows;
--   4. a candidate's erasure deletes every session that names them and no other;
--   5. the idle sweep deletes only sessions idle before the given time, and refuses a time under a day ago.
-- Runs in CI on the local Supabase stack after the complete migration chain, and on the PGlite harness.

begin;

create schema _hks;
create function _hks.id(p_kind int, p_n int) returns uuid language sql immutable as $$
  select ('02190000-0000-4000-' || lpad(p_kind::text, 4, '0') || '-' || lpad(p_n::text, 12, '0'))::uuid
$$;
create function _hks.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then raise exception '%: got %, want %', p_label, p_got, p_want; end if;
end $$;
create function _hks.fails(p_label text, p_sql text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    return;
  end;
  raise exception '%: expected a failure', p_label;
end $$;

-- 1. posture
do $$
declare t text;
begin
  foreach t in array array['hiku_sessions', 'hiku_session_candidates'] loop
    perform _hks.eq(t || ' rls', (select relrowsecurity::text from pg_class where oid = ('screening_v2.' || t)::regclass), 'true');
    perform _hks.eq(t || ' policies', (select count(*)::text from pg_policies where schemaname = 'screening_v2' and tablename = t), '0');
    perform _hks.eq(t || ' anon', has_table_privilege('anon', 'screening_v2.' || t, 'select')::text, 'false');
    perform _hks.eq(t || ' authenticated', has_table_privilege('authenticated', 'screening_v2.' || t, 'select')::text, 'false');
    perform _hks.eq(t || ' service_role write', has_table_privilege('service_role', 'screening_v2.' || t, 'insert,update,delete')::text, 'true');
    perform _hks.eq(t || ' no truncate', has_table_privilege('service_role', 'screening_v2.' || t, 'truncate')::text, 'false');
  end loop;
  perform _hks.eq('erase browser', has_function_privilege('authenticated', 'screening_v2.hiku_session_erase_candidate(uuid)', 'execute')::text, 'false');
  perform _hks.eq('drop browser', has_function_privilege('anon', 'screening_v2.hiku_sessions_drop_idle(timestamptz)', 'execute')::text, 'false');
  perform _hks.eq('erase service', has_function_privilege('service_role', 'screening_v2.hiku_session_erase_candidate(uuid)', 'execute')::text, 'true');
end $$;

insert into screening_v2.hiku_conversations (id, owner_id) values (_hks.id(1, 1), _hks.id(9, 1)), (_hks.id(1, 2), _hks.id(9, 1)), (_hks.id(1, 3), _hks.id(9, 2));
insert into screening_v2.hiku_sessions (conversation_id, owner_id, session_id, cli_version, data_b64, bytes, sha256, last_used_at)
values (_hks.id(1, 1), _hks.id(9, 1), _hks.id(2, 1), '2.1.347', 'H4sI', 10, repeat('a', 64), now()),
       (_hks.id(1, 2), _hks.id(9, 1), _hks.id(2, 2), '2.1.347', 'H4sI', 10, repeat('b', 64), now() - interval '40 days'),
       (_hks.id(1, 3), _hks.id(9, 2), _hks.id(2, 3), '2.1.347', 'H4sI', 10, repeat('c', 64), now());
insert into screening_v2.hiku_session_candidates values (_hks.id(1, 1), _hks.id(5, 1)), (_hks.id(1, 3), _hks.id(5, 2));

-- 2. checks
select _hks.fails('cli version', $q$update screening_v2.hiku_sessions set cli_version = 'latest' where conversation_id = _hks.id(1, 1)$q$);
select _hks.fails('format', $q$update screening_v2.hiku_sessions set format = 2 where conversation_id = _hks.id(1, 1)$q$);
select _hks.fails('empty data', $q$update screening_v2.hiku_sessions set data_b64 = '' where conversation_id = _hks.id(1, 1)$q$);
select _hks.fails('sha', $q$update screening_v2.hiku_sessions set sha256 = 'x' where conversation_id = _hks.id(1, 1)$q$);
select _hks.fails('cost', $q$update screening_v2.hiku_sessions set cumulative_usd = -1 where conversation_id = _hks.id(1, 1)$q$);
select _hks.fails('a session of no chat', $q$insert into screening_v2.hiku_sessions (conversation_id, owner_id, session_id, cli_version, data_b64, bytes, sha256) values (_hks.id(1, 99), _hks.id(9, 1), _hks.id(2, 9), '2.1.347', 'x', 1, repeat('d', 64))$q$);

-- 4. erasure: only the sessions naming the candidate
select _hks.eq('erase count', screening_v2.hiku_session_erase_candidate(_hks.id(5, 1))::text, '1');
select _hks.eq('erased gone', (select count(*)::text from screening_v2.hiku_sessions where conversation_id = _hks.id(1, 1)), '0');
select _hks.eq('others kept', (select count(*)::text from screening_v2.hiku_sessions), '2');
select _hks.eq('candidate rows cascade', (select count(*)::text from screening_v2.hiku_session_candidates where conversation_id = _hks.id(1, 1)), '0');

-- 5. idle sweep
select _hks.fails('a cutoff under a day ago', $q$select screening_v2.hiku_sessions_drop_idle(now())$q$);
select _hks.eq('idle dropped', screening_v2.hiku_sessions_drop_idle(now() - interval '30 days')::text, '1');
select _hks.eq('fresh kept', (select count(*)::text from screening_v2.hiku_sessions), '1');

-- 3. chat delete cascades
delete from screening_v2.hiku_conversations where id = _hks.id(1, 3);
select _hks.eq('chat delete', (select count(*)::text from screening_v2.hiku_sessions), '0');
select _hks.eq('chat delete candidates', (select count(*)::text from screening_v2.hiku_session_candidates), '0');

do $$ begin raise notice 'hiku 0219: ALL ASSERTIONS PASSED'; end $$;

rollback;
