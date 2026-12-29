#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0260 (M066 release A, a natural WhatsApp chat).
#
# WHY THIS EXISTS: 0260 re-declares whatsapp_record_inbound, the one function every WhatsApp message and button runs
# through, and wraps the chat claim and settle of both bots. Every vitest suite mocks Supabase, so only a real
# Postgres proves that the seven earlier WhatsApp assert files still hold with it applied, that every ruling holds
# on real rows (whatsapp_natural_assert.sql: a call or a booking only on a clear yes to exactly that, STOP always
# wins, an unclear word never closes an application, one reply per turn, nothing lost, the switch off = as before),
# and, with TWO CONNECTIONS (ruling N20, whatsapp_natural_race.sql), that a message, a STOP, a claim and a settle at
# the same moment never lose a message, send two answers or deadlock.
#
# Order:
#   1. apply every migration BEFORE 0260;
#   2. hand screening_v2 to a role that is NOT a superuser (wa_migrator), then apply 0260 under that role,
#      twice (idempotency); check it ran as that role, off, and wrote nothing; then every later one;
#      0261 (release B, everyday times), among those, runs the same way: as wa_migrator, twice, off;
#   3. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   4. run the nine assert files (each one transaction, rolled back);
#   5. run the two-connection cases, both bots, then those of 0261: the dialler against a hold and against a tapped
#      time (committed);
#   6. apply 0261 once more beside a connection that holds one of its tables (N102): it waits with no lock in its hands.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly MIGRATION="0260"
readonly IMAGE="${WHATSAPP_NATURAL_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="whatsapp-natural-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[whatsapp-natural-%s] %s %s\n' "$MIGRATION" "$(date -u +%H:%M:%S)" "$*"; }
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
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-natural-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/whatsapp-natural-migrate.log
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
# 0260 runs under `set local role wa_migrator`, twice. The grant on auth.identities below only makes this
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
hand_to_migrator 'before 0260'
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select rolsuper from pg_roles where rolname = 'wa_migrator'")" = "f" ] \
  || { log 'ERROR: wa_migrator must not be a superuser.'; exit 1; }

apply_as_migrator() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 -c 'set local role wa_migrator' \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-natural-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed as the non-superuser migration role:"
    tail -30 /tmp/whatsapp-natural-migrate.log
    exit 1
  fi
}

log "applying $(basename "$TARGET") as the non-superuser migration role..."
apply_as_migrator "$TARGET"

log "applying $(basename "$TARGET") a second time, as the same role (idempotency)..."
apply_as_migrator "$TARGET"
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select pg_get_userbyid(proowner) from pg_proc where proname = 'whatsapp_natural_route'")" = "wa_migrator" ] \
  || { log 'ERROR: 0260 did not run as wa_migrator.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.whatsapp_control where natural_on")" = "0" ] \
  || { log 'ERROR: 0260 must ship with the natural chat switch off.'; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.whatsapp_chat_messages where awaiting")" = "0" ] \
  || { log 'ERROR: 0260 marked a message at apply time.'; exit 1; }

log "applying every migration after ${MIGRATION}..."
times=0
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" > "$MIGRATION" ]] || continue
  if [ "${n:0:4}" = "0261" ]; then
    log "applying $n as the non-superuser migration role, twice..."
    hand_to_migrator 'before 0261'
    apply_as_migrator "$f"
    apply_as_migrator "$f"
    times=$((times + 1))
  else
    apply "$f"
  fi
done
[ "$times" -eq 1 ] || { log "ERROR: expected exactly one 0261_*.sql, found $times."; exit 1; }
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from screening_v2.whatsapp_control where natural_times_on")" = "0" ] \
  || { log 'ERROR: 0261 must ship with everyday times off.'; exit 1; }
hand_to_migrator 'after every later migration'

log 'loading the Canary-0 fixture helpers...'
docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql

log 'running the Christy WhatsApp scenarios with 0260 applied...'
run_sql whatsapp_assert.sql

log 'running the Lexy WhatsApp scenarios with 0260 applied...'
run_sql whatsapp_lexy_assert.sql

