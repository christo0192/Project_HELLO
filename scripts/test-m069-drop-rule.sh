#!/usr/bin/env bash
# Migration 0269: no call straight back after a hang-up in the interview.
#
#   test-m069-drop-rule.sh         the assertions (m069_drop_rule_assert.sql), one rolled-back transaction
#   test-m069-drop-rule.sh race    two things that reach one interview at the same moment, with two REAL sessions
#
#   drop,drop          the hang-up is reported twice, by two sources
#   drop,answer        the last answer is written while the hang-up is reported
#   drop,tap           they press "Call me now" while the hang-up is reported
#   drop,ring          they ring us while the hang-up is reported
#   drop,reclaim       the reconciler reports the hang-up while the sweep takes the lost call back
#   finish,admit       the sweep ends a kept interview after five days while the dialler admits its next call
#
# Each pair runs three ways: the first one still open when the second arrives, the other way round, and both at the
# same instant, several times. No order may deadlock, fail, decide twice, lose an answer or leave two calls live.
#
# The race commits its rows, so run it only on a database that is thrown away or reset afterwards. The fixtures are
# those of m065_pr1b_assert.sql under names of their own. Another Postgres: M069_PSQL="psql -h ... -d x".
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
read -r -a PSQL <<< "${M069_PSQL:-docker exec -i $SUPABASE_DB_CONTAINER psql -U postgres -d postgres}"
readonly FIXTURES='app/supabase/tests/m065_pr1b_assert.sql'
readonly ASSERTIONS='app/supabase/tests/m069_drop_rule_assert.sql'
readonly ROUNDS="${M069_RACE_ROUNDS:-4}"

log() { printf '[m069-drop-rule] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fixtures() { sed -n '1,/^-- ═══ H\. /p' "$FIXTURES" | sed 's/m065/m069/g; s/M065/M069/g'; }

if [ "${1:-}" != race ]; then
  # The suites before this one leave the dead rows of their rolled-back transactions: with them the many steps take minutes.
  "${PSQL[@]}" -X -q -c 'vacuum (analyze) screening_v2.call_sessions, screening_v2.phone_call_attempts, screening_v2.phone_engagements, screening_v2.phone_call_events, screening_v2.candidates, screening_v2.ashby_application_links, screening_v2.audit_events'
  { fixtures; cat "$ASSERTIONS"; } | "${PSQL[@]}" -X -q -v ON_ERROR_STOP=1
  log 'PASS: with the switch off nothing changes; with it on a hang-up waits, no answer is lost, nobody is called a fourth time'
  exit 0
fi

WORK="$(mktemp -d)"
readonly WORK
fail() { log "FAIL: $*"; exit 1; }
sql() { "${PSQL[@]}" -X -q -t -A -v ON_ERROR_STOP=1 | tr -d '\r'; }
q() { printf '%s\n' "$1" | sql; }
cleanup() {
  touch "$WORK/go"; wait || true
  q 'update screening_v2.phone_dial_rules set drop_quick_percent = null where id; drop schema if exists _m069 cascade;' >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

log 'Loading the fixtures...'
{
  fixtures
  # The helpers of the assertions, up to its first block.
  sed '/^do \$\$/,$d' "$ASSERTIONS"
  cat <<'SQL'
select _m069.pct(50);
update screening_v2.whatsapp_control set tap_on = true where control_key = 'default';
create function _m069.eng_of(p_n integer) returns uuid language sql stable as $$
  select x.id from screening_v2.phone_engagements x
   where x.candidate_id = md5('m069:cand:race' || p_n)::uuid order by x.cycle_number desc limit 1; $$;
create function _m069.last_of(p_n integer) returns uuid language sql stable as $$
  select a.id from screening_v2.phone_call_attempts a
   where a.engagement_id = _m069.eng_of(p_n) and a.kind <> 'inbound' order by a.attempt_seq desc limit 1; $$;
-- A person in the interview, p_pos of 9 questions behind them; for finish,admit one whose hang-up is five days old.
create function _m069.race_call(p_n integer, p_pos integer, p_pair text) returns void language plpgsql as $$
declare e uuid := _m069.fx('race' || p_n, 'eligible', p_n); a uuid; s uuid;
begin
  if p_pair = 'finish,admit' then
    a := _m069.talk(e, 'initial', _m069.at(0), p_pos);
    return;
  end if;
  a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9);
  perform _m069.said(s, false); perform _m069.pos(s, p_pos);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_inbound_at,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  select g.application_link_id, g.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), _m069.at(0, 302), _m069.at(-1), _m069.at(-1), _m069.at(-1), _m069.at(-1)
    from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = e;
end;
$$;
create function _m069.race_do(p_what text, p_n integer) returns text language plpgsql as $$
declare e uuid := _m069.eng_of(p_n); a uuid := _m069.last_of(p_n); s uuid := (_m069.eng(e)).session_id;
begin
  return case p_what
    when 'drop'    then _m069.post(a, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation')->>'status'
    when 'drop2'   then _m069.post(a, 'sip.participant_left', _m069.at(0, 301), null, 'livekit_webhook')->>'status'
    when 'late'    then _m069.post(a, 'sip.participant_left', _m069.at(0, 1200), null, 'reconciliation')->>'status'
    when 'answer'  then screening_v2.commit_phone_question_boundary(s, 'k9', 8, 'm069-last',
      '[{"speaker":"bot","text":"Question 9?"},{"speaker":"candidate","text":"fixture"}]'::jsonb, 'asked_answered', _m069.at(0, 300))->>'status'
    when 'tap'     then screening_v2.whatsapp_tap_press((select t.id from screening_v2.whatsapp_threads t
      where t.candidate_id = (_m069.eng(e)).candidate_id), _m069.at(0, 302))
    when 'ring'    then _m069.ans('race' || p_n, _m069.phone(p_n), _m069.at(0, 302))->>'route'
    when 'reclaim' then (screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1200)) is not null)::text
    when 'finish'  then coalesce((_m069.sweep(e, _m069.at(5, 400), true))->>'transitioned', 'left')
    when 'admit'   then screening_v2.admit_phone_attempt(e, 'initial', 'm069', 180, _m069.at(5, 400))->>'status'
  end;
