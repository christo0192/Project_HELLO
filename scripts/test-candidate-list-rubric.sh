#!/usr/bin/env bash
# Migration 0194 (M045 S10b) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/candidate_list_rubric_assert.sql proves the rubric filter of the server-side
# Candidates list: the stored rubric column is in no index and the new helpers are executable by no API
# role; the refresher's apply writes the rubric, refuses one that is not an object and writes nothing
# for an unchanged one; a re-scored assessment marks its candidate and changes the source stamp; the
# ticks' bounds (22023); the filter's meaning (the agent's own rubric, ticks on one metric any, several
# metrics all, a null level and an earlier definition never); the Rubric group's counts over the scope
# only; and a scorecard edit (a new active version whose rubric text for one metric differs) read on the
# very next call, with no refresher pass and no dirty mark. One transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[candidate-list-rubric] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0194 rubric assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/candidate_list_rubric_assert.sql"

log 'PASS: the stored rubric, its writes, the ticks, the Rubric group and a scorecard edit read at once'
