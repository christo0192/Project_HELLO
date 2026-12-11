#!/usr/bin/env bash
# Business impact read model assertions (migration 0190, M045 S12) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied
# the complete migration chain: never use stubs.
#
# 1. impact_application_facts_assert.sql, in one rolled-back transaction: posture,
#    the facts columns = the view's, trigger coverage from the view's own
#    dependencies, the 22-application impact fixture stored exactly, v2 = v1 over
#    every window, job, flag, clock, selector, scope and page, every source table's
#    marks (and none for unread columns), a failing mark that cannot fail its write,
#    compare / mark_drift, poison isolation and back-off, a burst, health, the
#    backfill and the privilege proof.
# 2. TWO SESSIONS (the single-transaction file cannot show them):
#    a. a writer whose key already holds a free mark relies on it: while the writer
#       is open the refresh passes over the mark; after the commit it takes it;
#    b. a writer whose key's mark a refresh is consuming never waits for that
#       refresh: it writes its own mark, which survives the refresh;
#    c. a second refresh while one runs answers `busy` at once, never waiting.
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

log 'Running Business impact read model assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/impact_application_facts_assert.sql"

# The fixture candidate (made-up), and the marks of its key.
readonly X='7f120000-0000-4000-8000-000000000001'
marks_x() { psql_v "select count(*) from screening_v2.impact_application_dirty where kind = 'candidate' and ref_id = '$X'"; }
drain() {
  for _ in $(seq 1 200); do
    [ "$(psql_v "select screening_v2.impact_facts_refresh(1000)->>'claimed'")" = 0 ] && return 0
  done
  fail 'the drain did not finish'
}
cleanup() {
  psql_v "delete from screening_v2.candidates where id = '$X'" >/dev/null || true
  psql_v "delete from screening_v2.impact_application_dirty where kind = 'candidate' and ref_id = '$X'" >/dev/null || true
}
trap cleanup EXIT

log 'Two sessions: draining what the stack already marked...'
drain
psql_v "insert into screening_v2.candidates (id, name, status) values ('$X', 'impact race fixture', 'queued')" >/dev/null
[ "$(marks_x)" = 1 ] || fail 'a new candidate does not hold exactly one mark'
drain

# ── a. a held mark is not consumed before its writer commits ────────────────
log 'a. a free mark held by an open writer is passed over...'
psql_v "update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'" >/dev/null
[ "$(marks_x)" = 1 ] || fail 'the block did not leave exactly one free mark'
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; update screening_v2.candidates set decision_use_blocked_at = null where id = '$X'; select pg_sleep(6); commit;" \
  >/dev/null 2>&1 &
writer=$!
for _ in $(seq 1 50); do
  [ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(6)%' and wait_event = 'PgSleep'")" -ge 1 ] && break
  sleep 0.1
done
[ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(6)%' and wait_event = 'PgSleep'")" -ge 1 ] \
  || fail 'the writer never reached its open transaction'
[ "$(marks_x)" = 1 ] || fail 'the writer added a second mark although a free one existed'
during="$(psql_v "select screening_v2.impact_facts_refresh(1000)->>'claimed'")"
[ "$during" = 0 ] || fail "the refresh took a mark its writer still holds (claimed $during)"
[ "$(marks_x)" = 1 ] || fail 'the held mark is gone before its writer committed'
wait "$writer" || fail 'the writer failed'
after="$(psql_v "select screening_v2.impact_facts_refresh(1000)->>'claimed'")"
[ "$after" = 1 ] || fail "after the commit the refresh did not take the mark (claimed $after)"
[ "$(marks_x)" = 0 ] || fail 'the mark survived its refresh'

# ── b. a writer never waits for a refresh that is consuming its key's mark ──
log 'b. a writer never waits for a refresh, and its own mark survives it...'
psql_v "update screening_v2.candidates set decision_use_blocked_at = now() where id = '$X'" >/dev/null
[ "$(marks_x)" = 1 ] || fail 'the block did not leave exactly one free mark'
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; select screening_v2.impact_facts_refresh(1000); select pg_sleep(5); commit;" >/dev/null 2>&1 &
refresher=$!
for _ in $(seq 1 50); do
  [ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(5)%' and wait_event = 'PgSleep'")" -ge 1 ] && break
  sleep 0.1
done
[ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(5)%' and wait_event = 'PgSleep'")" -ge 1 ] \
  || fail 'the refresh never reached its open transaction'
t0="$(ms_now)"
psql_v "update screening_v2.candidates set decision_use_blocked_at = null where id = '$X'" >/dev/null
t1="$(ms_now)"
[ $((t1 - t0)) -lt 2500 ] || fail "the writer waited $((t1 - t0)) ms for the refresh"
wait "$refresher" || fail 'the refresh failed'
[ "$(marks_x)" = 1 ] || fail "the writer's own mark did not survive the refresh that consumed the old one"
drain

# ── c. a second refresh while one runs is busy, at once ─────────────────────
log 'c. a second refresh while one holds the lock answers busy without waiting...'
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; select pg_advisory_xact_lock(hashtext('screening_v2.impact_facts_refresh')); select pg_sleep(5); commit;" \
  >/dev/null 2>&1 &
holder=$!
for _ in $(seq 1 50); do
  [ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(5)%' and wait_event = 'PgSleep'")" -ge 1 ] && break
  sleep 0.1
done
t0="$(ms_now)"
busy="$(psql_v "select screening_v2.impact_facts_refresh(10)->>'busy'")"
t1="$(ms_now)"
wait "$holder" || fail 'the lock holder failed'
[ "$busy" = true ] || fail "the second refresh did not answer busy ($busy)"
[ $((t1 - t0)) -lt 2500 ] || fail "the second refresh waited $((t1 - t0)) ms"

log 'PASS: posture, coverage, parity, marks, repair, refresh and the three two-session properties'
