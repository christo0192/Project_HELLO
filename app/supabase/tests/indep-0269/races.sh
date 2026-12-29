#!/bin/bash
# THROWAWAY DATABASES ONLY. NEVER RUN ON PRODUCTION: it commits invented people into a copy of a local test database.
# Two connections at the same moment, for 0269 "no quick redial". Written from the described behaviour, not from the migration.
#   bash races.sh <source database> [rule|null]
# It copies the source database (the local Postgres of run.sh only), works in the copy, and drops the copy at the end.
# One side does its step and keeps its locks for five seconds; the other starts in that time. The overlap is checked.
cd "$(dirname "$0")" || exit 1
SRC=$1 MODE=${2:-rule} DB=m9_race W=$(mktemp -d)
[ -n "$SRC" ] || { echo "which database?"; exit 1; }
. ./pg.sh       # own port on 127.0.0.1 only
q -d postgres -c "drop database if exists $DB" -c "create database $DB template $SRC" >/dev/null 2>&1 || { echo "no copy of $SRC"; exit 1; }
sed '/^-- \[end of the helpers/,$d' stories.sql | sed 's/^set local /set /' > $W/helpers.sql; echo 'commit;' >> $W/helpers.sql
q -d $DB -v throwaway=yes -v mode=$MODE -f $W/helpers.sql >/dev/null || exit 1
q -d $DB -c "set client_min_messages = warning; alter table _m9.log add column if not exists dummy int; create table _m9.race (side text, t0 timestamptz, t1 timestamptz, r text)"
FAIL=0 N=0
say() { # say <what a failure means> <t|f> <detail>
  N=$((N+1)); if [ "$2" = t ]; then echo "pass $1"; else FAIL=$((FAIL+1)); echo "FAIL $1 [$3]"; fi; }
ask() { q -d $DB -At -c "set timezone = 'UTC'; $1" | tail -1; }
# fresh <story>: everybody else is closed, the story begins with the rule (or without) and runs to the first pause.
fresh() { ask "update _m9.fx set tag = tag" >/dev/null; q -d $DB -At >/dev/null <<SQL
set timezone = 'UTC';
update screening_v2.phone_call_attempts set state='abandoned', ended_at=admitted_at, lease_token=null, lease_owner=null, lease_expires_at=null where state in ('admitted','ringing','answered_unclassified','human','machine');
update screening_v2.phone_engagements set state='cancelled', state_reason='test', terminal_at=now() where terminal_at is null;
truncate _m9.race; delete from _m9.ask; 
insert into _m9.story (name, beh) values ('$1', '$2') on conflict do nothing;
select _m9.begin_story('$1', '$MODE' = 'rule');
SQL
E=$(ask "select eng from _m9.fx where tag = '$1'"); }
# both <sql of side A> <sql of side B>: A first, B while A holds its locks.
both() {
  q -d $DB -At -c "set timezone='UTC'" -c "begin" -c "insert into _m9.race select 'A', clock_timestamp(), null, ($1)::text" -c "select pg_sleep(5)" -c "update _m9.race set t1 = clock_timestamp() where side='A'" -c "commit" >$W/a.out 2>&1 & local a=$!
  sleep 0.8
  q -d $DB -At -c "set timezone='UTC'; do \$x\$ declare t0 timestamptz := clock_timestamp(); r text; begin r := ($2)::text; insert into _m9.race values ('B', t0, clock_timestamp(), r); end \$x\$" >$W/b.out 2>&1; local rb=$?
  wait $a; local ra=$?
  say "$3: neither side is thrown out (a deadlock loses the drop or the request)" $([ $ra = 0 ] && [ $rb = 0 ] && echo t || echo f) "$(cat $W/a.out $W/b.out | grep ERROR | head -2)"
  say "$3: the two really overlapped" $(ask "select coalesce((select b.t0 < a.t1 and b.t0 > a.t0 from _m9.race a, _m9.race b where a.side='A' and b.side='B'), false)") "$(ask "select string_agg(side||' '||t0||' '||t1, ' / ') from _m9.race")"
  echo "     answers: $(ask "select string_agg(side || ' ' || left(r, 150), ' | ' order by side) from _m9.race")"; }
