#!/usr/bin/env bash
# Migration 0256 against a call in progress, with two real sessions, on a started local Supabase stack that has
# applied the chain through 0256 (the file may be run again: every statement in it is repeatable).
#
# A live call locks the engagement first and writes the attempt later. The migration alters both tables. This
# proves that it takes its four tables together or not at all, so neither side ever ends in a deadlock, and
# that it finishes once the call lets go. A control run of the same file without its lock block must deadlock:
# otherwise this test would prove nothing.
#
# Called by scripts/test-m065-pr1a-alone.sh. Not for a chain with later migrations: it would put 0256's
# function bodies back over theirs.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly MIGRATION='app/supabase/migrations/0256_phone_inbound_screening.sql'
log() { printf '[m065-lock] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
# The role that applies migrations in production. It owns the tables and is no superuser.
sql() { docker exec -i -e PGAPPNAME="${APP:-m065-test}" "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -qAt -v ON_ERROR_STOP=1 "$@"; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

[ "$(sql -c 'select rolsuper from pg_roles where rolname = current_user')" = 'f' ] \
  || { log 'ERROR: the migration role is a superuser here, so its rights are not tested'; exit 1; }

# The first statement of a live call, a pause of two seconds, then its second statement.
readonly ENGAGEMENT="select count(*) from (select 1 from screening_v2.phone_engagements limit 1 for update) x;"
readonly RULES='select count(*) from screening_v2.phone_dial_rules;'
readonly ATTEMPT='update screening_v2.phone_call_attempts set kind = kind where false;'
readonly ENGAGEMENT_WRITE='update screening_v2.phone_engagements set state = state where false;'

# run <name> <migration file> <first statement> <second statement>
run() {
  local name="$1" file="$2" first="$3" second="$4" call migration=0 n=0
  printf 'begin;\n%s\nselect pg_sleep(2);\n%s\ncommit;\n' "$first" "$second" > "$work/$name.call.sql"
  APP="m065-call-$name" sql < "$work/$name.call.sql" > "$work/$name.call.log" 2>&1 &
  call=$!
  until [ "$(sql -c "select count(*) from pg_stat_activity where application_name = 'm065-call-$name' and query like '%pg_sleep%' and state = 'active'")" = '1' ]; do
    n=$((n + 1))
    [ "$n" -lt 40 ] || { log "ERROR: $name: the call never took its lock"; cat "$work/$name.call.log"; exit 1; }
    sleep 0.05
  done
  sql -1 < "$file" > "$work/$name.migration.log" 2>&1 || migration=$?
  call_status=0; wait "$call" || call_status=$?
  migration_status="$migration"
}

log 'Control: the same file without its lock block must deadlock with a live call...'
perl -0pe 's/do \$\$\nbegin\n  for i in 1\.\.100 loop\n.*?\n\$\$;\n//s' "$MIGRATION" > "$work/without.sql"
if cmp -s "$MIGRATION" "$work/without.sql" || grep -q 'nowait' "$work/without.sql"; then
  log 'ERROR: the lock block was not found in the migration'; exit 1
fi
run control "$work/without.sql" "$ENGAGEMENT" "$ATTEMPT"
grep -q 'deadlock detected' "$work/control.call.log" "$work/control.migration.log" \
  || { log 'ERROR: the control did not deadlock'; cat "$work"/control.*.log; exit 1; }

for name in engagement-first rules-first; do
  log "0256 while a call is in progress ($name)..."
  case "$name" in
    engagement-first) run "$name" "$MIGRATION" "$ENGAGEMENT" "$ATTEMPT" ;;
    rules-first)      run "$name" "$MIGRATION" "$RULES" "$ENGAGEMENT_WRITE" ;;
  esac
  if [ "$call_status" != 0 ] || [ "$migration_status" != 0 ] \
     || grep -qi 'deadlock' "$work/$name.call.log" "$work/$name.migration.log"; then
    log "ERROR: $name: call exit $call_status, migration exit $migration_status"
    cat "$work/$name.call.log" "$work/$name.migration.log"
    exit 1
  fi
done

log 'PASS: 0256 waits for a call in progress without a deadlock on either side'
