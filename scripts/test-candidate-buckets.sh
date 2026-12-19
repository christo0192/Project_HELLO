#!/usr/bin/env bash
# Migration 0225 (candidate buckets) run inside scripts/supabase-test.sh's already-started local
# Supabase stack, which has applied the complete migration chain: the real auth schema, never stubs.
#
# 1. app/supabase/tests/candidate_buckets_assert.sql, one rolled-back transaction: posture, the one
#    404 for everybody without access, sharing by the confirmed login email, the chat, notifications,
#    limits, move, scope, audit rows without names or comments, and erasure.
# 2. Two real sessions (a committed fixture, always deleted again):
#    a. an unshare that is still open (its DELETE holds the share row; polled until it really does) while
#       a colleague posts: the post waits (at least 500 ms), then finds no share and answers not_found;
#       no message lands after the unshare;
#    b. two posts at the same moment both land (one thread, two messages).
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
readonly OWNER='02250000-0000-4000-e000-000000000001'
readonly COLLEAGUE='02250000-0000-4000-e000-000000000002'
readonly CAND='02250000-0000-4000-e000-0000000000c1'
readonly OWNER_EMAIL='bk.race.owner@dexity.com'
readonly COL_EMAIL='bk.race.colleague@dexity.com'

log() { printf '[candidate-buckets] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

log 'Running the 0225 assertions against the complete schema...'
psql_q < "$TESTS/candidate_buckets_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_bk'")" = 0 ] \
  || fail 'the assert file left its _bk schema behind'

cleanup() {
  psql_q >/dev/null 2>&1 <<SQL || true
delete from screening_v2.candidate_buckets where owner_id = '${OWNER}';
delete from screening_v2.candidates where id = '${CAND}';
delete from auth.identities where user_id in ('${OWNER}', '${COLLEAGUE}');
delete from auth.users where id in ('${OWNER}', '${COLLEAGUE}');
SQL
}
trap cleanup EXIT INT TERM
cleanup

log 'Committing the two-session fixture...'
psql_q <<SQL
begin;
insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values
  ('${OWNER}', '${OWNER_EMAIL}', now() - interval '1 day', '{"provider":"google"}'),
  ('${COLLEAGUE}', '${COL_EMAIL}', now() - interval '1 day', '{"provider":"google"}');
insert into auth.identities (user_id, provider, provider_id, identity_data) values
  ('${OWNER}', 'google', 'bk-race-1', '{"full_name":"Race Owner"}'),
  ('${COLLEAGUE}', 'google', 'bk-race-2', '{"full_name":"Race Colleague"}');
insert into screening_v2.candidates (id, name) values ('${CAND}', 'Race Candidate');
commit;
SQL
BUCKET="$(psql_v "select (screening_v2.candidate_bucket_create('${OWNER}', 'Race bucket', null, array['${CAND}'::uuid], null)->'bucket'->>'id')")"
[ -n "$BUCKET" ] || fail 'the fixture bucket was not created'
SHARE="$(psql_v "select screening_v2.candidate_bucket_share('${OWNER}', '${BUCKET}', '${COL_EMAIL}')->'share'->>'id'")"
[ -n "$SHARE" ] || fail 'the fixture share was not created'
[ "$(psql_v "select screening_v2.candidate_bucket_post('${COLLEAGUE}', '${BUCKET}', '${CAND}', 'yes', null)->>'ok'")" = true ] \
  || fail 'control: the colleague cannot post without contention'
psql_q -c "delete from screening_v2.candidate_bucket_messages where bucket_id = '${BUCKET}'"

log 'Session A: an unshare still open (its DELETE holds the share row for 6 seconds)...'
docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL &
begin;
delete from screening_v2.candidate_bucket_shares where id = '${SHARE}';
select pg_sleep(6);
commit;
SQL
holder=$!
# Poll (at most 4 seconds, 20 x 0.2) until session A really is inside its sleep, i.e. its DELETE has run and holds
# the share row. If session A died or never got there, fail loudly instead of racing nothing.
held=0
for _ in $(seq 1 20); do
  kill -0 "$holder" 2>/dev/null || fail 'session A ended before it held the share row'
  if [ "$(psql_v "select count(*) from pg_stat_activity where datname = 'postgres' and state = 'active' and pid <> pg_backend_pid() and query like 'select pg_sleep(6)%'")" -ge 1 ]; then
    held=1
    break
  fi
  sleep 0.2
done
[ "$held" = 1 ] || fail 'session A never reached the point where it holds the share row'
log 'Session B: the colleague posts meanwhile...'
started=$(date +%s%N)
answer="$(psql_v "select screening_v2.candidate_bucket_post('${COLLEAGUE}', '${BUCKET}', '${CAND}', 'yes', 'late')->>'code'")"
waited_ms=$(( ($(date +%s%N) - started) / 1000000 ))
wait "$holder" || true
[ "$waited_ms" -ge 500 ] || fail "the post did not wait for the open unshare (answered after ${waited_ms} ms)"
[ "$answer" = not_found ] || fail "a post that raced an unshare answered '${answer}', expected not_found"
[ "$(psql_v "select count(*) from screening_v2.candidate_bucket_messages where bucket_id = '${BUCKET}'")" = 0 ] \
  || fail 'a message landed after the unshare'

log 'Two posts at the same moment...'
psql_q -c "select screening_v2.candidate_bucket_share('${OWNER}', '${BUCKET}', '${COL_EMAIL}')" >/dev/null
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -c "select screening_v2.candidate_bucket_post('${COLLEAGUE}', '${BUCKET}', '${CAND}', 'yes', 'one')" >/dev/null &
first=$!
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -c "select screening_v2.candidate_bucket_post('${OWNER}', '${BUCKET}', '${CAND}', null, 'two')" >/dev/null &
second=$!
wait "$first" "$second"
[ "$(psql_v "select count(*) from screening_v2.candidate_bucket_messages where bucket_id = '${BUCKET}'")" = 2 ] \
  || fail 'two simultaneous posts did not both land'

log 'PASS: posture, access, sharing, chat, notifications, limits, audit, erasure, and the two-session races'
