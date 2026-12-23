-- The parts of a Supabase database that the migrations expect to exist already: its roles, the `auth` and
-- `storage` schemas, and the extensions schema. Local test databases only. The columns are the ones the
-- migrations and the sign-in functions read, not a full copy of Supabase's own tables.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role supabase_admin nologin;
create role authenticator login noinherit;
grant anon, authenticated, service_role to authenticator;

create schema extensions;
create extension pgcrypto with schema extensions;
create schema auth;
create schema storage;

create table auth.users (
  id uuid primary key default gen_random_uuid(), email text, phone text,
  raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}',
  is_sso_user boolean default false, is_anonymous boolean not null default false,
  email_confirmed_at timestamptz, last_sign_in_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now(), aud text, role text);
create table auth.identities (
  id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id),
  provider text, provider_id text, identity_data jsonb default '{}', email text, last_sign_in_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.sessions (
  id uuid primary key default gen_random_uuid(), user_id uuid, aal text, not_after timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.mfa_amr_claims (
  id uuid primary key default gen_random_uuid(), session_id uuid, authentication_method text,
  created_at timestamptz default now(), updated_at timestamptz default now());

-- Supabase's own definitions: the claims PostgREST puts on the connection for each request.
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid $$;
create function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')) $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;

create table storage.buckets (
  id text primary key, name text, public boolean default false, owner uuid, file_size_limit bigint,
  allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now());
create table storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
  owner uuid, metadata jsonb, path_tokens text[], created_at timestamptz default now(),
  updated_at timestamptz default now(), last_accessed_at timestamptz);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create function storage.extension(name text) returns text language sql immutable as $$ select 'x' $$;

grant usage on schema auth, storage, extensions, public to anon, authenticated, service_role;
create publication supabase_realtime;

-- For the gateway only (gateway.mjs answers GoTrue's `GET /auth/v1/user` with it): the login and its live session.
create schema e2e_gateway;
grant usage on schema e2e_gateway to service_role;
create function e2e_gateway.login_of(p_user uuid, p_session uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object('id', u.id, 'aud', 'authenticated', 'role', 'authenticated', 'email', u.email,
    'email_confirmed_at', u.email_confirmed_at, 'app_metadata', u.raw_app_meta_data,
    'user_metadata', u.raw_user_meta_data, 'identities', '[]'::jsonb, 'created_at', u.created_at,
    'updated_at', u.updated_at, 'is_anonymous', u.is_anonymous)
  from auth.users u
  join auth.sessions s on s.user_id = u.id and s.id = p_session and (s.not_after is null or s.not_after > now())
  where u.id = p_user and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now()) $$;
revoke all on function e2e_gateway.login_of(uuid, uuid) from public;
grant execute on function e2e_gateway.login_of(uuid, uuid) to service_role;
