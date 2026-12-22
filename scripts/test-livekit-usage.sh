#!/usr/bin/env bash
# LiveKit Cloud usage warning assertions (migration 0232) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied
# the complete migration chain: never use stubs.
#
# Covers livekit_cloud_phone_usage (the SIP and WebRTC sums, the start-up
# seconds, the 0 floor and 3,600 s cap, the selfhost exclusion, live and
# abandoned attempts, the UTC month edge, invalid and settings-missing answers),
# the livekit_usage_settings CHECKs, the phone_call_attempts.livekit_target
# CHECK, the privilege posture and a re-apply of 0232. The whole file runs in one
# transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[livekit-usage] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

readonly MIGRATION="0232_livekit_cloud_usage_warning.sql"
readonly IN_CONTAINER_MIGRATION="/tmp/$MIGRATION"

# The assert file re-applies the actual migration with \i :migration_file (R-U19, the
# 0106 suite's pattern), so the migration is copied into the container first and its
# path passed as a psql variable. The assert file itself is fed on stdin.
log 'Copying the 0232 migration into the database container...'
docker cp "app/supabase/migrations/$MIGRATION" "$SUPABASE_DB_CONTAINER:$IN_CONTAINER_MIGRATION"

log 'Running LiveKit Cloud usage meter assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  -v migration_file="$IN_CONTAINER_MIGRATION" \
  < "$TESTS/livekit_usage_assert.sql"

log 'PASS: usage meter sums, selfhost exclusion, settings CHECKs, posture and re-apply'
