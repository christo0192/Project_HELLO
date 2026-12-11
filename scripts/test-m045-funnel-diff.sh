#!/usr/bin/env bash
# Migration 0184 (M045 S6) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_funnel_diff_assert.sql proves refresh_funnel_rollup_diff:
#   * parity: from empty tables, and after an insert, updates and a delete in the source rows, the
#     diff leaves funnel_stage_daily and funnel_stage_daily_job value for value as
#     refresh_funnel_rollup leaves them from the same state;
#   * no write when nothing changed: a diff after a rebuild, and a diff after a diff, report
#     changed = 0, do not stamp the heartbeat, and insert, update and delete no row of the three
#     tables (this transaction's own row counters, and every row's ctid and xmin, unchanged);
#   * rows older than the window are left alone; the lock is refresh_funnel_rollup's; the diff is
#     service-role only and its job helper owner-only.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-funnel-diff] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0184 funnel diff assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_funnel_diff_assert.sql"

log 'PASS: the diff matches the rebuild and writes nothing when nothing changed'
