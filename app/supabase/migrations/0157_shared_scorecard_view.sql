-- =====================================================================
-- 0157 — Shared candidate scorecard view (M039): the database half.
--
-- WHAT. A person who signs in with Google on an Interview Kickstart or
-- Dexity Workspace account, and who has NO app role, may open a shared
-- candidate link and see that one candidate's phone scorecard and R1
-- scorecard (the API projection in routes/shared-view.ts). This migration
-- adds the three pieces the API asks the database:
--
--   1. screening_v2.shared_view_settings — a singleton: the off switch
--      (`enabled`, default true) and the per-viewer daily cap of distinct
--      candidates (`daily_candidate_cap`, default 200). Read on EVERY
--      request, so `update ... set enabled = false` takes effect on the
--      next request with no deploy and no restart.
--   2. screening_v2.resolve_shared_viewer_access(p_user_id, p_session_id)
--      — is this login, in THIS session, an organisation Google sign-in?
--   3. screening_v2.shared_view_distinct_candidates(p_user_id, p_since)
--      — how many distinct candidates this viewer opened since p_since,
--      counted from the audit rows the API writes per view.
--
-- WHAT IT DOES NOT DO. No app role is created and no membership row is
-- ever written: every row-security policy keys on recruiter_memberships
-- (0004/0007), so a shared viewer keeps reading ZERO rows through
-- PostgREST and Realtime. The resolver is STABLE: Postgres refuses any
-- write from it. No existing object is changed.
--
-- THE SESSION PROOF. "Has a Google identity" proves the LOGIN, not how this
-- session signed in: a password session on an account that later gained a
-- Google identity would pass. So the resolver also requires the session
-- the token names (`session_id` claim, read by the API after the token was
-- verified) to be this login's, not past its not_after, and to carry an
-- `oauth` authentication-method claim (auth.mfa_amr_claims).
--
-- THE GOOGLE PROOF is 0133's predicate verbatim: a google identity of this
-- login whose ASCII email equals the login's normalised email, with
-- email_verified 'true' and Google's hosted-domain claim (custom_claims.hd)
-- in the accepted domains. A personal Google account using a company
-- address carries no hd. On top of 0133: a login that ALSO has a Google
-- identity without an accepted hd (a personal account linked to it) is
-- denied.
--
-- STAFF. `ok` carries `has_role`: true when an active allowlist entry is
-- linked to the login. Staff may use the candidate views (D5), but the API
-- never tells a staff login that it is a shared viewer.
--
-- A DISABLED allowlist entry (linked to this login, or for the same
-- address) blocks: an admin's disable means no access (owner decision D3).
--
-- ORDER OF DEPLOYS. This migration alone is inert (nothing calls it). An
-- API without it gets an RPC error and fails closed (403). Forward-only and
-- additive; no reverse SQL.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. shared_view_settings — the off switch and the daily cap
-- ═══════════════════════════════════════════════════════════════════════

create table if not exists screening_v2.shared_view_settings (
  singleton boolean primary key default true,
  enabled boolean not null default true,
  daily_candidate_cap integer not null default 200,
  updated_at timestamptz not null default now(),
  constraint chk_shared_view_settings_singleton check (singleton),
  constraint chk_shared_view_settings_daily_cap check (daily_candidate_cap between 1 and 10000)
);

insert into screening_v2.shared_view_settings (singleton) values (true)
on conflict (singleton) do nothing;

comment on table screening_v2.shared_view_settings is
  'Shared candidate scorecard view (0157): one row. enabled = false switches '
  'shared viewing off on the next request (staff unaffected); '
  'daily_candidate_cap bounds the distinct candidates one viewer may open in '
  'a rolling 24 hours. Service-role only.';

