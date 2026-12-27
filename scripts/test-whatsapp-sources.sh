#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for the Sources migration (M067, slice 1).
#
# WHY THIS EXISTS: every vitest suite mocks Supabase. Only a real Postgres proves that the migration applies
# (twice) under a role that is no superuser, changes no earlier function, leaves the Christy and Bot knowledge
# rules as they are, and holds every Sources rule on real rows (whatsapp_sources_assert.sql). It is also the
# only place where two people really press at the same time, and two servers claim: steps 5a to 5d use two connections.
#
# Order:
#   1. apply every earlier migration, hand screening_v2 to wa_migrator (no superuser), record every function;
#   2. apply the migration twice under that role; compare every recorded function; then every later migration;
#   3. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   4. run the three assert files (each one transaction, rolled back): 'wa FAIL', 'wk FAIL' or 'so FAIL' stops;
#   5. the two-connection steps, on committed rows.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly MIGRATION="0259"
readonly IMAGE="${WHATSAPP_SOURCES_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="whatsapp-sources-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[whatsapp-sources-%s] %s %s\n' "$MIGRATION" "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { log 'ERROR: docker is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: docker is not running.'; exit 1; }

shopt -s nullglob
target=("$MIG/${MIGRATION}"_*.sql)
[ "${#target[@]}" -eq 1 ] || { log "ERROR: expected exactly one ${MIGRATION}_*.sql, found ${#target[@]}."; exit 1; }
readonly TARGET="${target[0]}"

# Pull BEFORE the readiness clock starts (see test-gate-transcript.sh: a slow
# pull ate the whole 60 s budget three times on 2026-09-25).
log "pulling ${IMAGE}..."
docker pull -q "$IMAGE" >/dev/null

log "starting ephemeral ${IMAGE}..."
docker run -d --name "$CTR" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
# Over TCP: the image's first-boot init runs a temporary socket-only server, so a socket
# pg_isready can pass during init and then fail in the restart gap that follows.
for _ in $(seq 1 90); do
  if docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null; then break; fi
  sleep 1
done
docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q || { log 'ERROR: postgres never became ready.'; exit 1; }
# 0238's text checks fold with normalize(.., NFKC), which needs a UTF8 database (production's is).
[ "$(docker exec "$CTR" psql -U postgres -q -tAc 'show server_encoding')" = "UTF8" ] \
  || { log 'ERROR: the test database is not UTF8 (the text checks of 0238 normalise).'; exit 1; }

# The roles every migration grants to, and the Supabase schemas a bare
# Postgres lacks — identical to the sibling harnesses.
log 'creating the Supabase roles the migrations grant to...'
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
do $$
declare
  r text;
begin
  foreach r in array array['anon','authenticated','service_role','authenticator',
                           'supabase_auth_admin','supabase_storage_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key,
  email text
);
-- The signature's first name reads the Google identity (0231 whatsapp_staff_first_name).
create table if not exists auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id),
  provider text,
  provider_id text,
  identity_data jsonb default '{}',
  last_sign_in_at timestamptz
);
insert into auth.users (id, email)
values ('00000000-0000-4000-8000-0000000000ad', 'fixture-owner@example.test')
on conflict (id) do nothing;
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text
);
alter table storage.objects enable row level security;
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select null::text $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
SQL

# One file, one transaction (-1), as `supabase db push` applies it, so a
# `set local` and a mid-file failure behave as they will in production.
apply() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-sources-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/whatsapp-sources-migrate.log
    exit 1
  fi
}

run_sql() {
  docker cp "$TESTS/$1" "$CTR:/tmp/$1" >/dev/null
  docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f "/tmp/$1"
}

log "applying every migration before ${MIGRATION}..."
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" < "$MIGRATION" ]] || continue
  apply "$f"
done

