#!/usr/bin/env bash
# Migration 0257 (M065), the moments two callbacks of one inbound call arrive together, with two REAL sessions.
#
#   lost,lost   the bot is reported lost twice at once
#   key,left    the caller presses 1 while the event that ends their attempt is written
#   key,sweep   the caller presses 1 while the sweep ends the attempt
#   key,hang    the caller presses 1 and hangs up at once
#   lost,hang   the bot is reported lost while the caller hangs up
#   end,hang    the API ends an attempt that never reached the bot while the caller hangs up
#
# Each pair runs three ways: the first one still open when the second arrives, the other way round, and both at
# the same instant, several times. A key press is also stopped halfway, with only the call row locked, while the
# other callback arrives. No order may deadlock, fail, end an attempt twice, or plan two calls.
#
# end,hang is the one pair with opposite lock orders. The hang-up is made to lose that deadlock: its row must still
# get its end and its length.
#
# Controls: the halfway case with a hang-up that locks the screening before the call row must deadlock, and a
# hang-up without its handler must fail in the end,hang case; otherwise the two cases would prove nothing.
#
# The rows are committed, so run it only on a database that is thrown away or reset afterwards. The helpers are
# those of m065_pr1b_assert.sql. Another Postgres: M065_PSQL="psql -h ... -U postgres -d x".
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
read -r -a PSQL <<< "${M065_PSQL:-docker exec -i $SUPABASE_DB_CONTAINER psql -U postgres -d postgres}"
readonly ASSERTIONS='app/supabase/tests/m065_pr1b_assert.sql'
readonly MIGRATION='app/supabase/migrations/0257_phone_inbound_requests.sql'
readonly ROUNDS="${M065_RACE_ROUNDS:-4}"
WORK="$(mktemp -d)"
readonly WORK