# incall <position>: the first call is on, at that question.
incall() { ask "select _m9.act('$E', _m9.d(1,10,0), 'rule:$([ $MODE = rule ] && echo 50 || echo null)')" >/dev/null; A=$(q -d $DB -At <<SQL | tail -1
set timezone='UTC';
do \$x\$ declare r jsonb; a uuid; t timestamptz := _m9.d(1,10,0); begin
  r := screening_v2.admit_phone_attempt('$E', 'initial', 'm9', 900, t); a := (r->>'attempt_id')::uuid;
  perform screening_v2.stamp_phone_attempt_dial(a, (r->>'lease_token')::uuid, null, t + interval '1 second');
  update _m9.beh set used = true where eng = '$E' and n = 1;
  perform _m9.note('$E', t, 'we called', 'race', 'due', 'initial', null, a);
  perform _m9.play('$E', a, t, 'crash:$1');
  update _m9.cfg set v = _m9.d(1,10,6)::text where k in ('clock', 'last_end'); end \$x\$;
select id from screening_v2.phone_call_attempts where engagement_id = '$E' order by admitted_at desc limit 1;
SQL
); S=$(ask "select session_id from screening_v2.phone_engagements where id = '$E'"); }
drop() { echo "_m9.ev('$A', 'sip.participant_left', _m9.d(1,10,5,$1), '$2')"; }
answer9() { echo "screening_v2.commit_phone_question_boundary('$S', 'k9', 8, 'm9.last.$(echo $S | tr -d -)', '[{\"speaker\":\"bot\",\"text\":\"Q9?\"},{\"speaker\":\"candidate\",\"text\":\"A9.\"}]'::jsonb, 'asked_answered', _m9.d(1,10,5,$1))"; }
run() { ask "select _m9.run(_m9.d($1))" >/dev/null; }
state() { ask "select e.state || ' next ' || coalesce(_m9.show(e.next_eligible_at), '-') || ' redials used ' || e.reconnects_used || ' marks ' || _m9.marks(e.id) || ' calls ' || _m9.calls(e.id) || ' scores ' || _m9.scores(e.id) from screening_v2.phone_engagements e where id = '$E'"; }

echo "== R1 the same hang-up reported twice (the phone company and our worker)"
for o in "livekit_webhook internal" "internal livekit_webhook"; do set -- $o
  fresh "R1$1" "{drop:2,drop:2,drop:2,drop:2}"; incall 2
  both "$(drop 0 $1)" "$(drop 1 $2)" "R1 $1 first"; echo "     then: $(state)"
  if [ $MODE = rule ]; then
    say "R1 $1 first: one mark, next day" $(ask "select _m9.marks('$E') = 'next_day'") "$(state)"
    run 5,21,0; say "R1 $1 first: three calls in all, one a day" $(ask "select _m9.calls('$E') = '1/10:00, 2/09:00, 3/09:00'") "$(state)"
  else say "R1 $1 first: charged once" $(ask "select reconnects_used = 1 from screening_v2.phone_engagements where id = '$E'") "$(state)"; fi
