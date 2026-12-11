#!/usr/bin/env bash
# Candidates list read model assertions (migration 0188, M045 S9) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied
# the complete migration chain: never use stubs.
#
# Covers the posture of candidate_list_facts / _dirty / _cube (RLS, grants), the
# backfill, every dirty trigger (marks on a listed change, nothing on any other),
# a failing mark that cannot fail its source write, claim / apply / release with
# the lease and the older-claim guard, a burst of 1,000 marks drained in bounded
# batches, the incremental cube against a GROUP BY, the drift check and the
# search fold. The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[candidate-list-facts] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running Candidates list read model assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/candidate_list_facts_assert.sql"

log 'PASS: posture, backfill, triggers, claim / apply / release, burst, cube, drift and search'