log() { printf '[m065-race] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
sql() { "${PSQL[@]}" -X -q -t -A -v ON_ERROR_STOP=1 | tr -d '\r'; }
q() { printf '%s\n' "$1" | sql; }
cleanup() { touch "$WORK/go"; wait || true; q 'drop schema if exists _m065 cascade;' >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

log 'Loading the fixtures...'
{
  sed -n '1,/^-- ═══ H\. /p' "$ASSERTIONS"
  cat <<'SQL'
-- An inbound-only call: answered, no consent yet. p_lost: yes, no (the race is about that), ringing
-- (not answered yet), or late (just before the
-- sweep takes the attempt of a worker that has long been silent).
create function _m065.race_call(p_n integer, p_lost text) returns text language plpgsql as $$
declare a uuid;
begin
  perform _m065.prior('N', p_n);
  a := _m065.ring1('N', p_n, p_lost <> 'ringing');
  if p_lost in ('yes', 'late') then
    perform screening_v2.phone_inbound_bot_lost(_m065.cu('N' || p_n), _m065.at(0, case p_lost when 'late' then 1190 else 60 end));
  end if;
  return a::text;
end;
$$;
create function _m065.race_do(p_what text, p_n integer) returns text language plpgsql as $$
declare c text := 'N' || p_n; a uuid := (_m065.row('N' || p_n)).inbound_attempt_id;
begin
  return case p_what
    when 'lost'  then screening_v2.phone_inbound_bot_lost(_m065.cu(c), _m065.at(0, 60))->>'status'
    when 'key'   then coalesce(_m065.key(c, '1', p_n, extract(epoch from (_m065.row(c)).greeted_at - _m065.at(0)) + 10)->>'outcome', 'none')
    when 'end'   then screening_v2.end_phone_inbound_attempt_for_call(_m065.cu(c), 'worker_no_join', _m065.at(0, 70))->>'status'
    when 'hang'  then _m065.hang(c, 75)
    when 'left'  then _m065.post(a, 'sip.participant_left', _m065.at(0, 72), null, 'reconciliation')->>'status'
    when 'sweep' then (screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1200)) is not null)::text
  end;
exception when deadlock_detected then
  -- phone_inbound_answer goes on in the same way when its own end of the attempt loses.
  if p_what = 'end' then return 'gave way'; end if;
  raise;
end;
$$;
-- What holds after every race: the attempt is over once, nothing is live, at most one call is planned.
create function _m065.race_ok(p_pair text, p_n integer) returns text language plpgsql as $$
declare i screening_v2.phone_inbound_calls := _m065.row('N' || p_n); a screening_v2.phone_call_attempts; e screening_v2.phone_engagements; n bigint; before text;
begin
  -- The sweep passes by a screening that is locked at that moment and takes it on its next run.
  if p_pair = 'key,sweep' then perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1260)); end if;
  a := _m065.att(i.inbound_attempt_id); e := _m065.eng(a.engagement_id);
  if p_pair in ('lost,lost', 'lost,hang') then
    perform _m065.chk(p_pair || ' bot row', i.bot_fallback = 'bot_lost' or i.outcome = 'bridged', to_jsonb(i)::text);
  end if;
  if p_pair = 'lost,lost' then
    perform _m065.chk(p_pair || ' greeted once', i.greeted_at = _m065.at(0, 60) and i.outcome is null and a.state = 'human', to_jsonb(i)::text);
  end if;
  if p_pair in ('lost,lost', 'key,hang', 'lost,hang') then
    -- The media side tells last, as in production.
    perform _m065.post(a.id, 'sip.participant_left', _m065.at(0, 90), null, 'reconciliation');
    a := _m065.att(a.id); e := _m065.eng(e.id);
  end if;
  select count(*) into n from screening_v2.phone_call_attempts x
   where x.engagement_id = e.id and x.state in ('admitted','ringing','answered_unclassified','human','machine');
  perform _m065.chk(p_pair || ' attempt over', n = 0 and a.ended_at is not null, to_jsonb(a)::text);
  if p_pair = 'end,hang' then
    perform _m065.chk(p_pair || ' the row is closed', i.ended_at = _m065.at(0, 75) and i.bill_seconds = 30 and i.step = 'done'
      and i.outcome in ('caller_left', 'no_key'), to_jsonb(i)::text);
    perform _m065.chk(p_pair || ' nothing is charged or owed', a.state = 'abandoned' and a.abandon_reason = 'infra_deferred' and e.inbound_only, to_jsonb(a)::text);
  end if;
  select count(*) into n from screening_v2.phone_engagements x where x.application_link_id = e.application_link_id and x.terminal_at is null;
  perform _m065.chk(p_pair || ' one open cycle at most', n <= 1, n::text);
  -- A key that arrives after the hang-up is written is stale, as on the recorded line: nobody asked for a call.
  if p_pair like 'key,%' and not (p_pair = 'key,hang' and i.key_pressed is null and i.outcome = 'bridged') then
    perform _m065.chk(p_pair || ' the press counts', i.key_pressed = '1' and i.outcome in ('stamped', 'in_call', 'soon'), to_jsonb(i)::text);
    perform _m065.chk(p_pair || ' a call is owed', not e.inbound_only and e.terminal_at is null and e.next_eligible_at is not null, _m065.st(e.id));
  end if;
  -- Everything again: nothing moves.
  before := to_jsonb(_m065.att(a.id))::text || _m065.st(e.id);
  perform _m065.post(a.id, 'sip.participant_left', _m065.at(0, 95), null, 'reconciliation');
  perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1300));
  perform _m065.chk(p_pair || ' repeats change nothing', before = to_jsonb(_m065.att(a.id))::text || _m065.st(e.id), _m065.st(e.id));
  return coalesce(i.outcome, '-');
end;
$$;
commit;
SQL
} | sql >/dev/null