# The migration role is no superuser: screening_v2 and everything in it is handed to wa_migrator, and
# the target runs under `set local role wa_migrator`, twice. The grant on auth.identities below only makes this
# throwaway role equal to production's migration role (`postgres`), which can read auth.identities: the
# security definer first-name helper (0231, like 0225's actor helper) runs as its owner and reads it.
# One owner for everything, as in production (every migration runs as the one migration role). Called
# before the target migration and again after every later one: a later migration applied as postgres
# would otherwise own its new functions, while a re-declared security definer function keeps
# wa_migrator as its owner and so could not execute them (CI: permission denied for whatsapp_tap_on).
hand_to_migrator() {
  log "handing screening_v2 to a non-superuser migration role ($1)..."
  docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'wa_migrator') then
      create role wa_migrator nologin nosuperuser nocreatedb nocreaterole;
    end if;
  end $$;
  grant usage on schema extensions, auth, storage to wa_migrator;
  grant select on auth.users, auth.identities to wa_migrator;
  alter schema screening_v2 owner to wa_migrator;
  do $$
  declare r record;
  begin
    for r in select c.oid::regclass as obj, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'screening_v2' and c.relkind in ('r', 'p', 'v', 'm') loop
      execute format('alter %s %s owner to wa_migrator',
                     case r.relkind when 'v' then 'view' when 'm' then 'materialized view' else 'table' end, r.obj);
    end loop;
    for r in select c.oid::regclass as obj from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'screening_v2' and c.relkind = 'S' and pg_get_userbyid(c.relowner) <> 'wa_migrator' loop
      execute format('alter sequence %s owner to wa_migrator', r.obj);
    end loop;
    for r in select p.oid::regprocedure as f, p.prokind from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'screening_v2' loop
      execute format('alter %s %s owner to wa_migrator',
                     case r.prokind when 'p' then 'procedure' when 'a' then 'aggregate' else 'function' end, r.f);
    end loop;
  end $$;
SQL
}
hand_to_migrator 'before the target migration'
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select rolsuper from pg_roles where rolname = 'wa_migrator'")" = "f" ] \
  || { log 'ERROR: wa_migrator must not be a superuser.'; exit 1; }

apply_as_migrator() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 -c 'set local role wa_migrator' \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-sources-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed as the non-superuser migration role:"
    tail -30 /tmp/whatsapp-sources-migrate.log
    exit 1
  fi
}

# No earlier function may change: every definition is recorded here and compared afterwards.
log 'recording every function before the migration...'
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
create table public.so_before as
  select p.oid::regprocedure::text as fn, md5(pg_get_functiondef(p.oid)) as def_md5
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'screening_v2' and p.prokind = 'f';
SQL

log "applying $(basename "$TARGET") as the non-superuser migration role..."
apply_as_migrator "$TARGET"

log "applying $(basename "$TARGET") a second time, as the same role (idempotency)..."
apply_as_migrator "$TARGET"
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select string_agg(distinct pg_get_userbyid(relowner), ',') from pg_class where relkind = 'r' and relname ~ '^whatsapp_source(s|_)'")" = "wa_migrator" ] \
  || { log 'ERROR: the Sources tables are not owned by wa_migrator.'; exit 1; }
changed="$(docker exec "$CTR" psql -U postgres -q -tAc "select coalesce(string_agg(b.fn, ', '), '') from public.so_before b
  left join pg_proc p on p.oid = to_regprocedure(b.fn) where p.oid is null or md5(pg_get_functiondef(p.oid)) <> b.def_md5")"