done
echo "== R2 the last answer and the hang-up at the same moment"
fresh R2a "{drop:8,drop:9,drop:9}"; incall 8
both "$(answer9 0)" "$(drop 1 livekit_webhook)" "R2 answer first"; echo "     then: $(state)"
[ $MODE = rule ] && say "R2 answer first: everything is answered, marked done" $(ask "select _m9.marks('$E') = 'done'") "$(state)"
run 2,12,0
[ $MODE = rule ] && say "R2 answer first: nobody rings a person who has answered everything" $(ask "select _m9.calls('$E') = '1/10:00'") "$(state)"
say "R2 answer first: one score" $(ask "select _m9.scores('$E') = 1") "$(state)"
fresh R2b "{drop:8,drop:9,drop:9}"; incall 8
both "$(drop 0 livekit_webhook)" "$(answer9 1)" "R2 hang-up first"; echo "     then: $(state)"
run 3,12,0; echo "     two days on: $(state)"
say "R2 hang-up first: one score at the most" $(ask "select _m9.scores('$E') <= 1") "$(state)"
[ $MODE = rule ] && say "R2 hang-up first: the late last answer leaves nothing to ask, so nobody rings" $(ask "select _m9.calls('$E') = '1/10:00'") "$(state)"
# chat <story> <two applications?>: a story with the chat on; the line went at 10:01:42, we hear of it at 10:05.
chat() { ask "insert into _m9.story (name, beh, wa, two) values ('$1', '{drop:2,drop:3,drop:3,drop:3}', true, $2)" >/dev/null; fresh "$1" "{}"; incall 2; }
echo "== R3 the hang-up and a WhatsApp tap at the same moment"
chat R3a false; ask "select _m9.thread('$E', _m9.d(1,9,0))" >/dev/null; T=$(ask "select id from screening_v2.whatsapp_threads w join _m9.fx f on f.link = w.application_link_id where f.eng = '$E'")
ask "update screening_v2.whatsapp_threads set last_inbound_at = _m9.d(1,10,5) where id = '$T'" >/dev/null   # a press is a message of theirs
both "$(drop 0 livekit_webhook)" "screening_v2.whatsapp_tap_press('$T', _m9.d(1,10,5,2))" "R3 hang-up first"; echo "     then: $(state)"
run 1,10,20; echo "     a quarter of an hour on: $(state)"
[ $MODE = rule ] && { say "R3 hang-up first: the person who asked gets exactly one call now" $(ask "select count(*) = 1 from _m9.log where eng = '$E' and what = 'we called' and at > _m9.d(1,10,5) and req = 'wa_tap'") "$(state)"
  say "R3 hang-up first: and nothing besides it" $(ask "select count(*) = 1 from _m9.log where eng = '$E' and what = 'we called' and at > _m9.d(1,10,5)") "$(state)"; }
chat R3b false; ask "select _m9.thread('$E', _m9.d(1,9,0))" >/dev/null; T=$(ask "select id from screening_v2.whatsapp_threads w join _m9.fx f on f.link = w.application_link_id where f.eng = '$E'")
ask "update screening_v2.whatsapp_threads set last_inbound_at = _m9.d(1,10,5) where id = '$T'" >/dev/null   # a press is a message of theirs
both "screening_v2.whatsapp_tap_press('$T', _m9.d(1,10,5,0))" "$(drop 1 livekit_webhook)" "R3 tap first"; echo "     then: $(state)"
run 1,21,0; echo "     evening: $(state)"
[ $MODE = rule ] && say "R3 tap first: at the most one more call that day, and the person is not lost" $(ask "select (select count(*) from _m9.log where eng = '$E' and what = 'we called') <= 2 and (_m9.e('$E')).terminal_at is null") "$(state)"
[ $MODE = rule ] && say "R3 tap first: the press is not lost, one call on their account" $(ask "select _m9.calls('$E') ~ '^1/10:00, 1/10:[01][0-9] wa_tap$'") "$(state)"
echo "== R4 the closing sweep and the next call at the same moment"
if [ $MODE = rule ]; then PLAN="{drop:2,drop:3}"; AT="6,12,0"; K=initial; else PLAN="{drop:2,drop:3}"; AT="1,10,36"; K=reconnect; fi
for o in sweep call; do
  fresh "R4$o" "$PLAN"; incall 2; ask "select $(drop 0 livekit_webhook)" >/dev/null
  SW="screening_v2.finalize_phone_partial_sessions(25, 180, _m9.d($AT))"; AD="screening_v2.admit_phone_attempt('$E', '$K', 'm9', 900, _m9.d($AT))"
  if [ $o = sweep ]; then both "$SW" "$AD" "R4 sweep first"; else both "$AD" "$SW" "R4 call first"; fi
  R=$(ask "select 'interview ' || s.status || ', live call ' || exists (select 1 from screening_v2.phone_call_attempts a where a.engagement_id = '$E' and a.state = 'admitted') from screening_v2.call_sessions s where s.id = '$S'"); echo "     then: $R"
  if [ $MODE = rule ] && [ $o = sweep ]; then echo "known limit, as before 0269: R4 sweep first: $R"
  elif [ $MODE = rule ]; then say "R4 $o first: no call goes out into an interview that has just been closed for scoring" $([[ "$R" == "interview completed, live call true" ]] && echo f || echo t) "$R"; fi
