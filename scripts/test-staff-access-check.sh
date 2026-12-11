#!/usr/bin/env bash
# Migration 0182 (M045 S7, the sign-in check) run inside scripts/supabase-test.sh's already-started
# local Supabase stack, which has applied the complete migration chain: the real auth schema and the
# real role grants, never stubs.
#
# 1. app/supabase/tests/staff_access_check_assert.sql, in one rolled-back transaction:
#    staff_access_check against resolve_allowlist_access (0133) state by state (it answers ok only
#    where the locking resolver grants the same role and changes nothing), on the real auth.users,
#    auth.sessions and auth.identities; its posture (STABLE, SECURITY DEFINER, fixed search_path);
#    the real grants (service_role may execute it, anon, authenticated and PUBLIC may not; its owner
#    can read auth.users and auth.sessions); no row lock in one session.
# 2. The property the step exists for, with TWO real sessions: while one transaction holds
#    FOR UPDATE on the person's allowlist row, staff_access_check answers `ok` at once under
#    lock_timeout = 1s, and resolve_allowlist_access waits and fails with lock_not_available.
#    Its fixture is committed (a second session must see it) and always deleted again, also on
#    failure; the script then checks that nothing of either part is left behind.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly TESTS="app/supabase/tests"
readonly HOLDER_APP='m045_s7_lock_holder'
# The two-session fixture: ids and an address no other suite uses.
readonly LOCK_USER='01820000-0000-4000-c000-000000000001'
readonly LOCK_SESSION='01820000-0000-4000-d000-000000000001'
readonly LOCK_EMAIL='s7.lock.proof@dexity.com'

log() { printf '[staff-access-check] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
psql_q() { docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 "$@"; }
psql_v() { docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A -v ON_ERROR_STOP=1 -c "$1"; }

docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null \
  || { log "ERROR: expected Supabase database container $SUPABASE_DB_CONTAINER"; exit 1; }

# ── 1. The state matrix and the posture, one rolled-back transaction ──
log 'Running the 0182 state matrix and posture assertions against the complete schema...'
psql_q < "$TESTS/staff_access_check_assert.sql"
[ "$(psql_v "select count(*) from pg_namespace where nspname = '_sac'")" = 0 ] \
  || fail 'the assert file left its _sac schema behind'
[ "$(psql_v "select count(*) from auth.users where id::text like '01820000-0000-4000-a000-%'")" = 0 ] \
  || fail 'the assert file left fixture logins behind'

# ── 2. Two sessions: the read-only check does not wait behind FOR UPDATE ──
holder_pid=''
cleanup() {
  psql_v "select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = '${HOLDER_APP}'" >/dev/null 2>&1 || true
  if [ -n "$holder_pid" ]; then wait "$holder_pid" 2>/dev/null || true; fi
  psql_q >/dev/null 2>&1 <<SQL || true
delete from screening_v2.recruiter_memberships where user_id = '${LOCK_USER}';
delete from screening_v2.email_allowlist where email_normalized = '${LOCK_EMAIL}';
delete from auth.sessions where id = '${LOCK_SESSION}';
delete from auth.users where id = '${LOCK_USER}';
SQL
}
trap cleanup EXIT INT TERM

log 'Committing the two-session fixture (one live staff login, its session, entry and membership)...'
psql_q <<SQL
begin;
insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data)
values ('${LOCK_USER}', '${LOCK_EMAIL}', now() - interval '1 day', '{"provider":"google"}');
insert into auth.sessions (id, user_id) values ('${LOCK_SESSION}', '${LOCK_USER}');
insert into screening_v2.email_allowlist (email, email_normalized, role, active, linked_user_id, linked_at)
values ('${LOCK_EMAIL}', '${LOCK_EMAIL}', 'interviewer', true, '${LOCK_USER}', now());
insert into screening_v2.recruiter_memberships (user_id, role, active) values ('${LOCK_USER}', 'interviewer', true);
commit;
SQL
[ "$(psql_v "select screening_v2.staff_access_check('${LOCK_USER}', '${LOCK_SESSION}', '${LOCK_EMAIL}')->>'status'")" = ok ] \
  || fail 'control: staff_access_check does not answer ok for the fixture without contention'

