-- 0182 (M045 S7, the sign-in check; dark): staff_access_check, a READ-ONLY twin of the per-request
-- access check.
--
-- WHY. Today every authenticated API request calls Supabase Auth getUser and then
-- resolve_allowlist_access (0133), which takes FOR UPDATE row locks on the person's allowlist rows
-- and may write (link on first login, move a link, move an entry to a new address, upsert the
-- membership, audit). In the steady state it changes nothing (production 2026-12-11: 9 allowlist
-- rows, 12 updates ever), so its cost is the locks and the round trips. With AUTH_VERIFY_MODE=local
-- the API verifies the token itself and asks THIS function instead; it answers `ok` only in the one
-- state where resolve_allowlist_access would answer ok AND change nothing, with the login and the
-- token's session still live. Every other state answers `slow`, and the API then runs today's exact
-- path (getUser, resolve_allowlist_access, the shared-viewer check on deny). So every first login,
-- link move, email change, membership change, shared viewer and edge case goes through unchanged
-- code; this function can only ever say "nothing to do, and here is the role you already hold".
--
-- WHAT. screening_v2.staff_access_check(p_user_id uuid, p_session_id uuid, p_email text) -> jsonb:
--   {"status":"ok","role":<the entry's role>,"active":true,"org_id":<app_metadata.org_id or null>}
--   or {"status":"slow"}. `ok` requires ALL of:
--   1. the login (auth.users): exists, email confirmed, not banned (banned_until null or past), not
--      deleted, not anonymous (0157's test), its email EXACTLY equal to p_email (the email the API
--      would otherwise get from getUser), and app_metadata.active absent, null or true (today's
--      verifyToken refuses any other value or lets getUser decide);
--   2. the session (auth.sessions): p_session_id is this login's and not past not_after (0157's
--      live-session test, without its oauth requirement, which is about shared viewers only). Sign-out
--      deletes the session row, so a signed-out token answers `slow`, and getUser then refuses it;
--   3. the allowlist, normalised exactly as resolve_allowlist_access (0133): the entry for the
--      address exists, is active and is linked to THIS login, and no other entry is linked to it;
--   4. the membership (recruiter_memberships) already holds that entry's role and active flag, so
--      0133's upsert would change nothing.
--
-- HOW IT IS SAFE. STABLE: Postgres refuses any write and any SELECT ... FOR UPDATE/SHARE inside it, so
-- it takes no row locks (only the ACCESS SHARE relation locks every read takes) and never waits on a
-- row another transaction holds FOR UPDATE. SECURITY DEFINER with a fixed search_path; executable by
-- service_role only. It reads the same auth.users and auth.sessions columns 0157's
-- resolve_shared_viewer_access already reads in production (plus raw_app_meta_data of the same table),
-- under the same owner, so it needs no new grant.
--
-- ORDER OF DEPLOYS. Inert until the API runs with AUTH_VERIFY_MODE=local (nothing else calls it). An
-- API that calls it before this migration gets an RPC error, which it treats as `slow` (today's path).
-- Additive: one new function, nothing existing is changed. No reverse SQL (drop the function to undo).

create or replace function screening_v2.staff_access_check(
  p_user_id uuid,
  p_session_id uuid,
  p_email text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_slow constant jsonb := jsonb_build_object('status', 'slow');
  v_login_email text;
  v_app_meta jsonb;
  v_email text;
  v_entry screening_v2.email_allowlist%rowtype;
  v_member_role text;
  v_member_active boolean;
begin
  -- Defensive: never trust the caller.
  if p_user_id is null or p_session_id is null or p_email is null or length(btrim(p_email)) = 0 then
    return v_slow;
  end if;

  -- 1. The login: confirmed, not banned, not deleted, not anonymous (0157), the presented email.
  select u.email, u.raw_app_meta_data
    into v_login_email, v_app_meta
    from auth.users u
   where u.id = p_user_id
     and u.email_confirmed_at is not null
     and (u.banned_until is null or u.banned_until <= now())
     and u.deleted_at is null
     and coalesce(u.is_anonymous, false) = false;
  if not found or v_login_email is null or v_login_email is distinct from p_email then
    return v_slow;
  end if;
  if v_app_meta is not null
     and (v_app_meta -> 'active') is not null
     and (v_app_meta -> 'active') not in ('null'::jsonb, 'true'::jsonb) then
    return v_slow;
  end if;

  -- 2. The session the token names: this login's and live (0157's test).
  if not exists (
    select 1
      from auth.sessions s
     where s.id = p_session_id
       and s.user_id = p_user_id
       and (s.not_after is null or s.not_after > now())
  ) then
    return v_slow;
  end if;

  -- 3. The allowlist, normalised exactly as resolve_allowlist_access (0016/0133).
  v_email := lower(regexp_replace(btrim(p_email), '^.*<([^<>]+)>$', '\1'));
  if v_email ~ E'[^\\x20-\\x7E]' then
    return v_slow;
  end if;
  if v_email !~ '^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$' then
    return v_slow;
  end if;
  if not screening_v2.is_access_email_domain(split_part(v_email, '@', 2)) then
    return v_slow;
  end if;

  select * into v_entry
    from screening_v2.email_allowlist a
   where a.email_normalized = v_email;
  if not found
     or v_entry.active is distinct from true
     or v_entry.linked_user_id is distinct from p_user_id then
    return v_slow;
  end if;
  -- No other entry linked to this login (linked_user_id is UNIQUE, so this cannot happen; checked
  -- because 0133's continuity branch would otherwise run).
  if exists (
    select 1
      from screening_v2.email_allowlist a
     where a.linked_user_id = p_user_id
       and a.id <> v_entry.id
  ) then
    return v_slow;
  end if;

  -- 4. The membership already agrees, so 0133's upsert would change nothing.
  select m.role, m.active
    into v_member_role, v_member_active
    from screening_v2.recruiter_memberships m
   where m.user_id = p_user_id;
  if not found
     or v_member_role is distinct from v_entry.role
     or v_member_active is distinct from v_entry.active then
    return v_slow;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'role', v_entry.role,
    'active', v_entry.active,
    'org_id', v_app_meta -> 'org_id'
  );
end;
$$;

revoke all on function screening_v2.staff_access_check(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function screening_v2.staff_access_check(uuid, uuid, text)
  to service_role;

comment on function screening_v2.staff_access_check(uuid, uuid, text) is
  'M045 S7 (0182; STABLE, SECURITY DEFINER, fixed search_path, service-role only, writes nothing, '
  'takes no row locks): the read-only twin of resolve_allowlist_access for the API''s local sign-in '
  'check. {"status":"ok","role","active":true,"org_id"} only when the login is confirmed, not banned, '
  'deleted or anonymous, its email equals p_email, app_metadata.active is absent, null or true, the '
  'session is this login''s and live, the address''s allowlist entry is active and linked to this '
  'login (and no other is), and the membership already holds that role and active flag; otherwise '
  '{"status":"slow"} and the API runs today''s path.';

notify pgrst, 'reload schema';
