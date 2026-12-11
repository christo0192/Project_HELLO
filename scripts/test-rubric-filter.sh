#!/usr/bin/env bash
# Migration 0183 (M045 rubric filter) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/rubric_filter_assert.sql proves the three read-only scorecard functions:
#   * assessment_rubric maps each metric result by configMetricId within the assessment's own
#     scorecard version only (two roles sharing metric keys never cross; another version's id is
#     never mapped); not-enough-evidence, string and fractional scores are null; five-point
#     (pre-0093) and schema_version 1 rows are NULL;
#   * assessment_rubrics answers per id and refuses more than 500 ids;
#   * role_rubric_metrics lists the active metrics, then the retired ones from their newest version;
#   * EXECUTE is service_role only; each function is STABLE, SECURITY INVOKER, search_path pinned.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[rubric-filter] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0183 rubric filter assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/rubric_filter_assert.sql"

log 'PASS: rubric ratings map within their own scorecard version, with service_role-only grants'
