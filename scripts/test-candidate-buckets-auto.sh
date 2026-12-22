#!/usr/bin/env bash
# Migration 0228 (buckets that fill themselves) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: the real auth schema, never stubs.
#
# app/supabase/tests/candidate_buckets_auto_assert.sql, one rolled-back transaction: posture of every new and
# re-declared function, the rule cleaned and refused, the people worked out at read time, presets that roll with
# the India day, the owner's scope now (paused, stale), hand edits refused, the id reader equal to the page,
# masking for a shared interviewer and viewer, notifications without evaluation, the 100 bucket limit, kind and
# rule fixed, and erasure.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"

log() { printf '[candidate-buckets-auto] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0228 assertions against the complete schema...'
psql_q < "$TESTS/candidate_buckets_auto_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_ba'")" = 0 ] \
  || fail 'the assert file left its _ba schema behind'
[ "$(psql_v "select count(*) from screening_v2.candidate_buckets where name in ('New this month', 'The hundredth')")" = 0 ] \
  || fail 'the assert file left buckets behind'
log 'PASS'