-- RLS on, no policy, no browser grant: service-role only.
alter table screening_v2.shared_view_settings enable row level security;
revoke all on screening_v2.shared_view_settings from anon, authenticated, public;
grant all privileges on screening_v2.shared_view_settings to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. resolve_shared_viewer_access — read only, default deny
--
--   settings row missing or enabled = false             -> disabled
--   login missing, unconfirmed, banned, deleted, anonymous -> denied
--   login email not an accepted company address         -> denied
--   session not this login's, expired, or not an oauth sign-in -> denied
--   no Google Workspace identity proving that address   -> denied
--   any Google identity of the login without an accepted hd -> denied
--   a disabled allowlist entry for this login or address -> denied
--   otherwise                                           -> ok, with has_role
--     (true when an ACTIVE allowlist entry is linked to this login)
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.resolve_shared_viewer_access(
  p_user_id uuid,
  p_session_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_enabled boolean;
  v_login_email text;
  v_email text;
begin
  -- Defensive: never trust the caller.
  if p_user_id is null or p_session_id is null then
    return jsonb_build_object('status', 'denied');
  end if;

  -- The off switch, read on every request.
  select s.enabled into v_enabled
    from screening_v2.shared_view_settings s
   where s.singleton;
  if not found or v_enabled is distinct from true then
    return jsonb_build_object('status', 'disabled');
  end if;

  -- The login: confirmed, not banned, not deleted, not anonymous.
  select u.email into v_login_email
    from auth.users u
   where u.id = p_user_id
     and u.email_confirmed_at is not null
     and (u.banned_until is null or u.banned_until <= now())
     and u.deleted_at is null
     and coalesce(u.is_anonymous, false) = false;
  if not found or v_login_email is null then
    return jsonb_build_object('status', 'denied');
  end if;

  -- Normalised exactly as resolve_allowlist_access (0016/0133).
  v_email := lower(regexp_replace(btrim(v_login_email), '^.*<([^<>]+)>$', '\1'));
  if v_email ~ E'[^\\x20-\\x7E]' then
    return jsonb_build_object('status', 'denied');
  end if;
  if v_email !~ '^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$' then
    return jsonb_build_object('status', 'denied');
  end if;
  if not screening_v2.is_access_email_domain(split_part(v_email, '@', 2)) then
    return jsonb_build_object('status', 'denied');
  end if;

  -- The session the token names: this login's, live, signed in through
  -- Google (an `oauth` authentication-method claim).
  if not exists (
    select 1
      from auth.sessions s
      join auth.mfa_amr_claims c on c.session_id = s.id
     where s.id = p_session_id
       and s.user_id = p_user_id
       and (s.not_after is null or s.not_after > now())
       and c.authentication_method::text = 'oauth'
  ) then
    return jsonb_build_object('status', 'denied');
  end if;

  -- Google's proof of the address (0133's predicate).
  if not exists (
    select 1
      from auth.identities i
     where i.user_id = p_user_id
       and i.provider = 'google'
       and (i.identity_data->>'email') !~ E'[^\\x20-\\x7E]'
       and lower(btrim(i.identity_data->>'email')) = v_email
       and (i.identity_data->>'email_verified') = 'true'
       and screening_v2.is_access_email_domain(
             lower(btrim(i.identity_data->'custom_claims'->>'hd')))
  ) then
    return jsonb_build_object('status', 'denied');
  end if;

  -- Any OTHER kind of Google account linked to this login blocks: a personal
  -- one (no hd) or one from an outside Workspace. Every Google identity of the
  -- login must carry an accepted hd (is_access_email_domain(NULL) is false).
  if exists (
    select 1
      from auth.identities i
     where i.user_id = p_user_id
       and i.provider = 'google'
       and not screening_v2.is_access_email_domain(
             lower(btrim(i.identity_data->'custom_claims'->>'hd')))
  ) then
    return jsonb_build_object('status', 'denied');
  end if;

  -- An admin's disable means no access (D3).
  if exists (
    select 1
      from screening_v2.email_allowlist a
     where not a.active
       and (a.linked_user_id = p_user_id or a.email_normalized = v_email)
  ) then
    return jsonb_build_object('status', 'denied');
  end if;

  -- has_role: an ACTIVE allowlist entry is linked to this login (staff). The
  -- API never tells such a login it is a shared viewer.
  return jsonb_build_object(
    'status', 'ok',
    'has_role', exists (
      select 1
        from screening_v2.email_allowlist a
       where a.linked_user_id = p_user_id
         and a.active
    )
  );
end;
$$;

revoke all on function screening_v2.resolve_shared_viewer_access(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.resolve_shared_viewer_access(uuid, uuid)
  to service_role;

comment on function screening_v2.resolve_shared_viewer_access is
  'Shared candidate scorecard view (0157; SECURITY DEFINER, STABLE, fixed '
  'search_path, service-role-only). Answers {"status":"ok","has_role":bool} '
  'only when the switch is on, the login is confirmed, not banned, deleted or '
  'anonymous, its email is an accepted company address proven by a Google '
  'Workspace identity (0133 predicate) and it has no Google identity without '
  'an accepted hd, the named session is this login''s, live and an oauth '
  'sign-in, and no disabled allowlist entry covers the login or address; '
  'has_role is true when an active allowlist entry is linked to the login. '
  '{"status":"disabled"} when switched off, else {"status":"denied"}. '
  'Writes nothing.';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. shared_view_distinct_candidates — the daily cap's count
--
-- Distinct candidates this viewer opened since p_since, from the audit rows
-- the API writes per shared view (action resource_read, target_type
-- shared_scorecard, target_id = the candidate). A NULL p_since counts every
-- row (the stricter reading). Uses idx_v2_audit_actor (actor_id, created_at).
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.shared_view_distinct_candidates(
  p_user_id uuid,
  p_since timestamptz
)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select count(distinct e.target_id)::integer
    from screening_v2.audit_events e
   where e.actor_id = p_user_id
     and e.created_at >= coalesce(p_since, '-infinity'::timestamptz)
     and e.action = 'resource_read'
     and e.target_type = 'shared_scorecard';
$$;

revoke all on function screening_v2.shared_view_distinct_candidates(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.shared_view_distinct_candidates(uuid, timestamptz)
  to service_role;

comment on function screening_v2.shared_view_distinct_candidates is
  'Shared candidate scorecard view (0157; SECURITY DEFINER, STABLE, fixed '
  'search_path, service-role-only): the count of distinct candidates one '
  'viewer opened since p_since (audit_events resource_read rows with '
  'target_type shared_scorecard). NULL p_since counts every row.';

notify pgrst, 'reload schema';
