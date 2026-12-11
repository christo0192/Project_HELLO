-- M045 S7 / migration 0182: staff_access_check against resolve_allowlist_access (0133), state by
-- state, and its posture (STABLE, no row locks, no writes, service_role only).
--
-- For every state the locking resolver distinguishes, plus the login and session states getUser
-- decides today, this runs the fast check, then the locking resolver inside a subtransaction that is
-- undone, and compares: the fast check may answer `ok` ONLY where the locking resolver answers ok
-- with the same role AND changes nothing (allowlist, memberships, audit rows unchanged). Every
-- expected answer is pinned too. Everything runs in one transaction that is rolled back: nothing is
-- left behind.
--
-- Runs in CI on the local Supabase stack (scripts/test-staff-access-check.sh, inside
-- scripts/supabase-test.sh): the real auth.users / auth.sessions / auth.identities tables and the
-- real role grants. It also runs on the local PGlite harness, whose Supabase roles and auth tables
-- are stand-ins. Nothing in `auth` is created or altered when it already exists (only the PGlite
-- stand-in lacks auth.users.is_anonymous). A single session cannot show a second transaction holding
-- FOR UPDATE while this one reads: the runner proves that with two real sessions. Shown here too:
-- Postgres refuses FOR UPDATE inside a STABLE function, and the row's xmax is untouched by the check.

begin;

-- The one auth column the local stand-in lacks (production has it; 0157 reads it too).
do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'auth' and table_name = 'users' and column_name = 'is_anonymous'
  ) then
    alter table auth.users add column is_anonymous boolean not null default false;
  end if;
end $$;

create schema _sac;

-- ── Fixture helpers ──────────────────────────────────────────────────

create function _sac.uid(p_n int) returns uuid language sql immutable as $$
  select ('01820000-0000-4000-a000-' || lpad(p_n::text, 12, '0'))::uuid
$$;
create function _sac.sid(p_n int) returns uuid language sql immutable as $$
  select ('01820000-0000-4000-b000-' || lpad(p_n::text, 12, '0'))::uuid
$$;

-- A confirmed, live login with one live session (both numbered p_n).
create function _sac.login(p_n int, p_email text) returns uuid language plpgsql as $$
begin
  insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data)
  values (_sac.uid(p_n), p_email, now() - interval '1 day', '{"provider":"google"}'::jsonb);
  insert into auth.sessions (id, user_id, not_after) values (_sac.sid(p_n), _sac.uid(p_n), null);
  return _sac.uid(p_n);
end $$;

create function _sac.entry(p_email text, p_role text, p_active boolean, p_linked uuid) returns uuid language plpgsql as $$
declare v_id uuid;
begin
  insert into screening_v2.email_allowlist (email, email_normalized, role, active, linked_user_id, linked_at)
  values (p_email, p_email, p_role, p_active, p_linked, case when p_linked is null then null else now() end)
  returning id into v_id;
  return v_id;
end $$;

create function _sac.member(p_user uuid, p_role text, p_active boolean) returns void language sql as $$
  insert into screening_v2.recruiter_memberships (user_id, role, active) values (p_user, p_role, p_active);
$$;