# held <pair>: what must hold after the race of number n; sets result. A failed check ends the run.
held() {
  result="$(q "select _m065.race_ok('$1', $n);" 2> "$WORK/held")" && [ -n "$result" ] || fail "$1: $(cat "$WORK/held")"
}
n=700
# reached <number>: waits until the holding session has done its part.
reached() {
  for _ in $(seq 1 200); do
    [ "$(q "select count(*) from pg_locks where locktype = 'advisory' and classid = 6500 and objid = $1 and granted;")" = 1 ] && return 0
    sleep .05
  done
  touch "$WORK/go"
  fail "the holding session never got that far: $(cat "$WORK/first")"
}
# halfway <second>: the key press holds the call row and has not reached the screening yet. Sets key_exit, other_exit.
halfway() {
  local second="$1" lost="$2" holder waiter
  n=$((n + 1)); q "select _m065.race_call($n, '$lost');" >/dev/null
  rm -f "$WORK/go"
  {
    printf 'begin;\nselect count(*) from (select 1 from screening_v2.phone_inbound_calls where plivo_call_uuid = _m065.cu($$N%s$$) for update) x;\nselect pg_advisory_xact_lock(6500, %s);\n' "$n" "$n"
    while [ ! -e "$WORK/go" ]; do sleep .05; done
    printf 'select _m065.race_do($$key$$, %s);\ncommit;\n' "$n"
  } | sql > "$WORK/first" 2>&1 &
  holder=$!
  reached "$n"
  q "select _m065.race_do('$second', $n);" > "$WORK/second" 2>&1 &
  waiter=$!
  # The second one is either waiting for a lock or done.
  sleep 1; touch "$WORK/go"
  key_exit=0; other_exit=0
  wait "$holder" || key_exit=$?
  wait "$waiter" || other_exit=$?
}
# open_first <first> <second>: the second arrives while the first has done its work and not committed.
open_first() {
  local first="$1" second="$2" pair="$3" lost="$4" holder waiter
  n=$((n + 1)); q "select _m065.race_call($n, '$lost');" >/dev/null
  rm -f "$WORK/go"
  {
    printf 'begin;\nselect _m065.race_do($$%s$$, %s);\nselect pg_advisory_xact_lock(6500, %s);\n' "$first" "$n" "$n"
    while [ ! -e "$WORK/go" ]; do sleep .05; done
    printf 'commit;\n'
  } | sql > "$WORK/first" 2>&1 &
  holder=$!
  reached "$n"
  q "select _m065.race_do('$second', $n);" > "$WORK/second" 2>&1 &
  waiter=$!
  sleep .7; touch "$WORK/go"
  wait "$holder" || fail "$first (open) then $second: $(cat "$WORK/first")"
  wait "$waiter" || fail "$first (open) then $second: $(cat "$WORK/second")"
  held "$pair"
  log "ok: $first still open, $second arrives: $(head -1 "$WORK/first") / $(cat "$WORK/second") -> $result"
}
together() {
  local first="$1" second="$2" pair="$3" lost="$4" at pids p i who seen=''
  for i in $(seq 1 "$ROUNDS"); do
    n=$((n + 1)); q "select _m065.race_call($n, '$lost');" >/dev/null
    at="$(q "select clock_timestamp() + interval '1200 milliseconds';")"; pids=()
    for who in 1 2; do
      p="$first"; [ "$who" = 1 ] || p="$second"
      printf "select pg_sleep(greatest(0, extract(epoch from '%s'::timestamptz - clock_timestamp()))) is null;\nselect _m065.race_do('%s', %s);\n" "$at" "$p" "$n" \
        | sql > "$WORK/t$who" 2>&1 &
      pids+=("$!")
    done
    for p in "${pids[@]}"; do wait "$p" || fail "$pair together, round $i: $(cat "$WORK/t1" "$WORK/t2")"; done
    held "$pair"
    seen="$seen $(tail -qn 1 "$WORK/t1" "$WORK/t2" | paste -sd /)->$result"
  done
  log "ok: $first and $second together, $ROUNDS rounds:$seen"
}

