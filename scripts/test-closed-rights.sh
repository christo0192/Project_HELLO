#!/usr/bin/env bash
# Migration 0262 run inside scripts/supabase-test.sh's already-started local Supabase stack, which has applied
# the complete migration chain.
#
# 1. app/supabase/tests/closed_rights_assert.sql: nobody but the server executes a function of screening_v2,
#    except the four helpers of the row rules, and a new function starts closed.
# 2. app/supabase/tests/bounded_deletes_assert.sql, over the login of the API's connections (it loads
#    safeupdate): the three functions that empty a table work there.
# Both run in one rolled-back transaction each.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[closed-rights] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Who may execute the functions of screening_v2...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < "$TESTS/closed_rights_assert.sql"

log 'The three functions that empty a table, over the login of the API...'
docker exec -i -e PGPASSWORD=postgres "$SUPABASE_DB_CONTAINER" \
  psql -h 127.0.0.1 -U authenticator -d postgres -q -v ON_ERROR_STOP=1 < "$TESTS/bounded_deletes_assert.sql"

log 'PASS: functions are closed, a new one starts closed, and the three deletes run as the API calls them'
