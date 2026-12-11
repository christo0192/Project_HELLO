#!/usr/bin/env bash
# Candidates list read model assertions (migrations 0188 and 0189, M045 S9) run inside
# scripts/supabase-test.sh's already-started local Supabase stack. It has applied
# the complete migration chain: never use stubs.
#
# 1. candidate_list_facts_assert.sql, in one rolled-back transaction: the posture of
#    candidate_list_facts / _dirty / _cube (RLS, grants), the backfill, every dirty
#    trigger (marks on a listed change, nothing on any other, none on the review
#    marks), a failing mark that cannot fail its source write, claim / apply /
#    release with the lease, the back-off, the one-claim-per-candidate rule and the
#    older-claim guard, writes only on change, a burst of 1,000 marks drained in
#    bounded batches, the cube deltas against a GROUP BY, the drift check and the
#    search fold.
# 2. TWO SESSIONS (the single-transaction file cannot show it): a writer whose
#    candidate already holds an unclaimed mark relies on that mark. While the writer's
#    transaction is open, the refresher's claim must pass over the mark (it is held
#    FOR KEY SHARE); after the writer commits, the claim takes it and its stamp is the
#    stamp of the committed change. Without the key share the claim would consume the
#    mark before the change committed and the change would wait for the hourly drift.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
log() { printf '[candidate-list-facts] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

log 'Running Candidates list read model assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/candidate_list_facts_assert.sql"

log 'Two sessions: a held mark is not claimed before its writer commits...'
readonly X='7f000000-0000-4000-8000-000000000001'
readonly PARK="$(mktemp)"
cleanup_race() {
  # Put back every mark the parking claims took, and remove the fixture candidate and its marks.
  if [ -s "$PARK" ]; then
    psql_v "update screening_v2.candidate_list_dirty set claim_token = null, claimed_until = null, retry_at = null
             where claim_token in ($(paste -sd, "$PARK"))" >/dev/null || true
  fi
  psql_v "delete from screening_v2.candidates where id = '$X'" >/dev/null || true
  psql_v "delete from screening_v2.candidate_list_dirty where candidate_id = '$X'" >/dev/null || true
  rm -f "$PARK"
}
trap cleanup_race EXIT

# Park every mark already in the stack (the seed's backfill) under long claims, so the claims below
# see only the fixture's.
while :; do
  token="$(psql_v "select screening_v2.candidate_list_claim_dirty(1000, 3600, null)->>'token'")"
  [ -n "$token" ] || break
  printf "'%s'\n" "$token" >> "$PARK"
done

# The fixture candidate: its insert leaves one unclaimed mark.
psql_v "insert into screening_v2.candidates (id, name, status) values ('$X', 'race fixture', 'queued')" >/dev/null
[ "$(psql_v "select count(*) from screening_v2.candidate_list_dirty where candidate_id = '$X' and claim_token is null")" = 1 ] \
  || fail 'the fixture candidate does not hold exactly one unclaimed mark'

# The writer: changes the candidate (the trigger finds the unclaimed mark and holds it FOR KEY SHARE)
# and keeps its transaction open for a few seconds.
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
  "begin; update screening_v2.candidates set status = 'screening' where id = '$X'; select pg_sleep(6); commit;" \
  >/dev/null 2>&1 &
writer=$!

# Wait until the writer's update is done and it is sleeping inside its transaction.
for _ in $(seq 1 50); do
  [ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(6)%' and state = 'active' and wait_event = 'PgSleep'")" -ge 1 ] && break
  sleep 0.1
done
[ "$(psql_v "select count(*) from pg_stat_activity where query like '%pg_sleep(6)%' and wait_event = 'PgSleep'")" -ge 1 ] \
  || fail 'the writer never reached its open transaction'
[ "$(psql_v "select count(*) from screening_v2.candidate_list_dirty where candidate_id = '$X'")" = 1 ] \
  || fail 'the writer added a second mark although an unclaimed one existed'

# The refresher, while the writer is open: the mark is held, so it is passed over.
during="$(psql_v "select coalesce(screening_v2.candidate_list_claim_dirty(1000, 60, null)->>'token', '')")"
[ -z "$during" ] || fail 'the claim took a mark its writer still holds (the change could be lost until the drift pass)'

wait "$writer" || fail 'the writer failed'

# After the commit: the claim takes the mark, and its stamp is the committed change's.
claim="$(psql_v "select screening_v2.candidate_list_claim_dirty(1000, 60, null)::text")"
case "$claim" in *"$X"*) ;; *) fail "the claim after the commit did not take the mark: $claim" ;; esac
stamp_now="$(psql_v "select source_stamp from screening_v2.candidate_list_source_stamps(array['$X'::uuid])")"
case "$claim" in *"$stamp_now"*) ;; *) fail 'the claimed stamp is not the stamp of the committed change' ;; esac
printf "'%s'\n" "$(psql_v "select '$claim'::jsonb->>'token'")" >> "$PARK"

log 'PASS: posture, backfill, triggers, claim / apply / release, burst, cube, drift, search and the two-session claim'
