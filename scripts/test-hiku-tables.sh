#!/usr/bin/env bash
# Migration 0196 (M047 S2, the Ask Hiku tables) run inside scripts/supabase-test.sh's already-started
# local Supabase stack, which has applied the complete migration chain: the real Supabase roles and
# grants, never stubs.
#
# 1. app/supabase/tests/hiku_tables_assert.sql, in one rolled-back transaction: posture (RLS on, no
#    policy, service_role only, keys only between the new tables), every CHECK, every uniqueness
#    invariant, hiku_append_message, the queue and slot claim with interleaved callers, single-use
#    confirmation and expiry, per-IST-day budgets, and what deleting a chat keeps.
# 2. What one session cannot show, with REAL parallel sessions and committed fixtures (always deleted
#    again, also on failure; the script then checks nothing is left):
#    a. 12 sessions, one queued turn each, all retrying hiku_claim_turn_slot at once with a global limit
#       of 2: never more than 2 run;
#    b. 6 sessions for 6 chats of ONE user, global limit 5, per-user limit 1: never more than 1 runs;
#    c. 8 sessions opening a test window on the same mapping at once: exactly one stays open.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
# Fixture ids no other suite uses: chats 01960000-...-e000-*, turns -e100-*, users -e200-*, mapping -e300-*.
readonly PFX='01960000-0000-4000'
readonly MAPPING="${PFX}-e300-000000000001"

log() { printf '[hiku-tables] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }
id() { printf '%s-%s-%012d' "$PFX" "$1" "$2"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

# ── 1. One rolled-back transaction ──
log 'Running the 0196 posture, constraint, uniqueness and function assertions against the complete schema...'
psql_q < "$TESTS/hiku_tables_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_hks'")" = 0 ] \
  || fail 'the assert file left its _hks schema behind'
[ "$(psql_v "select (select count(*) from screening_v2.hiku_conversations) + (select count(*) from screening_v2.hiku_turns) + (select count(*) from screening_v2.hiku_tool_calls) + (select count(*) from screening_v2.hiku_test_windows)")" = 0 ] \
  || fail 'the assert file left rows behind'

# ── 2. Parallel sessions ──
cleanup() {
  psql_q >/dev/null 2>&1 <<SQL || true
delete from screening_v2.hiku_test_windows where mapping_id = '${MAPPING}';
delete from screening_v2.hiku_conversations where id::text like '${PFX}-e000-%';
SQL
}
trap cleanup EXIT INT TERM
cleanup

# Commits one chat and one queued turn per (chat n, user u); created_at follows n (first in, first out).
commit_turns() {
  local sql='begin;'
  local n u
  for n in $(seq "$1" "$2"); do
    u="$3"; [ "$u" = each ] && u="$n"
    sql+="insert into screening_v2.hiku_conversations (id, owner_id) values ('$(id e000 "$n")', '$(id e200 "$u")');"
    sql+="insert into screening_v2.hiku_turns (id, conversation_id, user_id, trigger, model_requested, effort_requested, prompt_sha, machine_id, lease_until, created_at)"
    sql+=" values ('$(id e100 "$n")', '$(id e000 "$n")', '$(id e200 "$u")', 'message', 'claude-opus-5-5', 'medium', repeat('a', 64), 'race-m', now() + interval '10 minutes', now() + ${n} * interval '1 millisecond');"
  done
  sql+='commit;'
  psql_q -c "$sql" >/dev/null
}

# One session: retries the claim for turn n, each call its own transaction, a short pause between.
claim_session() {
  local turn global user script=''
  turn="$(id e100 "$1")"; global="$2"; user="$3"
  for _ in $(seq 1 60); do
    script+="select screening_v2.hiku_claim_turn_slot('${turn}', 'race-m', 90, ${global}, ${user});"$'\n'
    script+="select pg_sleep(0.05);"$'\n'
  done
  printf '%s' "$script" | docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -t -A -v ON_ERROR_STOP=1 >/dev/null
}

log 'a. 12 parallel sessions claim one slot each under a global limit of 2...'
commit_turns 1 12 each
pids=()
for n in $(seq 1 12); do claim_session "$n" 2 1 & pids+=("$!"); done
for p in "${pids[@]}"; do wait "$p" || fail "a claim session failed (pid $p)"; done
running="$(psql_v "select count(*) from screening_v2.hiku_turns where id::text like '${PFX}-e100-%' and state = 'running'")"
log "a. running after the race: ${running} (limit 2)"
[ "$running" -le 2 ] || fail "the global limit overshot: ${running} running with a limit of 2"
[ "$running" -ge 1 ] || fail 'no session ever claimed a slot'
cleanup

log 'b. 6 parallel sessions for 6 chats of one user, per-user limit 1, global limit 5...'
commit_turns 1 6 1
pids=()
for n in $(seq 1 6); do claim_session "$n" 5 1 & pids+=("$!"); done
for p in "${pids[@]}"; do wait "$p" || fail "a claim session failed (pid $p)"; done
running="$(psql_v "select count(*) from screening_v2.hiku_turns where id::text like '${PFX}-e100-%' and state = 'running'")"
log "b. running for the one user after the race: ${running} (limit 1)"
[ "$running" = 1 ] || fail "the per-user limit did not hold: ${running} running for one user with a limit of 1"
cleanup

log 'c. 8 parallel sessions open a test window on the same mapping...'
psql_q -c "insert into screening_v2.hiku_conversations (id, owner_id) values ('$(id e000 1)', '$(id e200 1)')" >/dev/null
pids=()
for n in $(seq 1 8); do
  docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c \
    "insert into screening_v2.hiku_test_windows (conversation_id, mapping_id, candidate_id, confirmed_by, deadline) values ('$(id e000 1)', '${MAPPING}', '$(id e200 "$n")', '$(id e200 "$n")', now() + interval '10 minutes')" \
    >/dev/null 2>&1 &
  pids+=("$!")
done
ok=0
for p in "${pids[@]}"; do if wait "$p"; then ok=$((ok + 1)); fi; done
open="$(psql_v "select count(*) from screening_v2.hiku_test_windows where mapping_id = '${MAPPING}' and state = 'open'")"
log "c. inserts accepted: ${ok}; open windows on the mapping: ${open}"
[ "$open" = 1 ] && [ "$ok" = 1 ] || fail "one open window per mapping did not hold under concurrency (accepted ${ok}, open ${open})"

cleanup
trap - EXIT INT TERM
[ "$(psql_v "select (select count(*) from screening_v2.hiku_conversations where id::text like '${PFX}-%') + (select count(*) from screening_v2.hiku_turns where id::text like '${PFX}-%') + (select count(*) from screening_v2.hiku_test_windows where mapping_id = '${MAPPING}')")" = 0 ] \
  || fail 'the parallel fixtures were not removed'

log 'PASS: 0196 posture, constraints, invariants and functions hold, and the slot limits and the one-open-window index hold under parallel sessions'
