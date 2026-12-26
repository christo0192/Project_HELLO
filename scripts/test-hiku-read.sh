#!/usr/bin/env bash
# Migration 0201 (M047 reads: Ask Hiku's read-only database access) run inside scripts/supabase-test.sh's
# already-started local Supabase stack, which has applied the complete migration chain: the real Supabase
# roles, grants and PostgREST, never stubs.
#
# 1. app/supabase/tests/hiku_read_assert.sql, in one rolled-back transaction: the role, the schema and
#    view privileges, the function's posture, every attack string refused by the function's own check,
#    read-only below that check, block suppression and the row / size caps.
# 2. What a single rolled-back session cannot show, with committed fixtures (always deleted again, also on
#    failure; the script then checks nothing is left): the 3 s timeout STOPPING a running query.
#    a. In SQL, with statement_timeout set before the call the way PostgREST sets it: the slow query is
#       cancelled (57014) after about 3 s.
#    b. Through PostgREST (POST /rest/v1/rpc/hiku_read_query, service role, NO timeout of our own): the
#       function's own `statement_timeout = 3s` is applied by PostgREST before the call, so the same slow
#       query is cancelled within about 3 s. This is the production path (supabase-js .rpc()).
#    c. A quick query through PostgREST answers rows; the anon key cannot call the function.
#    A SET inside a function (its SET clause included) does NOT bound a statement already running: called
#    from plain SQL with no timeout of its own, the query would run on. Only the PostgREST path is used.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly REST_URL="${HIKU_READ_REST_URL:-http://127.0.0.1:54321/rest/v1}"
readonly SERVICE_KEY="${HIKU_READ_SERVICE_KEY:-}"
readonly ANON_KEY="${HIKU_READ_ANON_KEY:-}"
readonly TESTS="app/supabase/tests"
# Fixture ids no other suite uses.
readonly PFX='02010000-0000-4000-9000'
readonly CAND="${PFX}-000000000001"
readonly SESS="${PFX}-000000000002"
readonly ROLE="${PFX}-000000000003"
# In the compiler's own form, so it passes the function's check (the compiler itself never self-joins: this
# query exists only to prove the timeout).
readonly SLOW_SQL="select count(*) as count_all from hiku_read.transcript_turns t0 join hiku_read.transcript_turns t1 on t1.session_id = t0.session_id join hiku_read.transcript_turns t2 on t2.session_id = t0.session_id where t0.session_id = '${SESS}'::uuid limit 51"

log() { printf '[hiku-read] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }
# The time since the machine started: the clock of a CI machine is sometimes set back while a check runs.
now_ms() { awk '{ printf "%d\n", $1 * 1000 }' /proc/uptime; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }
[ -n "$SERVICE_KEY" ] || fail 'HIKU_READ_SERVICE_KEY (the local service role key) is required'

# ── 1. One rolled-back transaction ──
log 'Running the 0201 posture, guard, read-only and result assertions against the complete schema...'
psql_q < "$TESTS/hiku_read_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_hkr'")" = 0 ] \
  || fail 'the assert file left its _hkr schema behind'

# ── 2. The timeout stops a running query ──
cleanup() {
  psql_q >/dev/null 2>&1 <<SQL || true
delete from screening_v2.transcript_turns where session_id = '${SESS}';
delete from screening_v2.call_sessions where id = '${SESS}';
delete from screening_v2.candidates where id = '${CAND}';
delete from screening_v2.roles where id = '${ROLE}';
SQL
}
trap cleanup EXIT INT TERM
cleanup
psql_q >/dev/null <<SQL
insert into screening_v2.roles (id, title) values ('${ROLE}', 'Hiku read timeout fixture');
insert into screening_v2.candidates (id, name, email, status, role_id) values ('${CAND}', 'Timeout Fixture', 'timeout.fixture@example.test', 'screened', '${ROLE}');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values ('${SESS}', '${CAND}', 'live', 'created');
insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase)
select '${SESS}', n, 'candidate', 'fixture turn', 'opening' from generate_series(1, 1500) n;
SQL

