#!/usr/bin/env bash
# Migration 0203 (M047 R71: the Ask Hiku change log) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: the real Supabase roles and grants.
#
# app/supabase/tests/hiku_change_log_assert.sql, in one rolled-back transaction: posture (RLS, service_role
# select / insert / update and never delete), every CHECK, one row per confirmed card, append only (a row
# completes once, an unclear row settles once, nothing deletes, the account and target are frozen), and the
# candidate erasure that blanks the text and keeps the row.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
log() { printf '[hiku-change-log] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0203 posture, check, append-only and erasure assertions against the complete schema...'
psql_q < app/supabase/tests/hiku_change_log_assert.sql
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_hcl'")" = 0 ] || fail 'the assert file left its _hcl schema behind'
[ "$(psql_v "select count(*) from screening_v2.hiku_change_log where actor_email like '%@example.test'")" = 0 ] || fail 'the assert file left rows behind'
log 'PASS: 0203 posture, checks, append only and erasure hold'
