#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0197: the one-time close of the
# waiting candidates who already have 3 or more pre-consent hang-ups in a row.
#
# WHY THIS EXISTS: 0197 changes production rows once, at apply time, and
# moves eligible rows through an uncommitted `dialing` step. Only a real
# Postgres with real call history (played through the production RPCs) and
# the real transition trigger proves which rows close and which do not.
#
# Order (the same list the local PGlite harness uses):
#   1. apply every migration (0197 is a no-op on the empty tables), then 0197
#      again;
#   2. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   3. phone_hangup_close_setup.sql: plays the call history with the 0195
#      limit switched off, snapshots every row;
#   4. four rounds of "apply 0197, then phone_hangup_close_stage.sql": limit
#      null, 0 and 4 (nothing / only the run-4 row closes), then the restored
#      `select 3` (the real close), with a lock-timeout round in front of it;
#   5. apply 0197 once more (must change nothing), then
#      phone_hangup_close_assert.sql. A failed check raises
#      'hangclose FAIL <case>/<check>', which stops psql.
#
# If another migration takes 0197 first, this one is renumbered; MIGRATION
# below is the one place to change.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly MIGRATION="0197"
readonly IMAGE="${PHONE_HANGUP_CLOSE_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="phone-hangup-close-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[phone-%s] %s %s\n' "$MIGRATION" "$(date -u +%H:%M:%S)" "$*"; }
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
        -f "/tmp/$(basename "$f")" >/tmp/phone-hangup-close-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/phone-hangup-close-migrate.log
    exit 1
  fi
}

run_sql() {
  docker cp "$TESTS/$1" "$CTR:/tmp/$1" >/dev/null
  docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f "/tmp/$1"
}

log 'applying every migration...'
for f in "$MIG"/*.sql; do
  apply "$f"
done

log "applying $(basename "$TARGET") a second time (no-op on empty tables)..."
apply "$TARGET"

log 'loading the Canary-0 fixture helpers...'
docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql

log 'playing the call history (limit off) and taking the snapshot...'
run_sql phone_hangup_close_setup.sql

for round in null 0 4; do
  log "applying $(basename "$TARGET") with the limit at ${round}..."
  apply "$TARGET"
  run_sql phone_hangup_close_stage.sql
done

# Lock round: another session holds one row that would close; 0197 must give
# up after its lock_timeout, close nothing, and succeed once the lock is gone.
held="$(docker exec "$CTR" psql -U postgres -tA -v ON_ERROR_STOP=1 \
         -c "select eng from _hangclose.cases where name = 'c01_eligible_run3'")"
log "holding a row lock on one matched row for 25 s..."
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 \
  -c "begin; select 1 from screening_v2.phone_engagements where id = '${held}' for update; select pg_sleep(25); commit;" \
  >/dev/null 2>&1 &
holder=$!
sleep 3
docker cp "$TARGET" "$CTR:/tmp/$(basename "$TARGET")" >/dev/null
if docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 \
     -f "/tmp/$(basename "$TARGET")" >/tmp/phone-hangup-close-lock.log 2>&1; then
  log 'ERROR: 0197 did not stop on the held row lock.'
  exit 1
fi
grep -q 'lock timeout' /tmp/phone-hangup-close-lock.log \
  || { log 'ERROR: 0197 failed for another reason:'; tail -20 /tmp/phone-hangup-close-lock.log; exit 1; }
wait "$holder" || true
closed="$(docker exec "$CTR" psql -U postgres -tA -v ON_ERROR_STOP=1 \
           -c "select count(*) from screening_v2.phone_call_events where event_type = 'engagement.hangup_limit_closed'")"
[ "$closed" = "1" ] || { log "ERROR: the timed-out apply left ${closed} ledger rows (want 1, the limit-4 row)."; exit 1; }
log 'lock round: 0197 timed out and closed nothing.'

log "applying $(basename "$TARGET") with the limit at 3 (the real close)..."
apply "$TARGET"
run_sql phone_hangup_close_stage.sql

log "applying $(basename "$TARGET") once more (must change nothing)..."
apply "$TARGET"

log 'running the asserts...'
run_sql phone_hangup_close_assert.sql

log 'PASS'