-- A Google Workspace identity proving p_email for the login (0133's predicate).
create function _sac.google(p_user uuid, p_email text) returns void language sql as $$
  insert into auth.identities (id, user_id, provider, provider_id, identity_data, created_at, updated_at)
  values (gen_random_uuid(), p_user, 'google', 'sac-' || p_user::text,
          jsonb_build_object('email', p_email, 'email_verified', 'true',
                             'custom_claims', jsonb_build_object('hd', split_part(p_email, '@', 2))),
          now(), now());
$$;

-- Everything the locking resolver can write.
create function _sac.snapshot() returns text language sql as $$
  select md5(coalesce((
    select string_agg(x, '|' order by x) from (
      select 'a:' || a::text as x from screening_v2.email_allowlist a
      union all select 'm:' || m::text from screening_v2.recruiter_memberships m
      union all select 'e:' || e.id::text || e.action from screening_v2.audit_events e
    ) t), ''))
$$;

-- The fast answer, and what the locking resolver answers and whether it changes anything (undone).
create function _sac.probe(p_user uuid, p_session uuid, p_email text) returns jsonb language plpgsql as $$
declare
  v_fast jsonb;
  v_slow jsonb;
  v_before text;
  v_after text;
begin
  v_fast := screening_v2.staff_access_check(p_user, p_session, p_email);
  v_before := _sac.snapshot();
  begin
    v_slow := screening_v2.resolve_allowlist_access(p_user, p_email);
    v_after := _sac.snapshot();
    raise exception using errcode = 'P0001', message = '_sac_undo';
  exception when others then
    if sqlerrm is distinct from '_sac_undo' then raise; end if;
  end;
  return jsonb_build_object(
    'fast', v_fast,
    'slow', v_slow,
    'changed', v_before is distinct from v_after);
end $$;

-- Pins the fast answer and the invariant: fast ok => locking ok, same role, nothing changed.
-- p_login_live: the login and session are live, so the converse must hold too (no needless slow).
create function _sac.expect(p_label text, p_user uuid, p_session uuid, p_email text, p_fast text, p_login_live boolean)
returns void language plpgsql as $$
declare
  r jsonb := _sac.probe(p_user, p_session, p_email);
  v_fast text := r->'fast'->>'status';
  v_free boolean := (r->'slow'->>'status') = 'ok' and not (r->>'changed')::boolean;
begin
  if v_fast not in ('ok', 'slow') then
    raise exception '% : fast answered %', p_label, r->'fast';
  end if;
  if v_fast = 'ok' and not (v_free and (r->'fast'->>'role') = (r->'slow'->>'role') and (r->'fast'->>'active') = 'true') then
    raise exception '% : fast ok but the locking resolver answers % (changed %)', p_label, r->'slow', r->>'changed';
  end if;
  if p_login_live and v_free and v_fast <> 'ok' then
    raise exception '% : the locking resolver changes nothing and grants, but fast answered slow', p_label;
  end if;
  if v_fast is distinct from p_fast then
    raise exception '% : expected fast %, got % (locking: %, changed %)', p_label, p_fast, v_fast, r->'slow', r->>'changed';
  end if;
  raise notice 'staff_access_check % : fast % / locking % changed %', p_label, v_fast, r->'slow'->>'status', r->>'changed';
end $$;

-- ── States ───────────────────────────────────────────────────────────

do $$
declare
  u uuid;
  v uuid;
begin
  -- 1. The steady state, each role: ok.
  u := _sac.login(1, 'steady.admin@dexity.com');
  perform _sac.entry('steady.admin@dexity.com', 'admin', true, u);
  perform _sac.member(u, 'admin', true);
  perform _sac.expect('steady admin', u, _sac.sid(1), 'steady.admin@dexity.com', 'ok', true);
  if (screening_v2.staff_access_check(u, _sac.sid(1), 'steady.admin@dexity.com')) <>
     jsonb_build_object('status', 'ok', 'role', 'admin', 'active', true, 'org_id', null) then
    raise exception 'steady admin: unexpected answer shape %', screening_v2.staff_access_check(u, _sac.sid(1), 'steady.admin@dexity.com');
  end if;

  u := _sac.login(2, 'steady.interviewer@interviewkickstart.com');
  perform _sac.entry('steady.interviewer@interviewkickstart.com', 'interviewer', true, u);
  perform _sac.member(u, 'interviewer', true);
  perform _sac.expect('steady interviewer', u, _sac.sid(2), 'steady.interviewer@interviewkickstart.com', 'ok', true);

  u := _sac.login(3, 'steady.viewer@dexity.com');
  perform _sac.entry('steady.viewer@dexity.com', 'viewer', true, u);
  perform _sac.member(u, 'viewer', true);
  perform _sac.expect('steady viewer', u, _sac.sid(3), 'steady.viewer@dexity.com', 'ok', true);

  -- 2. No entry at all: the locking resolver denies.
  u := _sac.login(4, 'nobody@dexity.com');
  perform _sac.expect('no entry', u, _sac.sid(4), 'nobody@dexity.com', 'slow', true);

  -- 3. Inactive entry linked to this login: denied.
  u := _sac.login(5, 'disabled@dexity.com');
  perform _sac.entry('disabled@dexity.com', 'admin', false, u);
  perform _sac.member(u, 'admin', false);
  perform _sac.expect('inactive entry', u, _sac.sid(5), 'disabled@dexity.com', 'slow', true);

  -- 4. Entry linked to another login: denied (relink protection).
  v := _sac.login(6, 'owner.of.entry@dexity.com');
  u := _sac.login(7, 'taken@dexity.com');
  perform _sac.entry('taken@dexity.com', 'admin', true, v);
  perform _sac.member(u, 'admin', true);
  perform _sac.expect('entry linked to another login', u, _sac.sid(7), 'taken@dexity.com', 'slow', true);

  -- 5. Pending entry, first login: the locking resolver links (a write).
  u := _sac.login(8, 'first.login@dexity.com');
  perform _sac.entry('first.login@dexity.com', 'interviewer', true, null);
  perform _sac.expect('first login (pending entry)', u, _sac.sid(8), 'first.login@dexity.com', 'slow', true);

  -- 6. Prior link, active, Google proof, new address pre-provisioned: link moved (a write).
  u := _sac.login(9, 'moved.new@dexity.com');
  perform _sac.entry('moved.old@interviewkickstart.com', 'admin', true, u);
  perform _sac.entry('moved.new@dexity.com', 'admin', true, null);
  perform _sac.member(u, 'admin', true);
  perform _sac.google(u, 'moved.new@dexity.com');
  perform _sac.expect('prior link with Google proof, new entry pending', u, _sac.sid(9), 'moved.new@dexity.com', 'slow', true);

  -- 7. The same without the Google proof: denied.
  u := _sac.login(10, 'noproof.new@dexity.com');
  perform _sac.entry('noproof.old@interviewkickstart.com', 'admin', true, u);
  perform _sac.entry('noproof.new@dexity.com', 'admin', true, null);
  perform _sac.member(u, 'admin', true);
  perform _sac.expect('prior link without Google proof, new entry pending', u, _sac.sid(10), 'noproof.new@dexity.com', 'slow', true);

  -- 8. Renamed login (no entry for the new address), Google proof: the entry moves (a write).
  u := _sac.login(11, 'renamed.new@dexity.com');
  perform _sac.entry('renamed.old@interviewkickstart.com', 'viewer', true, u);
  perform _sac.member(u, 'viewer', true);
  perform _sac.google(u, 'renamed.new@dexity.com');
  perform _sac.expect('email changed, prior link with Google proof', u, _sac.sid(11), 'renamed.new@dexity.com', 'slow', true);

  -- 9. Renamed login without the proof: denied.
  u := _sac.login(12, 'renamed2.new@dexity.com');
  perform _sac.entry('renamed2.old@interviewkickstart.com', 'viewer', true, u);
  perform _sac.member(u, 'viewer', true);
  perform _sac.expect('email changed, prior link without Google proof', u, _sac.sid(12), 'renamed2.new@dexity.com', 'slow', true);

  -- 10. Prior link disabled, new entry pending, Google proof: denied.
  u := _sac.login(13, 'priordis.new@dexity.com');
  perform _sac.entry('priordis.old@interviewkickstart.com', 'admin', false, u);
  perform _sac.entry('priordis.new@dexity.com', 'admin', true, null);
  perform _sac.google(u, 'priordis.new@dexity.com');
  perform _sac.expect('prior link disabled', u, _sac.sid(13), 'priordis.new@dexity.com', 'slow', true);

  -- 11. Role change pending: the membership holds another role (the upsert would write).
  u := _sac.login(14, 'promoted@dexity.com');
  perform _sac.entry('promoted@dexity.com', 'admin', true, u);
  perform _sac.member(u, 'viewer', true);
  perform _sac.expect('role change pending', u, _sac.sid(14), 'promoted@dexity.com', 'slow', true);

  -- 12. Membership missing (the upsert would insert).
  u := _sac.login(15, 'nomember@dexity.com');
  perform _sac.entry('nomember@dexity.com', 'viewer', true, u);
  perform _sac.expect('membership missing', u, _sac.sid(15), 'nomember@dexity.com', 'slow', true);

  -- 13. Membership stale (inactive while the entry is active).
  u := _sac.login(16, 'stale@dexity.com');
  perform _sac.entry('stale@dexity.com', 'interviewer', true, u);
  perform _sac.member(u, 'interviewer', false);
  perform _sac.expect('membership stale', u, _sac.sid(16), 'stale@dexity.com', 'slow', true);

  -- 14. Wrong domain, and a non-ASCII address: denied.
  u := _sac.login(17, 'outsider@gmail.com');
  perform _sac.member(u, 'admin', true);
  perform _sac.expect('wrong domain', u, _sac.sid(17), 'outsider@gmail.com', 'slow', true);
  u := _sac.login(18, 'ünicode@dexity.com');
  perform _sac.expect('non-ASCII address', u, _sac.sid(18), 'ünicode@dexity.com', 'slow', true);

  -- 15. Mixed case: normalised exactly like the locking resolver: ok.
  u := _sac.login(19, 'Mixed.Case@Dexity.com');
  perform _sac.entry('mixed.case@dexity.com', 'viewer', true, u);
  perform _sac.member(u, 'viewer', true);
  perform _sac.expect('mixed-case address', u, _sac.sid(19), 'Mixed.Case@Dexity.com', 'ok', true);

  -- ── The login and session states (today getUser decides; the locking resolver does not look) ──
  -- Each starts from a steady fixture, so the locking resolver would grant and change nothing.
  u := _sac.login(20, 'login.state@dexity.com');
  perform _sac.entry('login.state@dexity.com', 'admin', true, u);
  perform _sac.member(u, 'admin', true);
  perform _sac.expect('login live (control)', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);

  -- The token's email is not the login's current email.
  update auth.users set email = 'login.state.renamed@dexity.com' where id = u;
  perform _sac.expect('email changed under the token', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set email = 'login.state@dexity.com' where id = u;

  update auth.users set banned_until = now() + interval '1 day' where id = u;
  perform _sac.expect('banned', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set banned_until = now() - interval '1 day' where id = u;
  perform _sac.expect('ban expired', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);
  update auth.users set banned_until = null where id = u;

  update auth.users set deleted_at = now() where id = u;
  perform _sac.expect('deleted (soft)', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set deleted_at = null where id = u;

  update auth.users set email_confirmed_at = null where id = u;
  perform _sac.expect('email not confirmed', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set email_confirmed_at = now() where id = u;

  update auth.users set is_anonymous = true where id = u;
  perform _sac.expect('anonymous', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set is_anonymous = false where id = u;

  -- app_metadata.active as today's verifyToken reads it: absent, null or true pass; anything else slow.
  update auth.users set raw_app_meta_data = '{"active": false}' where id = u;
  perform _sac.expect('app_metadata.active false', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set raw_app_meta_data = '{"active": "yes"}' where id = u;
  perform _sac.expect('app_metadata.active a string', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.users set raw_app_meta_data = '{"active": true, "org_id": "org-7"}' where id = u;
  perform _sac.expect('app_metadata.active true', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);
  if (screening_v2.staff_access_check(u, _sac.sid(20), 'login.state@dexity.com'))->>'org_id' <> 'org-7' then
    raise exception 'org_id is not app_metadata.org_id';
  end if;
  update auth.users set raw_app_meta_data = '{"active": null}' where id = u;
  perform _sac.expect('app_metadata.active null', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);
  update auth.users set raw_app_meta_data = null where id = u;
  perform _sac.expect('app_metadata null', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);

  -- The session: signed out (row gone), another login's, expired, or not yet ended.
  perform _sac.expect('session of another login', u, _sac.sid(1), 'login.state@dexity.com', 'slow', false);
  perform _sac.expect('unknown session', u, _sac.sid(999), 'login.state@dexity.com', 'slow', false);
  update auth.sessions set not_after = now() - interval '1 second' where id = _sac.sid(20);
  perform _sac.expect('session past not_after', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);
  update auth.sessions set not_after = now() + interval '1 hour' where id = _sac.sid(20);
  perform _sac.expect('session before not_after', u, _sac.sid(20), 'login.state@dexity.com', 'ok', true);
  delete from auth.sessions where id = _sac.sid(20);
  perform _sac.expect('signed out (session deleted)', u, _sac.sid(20), 'login.state@dexity.com', 'slow', false);

  -- A login that does not exist (deleted outright).
  perform _sac.expect('no such login', _sac.uid(998), _sac.sid(998), 'login.state@dexity.com', 'slow', false);

  -- Nulls and blanks.
  if screening_v2.staff_access_check(null, _sac.sid(1), 'steady.admin@dexity.com') <> '{"status":"slow"}'::jsonb
     or screening_v2.staff_access_check(_sac.uid(1), null, 'steady.admin@dexity.com') <> '{"status":"slow"}'::jsonb
     or screening_v2.staff_access_check(_sac.uid(1), _sac.sid(1), null) <> '{"status":"slow"}'::jsonb
     or screening_v2.staff_access_check(_sac.uid(1), _sac.sid(1), '  ') <> '{"status":"slow"}'::jsonb then
    raise exception 'a null or blank argument did not answer slow';
  end if;
  raise notice 'staff_access_check: every state matches resolve_allowlist_access';
end $$;

-- ── Posture: STABLE, no row locks, no writes, service_role only ──────

do $$
declare
  v_proc record;
  v_id uuid;
  v_xmax_before xid;
  v_xmax_after xid;
begin
  select p.provolatile, p.prosecdef, p.proconfig, p.proacl, p.proowner
    into v_proc
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'screening_v2' and p.proname = 'staff_access_check';
  if v_proc.provolatile <> 's' or not v_proc.prosecdef
     or not ('search_path=pg_catalog, screening_v2' = any (v_proc.proconfig)) then
    raise exception 'posture: volatile %, secdef %, config %', v_proc.provolatile, v_proc.prosecdef, v_proc.proconfig;
  end if;
  if has_function_privilege('anon', 'screening_v2.staff_access_check(uuid, uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'screening_v2.staff_access_check(uuid, uuid, text)', 'execute')
     or not has_function_privilege('service_role', 'screening_v2.staff_access_check(uuid, uuid, text)', 'execute') then
    raise exception 'privileges: anon/authenticated may execute or service_role may not';
  end if;
  if v_proc.proacl is null or exists (select 1 from aclexplode(v_proc.proacl) a where a.grantee = 0) then
    raise exception 'privileges: PUBLIC may execute';
  end if;
  -- The function runs as its owner: the owner must be able to read the login and its sessions.
  if not has_table_privilege(v_proc.proowner, 'auth.users', 'select')
     or not has_table_privilege(v_proc.proowner, 'auth.sessions', 'select') then
    raise exception 'privileges: the owner (%) cannot read auth.users and auth.sessions', pg_get_userbyid(v_proc.proowner);
  end if;

  -- No row lock: the allowlist row's xmax is untouched by the check (a FOR UPDATE would set it).
  select id into v_id from screening_v2.email_allowlist where email_normalized = 'steady.viewer@dexity.com';
  select xmax into v_xmax_before from screening_v2.email_allowlist where id = v_id;
  perform screening_v2.staff_access_check(_sac.uid(3), _sac.sid(3), 'steady.viewer@dexity.com');
  select xmax into v_xmax_after from screening_v2.email_allowlist where id = v_id;
  if v_xmax_after is distinct from v_xmax_before then
    raise exception 'staff_access_check changed the row''s xmax (a row lock): % -> %', v_xmax_before, v_xmax_after;
  end if;
  -- The method sees a lock when there is one.
  begin
    perform 1 from screening_v2.email_allowlist where id = v_id for update;
    select xmax into v_xmax_after from screening_v2.email_allowlist where id = v_id;
    if v_xmax_after is not distinct from v_xmax_before then
      raise exception 'control: FOR UPDATE did not show in xmax';
    end if;
    raise exception using errcode = 'P0001', message = '_sac_undo';
  exception when others then
    if sqlerrm is distinct from '_sac_undo' then raise; end if;
  end;
  raise notice 'staff_access_check: STABLE, SECURITY DEFINER, fixed search_path, service_role only, owner % reads auth.users and auth.sessions, no row lock', pg_get_userbyid(v_proc.proowner);
end $$;

-- Postgres itself refuses a row lock or a write inside a STABLE function (what makes the above hold
-- for every path, not just the ones exercised).
create function _sac.stable_lock() returns int language plpgsql stable as $$
begin
  perform 1 from screening_v2.email_allowlist for update;
  return 1;
end $$;
create function _sac.stable_write() returns int language plpgsql stable as $$
begin
  update screening_v2.recruiter_memberships set active = active where false;
  return 1;
end $$;
do $$
begin
  begin
    perform _sac.stable_lock();
    raise exception 'a STABLE function took FOR UPDATE';
  exception when feature_not_supported then
    null;
  end;
  begin
    perform _sac.stable_write();
    raise exception 'a STABLE function wrote';
  exception when feature_not_supported then
    null;
  end;
  raise notice 'staff_access_check: Postgres refuses row locks and writes in STABLE functions';
end $$;

rollback;
