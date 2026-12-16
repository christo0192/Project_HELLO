#!/usr/bin/env bash
# Ashby partner API (M042 part A, migration 0165) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain:
# never stubs. Every vitest suite mocks Supabase, so this is the only execution of the
# partner start functions, the mail outbox functions and the key trigger.
#
#   1. ashby_partner_assert.sql: posture, keys, a real start through the existing
#      r1_send_round, replay and 409, every refusal in order, each r1_send_round refusal
#      rolled back, the cancel path. One transaction, rolled back. That browser start is
#      retired since 0167 (no API role may execute it); the file calls it as the owner.
#   2. ashby_partner_b_assert.sql (M042 part B S1, migration 0166): the /book invitation
#      start (home adopt and partner), replay, caps, the mail outbox claim/settle/resend, the
#      invitation match and partner_r1_bookable, reconcile, expiry, the person check, the
#      view, the erasure cascade and posture. One transaction, rolled back.
#   3. ashby_partner_s3_assert.sql (M042 part B S3, migration 0167): the browser start
#      retired (refused as service_role), partner_mail_release's transitions and bounds,
#      posture. One transaction, rolled back.
#   4. ashby_partner_s6_assert.sql (M042 part B S6, migration 0210): the Ashby update
#      sender's writes (record sent / failed, scoped by connection) and the failed-send
#      requeue backstop, posture. One transaction, rolled back.
#   5. ashby_partner_s3b_assert.sql (M042 part B S3b, migration 0211): who sends the
#      invitation mail ('hiku' or, for the home connection only, 'ashby'): the checks, an
#      'ashby' start with no outbox row and no mail job, replay, 409, caps, expiry and the
#      home precheck in that mode, 'hiku' with no HMACs writing nothing, a mode switch after
#      a start changing nothing for it, the view, posture. One transaction, rolled back.
#   6. ashby_partner_christy_assert.sql (M042 Christy, migration 0213): Christy's phone
#      screening as an assessment (home connection only): the start before and after the
#      import, the guards, replay and 409, R1 and phone caps kept apart, the phone facts
#      (every state, block, cycle choice and lane), the stop and cancel (never cutting a live
#      call, never stopping a later re-screen, call_sessions untouched), expiry, the view,
#      posture. One transaction, rolled back.
#   7. ashby_partner_call_now_assert.sql (Call now (Christy), migration 0214): the press
#      and every outcome (stamped, waiting, refused, called, lapsed, closed), the stamp
#      leaving updated_at, version and the dirty trigger alone, the urgent read (order, cap,
#      dialable, sibling-blocked, 30 minutes), one request per application, the 100 a day
#      cap, a cancel beside the other open phone row, the view, posture. One transaction,
#      rolled back.
#   8. the daily-cap race on the /book start (partner_start_r1_invitation): a blocker
#      holds the connection row; two starts of different
#      applications with ONE start left queue behind it; after release exactly one is `ok`
#      and the other `daily_cap_reached`. Its fixtures are committed (parallel sessions
#      cannot see uncommitted rows); the TST-15 reset that follows in supabase-test.sh
#      removes them.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
readonly CONN='7f165000-0000-4000-8000-000500000002'
readonly TYPE='7f165000-0000-4000-8000-000500000003'
log() { printf '[ashby-partner] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { rm -f "${RACE_FIFO:-}" "${RACE_OUT:-}"; }
trap cleanup EXIT INT TERM

psql_q() {
  docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -c "$1"
}

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the partner API assertions against the complete schema...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_assert.sql"

log 'Running the part B (0166) /book invitation assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_b_assert.sql"

log 'Running the part B S3 (0167) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_s3_assert.sql"

log 'Running the part B S6 (0210) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_s6_assert.sql"

log 'Running the part B S3b (0211) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_s3b_assert.sql"

log 'Running the Christy phone (0213) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_christy_assert.sql"

log 'Running the Call now (0214) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_call_now_assert.sql"

log 'Daily-cap race: committing the race fixtures...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 \
  < "$TESTS/ashby_partner_race_setup.sql"

RACE_FIFO="$(mktemp -u)"; mkfifo "$RACE_FIFO"; RACE_OUT="$(mktemp)"
docker exec -i -e PGAPPNAME=partner-race-blocker "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < "$RACE_FIFO" >/dev/null 2>&1 &
exec 9>"$RACE_FIFO"
printf "begin; select 1 from screening_v2.partner_connections where id = '%s' for update;\n" "$CONN" >&9
for _ in $(seq 1 100); do
  [ "$(psql_q "select count(*) from pg_stat_activity where application_name='partner-race-blocker' and state='idle in transaction'")" = 1 ] && break
  sleep .1
done
for n in 1 2; do
  docker exec -e "PGAPPNAME=partner-race-$n" "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A -c \
    "select screening_v2.partner_start_r1_invitation('$CONN'::uuid, '$TYPE'::uuid, '7f165000-0000-4000-8000-00060000000$n', 'race-cand-$n', 'race-job', 'Race job', encode(sha256('partner-race-req-$n'::bytea), 'hex'), 'Race Candidate', 'race-$n@example.invalid', 'race-$n@example.invalid', array[encode(sha256('partner-race-email-$n'::bytea), 'hex')], gen_random_uuid(), true, '2045-08-10T06:00:00Z'::timestamptz)->>'status'" >> "$RACE_OUT" 2>&1 &
done
for _ in $(seq 1 100); do
  [ "$(psql_q "select count(*) from pg_stat_activity where application_name like 'partner-race-_' and wait_event_type='Lock'")" = 2 ] && break
  sleep .1
done
[ "$(psql_q "select count(*) from pg_stat_activity where application_name like 'partner-race-_' and wait_event_type='Lock'")" = 2 ] \
  || { log 'ERROR: the two starts did not both wait on the connection row lock'; cat "$RACE_OUT"; exit 1; }
printf 'commit;\n' >&9; exec 9>&-; wait
[ "$(grep -c '^ok$' "$RACE_OUT" || true)" = 1 ] && [ "$(grep -c '^daily_cap_reached$' "$RACE_OUT" || true)" = 1 ] \
  || { log 'ERROR: daily-cap race results:'; cat "$RACE_OUT"; exit 1; }
[ "$(psql_q "select count(*) from screening_v2.partner_assessments where connection_id = '$CONN'")" = 1 ] \
  && [ "$(psql_q "select count(*) from screening_v2.candidates where ats_source = 'ashby_partner' and ats_external_id like 'race-cand-%'")" = 1 ] \
  || { log 'ERROR: the race left other than one assessment and one candidate'; exit 1; }

log 'PASS: partner API assertions (part A, part B S1, S3, S6, S3b, Christy and Call now) and the daily-cap race (exactly one of two concurrent /book starts)'
