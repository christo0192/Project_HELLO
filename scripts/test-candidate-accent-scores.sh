#!/usr/bin/env bash
# Migration 0245 (the accent listening result of a TA-pending candidate) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain: the real auth schema,
# never stubs.
#
# app/supabase/tests/candidate_accent_scores_assert.sql, one rolled-back transaction: posture, the table's checks,
# the inputs (TA pending only, consent-bound and ready legs only, at most six, the key, truncated), the claim
# (compare-and-set, due rules, three tries) and the store (advisory lock, fixed lists, refused, gone), and erasure.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"

log() { printf '[candidate-accent-scores] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0245 assertions against the complete schema...'
psql_q < "$TESTS/candidate_accent_scores_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_as'")" = 0 ] \
  || fail 'the assert file left its _as schema behind'
[ "$(psql_v "select count(*) from screening_v2.candidates where email like 'as.%@example.test'")" = 0 ] \
  || fail 'the assert file left its candidates behind'

log 'PASS: accent scores posture, inputs, claim, store and erasure'
