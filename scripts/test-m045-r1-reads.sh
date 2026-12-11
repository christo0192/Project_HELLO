#!/usr/bin/env bash
# Migration 0185 (M045 S13) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_r1_reads_assert.sql proves:
#   * idx_interview_rounds_created_at_id serves the R1 queue's page statements (All both ways,
#     Reviewed and an interviewer's All, newest first) on a 20,000-round queue, as `explain` shows
#     after ANALYZE; In progress answers the right page with a bounded plan;
#   * r1_queue_search answers every view on both review-mark paths, who-sees-what, dry runs and the
#     lapse instant exactly as the queue's PostgREST filters do today, and its name match is a
#     case-folded superset of the JavaScript match (no accent folding, literal wildcards);
#   * candidate_session_word_counts counts the candidate's words with the TypeScript split rule on
#     awkward strings (runs of spaces, newlines, empty turns, non-Latin text, every JavaScript
#     whitespace character and three that are not), skips gate turns and other candidates.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-r1-reads] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0185 R1 reads assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_r1_reads_assert.sql"

log 'PASS: the queue reads its index, the search and the word counts answer as the API does today'
