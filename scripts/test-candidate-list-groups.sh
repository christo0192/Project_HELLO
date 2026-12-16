#!/usr/bin/env bash
# Migration 0207 (the eight status groups and the date filters of the Candidates list) run inside
# scripts/supabase-test.sh's already-started local Supabase stack, which has applied the complete
# migration chain: never stubs. app/supabase/tests/candidate_list_groups_assert.sql proves where an
# application stands, the checks and writes, the freshness marks, the India-day edges, and that the
# groups add up to the list total. One transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[candidate-list-groups] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0207 group and date assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/candidate_list_groups_assert.sql"

log 'PASS: the groups, their sum, the date filters and their freshness'