end;
$$;
create function _m069.race_ok(p_pair text, p_n integer) returns text language plpgsql as $$
declare e screening_v2.phone_engagements := _m069.eng(_m069.eng_of(p_n)); a screening_v2.phone_call_attempts; s text; n bigint; r jsonb; before text;
begin
  -- The sweep passes by a screening that is locked at that moment and takes it on its next run.
  if p_pair = 'drop,reclaim' then perform screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1260)); e := _m069.eng(e.id); end if;
  a := _m069.att((select x.id from screening_v2.phone_call_attempts x where x.engagement_id = e.id order by x.attempt_seq limit 1));
  select status into s from screening_v2.call_sessions where id = e.session_id;
  select count(*) into n from screening_v2.phone_call_attempts x
   where x.engagement_id = e.id and x.state in ('admitted','ringing','answered_unclassified','human','machine');
  perform _m069.chk(p_pair || ' one live call at most', n <= (p_pair in ('drop,ring', 'finish,admit'))::integer, n::text);
  perform _m069.chk(p_pair || ' first call over', a.ended_at is not null, to_jsonb(a)::text);
  if p_pair = 'drop,drop' then
    perform _m069.chk(p_pair || ' decided once', a.drop_rule = 'quick' and e.state = 'reconnecting' and e.reconnects_used = 1, _m069.st(e.id));
  elsif p_pair = 'drop,answer' then
    -- Whichever comes first, both know of each other: the quick call is not placed.
    perform _m069.chk(p_pair || ' the answer is in', (select current_question_index from screening_v2.call_sessions where id = e.session_id) = 9);
    perform _m069.chk(p_pair || ' no call any more', a.drop_rule = 'done' and e.state = 'eligible' and e.next_eligible_at > _m069.at(9), _m069.st(e.id));
    r := _m069.sweep(e.id, _m069.at(0, 7200));
    perform _m069.chk(p_pair || ' scored', r->>'covered' = '9' and r->>'score_suppressed' = 'false', r::text);
  elsif p_pair = 'drop,tap' then
    perform _m069.chk(p_pair || ' kept', s = 'in_progress' and a.drop_rule = 'next_day' and e.state = 'eligible'
      and e.next_eligible_at in (_m069.tomorrow(_m069.at(0)), _m069.at(0, 302)), _m069.st(e.id));
    -- Whichever came first, the request is honoured: at once, or by the follow-ups of the next moment.
    perform screening_v2.whatsapp_tap_followups(_m069.at(0, 303), 20);
    perform _m069.chk(p_pair || ' they get their call', screening_v2.phone_due_row_dialable(e.id, _m069.at(0, 304))
      and exists (select 1 from screening_v2.whatsapp_threads t where t.tap_engagement_id = e.id and t.tap_outcome = 'stamped' and t.tap_in_call_at is null), _m069.st(e.id));
  elsif p_pair = 'drop,ring' then
    perform _m069.chk(p_pair || ' kept', s = 'in_progress' and a.drop_rule = 'next_day' and e.terminal_at is null, _m069.st(e.id));
  elsif p_pair = 'drop,reclaim' then
    perform _m069.chk(p_pair || ' decided once', s = 'in_progress' and e.state in ('eligible', 'reconnecting')
      and (a.drop_rule = 'next_day' or a.state = 'abandoned'), _m069.st(e.id) || to_jsonb(a)::text);
  elsif p_pair = 'finish,admit' then
    s := s || '/' || n;
    perform _m069.chk(p_pair || ' the answers are scored or the call goes on', s in ('in_progress/1', 'completed/0', 'completed/1'), s);
  end if;
  before := _m069.st(e.id) || _m069.marks(e.id);
  if p_pair like 'drop,%' then
    perform _m069.post(a.id, 'sip.participant_left', _m069.at(0, 1300), null, 'reconciliation');
    perform _m069.chk(p_pair || ' a repeat changes nothing', before = _m069.st(e.id) || _m069.marks(e.id), _m069.st(e.id));
  end if;
  return s || ' ' || _m069.marks(e.id);
