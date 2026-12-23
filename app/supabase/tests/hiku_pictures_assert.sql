-- Ask Hiku pasted pictures / migration 0241: the table and its erase function, on real Postgres.
--
-- One transaction, rolled back. Sections:
--   1. posture: RLS on with no policy, no privilege for anon / authenticated / PUBLIC, service_role selects, inserts,
--      updates and deletes (the API's own queries) but never truncates; the erase function SECURITY DEFINER with a
--      pinned search_path, executable by service_role only;
--   2. the CHECK constraints: type, size (3.5 MiB and the bytes must be the stored length), pixels, sha256, scan status;
--      the defaults (unclaimed, not refused);
--   3. deleting the chat deletes its pictures;
--   4. any candidate erasure deletes EVERY picture (hiku_pictures_erase_all) and says how many.
-- Runs in CI on the local Supabase stack after the complete migration chain.

begin;

create schema _hkp;
create function _hkp.id(p_kind int, p_n int) returns uuid language sql immutable as $$
  select ('02410000-0000-4000-' || lpad(p_kind::text, 4, '0') || '-' || lpad(p_n::text, 12, '0'))::uuid
$$;
create function _hkp.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then raise exception '%: got %, want %', p_label, p_got, p_want; end if;
end $$;
create function _hkp.fails(p_label text, p_sql text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    return;
  end;
  raise exception '%: expected a failure', p_label;
end $$;
-- One picture row: bytes of the given length, otherwise valid unless a field is overridden.
create function _hkp.put(p_chat int, p_len int, p_mime text default 'image/png', p_w int default 10, p_h int default 10,
                         p_sha text default repeat('a', 64), p_scan text default 'clean', p_declared int default null) returns uuid language sql as $$
  insert into screening_v2.hiku_pictures (conversation_id, owner_id, mime, bytes, width, height, sha256, scan_status, data)
  values (_hkp.id(1, p_chat), _hkp.id(9, 1), p_mime, coalesce(p_declared, p_len), p_w, p_h, p_sha, p_scan, decode(repeat('ab', p_len), 'hex'))
  returning id
$$;

-- 1. posture
do $$
begin
  perform _hkp.eq('rls', (select relrowsecurity::text from pg_class where oid = 'screening_v2.hiku_pictures'::regclass), 'true');
  perform _hkp.eq('policies', (select count(*)::text from pg_policies where schemaname = 'screening_v2' and tablename = 'hiku_pictures'), '0');
  perform _hkp.eq('anon', has_table_privilege('anon', 'screening_v2.hiku_pictures', 'select')::text, 'false');
  perform _hkp.eq('authenticated', has_table_privilege('authenticated', 'screening_v2.hiku_pictures', 'select')::text, 'false');
  perform _hkp.eq('authenticated insert', has_table_privilege('authenticated', 'screening_v2.hiku_pictures', 'insert')::text, 'false');
  perform _hkp.eq('service select', has_table_privilege('service_role', 'screening_v2.hiku_pictures', 'select')::text, 'true');
  perform _hkp.eq('service insert', has_table_privilege('service_role', 'screening_v2.hiku_pictures', 'insert')::text, 'true');
  perform _hkp.eq('service update', has_table_privilege('service_role', 'screening_v2.hiku_pictures', 'update')::text, 'true');
  perform _hkp.eq('service delete', has_table_privilege('service_role', 'screening_v2.hiku_pictures', 'delete')::text, 'true');
  perform _hkp.eq('no truncate', has_table_privilege('service_role', 'screening_v2.hiku_pictures', 'truncate')::text, 'false');
  perform _hkp.eq('erase security definer', (select prosecdef::text from pg_proc where oid = 'screening_v2.hiku_pictures_erase_all()'::regprocedure), 'true');
  perform _hkp.eq('erase search_path pinned', (select (proconfig::text like '%search_path=pg_catalog, screening_v2%')::text from pg_proc where oid = 'screening_v2.hiku_pictures_erase_all()'::regprocedure), 'true');
  perform _hkp.eq('erase browser', has_function_privilege('authenticated', 'screening_v2.hiku_pictures_erase_all()', 'execute')::text, 'false');
  perform _hkp.eq('erase anon', has_function_privilege('anon', 'screening_v2.hiku_pictures_erase_all()', 'execute')::text, 'false');
  perform _hkp.eq('erase service', has_function_privilege('service_role', 'screening_v2.hiku_pictures_erase_all()', 'execute')::text, 'true');
end $$;

insert into screening_v2.hiku_conversations (id, owner_id)
values (_hkp.id(1, 1), _hkp.id(9, 1)), (_hkp.id(1, 2), _hkp.id(9, 1)), (_hkp.id(1, 3), _hkp.id(9, 2));

-- 2. checks and defaults
select _hkp.eq('a good picture', (select count(*)::text from (select _hkp.put(1, 4)) x), '1');
select _hkp.eq('unclaimed by default', (select (claimed_by is null)::text from screening_v2.hiku_pictures limit 1), 'true');
select _hkp.eq('not refused by default', (select model_refused::text from screening_v2.hiku_pictures limit 1), 'false');
select _hkp.eq('the biggest allowed', (select count(*)::text from (select _hkp.put(1, 3670016)) x), '1');
select _hkp.fails('over 3.5 MiB', $q$select _hkp.put(1, 3670017)$q$);
select _hkp.fails('bytes must be the stored length', $q$select _hkp.put(1, 4, 'image/png', 10, 10, repeat('a', 64), 'clean', 5)$q$);
select _hkp.fails('empty', $q$select _hkp.put(1, 0)$q$);
select _hkp.fails('gif', $q$select _hkp.put(1, 4, 'image/gif')$q$);
select _hkp.fails('svg', $q$select _hkp.put(1, 4, 'image/svg+xml')$q$);
select _hkp.fails('width 0', $q$select _hkp.put(1, 4, 'image/png', 0, 10)$q$);
select _hkp.fails('height 4097', $q$select _hkp.put(1, 4, 'image/png', 10, 4097)$q$);
select _hkp.fails('sha', $q$select _hkp.put(1, 4, 'image/png', 10, 10, 'xyz')$q$);
select _hkp.fails('scan status', $q$select _hkp.put(1, 4, 'image/png', 10, 10, repeat('a', 64), 'infected')$q$);
select _hkp.fails('no such chat', $q$insert into screening_v2.hiku_pictures (conversation_id, owner_id, mime, bytes, width, height, sha256, scan_status, data) values (_hkp.id(1, 77), _hkp.id(9, 1), 'image/png', 1, 1, 1, repeat('a', 64), 'clean', '\xab')$q$);

-- 3. chat delete cascades
select _hkp.put(3, 4);
select _hkp.eq('before delete', (select count(*)::text from screening_v2.hiku_pictures where conversation_id = _hkp.id(1, 3)), '1');
delete from screening_v2.hiku_conversations where id = _hkp.id(1, 3);
select _hkp.eq('chat delete', (select count(*)::text from screening_v2.hiku_pictures where conversation_id = _hkp.id(1, 3)), '0');

-- 4. erasure: every picture goes
select _hkp.put(2, 4);
select _hkp.eq('erase count', (select (screening_v2.hiku_pictures_erase_all() >= 3)::text), 'true');
select _hkp.eq('none left', (select count(*)::text from screening_v2.hiku_pictures), '0');
select _hkp.eq('chats untouched', (select count(*)::text from screening_v2.hiku_conversations where id in (_hkp.id(1, 1), _hkp.id(1, 2))), '2');
select _hkp.eq('erase again: nothing', screening_v2.hiku_pictures_erase_all()::text, '0');

do $$ begin raise notice 'hiku 0241: ALL ASSERTIONS PASSED'; end $$;

rollback;
