#!/usr/bin/env bash
# Migration 0193 (M045 S5b) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_phone_probe_assert.sql proves the phone part of the work probe:
#   * the frame (STABLE, SECURITY DEFINER, pinned search_path, service_role only) and the shape;
#     work_probe answers the phone key exactly as work_probe_phone, only when asked;
#   * the halt switch and the test gate as phone_due_gate reads them; due_exists state by state;
#   * parity, key by key, against the real phone functions in every fixture state: probe false =>
#     the function, run at the same instant, finds nothing and changes nothing; true where it acts;
#   * release_phone_sweep releases only the caller's own lease;
#   * it writes nothing; on a production-shaped fixture it makes no sequential scan of
#     phone_engagements, phone_call_attempts or call_sessions.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-phone-probe] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0193 phone work probe assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_phone_probe_assert.sql"

log 'PASS: every phone key matches its sweep in every state, it writes nothing and reads indexes'
