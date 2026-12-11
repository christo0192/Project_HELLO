#!/usr/bin/env bash
# Migration 0192 (M045 S4) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_work_probe_assert.sql proves the work probe:
#   * the frame (STABLE, SECURITY DEFINER, pinned search_path, service_role only) and the shape;
#   * parity, key by key, in every fixture state: probe false => the real claim or sweep, run at
#     the same instant, returns nothing and changes nothing; true where it acts;
#   * a call with work in every key writes nothing;
#   * on a production-shaped fixture it makes no sequential scan of job_queue, call_sessions or
#     phone_call_attempts, and the one 0192 index is what keeps the attempt-link read small.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-work-probe] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0192 work probe assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_work_probe_assert.sql"

log 'PASS: every work_probe key matches its claim in every state, it writes nothing and reads indexes'
