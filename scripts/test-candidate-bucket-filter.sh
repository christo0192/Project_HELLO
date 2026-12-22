#!/usr/bin/env bash
# Migration 0227 (a bucket as a Candidates filter) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: the real auth schema, never stubs.
#
# app/supabase/tests/candidate_bucket_filter_assert.sql, one rolled-back transaction: posture, the access rule
# (owner, shared colleague, stranger, archived, unknown, no user), no bucket = the old answers, the bucket alone and
# with every other filter, sort, counts and the walk, an empty answer for any bucket the user cannot open, the
# interviewer scope on top, and the Dashboard ignoring a bucket.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"

log() { printf '[candidate-bucket-filter] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0227 assertions against the complete schema...'
psql_q < "$TESTS/candidate_bucket_filter_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_bf'")" = 0 ] \
  || fail 'the assert file left its _bf schema behind'

log 'PASS: bucket filter posture, access, combinations, counts, walk, empty answers and scope'
