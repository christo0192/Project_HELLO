#!/usr/bin/env bash
# Migration 0186 (M045 S5a) run inside scripts/supabase-test.sh's already-started local Supabase
# stack, which has applied the complete migration chain: never stubs.
#
# app/supabase/tests/m045_phone_due_assert.sql proves the three read-only phone due functions:
#   * phone_due_gate reports the halt switch exactly as phone_backlog does for every control-row
#     state, and the active test gate as the runtime reader selects it;
#   * list_phone_due, refusal by refusal against admit_phone_attempt itself: every row it returns
#     is admitted (or refused only for a starving reason it keeps on purpose), every row it drops
#     is refused for a benign row reason or held by the runtime's own appointment, session or
#     backoff gate; a lane refusal drops nothing; each cause, cleared, puts the row back; the
#     order and the phone_parsing hold are the reader's;
#   * phone_due_any agrees with it; all three are service_role only.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[m045-phone-due] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0186 phone due assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/m045_phone_due_assert.sql"

log 'PASS: phone_due_gate matches phone_backlog, and list_phone_due matches admission refusal by refusal'