[ -z "$changed" ] || { log "ERROR: the migration changed earlier functions: ${changed}"; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from public.so_before")" -gt 500 ] \
  || { log 'ERROR: too few functions were recorded; the comparison proves nothing.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select (select count(*) from screening_v2.whatsapp_source_settings where not enabled and version = 1) = 1 and not exists (select 1 from screening_v2.whatsapp_sources)")" = "t" ] \
  || { log 'ERROR: Sources must ship switched off and empty.'; exit 1; }

log "applying every migration after ${MIGRATION}..."
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" > "$MIGRATION" ]] || continue
  apply "$f"
  # Sources check 2 re-declares functions of this migration: twice, like the migration itself.
  [ "${n:0:4}" != "0264" ] || apply "$f"
done
hand_to_migrator 'after every later migration'

log 'loading the Canary-0 fixture helpers...'
docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql

log 'running the Christy WhatsApp scenarios...'
run_sql whatsapp_assert.sql
log 'running the Bot knowledge scenarios...'
run_sql whatsapp_knowledge_assert.sql
log 'running the Sources scenarios...'
run_sql whatsapp_sources_assert.sql

# ── Two connections, committed rows ──────────────────────────────────────────────────────────────
# Three sources for all jobs and Christy, each with one waiting version of 15 sections x 1,000 characters.
log 'two connections: three sources of 15,000 characters...'
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
insert into auth.users (id, email) values ('00000000-0000-4000-8099-000000000067', 'so-race@example.test') on conflict (id) do nothing;
create table public.so_race (k text primary key, id uuid not null);
do $$
declare v jsonb; k text;
begin
  foreach k in array array['one', 'two', 'three'] loop
    v := screening_v2.whatsapp_source_add('pdf', 'Race ' || k, null, k || '.pdf', 'christy', null,
                                          '00000000-0000-4000-8099-000000000067', 'admin', now());
    insert into public.so_race values (k, (v -> 'source' ->> 'id')::uuid);
    v := screening_v2.whatsapp_source_read_done((v -> 'source' ->> 'id')::uuid, 1, 'pdf', k || '.pdf',
      (select jsonb_agg(jsonb_build_object('title', 'T' || lpad(g::text, 3, '0'), 'body', repeat('a', 996), 'judged', '["judge_2"]'::jsonb)) from generate_series(1, 15) g),
      false, now());
    if v ->> 'outcome' <> 'new' then raise exception 'race fixture: %', v; end if;
  end loop;
end $$;
-- What a screen opened now would send: the waiting version and the row version.
create table public.so_screen as
  select r.k, s.id, s.version, v.id as waiting,
         (select x.id from screening_v2.whatsapp_source_sections x where x.version_id = v.id and x.position = 1) as section
    from public.so_race r join screening_v2.whatsapp_sources s on s.id = r.id
    join screening_v2.whatsapp_source_versions v on v.source_id = s.id and v.state = 'waiting';
SQL

readonly WHO="'00000000-0000-4000-8099-000000000067', 'admin', now()"
make_live() { printf "select screening_v2.whatsapp_source_make_live(c.id, c.waiting, c.version, %s) ->> 'status' from public.so_screen c where c.k = '%s'" "$WHO" "$1"; }

# race <name> <first person's SQL> <second person's SQL> <expected answer of the second> [skips]
# The first runs in an open transaction that then sleeps 8 s; the second must wait for it and answer from
# what the first committed, not from what it saw when it started. With "skips" it must answer without waiting.
race() {
  local name="$1" first="$2" second="$3" want="$4" how="${5:-waits}" holder held=0 got started took
  docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -c "begin; ${first}; select pg_sleep(8); commit;" >/dev/null &
  holder=$!
  for _ in $(seq 1 20); do
    if [ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from pg_stat_activity
           where wait_event = 'PgSleep' and query like '%pg_sleep(8)%' and pid <> pg_backend_pid()")" = "1" ]; then held=1; break; fi
    sleep 0.3
  done
  [ "$held" = "1" ] || { log "ERROR ${name}: the first person never reached the sleep."; exit 1; }
  started=$(date +%s)
  got="$(docker exec "$CTR" psql -U postgres -q -tA -v ON_ERROR_STOP=1 -c "$second")"
  took=$(( $(date +%s) - started ))
  wait "$holder" || { log "ERROR ${name}: the first person's step failed."; exit 1; }
  [ "$got" = "$want" ] || { log "ERROR ${name}: expected ${want}, got '${got}'."; exit 1; }
  if [ "$how" = "skips" ]; then
    [ "$took" -lt 6 ] || { log "ERROR ${name}: the second waited (${took}s) instead of passing over the locked row."; exit 1; }
  else
    [ "$took" -ge 1 ] || { log "ERROR ${name}: the second person did not wait (${took}s)."; exit 1; }
  fi
  log "ok ${name}: the second took ${took}s and got ${got}"
}

# 5a. A section is switched off while another admin presses Make live with the old screen.
race 'section switched meanwhile' \
  "select screening_v2.whatsapp_source_section_use(c.id, c.section, false, c.waiting, c.version, $WHO) from public.so_screen c where c.k = 'one'" \
  "$(make_live one)" version_conflict
# 5b. A new reading arrives while another admin presses Make live.
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -c "select screening_v2.whatsapp_source_read_again(id, $WHO) from public.so_race where k = 'one'" >/dev/null
race 'page read again meanwhile' \
  "select screening_v2.whatsapp_source_read_done(id, 2, 'pdf', 'one.pdf', '[{\"title\": \"New\", \"body\": \"New words.\", \"judged\": []}]'::jsonb, false, now()) from public.so_race where k = 'one'" \
  "$(make_live one)" waiting_changed
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.whatsapp_source_versions where state = 'live'")" = "0" ] \
  || { log 'ERROR: a refused Make live published something.'; exit 1; }
