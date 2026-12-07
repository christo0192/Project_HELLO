-- Faithful-minimal objects that 0163 needs, so the REAL migration can be
-- applied to a throwaway Postgres and its table tested by execution.
--
-- 0163 is self-contained: it needs the `screening_v2` schema and the three
-- Supabase roles its GRANT/REVOKE lines name. It references no other table.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
end $$;

create schema if not exists screening_v2;
