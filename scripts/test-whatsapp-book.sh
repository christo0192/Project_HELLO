#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0246 (M063, candidates book Christy's call time on WhatsApp).
#
# WHY THIS EXISTS: 0246 re-declares six functions every WhatsApp message and every booked call runs through
# (schedule_phone_appointment, whatsapp_apply_action, whatsapp_record_inbound, the WhatsApp gate phone_whatsapp_gate
# that admission and the due read consult, whatsapp_chat_settle, the warm planner whatsapp_plan), adds the dial-time
# booking rules, the booking ladder, the
# ask / take / cancel writers, the pick list, the chat settle, the switch and the booked-call due read. Every
# vitest suite mocks Supabase, so only a real Postgres running the production RPCs proves that Christy's, Lexy's,
# the tap's, the staff replies', the simulation fixes' and Bot knowledge's rules still hold with 0246 applied (the
# six earlier WhatsApp assert files), and that every 0246 rule holds on real rows (whatsapp_book_assert.sql:
# X1 a refused slot writes nothing, X2 the switch off never writes a Yes or calls, X3 STOP / a STOP phrase / Not
# interested cancel a booking at once, X4 only the Yes button books, the calling hours, the 3-day limit, two
# calls a day across jobs, the slot capacity, and parity of the six re-declared functions).
#
# Order:
#   1. apply every migration BEFORE 0246;
#   2. hand screening_v2 to a role that is NOT a superuser (wa_migrator), then apply 0246 under that role,
#      twice (idempotency); check it ran as that role and wrote no booking; then every later one, then hand
#      screening_v2 to it again;
#   3. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   4. run the seven assert files (each one transaction, rolled back). A failed check raises 'wa FAIL',
#      'wl FAIL', 'wt FAIL', 'ws FAIL', 'wx FAIL', 'wk FAIL' or 'wb FAIL', which stops psql.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly MIGRATION="0246"
readonly IMAGE="${WHATSAPP_BOOK_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="whatsapp-book-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[whatsapp-book-%s] %s %s\n' "$MIGRATION" "$(date -u +%H:%M:%S)" "$*"; }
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
# 0238's text checks (run again here) fold with normalize(.., NFKC), which needs a UTF8 database (production's is).
[ "$(docker exec "$CTR" psql -U postgres -q -tAc 'show server_encoding')" = "UTF8" ] \
  || { log 'ERROR: the test database is not UTF8 (0238 normalises text).'; exit 1; }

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
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-book-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/whatsapp-book-migrate.log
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
# 0246 runs under `set local role wa_migrator`, twice. The grant on auth.identities below only makes this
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
hand_to_migrator 'before 0246'
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select rolsuper from pg_roles where rolname = 'wa_migrator'")" = "f" ] \
  || { log 'ERROR: wa_migrator must not be a superuser.'; exit 1; }

apply_as_migrator() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 -c 'set local role wa_migrator' \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-book-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed as the non-superuser migration role:"
    tail -30 /tmp/whatsapp-book-migrate.log
    exit 1
  fi
}

log "applying $(basename "$TARGET") as the non-superuser migration role..."
apply_as_migrator "$TARGET"

log "applying $(basename "$TARGET") a second time, as the same role (idempotency)..."
apply_as_migrator "$TARGET"
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select pg_get_userbyid(proowner) from pg_proc where proname = 'whatsapp_book_take'")" = "wa_migrator" ] \
  || { log 'ERROR: 0246 did not run as wa_migrator.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select pg_get_userbyid(proowner) from pg_proc where proname = 'schedule_phone_appointment'")" = "wa_migrator" ] \
  || { log 'ERROR: 0246 did not re-declare schedule_phone_appointment as wa_migrator.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.whatsapp_control where book_on")" = "0" ] \
  || { log 'ERROR: 0246 must ship with the book switch off.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.phone_appointments where source = 'candidate_whatsapp'")" = "0" ] \
  || { log 'ERROR: 0246 wrote a WhatsApp booking at apply time.'; exit 1; }

log "applying every migration after ${MIGRATION}..."
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" > "$MIGRATION" ]] || continue
  apply "$f"
done
hand_to_migrator 'after every later migration'

log 'loading the Canary-0 fixture helpers...'
docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql

log 'running the Christy WhatsApp scenarios with 0246 applied...'
run_sql whatsapp_assert.sql

log 'running the Lexy WhatsApp scenarios with 0246 applied...'
run_sql whatsapp_lexy_assert.sql

log 'running the Call me now (tap) scenarios with 0246 applied...'
run_sql whatsapp_tap_assert.sql

log 'running the staff reply scenarios with 0246 applied...'
run_sql whatsapp_staff_reply_assert.sql

log 'running the simulation-fix scenarios with 0246 applied...'
run_sql whatsapp_sim_fixes_assert.sql

log 'running the Bot knowledge scenarios with 0246 applied...'
run_sql whatsapp_knowledge_assert.sql

log 'running the call booking scenarios...'
run_sql whatsapp_book_assert.sql

log 'PASS'
