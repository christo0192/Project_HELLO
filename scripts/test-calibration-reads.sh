#!/usr/bin/env bash
# Migration 0206 (the Calibration page reads) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/calibration_reads_assert.sql proves the posture (service-role only), the agreement
# mapping (agree, disagree, borderline, withdrawn never a TA reject, pending), the population (a sync
# row, the 0198 fences, the facts version, the owner's scope), the filters and paging, a list row with no
# TA free text, the facets, the detail and the candidate card read. One transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[calibration-reads] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0206 Calibration reads assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/calibration_reads_assert.sql"

log 'PASS: agreement mapping, population fences, owner scope, filters, rows, facets, detail and candidate card'
