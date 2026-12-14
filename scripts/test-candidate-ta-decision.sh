#!/usr/bin/env bash
# Migration 0198 (the TA decision on the Candidates list) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/candidate_ta_decision_assert.sql proves the rule (candidate_ta_decisions: archived at
# any stage is rejected, hired or past the job's Hello Christy stage is accepted, anything else tracked is
# pending, an application the progress worker does not cover is untracked, the scored session's
# application decides, reached first through its phone engagement), the parsing of the query's `ta`
# (22023), the refresher's apply_v3 and the column's checks, the dirty marks and the source stamp of the
# progress table, and the TA filter and the TA group of the server-side list reads. One transaction,
# rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[candidate-ta-decision] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0198 TA decision assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/candidate_ta_decision_assert.sql"

log 'PASS: the TA decision rule, its writes, its freshness, the filter and the TA group'
