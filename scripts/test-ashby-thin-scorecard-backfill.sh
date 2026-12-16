#!/usr/bin/env bash
# Migration 0204 (request 2A, the thin-call scorecard backfill's read-only list) run inside
# scripts/supabase-test.sh's already-started local Supabase stack, which has applied the complete
# migration chain: never stubs.
#
# app/supabase/tests/ashby_thin_scorecard_backfill_assert.sql proves the posture (service_role only; PUBLIC,
# anon and authenticated refused, also by a real call), the rule (a thin call with a verdict and no card is
# listed with the session of its newest assessment; each exclusion has its own link that is left out), the
# scope (paused mappings only when asked) and the count fields, the order (paused first, then oldest) and the
# limit (the canary of one), and that a call writes nothing and a carded link is never listed again. One
# transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[ashby-thin-scorecard-backfill] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0204 thin-call scorecard backfill assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_thin_scorecard_backfill_assert.sql"

log 'PASS: the list posture, rule, exclusions, scope, order and limit'
