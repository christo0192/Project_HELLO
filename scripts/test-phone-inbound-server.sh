#!/usr/bin/env bash
# Migration 0258 (M065, the inbound call server) on a database that has applied the chain.
#
# 1. app/supabase/tests/m065_server_assert.sql: every rule, one session, rolled back.
# 2. The races, with REAL separate sessions: one claim for two callers, the same claim for the two askers of
#    one call, nobody waits longer than the lock limit, a release that comes too early, the sweep and the
#    worker's "may I sleep" beside a claim. The table is emptied again at the end.
#
# By default it uses the started local Supabase stack. Another Postgres: M065_PSQL="psql -h ... -U postgres -d x".
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
read -r -a PSQL <<< "${M065_PSQL:-docker exec -i $SUPABASE_DB_CONTAINER psql -U postgres -d postgres}"
WORK="$(mktemp -d)"
readonly WORK
readonly A='00000000-0000-4000-8000-00000000000a' B='00000000-0000-4000-8000-00000000000b'
readonly T="'2027-03-01T05:30:00Z'::timestamptz"

log() { printf '[phone-inbound-server] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
sql() { "${PSQL[@]}" -X -q -t -A -v ON_ERROR_STOP=1 | tr -d '\r'; }
q() { printf '%s\n' "$1" | sql; }
cleanup() { touch "$WORK/go"; wait || true; q 'delete from screening_v2.phone_inbound_server where machine_id is not null;' >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

take() { printf "screening_v2.phone_inbound_server_take('%s', %s)" "$1" "${2:-$T}"; }
# A machine that sleeps and is free.
fresh() {
  q "delete from screening_v2.phone_inbound_server where machine_id is not null;
     insert into screening_v2.phone_inbound_server (machine_id, boot_id, phase, phase_at, updated_at)
     values ('aaaaaa1', 'b0000001', 'suspended', $T - interval '1 hour', $T);" >/dev/null
}
# hold <commit|rollback> <sql>: runs it in a session of its own, whose transaction stays open until released.
hold() {
  local end="$1" statement="$2"
  rm -f "$WORK/go"
  {
    printf 'begin;\nselect %s;\nselect pg_advisory_xact_lock(65);\n' "$statement"
    while [ ! -e "$WORK/go" ]; do sleep .05; done
    printf '%s;\n' "$end"
  } | sql > "$WORK/hold" 2>&1 &
  HOLDER=$!
  for _ in $(seq 1 200); do
    [ "$(q "select count(*) from pg_locks where locktype = 'advisory' and objid = 65 and granted;")" = 1 ] && return 0
    sleep .05
  done
  touch "$WORK/go"
  fail "the holding session never got that far: $(cat "$WORK/hold")"
}
released() { touch "$WORK/go"; wait "$HOLDER" || fail "the holding session failed: $(cat "$WORK/hold")"; }
claimed_by() { q 'select coalesce(string_agg(claim_call_uuid, $$,$$), $$-$$) from screening_v2.phone_inbound_server;'; }
is() { [ "$2" = "$3" ] || fail "$1: expected '$3', got '$2'"; log "ok: $1"; }

[ "$(q 'select count(*) from screening_v2.phone_inbound_server;')" = 0 ] || fail 'the table is not empty; this is not a test database'

log 'the rules...'
sql < app/supabase/tests/m065_server_assert.sql

log 'the races...'
# A session of its own needs up to a second to connect, so a waiter measures its own wait.
timed() { printf "select clock_timestamp() as t0 \\\\gset\nselect %s;\nselect clock_timestamp() - :'t0' < interval '%s';\n" "$1" "$2" | sql | paste -sd ' '; }

fresh; hold commit "$(take $A)"
is 'a second caller waits no longer than the lock limit, and gets no' "$(timed "$(take $B)" '1 second')" 'f t'
released; is 'the first caller has it' "$(claimed_by)" "$A"

fresh; hold commit "$(take $A)"
is 'the second asker of the SAME call is refused only while the first is still writing' "$(timed "$(take $A)" '1 second')" 'f t'
released; is 'and has it as soon as that is written' "$(q "select $(take $A);")" 't'

fresh; hold rollback "$(take $A)"; released
is 'a claim that was rolled back leaves the machine free' "$(q "select $(take $B);")" 't'

fresh; hold commit "$(take $A)"
q "select screening_v2.phone_inbound_server_release('$A');" >/dev/null || true
released
is 'a release before the claim is written changes nothing...' "$(claimed_by)" "$A"
is '...nobody gets the machine for 20 seconds...' "$(q "select $(take $B "$T + interval '19 seconds'");")" 'f'
is '...and then the next caller does, with no sweep' "$(q "select $(take $B "$T + interval '21 seconds'");")" 't'

fresh; hold commit "$(take $A)"
is 'the sweep passes by a row that is being claimed' \
  "$(timed "screening_v2.phone_inbound_server_sweep('[{\"id\":\"aaaaaa1\",\"state\":\"started\"}]', 'suspend', $T, $T)" '1 second')" '[] t'
released; is 'and the claim stands' "$(claimed_by)" "$A"

fresh; hold commit "$(take $A)"
sleeping="$(q "select screening_v2.phone_inbound_server_post('aaaaaa1', 'b0000001', 'ask_sleep', null, null, $T)->>'sleep';" 2>&1 || true)"
case "$sleeping" in *'lock timeout'*) ;; *) fail "ask_sleep beside a claim: $sleeping" ;; esac
released
is 'the worker that asked to sleep beside a claim gets the claim' \
  "$(q "select r->>'sleep', r->'claim'->>'call_uuid' from screening_v2.phone_inbound_server_post('aaaaaa1', 'b0000001', 'ask_sleep', null, null, $T) r;")" "false|$A"

readonly ROUNDS="${M065_RACE_ROUNDS:-15}"
for i in $(seq 1 "$ROUNDS"); do
  fresh
  # Each session waits for the same instant, so the two really meet.
  at="$(q "select clock_timestamp() + interval '1200 milliseconds';")"
  for who in "$A" "$B"; do
    printf "select pg_sleep(greatest(0, extract(epoch from '%s'::timestamptz - clock_timestamp()))) is null;\nselect %s;\n" "$at" "$(take "$who")" \
      | sql > "$WORK/$who" 2>&1 &
  done
  wait
  got="$(tail -qn 1 "$WORK/$A" "$WORK/$B" | sort | paste -sd ' ')"
  [ "$got" = 'f t' ] || fail "free race $i: $got"
done
log "ok: $ROUNDS free races, always exactly one caller"
log 'PASS'