# 5c. Two sources of 15,000 characters at once: together over 24,000, so only the first goes live.
race 'two sources over the limit' "$(make_live two)" "$(make_live three)" over_limit
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select string_agg(r.k, ',') from screening_v2.whatsapp_source_versions v join public.so_race r on r.id = v.source_id where v.state = 'live'")" = "two" ] \
  || { log 'ERROR: exactly the first source must be live.'; exit 1; }
# 5d. The daily check on two servers: two live links are due, each server asks at the same moment. The second
# passes over the link the first has locked and takes the other one only, although it may take two.
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
do $$
declare v jsonb; k text; i uuid; who constant uuid := '00000000-0000-4000-8099-000000000067';
begin
  perform screening_v2.whatsapp_source_settings_write(true, 1, who, 'admin', now());
  foreach k in array array['link one', 'link two'] loop
    v := screening_v2.whatsapp_source_add('link', k, 'https://race.example/' || right(k, 3), null, 'christy', null, who, 'admin', now());
    i := (v -> 'source' ->> 'id')::uuid;
    insert into public.so_race values (k, i);
    perform screening_v2.whatsapp_source_read_done(i, 1, 'link', null, '[{"title": "About", "body": "We teach.", "judged": ["judge_2"]}]'::jsonb, false, now());
    v := (select screening_v2.whatsapp_source_make_live(s.id, w.id, s.version, who, 'admin', now())
            from screening_v2.whatsapp_sources s
            join screening_v2.whatsapp_source_versions w on w.source_id = s.id and w.state = 'waiting' where s.id = i);
    if v ->> 'status' is distinct from 'ok' then raise exception 'check fixture: %', v; end if;
  end loop;
end $$;
SQL
claim() { printf "select jsonb_array_length(screening_v2.whatsapp_source_check_claim(screening_v2.whatsapp_source_next_check(now()) + interval '30 minutes', %s) -> 'items')" "$1"; }
race 'two servers claim' "$(claim 1)" "$(claim 2)" 1 skips
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select string_agg(r.k || ' ' || s.read_attempt, ', ' order by r.k) from public.so_race r join screening_v2.whatsapp_sources s on s.id = r.id where s.kind = 'link'")" = "link one 2, link two 2" ] \
  || { log 'ERROR: each due link must be claimed exactly once.'; exit 1; }

log 'PASS'
