#!/usr/bin/env bash
# Migrations 0256, 0257, 0265 and 0266 (M065, a candidate calls in) on a started local Supabase stack that has applied the chain.
#
# Two files, each one rolled-back transaction, each with its rollback file (app/supabase/rollback/, never applied
# by a deploy) loaded in front: it must refuse when it must and otherwise put the earlier bodies back.
#   m065_pr1a_assert.sql  with inbound off every outbound event gives the same answer and the same rows as without
#                         the new lines; who is calling, the decision, the admission, every way an inbound call can
#                         end, the counters, the sweeps.
#   m065_pr1b_assert.sql  the call-back line, the taps, the bookings and the team's requests on a screening an
#                         inbound call opened; a lost bot; and the same outbound requests on the older bodies.
# And 0265 and 0266, on the fixtures of the second file:
#   m065_own_time_assert.sql  a time the caller asks for before the consent line, while our own wait still runs, booked
#                             by the booking writer and by the confirmation on the call itself.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
log() { printf '[m065-inbound] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

# run_part <assertions> <rollback file>
run_part() {
  if grep -q 'm065_rollback_text' "$2"; then
    log "ERROR: $2 contains the quote tag used to load it"
    exit 1
  fi
  {
    printf 'create temporary table _m065_rollback (body text not null);\n'
    printf 'insert into _m065_rollback values ($m065_rollback_text$'
    cat "$2"
    printf '$m065_rollback_text$);\n'
    cat "$1"
  } | docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1
}

log 'Running the 0256 assertions, the rollback file included...'
run_part app/supabase/tests/m065_pr1a_assert.sql app/supabase/rollback/m065_pr1a_rollback.sql
log 'Running the 0257 assertions, the rollback file included...'
run_part app/supabase/tests/m065_pr1b_assert.sql app/supabase/rollback/m065_pr1b_rollback.sql
log 'Running the 0265 and 0266 assertions...'
{ sed '/^-- ═══ H\. /,$d' app/supabase/tests/m065_pr1b_assert.sql; cat app/supabase/tests/m065_own_time_assert.sql; } \
  | docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1
log 'PASS: outbound is unchanged, an inbound call and its requests follow their rules, and both rollback files work'
