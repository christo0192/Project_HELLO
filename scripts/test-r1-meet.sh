#!/usr/bin/env bash
# R1 over Google Meet assertions (migration 0142, M034 S02) run inside scripts/supabase-test.sh's
# already-started local Supabase stack. It has applied the complete migration chain: never use stubs.
#
# Covers the r1_meet_bookings and r1_meet_receipts tables (closed status/reason machine and its
# pairing, Meet URL, slot, bot and ticket bindings, unique event / live round / bot / ticket digest,
# receipt dedupe keys incl. the longest S01 Ashby form), interview_rounds.channel and its
# browser -> meet lock, the HR-attested consent columns and their pairing (the browser grant,
# decline, supersede and withdraw shapes unchanged), the candidate/round/session cascades and the
# r1-meet bot_release job, and the RLS/privileges/search_path posture. The whole file runs in one
# transaction and is rolled back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[r1-meet] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running R1 Meet booking assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_meet_bookings_assert.sql"

log 'PASS: R1 Meet bookings, receipts, round channel, HR-attested consent, cascades and privilege assertions'

# M044 S02 (migration 0173): the integrity data model (append-only and set-once rules, the epoch
# fence, the erase, the cascades, the ask cap, the privileges). One transaction, rolled back.
log 'Running R1 Meet integrity assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_integrity_assert.sql"

log 'PASS: R1 Meet integrity tables, triggers, functions, erase, cascades and privilege assertions'

# M044 A4 (migration 0174): the watcher job registry (registered running only, one running job per
# attempt and kind, the narrow update rule, the erase, the cascades, the privileges) and the Meet video
# row's composing status and content. One transaction, rolled back.
log 'Running R1 Meet integrity job registry assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_integrity_jobs_assert.sql"

log 'PASS: R1 Meet integrity job registry and Meet video content assertions'

# M044 S03 (migration 0175): what each Recall bot streams to the integrity watcher and its pre-wake
# (the CHECKs, the one writer, ok is final, the update rule, the cascade, the privileges). One
# transaction, rolled back.
log 'Running R1 Meet integrity watcher bot assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_integrity_watch_assert.sql"

log 'PASS: R1 Meet integrity watcher bots, pre-wake mark, update rule, cascade and privilege assertions'

# M044 A7 (migration 0176, contracts version 1.6): a raised socket epoch ends the older sockets' open
# live flags (R27), the per-rule counts of earlier epochs (R28), the two health counters (R30), the
# privileges. One transaction, rolled back.
log 'Running R1 Meet integrity contracts 1.6 assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/r1_integrity_contracts_v16_assert.sql"

log 'PASS: R1 Meet integrity superseded flags, rule counts, health counters and privilege assertions'
