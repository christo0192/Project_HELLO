#!/usr/bin/env bash
# Migration 0202 (M047 slice M: Ask Hiku's hiring memory and "My Hiku agents") run inside
# scripts/supabase-test.sh's already-started local Supabase stack, which has applied the complete migration
# chain: the real Supabase roles and grants, never stubs.
#
# 1. app/supabase/tests/hiku_mine_assert.sql, in one rolled-back transaction: posture (RLS on, no policy,
#    service_role only, the one key), every CHECK, one name per owner, the limits, the frozen owner, the
#    chat-agent guard.
# 2. What one session cannot show, with REAL parallel sessions and committed fixtures (always deleted again,
#    also on failure; the script then checks nothing is left):
#    a. one owner at 150 memories, 12 sessions each saving 10 more at once: exactly 200 are kept;
#    b. one owner at 45 agents in use, 10 sessions each saving one more at once: exactly 50 are kept.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
# Fixture owners no other suite uses.
readonly OWNER_MEM='02020000-0000-4000-e900-000000000001'
readonly OWNER_AGT='02020000-0000-4000-e900-000000000002'

log() { printf '[hiku-mine] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

# ── 1. One rolled-back transaction ──
log 'Running the 0202 posture, constraint, limit and guard assertions against the complete schema...'
psql_q < "$TESTS/hiku_mine_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_hkm'")" = 0 ] \
  || fail 'the assert file left its _hkm schema behind'
[ "$(psql_v "select (select count(*) from screening_v2.hiku_memories) + (select count(*) from screening_v2.hiku_user_agents) + (select count(*) from screening_v2.hiku_chat_agents)")" = 0 ] \
  || fail 'the assert file left rows behind'

# ── 2. Parallel sessions ──
cleanup() {
  psql_q >/dev/null 2>&1 <<SQL || true
delete from screening_v2.hiku_memories where owner_id in ('${OWNER_MEM}', '${OWNER_AGT}');
delete from screening_v2.hiku_user_agents where owner_id in ('${OWNER_MEM}', '${OWNER_AGT}');
SQL
}
trap cleanup EXIT INT TERM
cleanup

# a. 150 memories committed, then 12 sessions x 10 single-row inserts racing; each refused insert is caught.
psql_q -c "insert into screening_v2.hiku_memories (owner_id, kind, text) select '${OWNER_MEM}', 'note', 'seed ' || g from generate_series(1, 150) g;"
for s in $(seq 1 12); do
  psql_q >/dev/null 2>&1 <<SQL &
do \$\$
begin
  for i in 1..10 loop
    begin
      insert into screening_v2.hiku_memories (owner_id, kind, text) values ('${OWNER_MEM}', 'note', 'race ${s}-' || i);
    exception when others then
      if sqlstate <> 'P0001' then raise; end if;
    end;
  end loop;
end \$\$;
SQL
done
wait
got="$(psql_v "select count(*) from screening_v2.hiku_memories where owner_id = '${OWNER_MEM}'")"
[ "$got" = 200 ] || fail "parallel memory saves kept ${got}, want exactly 200"
log 'a. 12 parallel sessions could not pass 200 memories'

# b. 45 agents in use committed, then 10 sessions each adding one.
psql_q -c "insert into screening_v2.hiku_user_agents (owner_id, name, instructions) select '${OWNER_AGT}', 'seed ' || g, 'x' from generate_series(1, 45) g;"
for s in $(seq 1 10); do
  psql_q >/dev/null 2>&1 <<SQL &
do \$\$
begin
  insert into screening_v2.hiku_user_agents (owner_id, name, instructions) values ('${OWNER_AGT}', 'race ${s}', 'x');
exception when others then
  if sqlstate <> 'P0001' then raise; end if;
end \$\$;
SQL
done
wait
got="$(psql_v "select count(*) from screening_v2.hiku_user_agents where owner_id = '${OWNER_AGT}' and archived_at is null")"
[ "$got" = 50 ] || fail "parallel agent saves kept ${got} in use, want exactly 50"
log 'b. 10 parallel sessions could not pass 50 agents in use'

cleanup
trap - EXIT INT TERM
[ "$(psql_v "select (select count(*) from screening_v2.hiku_memories where owner_id in ('${OWNER_MEM}', '${OWNER_AGT}')) + (select count(*) from screening_v2.hiku_user_agents where owner_id in ('${OWNER_MEM}', '${OWNER_AGT}'))")" = 0 ] \
  || fail 'fixtures were left behind'
log 'PASS: 0202 assertions and the parallel limits'