log 'running the Call me now (tap) scenarios with 0260 applied...'
run_sql whatsapp_tap_assert.sql

log 'running the staff reply scenarios with 0260 applied...'
run_sql whatsapp_staff_reply_assert.sql

log 'running the simulation-fix scenarios with 0260 applied...'
run_sql whatsapp_sim_fixes_assert.sql

log 'running the Bot knowledge scenarios with 0260 applied...'
run_sql whatsapp_knowledge_assert.sql

log 'running the call booking scenarios...'
run_sql whatsapp_book_assert.sql

log 'running the natural chat scenarios...'
run_sql whatsapp_natural_assert.sql

log 'running the everyday times scenarios (0261)...'
sed -n '/^-- @helpers begin/,/^-- @helpers end/p' "$TESTS/whatsapp_natural_assert.sql" >/tmp/whatsapp-natural-helpers.sql
[ -s /tmp/whatsapp-natural-helpers.sql ] || { log 'ERROR: no helper part in whatsapp_natural_assert.sql.'; exit 1; }
sed '/^-- @helpers here/r /tmp/whatsapp-natural-helpers.sql' "$TESTS/whatsapp_natural_times_assert.sql" >/tmp/whatsapp-natural-times.sql
docker cp /tmp/whatsapp-natural-times.sql "$CTR:/tmp/whatsapp-natural-times.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/whatsapp-natural-times.sql

# ── N20: two connections ─────────────────────────────────────────────────────────────────────
# The first connection runs its step and holds its locks for HOLD seconds before it commits; the second starts its
# step in that time. race_check proves that the two really overlapped, then what must be true afterwards.
readonly HOLD=4
log 'loading the two-connection cases...'
docker cp /tmp/whatsapp-natural-helpers.sql "$CTR:/tmp/helpers.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/helpers.sql
run_sql whatsapp_natural_race.sql
run_sql whatsapp_natural_times_race.sql

# $1 key, $2 true for the first side, $3 seconds to hold, $4 the step function. The step and its note are separate transactions, so the
# note's row lock never orders the two sides.
side() {
  one <<SQL
\set ON_ERROR_STOP 1
select clock_timestamp() as began \gset
begin;
set local lock_timeout = '20s';
select _wn.$4('$1', $2) as v \gset
select pg_sleep($3);
select clock_timestamp() as ended \gset
commit;
select _wn.race_note('$1', $2, :'v'::jsonb, case when $2 then :'ended'::timestamptz else :'began'::timestamptz end);
SQL
}
one() { docker exec -i "$CTR" psql -U postgres -q -tA -v ON_ERROR_STOP=1 "$@"; }

# $1 prefix of the case functions ("" or "times_"), $2 key, $3 setup call.
run_case() {
  local pre="$1" k="$2" first held said
  one -c "select $3" </dev/null >/dev/null
  side "$k" true "$HOLD" "${pre}race_step" >/tmp/whatsapp-natural-a.log 2>&1 &
  first=$!
  held=0
  for _ in $(seq 1 60); do   # the first side did its step and sleeps with its locks held
    held="$(one -c "select count(*) from pg_stat_activity where state = 'active' and query like 'select pg_sleep(%' and pid <> pg_backend_pid()" </dev/null)"
    [ "$held" = "0" ] || break
    sleep 0.1
  done
  [ "$held" != "0" ] || { log "ERROR: $k, the first connection never held its locks:"; cat /tmp/whatsapp-natural-a.log; exit 1; }
  side "$k" false 0 "${pre}race_step" >/tmp/whatsapp-natural-b.log 2>&1 || { log "ERROR: $k, second connection:"; cat /tmp/whatsapp-natural-b.log; exit 1; }
  wait "$first" || { log "ERROR: $k, first connection:"; cat /tmp/whatsapp-natural-a.log; exit 1; }
  # into a variable first: inside log "$(...)" a failed check would not stop the script
  said="$(one -c "select _wn.${pre}race_check('$k', true)" </dev/null)" || { log "ERROR: $k, the check failed."; exit 1; }
  [ "$said" = "ok $k" ] || { log "ERROR: $k, the check said: $said"; exit 1; }
  log "$said"
  n=$((n + 1))
}

