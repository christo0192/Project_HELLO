#!/usr/bin/env bash
# Migration 0205 (the TA feedback store for bot calibration) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/ashby_ta_feedback_assert.sql proves the posture (RLS on, nothing for anon or
# authenticated, every function service-role only), the coverage rule (a succeeded Christy scorecard,
# 0198's fences), the canary cap as a total, the lease, gone marking only after a complete read, change
# detection that never re-reads an erroring link before its backoff, one copy of a person's notes per
# HIKU candidate, the private-note switch, the refusals, erasure and purge. One transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[ashby-ta-feedback] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0205 TA feedback store assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_ta_feedback_assert.sql"

log 'PASS: coverage, cap, lease, gone marking, change detection, notes per candidate, erasure and purge'