log 'a. SQL, statement_timeout set before the call as PostgREST does: the slow query must be cancelled...'
start="$(now_ms)"
out="$(docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 2>&1 <<SQL || true
begin;
set local role service_role;
select set_config('statement_timeout', '3s', true);
select screening_v2.hiku_read_query(\$q\$${SLOW_SQL}\$q\$);
rollback;
SQL
)"
elapsed=$(( $(now_ms) - start ))
log "a. answered after ${elapsed} ms"
printf '%s' "$out" | grep -q 'canceling statement due to statement timeout' || fail "a. the slow query was not cancelled by the timeout: ${out}"
[ "$elapsed" -ge 2500 ] && [ "$elapsed" -le 10000 ] || fail "a. cancelled after ${elapsed} ms, expected about 3000"

log 'b. PostgREST with no timeout of our own: the function setting must cancel the slow query...'
body="$(printf '{"p_sql": "%s"}' "$SLOW_SQL")"
start="$(now_ms)"
resp="$(curl --silent --show-error --max-time 60 -X POST "${REST_URL}/rpc/hiku_read_query" \
  --header "apikey: ${SERVICE_KEY}" --header "Authorization: Bearer ${SERVICE_KEY}" \
  --header 'Content-Profile: screening_v2' --header 'Content-Type: application/json' \
  --data "$body" --write-out '\n%{http_code}' || true)"
elapsed=$(( $(now_ms) - start ))
code="$(printf '%s' "$resp" | tail -n 1)"
log "b. HTTP ${code} after ${elapsed} ms"
printf '%s' "$resp" | grep -q '57014' || fail "b. PostgREST did not cancel the slow query with 57014: ${resp}"
[ "$elapsed" -le 10000 ] || fail "b. PostgREST answered after ${elapsed} ms, expected about 3000"
# No session may still be running the query.
sleep 1
[ "$(psql_v "select count(*) from pg_stat_activity where state = 'active' and query like '%hiku_read_query%' and pid <> pg_backend_pid()")" = 0 ] \
  || fail 'b. a backend is still running the cancelled query'

log 'c. a quick query through PostgREST answers rows; the anon key cannot call the function...'
resp="$(curl --silent --show-error --max-time 30 -X POST "${REST_URL}/rpc/hiku_read_query" \
  --header "apikey: ${SERVICE_KEY}" --header "Authorization: Bearer ${SERVICE_KEY}" \
  --header 'Content-Profile: screening_v2' --header 'Content-Type: application/json' \
  --data "{\"p_sql\": \"select count(*) as count_all from hiku_read.transcript_turns t0 where t0.session_id = '${SESS}'::uuid limit 51\"}")"
printf '%s' "$resp" | grep -q '"count_all":1500' || fail "c. the quick query did not answer its count: ${resp}"
if [ -n "$ANON_KEY" ]; then
  code="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 30 -X POST "${REST_URL}/rpc/hiku_read_query" \
    --header "apikey: ${ANON_KEY}" --header 'Content-Profile: screening_v2' --header 'Content-Type: application/json' \
    --data '{"p_sql": "select count(*) as count_all from hiku_read.agents t0 limit 51"}')"
  case "$code" in
    401|403|404) log "c. anon refused (HTTP ${code})" ;;
    *) fail "c. anon called the function (HTTP ${code})" ;;
  esac
fi

cleanup
trap - EXIT INT TERM
[ "$(psql_v "select (select count(*) from screening_v2.transcript_turns where session_id = '${SESS}') + (select count(*) from screening_v2.candidates where id = '${CAND}')")" = 0 ] \
  || fail 'the timeout fixtures were not removed'

log 'PASS: 0201 posture, guard, read-only, results, and the 3 s timeout stops a running query (SQL and PostgREST)'