cases="$(one -c "select string_agg(c, ' ' order by o) from unnest(_wn.race_cases()) with ordinality x(c, o)" </dev/null)"
[ -n "$cases" ] || { log 'ERROR: no two-connection cases.'; exit 1; }
n=0
for bot in christy lexy; do
  for c in $cases; do
    run_case '' "$c/$bot" "_wn.race_setup('$c', '$bot')"
  done
done
[ "$n" -eq 24 ] || { log "ERROR: expected 24 two-connection cases, ran $n."; exit 1; }

cases="$(one -c "select string_agg(c, ' ' order by o) from unnest(_wn.times_race_cases()) with ordinality x(c, o)" </dev/null)"
n=0
for c in $cases; do
  run_case times_ "$c/times" "_wn.times_race_setup('$c')"
done
[ "$n" -eq 4 ] || { log "ERROR: expected 4 two-connection cases of 0261, ran $n."; exit 1; }

# ── N102: applying 0261 while the functions work ─────────────────────────────────────────────
# The sender writes whatsapp_messages and then wants whatsapp_threads; an inbound message the other way round. 0261 must
# wait for either without a lock in its hands, so nobody deadlocks; it gives back what it had between its tries; once it
# has all four tables it keeps them until its commit; and it gives up with nothing changed.
readonly F0261="$(echo "$MIG"/0261_*.sql)"
readonly FOUR="'screening_v2.whatsapp_messages'::regclass, 'screening_v2.whatsapp_threads'::regclass, 'screening_v2.whatsapp_control'::regclass, 'screening_v2.whatsapp_control_events'::regclass"
write_messages="update screening_v2.whatsapp_messages set led = led where id = (select id from screening_v2.whatsapp_messages order by id limit 1)"
write_threads="update screening_v2.whatsapp_threads set updated_at = updated_at where id = (select id from screening_v2.whatsapp_threads order by id limit 1)"
write_control="update screening_v2.whatsapp_control set updated_at = updated_at where control_key = 'default'"
hold_events='lock table screening_v2.whatsapp_control_events in row exclusive mode'
sleeping() { one -c "select count(*) from pg_stat_activity where state = 'active' and query like 'select pg_sleep(%' and pid <> pg_backend_pid()" </dev/null; }
trying() { one -c "select count(*) from pg_stat_activity where state = 'active' and query like '%in access exclusive mode nowait%' and pid <> pg_backend_pid()" </dev/null; }
until_one() { # $1 sleeping or trying, $2 what is missing when it never comes
  for _ in $(seq 1 80); do [ "$("$1")" = "0" ] || return 0; sleep 0.1; done
  log "ERROR: $2"; exit 1
}
# $1 first statement, $2 seconds to hold it, $3 second statement
worker() {
  one <<SQL
begin;
set local lock_timeout = '20s';
$1;
select pg_sleep($2);
$3;
commit;
SQL
}
lock_block() { sed -n '/^-- @locks begin/,/^-- @locks end/p' "$F0261"; }
[ -n "$(lock_block)" ] || { log 'ERROR: no lock part in 0261.'; exit 1; }

n=0
for order in messages_threads threads_messages; do
  a="write_${order%%_*}"; b="write_${order##*_}"
  worker "${!a}" 4 "${!b}" >/tmp/whatsapp-natural-a.log 2>&1 &
  first=$!
  until_one sleeping "$order: the worker never held its table."
  (apply_as_migrator "$F0261") >/tmp/whatsapp-natural-b.log 2>&1 &
  second=$!
  until_one trying "$order: 0261 never waited."
  [ "$(sleeping)" != "0" ] || { log "ERROR: $order: the two did not overlap."; exit 1; }
  wait "$first" || { log "ERROR: $order, the worker:"; cat /tmp/whatsapp-natural-a.log; exit 1; }
  wait "$second" || { log "ERROR: $order, 0261:"; cat /tmp/whatsapp-natural-b.log; exit 1; }
  log "ok N102 $order: the worker went on, then 0261 was applied"
  n=$((n + 1))
done

