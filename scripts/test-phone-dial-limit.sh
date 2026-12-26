#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0199 and 0200: three dials in
# total per screening cycle.
#
# WHY THIS EXISTS: 0199 re-declares admit_phone_attempt with a check that
# closes a waiting row at its next cold admission once it has 3 dials that
# reached the phone, and 0200 closes, once and at apply time, the waiting
# rows already there. Both move eligible rows through an uncommitted
# `dialing` step. Every vitest suite mocks Supabase, so only a real Postgres
# running the production RPCs and the real transition trigger proves which
# rows close and which never do.
#
# Part 1 (database postgres):
#   1. apply every migration, then 0199 and 0200 again (no-ops);
#   2. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   3. phone_dial_limit_assert.sql: counting parity with the Candidates page,
#      2 / 3 / 5 dials, every exception on both sides, the 3rd-call deferral
#      with and without a booking, halted, limit null / 0 / 4, posture.
# Part 2 (a fresh database, dialclose):
#   4. apply every migration, load the fixtures, phone_dial_limit_close_setup.sql
#      (history played with the 0199 limit off, every row snapshotted);
#   5. four rounds of "apply 0200, then phone_dial_limit_close_stage.sql":
#      limit null, 0 and 4, then the restored `select 3` (the real close),
#      with a lock-timeout round in front of it; the real close's NOTICE is
#      compared word for word;
#   6. apply 0200 once more (must change nothing), then
#      phone_dial_limit_close_assert.sql.
# A failed check raises, so ON_ERROR_STOP fails the job.
#
# Requires docker. CI: .github/workflows/supabase-ci.yml (isolated-sql-phone-r1).
set -euo pipefail
cd "$(dirname "$0")/.."

readonly IMAGE="${PHONE_DIAL_LIMIT_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="phone-dial-limit-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"
readonly WANT_NOTICE='dial limit close 0200: closed 4 (cycle 3: 1), left open after recheck 0, bound to a session 1, live appointment 1, callback owed 1, not waiting 3, limit 3'

log() { printf '[phone-dial-limit] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { log 'ERROR: docker is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: docker is not running.'; exit 1; }

shopt -s nullglob
rule=("$MIG"/0199_*.sql)
close=("$MIG"/0200_*.sql)
[ "${#rule[@]}" -eq 1 ] || { log "ERROR: expected exactly one 0199_*.sql, found ${#rule[@]}."; exit 1; }
[ "${#close[@]}" -eq 1 ] || { log "ERROR: expected exactly one 0200_*.sql, found ${#close[@]}."; exit 1; }
readonly RULE="${rule[0]}"
readonly CLOSE="${close[0]}"

log "pulling ${IMAGE}..."
docker pull -q "$IMAGE" >/dev/null

log "starting ephemeral ${IMAGE}..."
docker run -d --name "$CTR" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
for _ in $(seq 1 90); do
  if docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null; then break; fi
  sleep 1
done
docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q || { log 'ERROR: postgres never became ready.'; exit 1; }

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
SQL

# The per-database stand-ins (schemas, tables, functions, publication).
bootstrap() {
  docker exec -i "$CTR" psql -U postgres -d "$1" -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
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
}

DB=postgres

apply() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -d "$DB" -q -1 -v ON_ERROR_STOP=1 \
        -f "/tmp/$(basename "$f")" >/tmp/phone-dial-limit-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/phone-dial-limit-migrate.log
    exit 1
  fi
}

run_sql() {
  docker cp "$TESTS/$1" "$CTR:/tmp/$1" >/dev/null
  docker exec "$CTR" psql -U postgres -d "$DB" -q -v ON_ERROR_STOP=1 -f "/tmp/$1"
}

load_schema() {
  bootstrap "$DB"
  log "[$DB] applying every migration..."
  for f in "$MIG"/*.sql; do
    apply "$f"
  done
  log "[$DB] loading the Canary-0 fixture helpers..."
  docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
  docker exec "$CTR" psql -U postgres -d "$DB" -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql
}

# ── Part 1: the admission rule (0199) ────────────────────────────────────
load_schema
log "applying $(basename "$RULE") and $(basename "$CLOSE") a second time (no-ops on empty tables)..."
apply "$RULE"
apply "$CLOSE"
log 'running the admission cases...'
run_sql phone_dial_limit_assert.sql

# ── Part 2: the one-time close (0200), on a fresh database ───────────────
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -c 'create database dialclose' >/dev/null
DB=dialclose
load_schema

log 'playing the call history (0199 limit off) and taking the snapshot...'
run_sql phone_dial_limit_close_setup.sql

for round in null 0 4; do
  log "applying $(basename "$CLOSE") with the limit at ${round}..."
  apply "$CLOSE"
  run_sql phone_dial_limit_close_stage.sql
done

held="$(docker exec "$CTR" psql -U postgres -d "$DB" -tA -v ON_ERROR_STOP=1 \
         -c "select eng from _dialclose.cases where name = 'k01_eligible_3'")"
log "holding a row lock on one matched row for 25 s..."
docker exec "$CTR" psql -U postgres -d "$DB" -q -v ON_ERROR_STOP=1 \
  -c "begin; select 1 from screening_v2.phone_engagements where id = '${held}' for update; select pg_sleep(25); commit;" \
  >/dev/null 2>&1 &
holder=$!
sleep 3
docker cp "$CLOSE" "$CTR:/tmp/$(basename "$CLOSE")" >/dev/null
if docker exec "$CTR" psql -U postgres -d "$DB" -q -1 -v ON_ERROR_STOP=1 \
     -f "/tmp/$(basename "$CLOSE")" >/tmp/phone-dial-limit-lock.log 2>&1; then
  log 'ERROR: 0200 did not stop on the held row lock.'
  exit 1
fi
grep -q 'lock timeout' /tmp/phone-dial-limit-lock.log \
  || { log 'ERROR: 0200 failed for another reason:'; tail -20 /tmp/phone-dial-limit-lock.log; exit 1; }
wait "$holder" || true
closed="$(docker exec "$CTR" psql -U postgres -d "$DB" -tA -v ON_ERROR_STOP=1 \
           -c "select count(*) from screening_v2.phone_call_events where event_type = 'engagement.dial_limit_closed'")"
[ "$closed" = "2" ] || { log "ERROR: the timed-out apply left ${closed} ledger rows (want 2, the limit-4 rows)."; exit 1; }
log 'lock round: 0200 timed out and closed nothing.'

log "applying $(basename "$CLOSE") with the limit at 3 (the real close)..."
docker cp "$CLOSE" "$CTR:/tmp/$(basename "$CLOSE")" >/dev/null
docker exec "$CTR" psql -U postgres -d "$DB" -1 -v ON_ERROR_STOP=1 \
  -f "/tmp/$(basename "$CLOSE")" >/tmp/phone-dial-limit-close.log 2>&1 \
  || { log 'ERROR: the real close failed:'; tail -30 /tmp/phone-dial-limit-close.log; exit 1; }
grep -qF "$WANT_NOTICE" /tmp/phone-dial-limit-close.log \
  || { log 'ERROR: the close reported other counts:'; grep -F 'dial limit close 0200' /tmp/phone-dial-limit-close.log || true; exit 1; }
log "the close reported: ${WANT_NOTICE}"
run_sql phone_dial_limit_close_stage.sql

log "applying $(basename "$CLOSE") once more (must change nothing)..."
apply "$CLOSE"

log 'running the asserts...'
run_sql phone_dial_limit_close_assert.sql

log 'PASS'
