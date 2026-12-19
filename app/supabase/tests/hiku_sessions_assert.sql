-- Calibration slice 2 / migration 0220: Ask Hiku's stored CLI sessions, on real Postgres.
--
-- One transaction, rolled back. Sections:
--   1. posture: RLS on, no privilege for anon / authenticated / PUBLIC; service_role reads and deletes sessions
--      but never inserts or updates them (only hiku_session_put does), and only reads the epoch; the functions
--      SECURITY DEFINER with a pinned search_path, executable by service_role only;
--   2. hiku_session_put: stores for the chat's owner at the current epoch; refuses an older epoch ('stale') and
--      another owner ('not_owner'); the CHECK constraints refuse bad values;
--   3. deleting the chat deletes its session;
--   4. any candidate erasure deletes EVERY session and raises the epoch, so a run that read the old epoch
--      stores nothing afterwards;
--   5. the idle sweep deletes only sessions idle before the given time, and refuses a time under a day ago.
-- Runs in CI on the local Supabase stack after the complete migration chain, and on the PGlite harness.

begin;

create schema _hks;
create function _hks.id(p_kind int, p_n int) returns uuid language sql immutable as $$
  select ('02200000-0000-4000-' || lpad(p_kind::text, 4, '0') || '-' || lpad(p_n::text, 12, '0'))::uuid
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
create function _hks.put(p_chat int, p_owner int, p_epoch bigint, p_sha text default repeat('a', 64), p_version text default '2.1.347') returns text language sql as $$
  select screening_v2.hiku_session_put(_hks.id(1, p_chat), _hks.id(9, p_owner), _hks.id(2, p_chat), p_version, 'H4sI', 10, p_sha, 0.25, 4, p_epoch)
$$;

-- 1. posture
do $$
declare t text;
begin
  foreach t in array array['hiku_sessions', 'hiku_session_epoch'] loop
    perform _hks.eq(t || ' rls', (select relrowsecurity::text from pg_class where oid = ('screening_v2.' || t)::regclass), 'true');
    perform _hks.eq(t || ' policies', (select count(*)::text from pg_policies where schemaname = 'screening_v2' and tablename = t), '0');
    perform _hks.eq(t || ' anon', has_table_privilege('anon', 'screening_v2.' || t, 'select')::text, 'false');
    perform _hks.eq(t || ' authenticated', has_table_privilege('authenticated', 'screening_v2.' || t, 'select')::text, 'false');
    perform _hks.eq(t || ' service read', has_table_privilege('service_role', 'screening_v2.' || t, 'select')::text, 'true');
    perform _hks.eq(t || ' no insert', has_table_privilege('service_role', 'screening_v2.' || t, 'insert')::text, 'false');
    perform _hks.eq(t || ' no update', has_table_privilege('service_role', 'screening_v2.' || t, 'update')::text, 'false');
    perform _hks.eq(t || ' no truncate', has_table_privilege('service_role', 'screening_v2.' || t, 'truncate')::text, 'false');
  end loop;
  perform _hks.eq('sessions delete', has_table_privilege('service_role', 'screening_v2.hiku_sessions', 'delete')::text, 'true');
  perform _hks.eq('epoch no delete', has_table_privilege('service_role', 'screening_v2.hiku_session_epoch', 'delete')::text, 'false');
  perform _hks.eq('erase browser', has_function_privilege('authenticated', 'screening_v2.hiku_sessions_erase_all()', 'execute')::text, 'false');
  perform _hks.eq('put browser', has_function_privilege('anon', 'screening_v2.hiku_session_put(uuid, uuid, uuid, text, text, integer, text, numeric, bigint, bigint)', 'execute')::text, 'false');
  perform _hks.eq('drop browser', has_function_privilege('anon', 'screening_v2.hiku_sessions_drop_idle(timestamptz)', 'execute')::text, 'false');
  perform _hks.eq('erase service', has_function_privilege('service_role', 'screening_v2.hiku_sessions_erase_all()', 'execute')::text, 'true');
  perform _hks.eq('put service', has_function_privilege('service_role', 'screening_v2.hiku_session_put(uuid, uuid, uuid, text, text, integer, text, numeric, bigint, bigint)', 'execute')::text, 'true');
  perform _hks.eq('one epoch row', (select count(*)::text from screening_v2.hiku_session_epoch), '1');
end $$;

insert into screening_v2.hiku_conversations (id, owner_id) values (_hks.id(1, 1), _hks.id(9, 1)), (_hks.id(1, 2), _hks.id(9, 1)), (_hks.id(1, 3), _hks.id(9, 2));
create temp table _hks_epoch as select epoch from screening_v2.hiku_session_epoch where id = 1;

-- 2. put
select _hks.eq('put stores', _hks.put(1, 1, (select epoch from _hks_epoch)), 'stored');
select _hks.eq('put again replaces', _hks.put(1, 1, (select epoch from _hks_epoch), repeat('b', 64)), 'stored');
select _hks.eq('one row', (select count(*)::text from screening_v2.hiku_sessions where conversation_id = _hks.id(1, 1)), '1');
select _hks.eq('replaced', (select sha256 from screening_v2.hiku_sessions where conversation_id = _hks.id(1, 1)), repeat('b', 64));
select _hks.eq('older epoch', _hks.put(2, 1, (select epoch from _hks_epoch) - 1), 'stale');
select _hks.eq('another owner', _hks.put(3, 1, (select epoch from _hks_epoch)), 'not_owner');
select _hks.fails('cli version', $q$select _hks.put(2, 1, (select epoch from _hks_epoch), repeat('a', 64), 'latest')$q$);
select _hks.fails('sha', $q$select _hks.put(2, 1, (select epoch from _hks_epoch), 'x')$q$);
select _hks.fails('no epoch', $q$select screening_v2.hiku_session_put(_hks.id(1, 2), _hks.id(9, 1), _hks.id(2, 2), '2.1.347', 'x', 1, repeat('a', 64), 0, 0, null)$q$);
select _hks.eq('put 2', _hks.put(2, 1, (select epoch from _hks_epoch)), 'stored');
select _hks.eq('put 3', _hks.put(3, 2, (select epoch from _hks_epoch)), 'stored');
update screening_v2.hiku_sessions set last_used_at = now() - interval '40 days' where conversation_id = _hks.id(1, 2);

-- 5. idle sweep
select _hks.fails('a cutoff under a day ago', $q$select screening_v2.hiku_sessions_drop_idle(now())$q$);
select _hks.eq('idle dropped', screening_v2.hiku_sessions_drop_idle(now() - interval '30 days')::text, '1');
select _hks.eq('fresh kept', (select count(*)::text from screening_v2.hiku_sessions), '2');

-- 3. chat delete cascades
delete from screening_v2.hiku_conversations where id = _hks.id(1, 3);
select _hks.eq('chat delete', (select count(*)::text from screening_v2.hiku_sessions), '1');

-- 4. erasure: every session goes, the epoch moves, a run that read the old epoch stores nothing
select _hks.eq('erase count', screening_v2.hiku_sessions_erase_all()::text, '1');
select _hks.eq('none left', (select count(*)::text from screening_v2.hiku_sessions), '0');
select _hks.eq('epoch raised', (select (epoch = (select epoch from _hks_epoch) + 1)::text from screening_v2.hiku_session_epoch), 'true');
select _hks.eq('late write refused', _hks.put(1, 1, (select epoch from _hks_epoch)), 'stale');
select _hks.eq('still none', (select count(*)::text from screening_v2.hiku_sessions), '0');

do $$ begin raise notice 'hiku 0220: ALL ASSERTIONS PASSED'; end $$;

rollback;
