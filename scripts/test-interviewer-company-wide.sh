#!/usr/bin/env bash
# Migration 0240 (interviewers read company-wide) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: the real auth schema, never stubs.
#
# app/supabase/tests/interviewer_company_wide_assert.sql, one rolled-back transaction: the call_sessions read rule
# as each real database role with a token, compared with the rule it replaced (0007); what stays closed to an
# interviewer; and the automatic bucket's rule per role.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"

log() { printf '[interviewer-company-wide] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0240 assertions against the complete schema...'
psql_q < "$TESTS/interviewer_company_wide_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_iw'")" = 0 ] \
  || fail 'the assert file left its _iw schema behind'
[ "$(psql_v "select count(*) from pg_policies where schemaname = 'screening_v2' and tablename = 'call_sessions' and qual like '%owner_id%'")" = 0 ] \
  || fail 'the assert file left the old call_sessions rule behind'
log 'PASS'
