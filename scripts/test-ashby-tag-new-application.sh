#!/usr/bin/env bash
# Migration 0212 (one person on a new job: the Christy tag and the duplicate hold) run inside
# scripts/supabase-test.sh's already-started local Supabase stack, which has applied the complete
# migration chain: never stubs.
#
# app/supabase/tests/ashby_tag_new_application_assert.sql proves the posture (service_role only), the tag
# rule (another Ashby job supersedes the person's older result at once; the same job once admitted to
# calling or blocked by routing; today's answer rides along), the enqueue and the tag backfill list, the
# duplicate hold only on the SAME Ashby job (also through an archived and re-added mapping) with admit's
# line guards unchanged, and the hold-release list with 0114's release (no second cycle, same-job holds
# never releasable). One transaction, rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[ashby-tag-new-application] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0212 Christy tag on a newer application assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_tag_new_application_assert.sql"

log 'PASS: the verdict rule, the enqueue and the backfill list'
