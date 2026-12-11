#!/usr/bin/env bash
# Migration 0181 (M045 S2) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_indexes_assert.sql proves the two partial indexes:
#   * idx_job_queue_completed_at serves reap_completed_jobs (0038): on a production-shaped
#     job_queue, `explain` of the reap's statement reads the victims through it with no
#     sequential scan, and the real function makes no sequential scan of job_queue with it (and
#     one without it) while returning the same result and leaving the same rows;
#   * idx_ashby_progress_runs_open_backfill serves the open-backfill checks of
#     claim_ashby_progress_due, record_ashby_progress_run, start_ashby_progress_backfill and
#     ashby_progress_overview (0139), with no backfill open and with one open, the same way.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-indexes] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0181 index assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_indexes_assert.sql"

log 'PASS: the reap and the open-backfill checks read their partial indexes, with unchanged results'