end;
$$;
commit;
SQL
} | sql >/dev/null

n=3000
# reached <number>: waits until the holding session has done its part.
reached() {
  for _ in $(seq 1 200); do
    [ "$(q "select count(*) from pg_locks where locktype = 'advisory' and classid = 6900 and objid = $1 and granted;")" = 1 ] && return 0
    sleep .05
  done
  touch "$WORK/go"
  fail "the holding session never got that far: $(cat "$WORK/first")"
}
held() {
  result="$(q "select _m069.race_ok('$1', $n);" 2> "$WORK/held")" && [ -n "$result" ] || fail "$1: $(cat "$WORK/held")"
}
fresh() {
  n=$((n + 1)); q "select _m069.race_call($n, $1, '$2');" >/dev/null
}
open_first() {
  local first="$1" second="$2" pair="$3" pos="$4" holder waiter
  fresh "$pos" "$pair"
  rm -f "$WORK/go"
  {
    printf 'begin;\nselect _m069.race_do($$%s$$, %s);\nselect pg_advisory_xact_lock(6900, %s);\n' "$first" "$n" "$n"
    while [ ! -e "$WORK/go" ]; do sleep .05; done
    printf 'commit;\n'
  } | sql > "$WORK/first" 2>&1 &
  holder=$!
  reached "$n"
  q "select _m069.race_do('$second', $n);" > "$WORK/second" 2>&1 &
  waiter=$!
  sleep .7; touch "$WORK/go"
  wait "$holder" || fail "$first (open) then $second: $(cat "$WORK/first")"
  wait "$waiter" || fail "$first (open) then $second: $(cat "$WORK/second")"
  held "$pair"
  # The call is admitted first: the interview must not be closed under it.
  case "$pair $first $result" in 'finish,admit admit in_progress/1 '*) ;; 'finish,admit admit '*) fail "admit (open) then finish: $result" ;; esac
  log "ok: $first still open, $second arrives: $(head -1 "$WORK/first") / $(cat "$WORK/second") -> $result"
}
together() {
  local first="$1" second="$2" pair="$3" pos="$4" at pids p i who seen=''
  for i in $(seq 1 "$ROUNDS"); do
    fresh "$pos" "$pair"
    at="$(q "select clock_timestamp() + interval '1200 milliseconds';")"; pids=()
    for who in 1 2; do
      p="$first"; [ "$who" = 1 ] || p="$second"
      printf "select pg_sleep(greatest(0, extract(epoch from '%s'::timestamptz - clock_timestamp()))) is null;\nselect _m069.race_do('%s', %s);\n" "$at" "$p" "$n" \
        | sql > "$WORK/t$who" 2>&1 &
      pids+=("$!")
    done
    for p in "${pids[@]}"; do wait "$p" || fail "$pair together, round $i: $(cat "$WORK/t1" "$WORK/t2")"; done
    held "$pair"
    seen="$seen $(tail -qn 1 "$WORK/t1" "$WORK/t2" | paste -sd /)->$result;"
  done
  log "ok: $first and $second together, $ROUNDS rounds:$seen"
}

while read -r pair one two pos; do
  open_first "$one" "$two" "$pair" "$pos"
  open_first "$two" "$one" "$pair" "$pos"
  together "$one" "$two" "$pair" "$pos"
done <<'PAIRS'
drop,drop drop drop2 5
drop,answer drop answer 8
drop,tap drop tap 3
drop,ring drop ring 3
drop,reclaim late reclaim 3
finish,admit finish admit 3
PAIRS
log 'PASS: no order deadlocks, decides twice, loses an answer or leaves two calls live'