# The table it asks for last is busy, so every try takes the other three first: others must be able to write them.
worker "$hold_events" 8 'select 1' >/tmp/whatsapp-natural-a.log 2>&1 &
first=$!
until_one sleeping 'given_back: the worker never held its table.'
(apply_as_migrator "$F0261") >/tmp/whatsapp-natural-b.log 2>&1 &
second=$!
until_one trying 'given_back: 0261 never waited.'
for i in $(seq 1 8); do
  one -c "begin; set local lock_timeout = '1s'; $write_messages; $write_threads; $write_control; commit" </dev/null >/tmp/whatsapp-natural-c.log 2>&1 \
    || { log "ERROR: given_back, write $i did not pass between the tries:"; cat /tmp/whatsapp-natural-c.log; exit 1; }
done
[ "$(trying)" != "0" ] && [ "$(sleeping)" != "0" ] || { log 'ERROR: given_back: 0261 was not waiting during the writes.'; exit 1; }
wait "$first" || { log 'ERROR: given_back, the worker:'; cat /tmp/whatsapp-natural-a.log; exit 1; }
wait "$second" || { log 'ERROR: given_back, 0261:'; cat /tmp/whatsapp-natural-b.log; exit 1; }
log 'ok N102 given_back: eight writes to the other three tables passed between its tries'
n=$((n + 1))

# After the block the four locks are held until the commit, no longer and no shorter.
{ echo 'begin;'; lock_block
  echo "select 'held ' || count(distinct relation) from pg_locks where pid = pg_backend_pid() and granted and mode = 'AccessExclusiveLock' and relation in ($FOUR);"
  echo 'select pg_sleep(4);'; echo 'commit;'; } | one >/tmp/whatsapp-natural-a.log 2>&1 &
first=$!
until_one sleeping 'kept: the block never ended.'
for t in messages threads control control_events; do
  if one -c "begin; lock table screening_v2.whatsapp_$t in access share mode nowait; commit" </dev/null >/tmp/whatsapp-natural-c.log 2>&1; then
    log "ERROR: kept: whatsapp_$t was free before the commit."; exit 1
  fi
  grep -q 'could not obtain lock' /tmp/whatsapp-natural-c.log || { log 'ERROR: kept:'; cat /tmp/whatsapp-natural-c.log; exit 1; }
done
wait "$first" && grep -q '^held 4$' /tmp/whatsapp-natural-a.log || { log 'ERROR: kept:'; cat /tmp/whatsapp-natural-a.log; exit 1; }
# Free again after the commit. Autovacuum may hold one of them for a moment, so the same lock is tried for about five seconds.
for i in $(seq 1 50); do
  if one -c "begin; lock table screening_v2.whatsapp_messages, screening_v2.whatsapp_threads, screening_v2.whatsapp_control, screening_v2.whatsapp_control_events in access exclusive mode nowait; commit" </dev/null >/tmp/whatsapp-natural-c.log 2>&1; then break; fi
  [ "$i" -lt 50 ] || { log 'ERROR: kept: the four tables were not free after the commit:'; cat /tmp/whatsapp-natural-c.log; exit 1; }
  sleep 0.1
done
log 'ok N102 kept: all four until the commit'
n=$((n + 1))

# It gives up (here after one second) with a clear error.
worker "$hold_events" 4 'select 1' >/tmp/whatsapp-natural-a.log 2>&1 &
first=$!
until_one sleeping 'gives_up: the worker never held its table.'
if { echo 'begin;'; lock_block | sed 's/45 seconds/1 second/g'; echo 'commit;'; } | one >/tmp/whatsapp-natural-b.log 2>&1; then
  log 'ERROR: gives_up: it did not give up.'; exit 1
fi
grep -q 'Nothing was changed; apply it again' /tmp/whatsapp-natural-b.log || { log 'ERROR: gives_up:'; cat /tmp/whatsapp-natural-b.log; exit 1; }
wait "$first" || { log 'ERROR: gives_up, the worker:'; cat /tmp/whatsapp-natural-a.log; exit 1; }
log 'ok N102 gives_up'
n=$((n + 1))
[ "$n" -eq 5 ] || { log "ERROR: expected 5 lock cases, ran $n."; exit 1; }

log 'PASS'