done
echo "== S29 the closing sweep and a call at the same moment: five days just over, and a person who asked minutes after the drop"
# judge <time>: an interview closed by the sweep of the race is scored, as the runtime does with the sweep's answer.
judge() { ask "do \$x\$ begin if (select status from screening_v2.call_sessions where id = '$S') = 'completed' and _m9.scores('$E') = 0 then perform _m9.score('$S', _m9.d($1)); perform _m9.note('$E', _m9.d($1), 'scored', 'after the race'); end if; end \$x\$" >/dev/null; }
# either <name>: the call goes on with the open interview, or the interview is closed and no call goes out.
either() { R=$(ask "select s.status || '/' || exists (select 1 from screening_v2.phone_call_attempts a where a.engagement_id = '$E' and a.state = 'admitted') || '/scores ' || _m9.scores('$E') from screening_v2.call_sessions s where s.id = '$S'"); echo "     then (interview/live call): $R"
  [ "$1" = "S29 five days just over, sweep first" ] && { echo "known limit, as before 0269: $1: $R"; return; }
  [ $MODE = rule ] && say "$1: a call and a closed interview never go together" $([[ "$R" == in_progress/* || "$R" == */false/* ]] && echo t || echo f) "$R"; }
sweep() { echo "screening_v2.finalize_phone_partial_sessions(25, 180, _m9.d($1))"; }
call() { echo "screening_v2.admit_phone_attempt('$E', _m9.kind('$E'), 'm9', 900, _m9.d($1))"; }
pair() { # pair <name> <sweep|call first> <time of both>
  if [ $2 = sweep ]; then both "$(sweep $3)" "$(call $3)" "$1, sweep first"; else both "$(call $3)" "$(sweep $3)" "$1, call first"; fi; either "$1, $2 first"; }
for o in sweep call; do
  fresh "S29a$o" "{drop:2,drop:3}"; incall 2; ask "select $(drop 0 livekit_webhook)" >/dev/null
  if [ $MODE = rule ]; then pair "S29 five days just over" $o "6,10,5,1"; else pair "S29 today's half hour just over" $o "1,10,36"; fi
done
if [ $MODE = rule ]; then
  for w in first third; do for o in sweep call; do
    fresh "S29b$w$o" "{drop:2,drop:2,drop:2,drop:3}"; incall 2; ask "select $(drop 0 livekit_webhook)" >/dev/null
    if [ $w = first ]; then D=1,10,9; TAP=1,10,8; else run 3,9,2; D=3,9,6; TAP=3,9,3; fi
    echo "     after the $w drop the person taps: $(ask "select screening_v2.whatsapp_tap_press(_m9.thread('$E', _m9.d($TAP) - interval '1 minute'), _m9.d($TAP))")"
    pair "S29 asked minutes after the $w drop" $o $D
    judge $D
    # The dialler stamps the call it was given; who asked for it is written there.
    ask "select screening_v2.stamp_phone_attempt_dial(id, lease_token, null, _m9.d($D)) from screening_v2.phone_call_attempts where engagement_id = '$E' and state = 'admitted'" >/dev/null
    # The world goes on from here: whatever was decided, one verdict and no second beginning.
    ask "update screening_v2.phone_call_attempts set lease_expires_at = _m9.d($D) where engagement_id = '$E' and state = 'admitted'" >/dev/null
    ask "update _m9.cfg set v = _m9.d($D,30)::text where k in ('clock','last_end')" >/dev/null; run 6,21,0; echo "     days later: $(state)"
    say "S29 asked after the $w drop, $o first: one verdict, one interview" $(ask "select _m9.scores('$E') = 1 and (select count(*) from _m9.log where eng = '$E' and what = 'started') <= 1") "$(state)"
    say "S29 asked after the $w drop, $o first: no more than three calls of our own" $(ask "select _m9.ours('$E') <= 3") "$(state)"
    # And the tap itself against the sweep.
    fresh "S29c$w$o" "{drop:2,drop:2,drop:2,drop:3}"; incall 2; ask "select $(drop 0 livekit_webhook)" >/dev/null; [ $w = third ] && run 3,9,2
    T=$(ask "select _m9.thread('$E', _m9.d(1,9,0))"); P="screening_v2.whatsapp_tap_press('$T', _m9.d($D))"
    if [ $o = sweep ]; then both "$(sweep $D)" "$P" "S29 tap against sweep after the $w drop, sweep first"; else both "$P" "$(sweep $D)" "S29 tap against sweep after the $w drop, tap first"; fi
    judge $D
    ask "update _m9.cfg set v = _m9.d($D,5)::text where k in ('clock','last_end')" >/dev/null; run 6,21,0; echo "     days later: $(state)"
    say "S29 tap against sweep after the $w drop, $o first: no call after the verdict, one interview, one verdict" $(ask "select _m9.scores('$E') = 1 and (select count(*) from _m9.log where eng = '$E' and what = 'started') <= 1 and not exists (select 1 from _m9.log a join _m9.log b on a.eng = b.eng where a.eng = '$E' and a.what = 'scored' and b.what = 'we called' and b.ord > a.ord)") "$(state)"
  done; done
fi
echo "== R5 to R8 (29 Dec): the hang-up we hear of late, against what they write on WhatsApp"
wrote() { echo "_m9.say('$E', _m9.d(1,10,$1), '$2')"; }
reads() { ask "select _m9.reads('$E')"; }
one() { run 1,20,0; echo "     evening: $(state), read: $(reads)"
  [ $MODE = rule ] || return
  say "$1: exactly one more call that day, on their account" $(ask "select _m9.calls('$E') ~ '^1/10:00, 1/10:[01][0-9] wa_tap$'") "$(state) read $(reads)"
  say "$1: they read \"calling you now\" once" $(ask "select count(*) = 1 from _m9.log where eng = '$E' and what = 'they read' and detail = 'tap_calling'") "$(reads)"; }
for w in now btn; do
  chat "R5${w}a" false; both "$(drop 0 livekit_webhook)" "$(wrote 5,1 $w)" "R5 $w, hang-up first"; one "R5 $w, hang-up first"
  chat "R5${w}b" false; both "$(wrote 5,0 $w)" "$(drop 1 livekit_webhook)" "R5 $w, message first"; one "R5 $w, message first"
done
for o in hangup stop; do
  chat "R6$o" true; ask "select $(wrote 4,40 btn)" >/dev/null
  if [ $o = hangup ]; then both "$(drop 0 livekit_webhook)" "$(wrote 5,1 stopish@2)" "R6 kept press, hang-up first, please stop elsewhere"; else both "$(wrote 5,0 stopish@2)" "$(drop 1 livekit_webhook)" "R6 kept press, please stop elsewhere first"; fi
  run 1,21,0; echo "     evening: $(state), read: $(reads)"
  [ $MODE = rule ] && say "R6 $o first: nobody rings while the stop question is open" $(ask "select _m9.calls('$E') = '1/10:00'") "$(state) read $(reads)"
done
chat R7 false; ask "select $(drop 0 livekit_webhook)" >/dev/null
both "$(wrote 5,10 btn)" "$(wrote 5,11 now)" "R7 two requests at once"; one "R7 two requests at once"
chat R8 false; ask "select $(wrote 4,40 btn)" >/dev/null
both "$(drop 0 livekit_webhook)" "$(drop 1 internal)" "R8 kept press, the hang-up reported twice"; one "R8 kept press, the hang-up reported twice"
q -d postgres -c "drop database if exists $DB" >/dev/null 2>&1
echo "RACES ($MODE): $((N-FAIL)) of $N hold"; [ $FAIL = 0 ]