log 'Session A: holding FOR UPDATE on the allowlist row...'
docker exec -i -e PGAPPNAME="$HOLDER_APP" "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL &
begin;
select 1 from screening_v2.email_allowlist where email_normalized = '${LOCK_EMAIL}' for update;
select pg_sleep(60);
commit;
SQL
holder_pid=$!

held=0
for _ in $(seq 1 60); do
  if [ "$(psql_v "select count(*) from pg_stat_activity where application_name = '${HOLDER_APP}' and state = 'active' and query like '%pg_sleep%'")" = 1 ]; then
    held=1
    break
  fi
  sleep 0.5
done
[ "$held" = 1 ] || fail 'session A never reached its sleep while holding the row lock'
# Control: the row really is locked (a NOWAIT lock attempt is refused).
nowait=$(psql_v "do \$\$ begin perform 1 from screening_v2.email_allowlist where email_normalized = '${LOCK_EMAIL}' for update nowait; raise notice 'control: row-free'; exception when lock_not_available then raise notice 'control: row-held'; end \$\$;" 2>&1 || true)
printf '%s\n' "$nowait" | grep -q 'control: row-held' \
  || fail "control: the row is not locked by session A ($nowait)"

log 'Session B: staff_access_check under lock_timeout = 1s must answer ok without waiting...'
psql_q <<SQL
set lock_timeout = '1s';
set statement_timeout = '10s';
do \$\$
declare
  t0 timestamptz := clock_timestamp();
  v_answer jsonb;
begin
  v_answer := screening_v2.staff_access_check('${LOCK_USER}', '${LOCK_SESSION}', '${LOCK_EMAIL}');
  if v_answer->>'status' <> 'ok' or v_answer->>'role' <> 'interviewer' then
    raise exception 'staff_access_check answered % while the row was locked', v_answer;
  end if;
  if clock_timestamp() - t0 > interval '500 milliseconds' then
    raise exception 'staff_access_check took % while the row was locked (it waited)', clock_timestamp() - t0;
  end if;
  raise notice 'staff_access_check answered ok in % with the row held FOR UPDATE by another session', clock_timestamp() - t0;
end \$\$;
SQL

log 'Session B: resolve_allowlist_access under lock_timeout = 1s must wait and time out...'
psql_q <<SQL
set lock_timeout = '1s';
set statement_timeout = '10s';
do \$\$
declare
  t0 timestamptz := clock_timestamp();
begin
  perform screening_v2.resolve_allowlist_access('${LOCK_USER}', '${LOCK_EMAIL}');
  raise exception 'resolve_allowlist_access did not wait for the row lock';
exception when lock_not_available then
  if clock_timestamp() - t0 < interval '900 milliseconds' then
    raise exception 'resolve_allowlist_access failed after only % (not a lock wait)', clock_timestamp() - t0;
  end if;
  raise notice 'resolve_allowlist_access waited % and timed out on the row lock, as expected', clock_timestamp() - t0;
end \$\$;
SQL

cleanup
trap - EXIT INT TERM
[ "$(psql_v "select (select count(*) from auth.users where id = '${LOCK_USER}') + (select count(*) from auth.sessions where id = '${LOCK_SESSION}') + (select count(*) from screening_v2.email_allowlist where email_normalized = '${LOCK_EMAIL}') + (select count(*) from screening_v2.recruiter_memberships where user_id = '${LOCK_USER}')")" = 0 ] \
  || fail 'the two-session fixture was not removed'
[ "$(psql_v "select count(*) from pg_stat_activity where application_name = '${HOLDER_APP}'")" = 0 ] \
  || fail 'session A is still connected'

log 'PASS: staff_access_check matches resolve_allowlist_access state by state, is service_role only, and answers without waiting behind FOR UPDATE'
