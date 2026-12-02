#!/usr/bin/env bash
# R1 over Google Meet public booking REHEARSAL (M035, after migration 0153) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied the complete
# migration chain: never use stubs.
#
# Drives the whole public booking path with the real functions only, in the order the API calls
# them: the lookup buckets, the slot grid, the typed email's rows, the on-the-spot import, the
# person check, the precheck, the create; then the manage link, the invite, a move, the bot, the
# bridge ticket, admission, the session, the settled attempt, the assessment, the completed
# booking and the scorecard feedback receipt; and a cancel from the manage link. For a person on
# an AI Interview mapping (0152: no role), on a screening mapping (book and import), the owner's
# case of a done R1 on another candidate of the same Ashby person, and a pool of 60 Ashby ids.
# The whole file runs in one transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[r1-meet-public-rehearsal] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the R1 Meet public booking rehearsal against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_meet_public_rehearsal_assert.sql"

log 'PASS: R1 Meet public booking rehearsal (AI Interview, screening, a done R1 elsewhere, a 60-record pool)'