for pair in 'lost lost no' 'key left yes' 'key sweep late' 'key hang yes' 'lost hang no' 'end hang ringing'; do
  read -r one two lost <<< "$pair"
  open_first "$one" "$two" "$one,$two" "$lost"
  [ "$one" = "$two" ] || open_first "$two" "$one" "$one,$two" "$lost"
  together "$one" "$two" "$one,$two" "$lost"
done

for second in left sweep hang; do
  if [ "$second" = sweep ]; then halfway "$second" late; else halfway "$second" yes; fi
  [ "$key_exit$other_exit" = 00 ] || fail "key halfway, $second arrives: $(cat "$WORK/first" "$WORK/second")"
  held "key,$second"
  log "ok: key halfway, $second arrives: $(cat "$WORK/second") -> $result"
done

# crossed: the end of the attempt holds the screening, the hang-up holds the call row and waits; then the end wants
# the row. The end goes on as soon as it sees the hang-up wait, so the hang-up is the first to look for a deadlock
# (after one second) and the one Postgres stops. Sets end_exit, hang_exit.
crossed() {
  local holder waiter
  n=$((n + 1)); q "select _m065.race_call($n, 'ringing');" >/dev/null
  sql > "$WORK/first" 2>&1 <<SQL &
begin;
select count(*) from (select 1 from screening_v2.phone_engagements
  where id = (_m065.att((_m065.row('N$n')).inbound_attempt_id)).engagement_id for update) x;
select pg_advisory_xact_lock(6500, $n);
do \$\$ begin
  for i in 1..3000 loop
    exit when exists (select 1 from pg_locks where not granted and locktype in ('transactionid', 'tuple'));
    perform pg_sleep(.01);
  end loop;
end \$\$;
select _m065.race_do('end', $n);
commit;
SQL
  holder=$!
  reached "$n"
  q "select _m065.race_do('hang', $n);" > "$WORK/second" 2>&1 &
  waiter=$!
  end_exit=0; hang_exit=0
  wait "$holder" || end_exit=$?
  wait "$waiter" || hang_exit=$?
}
crossed
[ "$end_exit$hang_exit" = 00 ] || fail "end holds the screening, hang arrives: $(cat "$WORK/first" "$WORK/second")"
held 'end,hang'
crossed_end="$(tail -n 1 "$WORK/first")"
log "ok: end holds the screening, hang arrives: $crossed_end / $(cat "$WORK/second") -> $result"

# The hang-up of 0257 without its handler, then without its first lock too.
sed -n '/^create or replace function screening_v2\.phone_callback_hangup(/,/^\$\$;/p' "$MIGRATION" > "$WORK/with.sql"
perl -0pe 's/  exception\n    when deadlock_detected or lock_not_available then\n.*?\n  end;/  end;/s' "$WORK/with.sql" > "$WORK/bare.sql"
! cmp -s "$WORK/with.sql" "$WORK/bare.sql" || fail 'the handler of the hang-up was not found in the migration'
perl -0pe 's/perform 1 from (screening_v2\.phone_inbound_calls i\n.*?)\n      for update;\n    if found then/if exists (select 1 from $1) then/s' "$WORK/bare.sql" > "$WORK/without.sql"
! cmp -s "$WORK/bare.sql" "$WORK/without.sql" || fail 'the lock of the hang-up was not found in the migration'
sql < "$WORK/bare.sql"
crossed
grep -q 'deadlock detected' "$WORK/second" || fail "the control hang-up did not lose: $(cat "$WORK/first" "$WORK/second")"
[ "$crossed_end" = ended ] || fail "the hang-up was meant to give way, not the end: $crossed_end"
log 'ok: control, without its handler the hang-up fails in the same case'
sql < "$WORK/without.sql"
halfway hang yes
sql < "$WORK/with.sql"
grep -q 'deadlock detected' "$WORK/first" "$WORK/second" \
  || fail "the control did not deadlock: $(cat "$WORK/first" "$WORK/second")"
log 'ok: control, without the first lock of the hang-up the same case deadlocks'
log 'PASS'
