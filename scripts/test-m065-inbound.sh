#!/usr/bin/env bash
# Migration 0256 (M065, a candidate calls in) on a started local Supabase stack that has applied the chain.
#
# app/supabase/tests/m065_pr1a_assert.sql proves, in one rolled-back transaction: with inbound off every
# outbound event gives the same answer and the same rows as without the new lines; who is calling, the decision,
# the admission, every way an inbound call can end, the counters, the sweeps; and that the rollback file
# (app/supabase/rollback/m065_pr1a_rollback.sql, never applied by a deploy) refuses when it must and otherwise
# puts the earlier bodies back.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly ROLLBACK='app/supabase/rollback/m065_pr1a_rollback.sql'
log() { printf '[m065-inbound] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }
if grep -q 'm065_rollback_text' "$ROLLBACK"; then
  log 'ERROR: the rollback file contains the quote tag used to load it'
  exit 1
fi

log 'Running the 0256 assertions, the rollback file included...'
{
  printf 'create temporary table _m065_rollback (body text not null);\n'
  printf 'insert into _m065_rollback values ($m065_rollback_text$'
  cat "$ROLLBACK"
  printf '$m065_rollback_text$);\n'
  cat app/supabase/tests/m065_pr1a_assert.sql
} | docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1

log 'PASS: 0256 leaves outbound unchanged, an inbound call follows its rules, and the rollback file works'
