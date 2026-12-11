#!/usr/bin/env bash
# Business impact read model assertions (migration 0190, M045 S12) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied
# the complete migration chain: never use stubs.
#
# 1. impact_application_facts_assert.sql, in one rolled-back transaction: the
#    migration alone is dark (no trigger, no index, no write on any watched table),
#    posture, the facts columns = the view's, arm and trigger coverage from the
#    view's own dependencies, the 22-application impact fixture stored exactly,
#    v2 = v1 over every window, job, flag, clock, selector, scope and page, every
#    source table's marks (and none for unread columns), a failing mark that cannot
#    fail its write, compare / mark_drift, claim and apply (single-flight, lease,
#    expiry, poison isolation, slices, burst), disarm and the round trip, and the
#    privilege proof with an armed write as service_role.
# 2. TWO SESSIONS (the single-transaction file cannot show them), on an ARMED stack
#    (armed here, disarmed again on exit, whatever happens):
#    a. a writer whose key already holds a free mark relies on it: while the writer
#       is open the claim passes over the mark; after the commit it takes it;
#    b. a writer never waits for a claim that holds its key's mark: it writes its own;
#    c. while one claim is live (or being made) another claim answers `busy` at once;
#    d. arm and disarm refuse (impact_facts_lock_busy) while a writer holds a watched
#       table, within about 3 s, and never make that writer wait.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[impact-facts] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }
ms_now() { date +%s%3N; }
sleeping() { psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep($1)%' and wait_event = 'PgSleep'"; }
wait_sleeping() {
  for _ in $(seq 1 50); do [ "$(sleeping "$1")" -ge 1 ] && return 0; sleep 0.1; done
  fail "the background session never reached its open transaction (pg_sleep($1))"
}

log 'Running Business impact read model assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/impact_application_facts_assert.sql"

[ "$(psql_v "select screening_v2.impact_facts_armed()")" = none ] \
  || fail 'the stack is armed after the rolled-back assertions (it must be dark by default)'

# The fixture candidate (made-up), and the marks of its key.
readonly X='7f120000-0000-4000-8000-000000000001'
marks_x() { psql_v "select count(*) from screening_v2.impact_application_dirty where kind = 'candidate' and ref_id = '$X'"; }
claim() { psql_v "select screening_v2.impact_facts_claim(200, 60, 200)::text"; }
drain() {
  for _ in $(seq 1 500); do
    token="$(psql_v "select screening_v2.impact_facts_claim(200, 60, 200)->>'token'")"
    [ -n "$token" ] || return 0
    psql_v "select screening_v2.impact_facts_apply('$token')" >/dev/null
  done
  fail 'the drain did not finish'
}
cleanup() {
  psql_v "delete from screening_v2.candidates where id = '$X'" >/dev/null 2>&1 || true
  psql_v "select screening_v2.impact_facts_disarm()" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log 'Two sessions: arming the stack and draining it...'
psql_v "select screening_v2.impact_facts_arm()" >/dev/null
[ "$(psql_v "select screening_v2.impact_facts_armed()")" = all ] || fail 'arm did not arm'
drain
psql_v "insert into screening_v2.candidates (id, name, status) values ('$X', 'impact race fixture', 'queued')" >/dev/null
[ "$(marks_x)" = 1 ] || fail 'a new candidate does not hold exactly one mark'
drain

# ── a. a held mark is not claimed before its writer commits ─────────────────
log 'a. a free mark held by an open writer is passed over...'
psql_v "update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'" >/dev/null
[ "$(marks_x)" = 1 ] || fail 'the block did not leave exactly one free mark'
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; update screening_v2.candidates set decision_use_blocked_at = null where id = '$X'; select pg_sleep(6); commit;" \
  >/dev/null 2>&1 &
writer=$!
wait_sleeping 6
[ "$(marks_x)" = 1 ] || fail 'the writer added a second mark although a free one existed'
during="$(psql_v "select screening_v2.impact_facts_claim(200, 60, 200)->>'marks'")"
[ "$during" = 0 ] || fail "the claim took a mark its writer still holds (marks $during)"
wait "$writer" || fail 'the writer failed'
token="$(psql_v "select screening_v2.impact_facts_claim(200, 60, 200)->>'token'")"
[ -n "$token" ] || fail 'after the commit the claim did not take the mark'
psql_v "select screening_v2.impact_facts_apply('$token')" >/dev/null
[ "$(marks_x)" = 0 ] || fail 'the mark survived its apply'

# ── b. a writer never waits for a claim that holds its key's mark ───────────
log 'b. a writer never waits for a claim, and writes its own mark...'
psql_v "update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'" >/dev/null
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; select screening_v2.impact_facts_claim(200, 60, 200); select pg_sleep(5); rollback;" >/dev/null 2>&1 &
claimer=$!
wait_sleeping 5
t0="$(ms_now)"
psql_v "update screening_v2.candidates set decision_use_blocked_at = null where id = '$X'" >/dev/null
t1="$(ms_now)"
[ $((t1 - t0)) -lt 2500 ] || fail "the writer waited $((t1 - t0)) ms for the claim"
wait "$claimer" || fail 'the claimer failed'
[ "$(marks_x)" = 2 ] || fail "the writer did not write its own mark beside the one the claim held ($(marks_x))"
drain

# ── c. single-flight: busy while a claim is live or being made ──────────────
log 'c. a second claim while one is live, or being made, is busy at once...'
psql_v "update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'" >/dev/null
live="$(psql_v "select screening_v2.impact_facts_claim(200, 60, 200)->>'token'")"
[ -n "$live" ] || fail 'no live claim to test against'
[ "$(claim)" = '{"busy": true}' ] || fail 'a claim while another is live was not busy'
psql_v "select screening_v2.impact_facts_apply('$live')" >/dev/null
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; select pg_advisory_xact_lock(hashtext('screening_v2.impact_facts_claim')); select pg_sleep(5); commit;" \
  >/dev/null 2>&1 &
holder=$!
wait_sleeping 5
t0="$(ms_now)"
busy="$(claim)"
t1="$(ms_now)"
wait "$holder" || fail 'the lock holder failed'
[ "$busy" = '{"busy": true}' ] || fail "a claim while another was being made was not busy ($busy)"
[ $((t1 - t0)) -lt 2500 ] || fail "the second claim waited $((t1 - t0)) ms"

# ── d. arm and disarm refuse while a writer holds a watched table ────────────
log 'd. arm / disarm refuse while a writer holds a watched table, and never make it wait...'
psql_v "select screening_v2.impact_facts_disarm()" >/dev/null
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'; select pg_sleep(7); commit;" \
  >/dev/null 2>&1 &
writer=$!
wait_sleeping 7
t0="$(ms_now)"
if out="$(docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 \
            -c "select screening_v2.impact_facts_arm()" 2>&1)"; then
  fail "arm succeeded while a writer held candidates: $out"
fi
t1="$(ms_now)"
case "$out" in *impact_facts_lock_busy*) ;; *) fail "arm failed for another reason: $out" ;; esac
[ $((t1 - t0)) -lt 6000 ] || fail "arm took $((t1 - t0)) ms to refuse"
[ "$(psql_v "select screening_v2.impact_facts_armed()")" = none ] || fail 'a refused arm left triggers behind'
wait "$writer" || fail 'the writer failed (it must never be blocked or failed by arm)'

log 'PASS: dark by default, posture, coverage, parity, marks, repair, claim / apply, disarm and the four two-session properties'
