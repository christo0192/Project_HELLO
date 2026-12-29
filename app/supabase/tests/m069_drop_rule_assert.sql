-- =====================================================================
-- m069_drop_rule_assert.sql: no call straight back after a hang-up in the interview (0269)
--
-- Run by scripts/test-m069-drop-rule.sh, which puts the fixtures and helpers of m065_pr1b_assert.sql (everything
-- before its section H) in front. One rolled-back transaction, every step through the real functions with its own
-- p_now. at(0) is a Monday 11:00 IST, at(1) the next day at the same hour.
--   B what follows on a hang-up   C the answers stay and are scored once   D calls they place, book or ask for
--   E never a fourth call, never stuck   F do-not-call and the like   G rights and limits of the new parts
--   H "Call me now" pressed before we know of the hang-up
--   A switch off and no marks: the same steps on the bodies without our lines leave the same answers and rows
-- =====================================================================

create function _m069.pct(p integer) returns void language sql as $$
  update screening_v2.phone_dial_rules set drop_quick_percent = p where id; $$;
create function _m069.pos(p_s uuid, p integer) returns void language sql as $$
  update screening_v2.call_sessions set current_question_index = p where id = p_s; $$;
-- One spoken exchange: the notice (p_gate) or an answer. The sweep reads both.
create function _m069.said(p_s uuid, p_gate boolean) returns void language sql as $$
  insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, is_gate)
  select p_s, coalesce(max(t.turn_index), -1) + 1, 'candidate', 'fixture', p_gate
    from screening_v2.transcript_turns t where t.session_id = p_s; $$;

-- Our call goes out at p_t and is picked up.
create function _m069.call(p_e uuid, p_kind text, p_t timestamptz) returns uuid language plpgsql as $$
declare a uuid;
begin
  a := _m069.dial(p_e, p_kind, p_t);
  perform _m069.must('picked up', _m069.post(a, 'call.answered', p_t + interval '10 seconds'));
  return a;
end;
$$;
-- They hear the notice, agree, and the interview starts or goes on: the worker's own transaction. p_q questions.
create function _m069.agree(p_a uuid, p_t timestamptz, p_q integer) returns uuid language plpgsql as $$
declare e screening_v2.phone_engagements := _m069.eng((_m069.att(p_a)).engagement_id); s uuid := e.session_id; r jsonb;
begin
  if s is null then
    insert into screening_v2.call_sessions
      (candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
    values (e.candidate_id, e.role_id, 'live', 'livekit', 'placeholder', 'created', p_t, e.id) returning id into s;
    update screening_v2.call_sessions set external_call_id = 'phone-' || s::text where id = s;
    update screening_v2.call_sessions set status = 'waiting', waiting_at = p_t where id = s;
    insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
    select s, e.id, 'default', p_q,
           jsonb_agg(jsonb_build_object('key', 'k' || i, 'text', 'Question ' || i || '?', 'hint', null) order by i)
      from generate_series(1, p_q) i;
  end if;
  r := screening_v2.consent_and_start_phone_assessment(p_a, s, e.epoch, p_t);
  perform _m069.chk('interview starts', r->>'status' = 'ok' and r->>'session_id' = s::text, r::text);
  perform _m069.said(s, true);
  return s;
end;
$$;
-- The worker writes the answer to question p_i (counted from 0), with p_more later ones answered along with it.
create function _m069.answers(p_s uuid, p_i integer, p_more integer, p_t timestamptz) returns jsonb language sql as $$
  select case when p_more is null
    then screening_v2.commit_phone_question_boundary(p_s, 'k' || p_i + 1, p_i, 'm069-' || p_i, x.t, 'asked_answered', p_t)
    else screening_v2.commit_phone_question_boundary_with_coverage(p_s, 'k' || p_i + 1, p_i, 'm069-' || p_i, x.t,
           array(select 'k' || p_i + 1 + g from generate_series(1, p_more) g), 'asked_answered', p_t) end
    from (select '[{"speaker":"bot","text":"Question?"},{"speaker":"candidate","text":"fixture"}]'::jsonb t) x; $$;
-- A thread of theirs in the chat.
create function _m069.chat(p_e uuid) returns uuid language sql as $$
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  select g.application_link_id, g.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), _m069.at(-1), _m069.at(-1), _m069.at(-1), _m069.at(-1)
    from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = p_e returning id; $$;
-- A round they opened with "Call me now" a minute before at(0), and our reply to it.
create function _m069.their_round(p_tag text, p_n integer) returns uuid language plpgsql as $$
declare e uuid := _m069.fx(p_tag, 'eligible', p_n); t uuid := _m069.chat(e);
begin
  insert into screening_v2.phone_rescreen_requests (application_link_id, candidate_id, predecessor_engagement_id, new_engagement_id, source, reason, request_id)
  select g.application_link_id, g.candidate_id, _m069.fx(p_tag || 'before', 'eligible', p_n + 5000), g.id, 'automation', 'candidate_requested', 'wa-ask:' || g.id || ':2'
    from screening_v2.phone_engagements g where g.id = e;
  insert into screening_v2.whatsapp_messages (thread_id, recipient_sha256, purpose, reply_code, status, ist_date, created_at, status_at)
  select t, h.recipient_sha256, 'reply', 'tap_calling', 'sent', screening_v2.phone_ist_date(_m069.at(0)), greatest(g.created_at, _m069.at(0, -60)), _m069.at(0, -60)
    from screening_v2.phone_engagements g, screening_v2.whatsapp_threads h where g.id = e and h.id = t;
  update screening_v2.whatsapp_threads set tap_at = _m069.at(0, -60), tap_engagement_id = e, tap_outcome = 'stamped', tap_outcome_at = _m069.at(0, -60) where id = t;
  return e;
end;
$$;
-- What they write at p_t, through the functions of the chat, a time they choose for p_slot. Back comes the code of our answer,
-- which is sent at once.
create function _m069.writes(p_e uuid, p_t uuid, p_what text, p_at timestamptz, p_slot timestamptz) returns text language plpgsql as $$
declare c text; r jsonb;
begin
  if p_what = 'call me now' then
    perform screening_v2.whatsapp_tap_apply(p_t, 'now', 'text', p_at, false, true, p_at);
  elsif p_what = 'tomorrow' then
    perform screening_v2.whatsapp_apply_action(p_t, 'tomorrow', 'text', p_at, false, true, p_at);
  elsif p_what = 'during it' then     -- noted while the call still runs, which no function of the chat does
    update screening_v2.whatsapp_threads set tap_outcome = 'soon', tap_outcome_at = p_at where id = p_t;
  elsif p_what = 'thanks' then
    perform screening_v2.whatsapp_natural_ack(p_t, false, p_at);
  else
    r := screening_v2.schedule_phone_appointment(p_e, p_slot, p_slot + interval '30 minutes', 'candidate_whatsapp', null, null, p_at);
    perform _m069.chk('the time they choose', r->>'status' = 'ok', r::text);
    perform screening_v2.whatsapp_queue_reply(p_t, 'bkok_' || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_at);
  end if;
  update screening_v2.whatsapp_messages set status = 'sent', sent_at = p_at, status_at = p_at where thread_id = p_t and status = 'queued'
    returning reply_code into c;
  return c;
end;
$$;
-- What reaches us from their phone at p_t, through the function the webhook calls: our "Call me now" button, or words.
create function _m069.hears(p_e uuid, p_what text, p_t timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
      'mid_sha', screening_v2.sha256_hex('m069.in.' || gen_random_uuid()), 'from_sha', screening_v2.sha256_hex(c.phone_e164),
      'kind', 'text', 'at', to_char(p_t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) || case p_what
        when 'button'   then '{"kind":"button","choice":"yes","tap":true,"label":"Call me now","nat":{"v":1}}'
        when 'typed'    then '{"text":"call me now","class":"yes","call_ask":true,"tap":true,"nat":{"v":1,"ans":"want"}}'
        when 'not int'  then '{"text":"not interested","class":"no","nat":{"v":1,"ans":"not_int"}}'
        when 'tomorrow' then '{"text":"tomorrow","class":"tomorrow","nat":{"v":1}}'
        when 'at six'   then '{"text":"call me at 6 pm","class":"other","book":{"kind":"at","slot":"202612071800"},"nat":{"v":1}}'
        when 'ok'       then '{"text":"ok","class":"yes","nat":{"v":1,"ans":"ok"}}'
        when 'stopish'  then '{"text":"please dont call me again","class":"stop_maybe","nat":{"v":1}}'
        when 'stop'     then '{"text":"stop","class":"stop","nat":{"v":1}}' end::jsonb), true, p_t) -> 'actions'
    from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = p_e; $$;
-- The sender: the follow-ups, and with p_send what is queued goes out. Back come the codes of all our answers since p_from.
create function _m069.tick(p_t uuid, p_now timestamptz, p_send boolean, p_from timestamptz) returns text language plpgsql as $$
begin
  perform _m069.chk('the follow-ups answer', screening_v2.whatsapp_tap_followups(p_now, 20) ->> 'status' = 'ok');
  if p_send then
    update screening_v2.whatsapp_messages set status = 'sent', sent_at = p_now, status_at = p_now where thread_id = p_t and status = 'queued';
  end if;
  return (select coalesce(string_agg(m.reply_code, ' ' order by m.created_at), '-') from screening_v2.whatsapp_messages m
           where m.thread_id = p_t and m.purpose = 'reply' and m.created_at >= p_from);
end;
$$;
-- A whole call: out at p_t, agreed after 30 s, p_pos questions behind them, hung up after five minutes.
create function _m069.talk(p_e uuid, p_kind text, p_t timestamptz, p_pos integer, p_q integer default 9,
                           p_event text default 'sip.participant_left') returns uuid language plpgsql as $$
declare a uuid; s uuid;
begin
  a := _m069.call(p_e, p_kind, p_t);
  if p_kind = 'reconnect' then
    s := (_m069.eng(p_e)).session_id;
    perform _m069.must('goes on', _m069.post(a, 'consent.resumed', p_t + interval '20 seconds'));
  else
    s := _m069.agree(a, p_t + interval '30 seconds', p_q);
  end if;
  if p_pos > 0 then perform _m069.said(s, false); end if;
  perform _m069.pos(s, p_pos);
  perform _m069.must('hangs up', _m069.post(a, p_event, p_t + interval '5 minutes', null,
            case when p_event = 'sip.participant_left' then 'reconciliation' else 'livekit_webhook' end));
  return a;
end;
$$;
create function _m069.missed(p_e uuid, p_kind text, p_t timestamptz) returns uuid language plpgsql as $$
declare a uuid;
begin
  a := _m069.dial(p_e, p_kind, p_t);
  perform _m069.must('nobody answers', _m069.post(a, 'call.no_answer', p_t + interval '40 seconds'));
  return a;
end;
$$;
-- state, wait, mark of the last call; the marks of all calls in order.
create function _m069.now_at(p_e uuid) returns text language sql stable as $$
  select e.state || ' ' || coalesce((select a.drop_rule from screening_v2.phone_call_attempts a
                                      where a.engagement_id = e.id order by a.attempt_seq desc limit 1), '-')
         || case e.next_eligible_at when _m069.tomorrow(e.updated_at) then ' tomorrow'
                                    when _m069.tomorrow(e.updated_at) + interval '30 days' then ' closed' else '' end
    from screening_v2.phone_engagements e where e.id = p_e; $$;
create function _m069.marks(p_e uuid) returns text language sql stable as $$
  select string_agg(coalesce(a.drop_rule, '-'), ' ' order by a.attempt_seq)
    from screening_v2.phone_call_attempts a where a.engagement_id = p_e; $$;
create function _m069.is(p_check text, p_got text, p_want text) returns void language sql as $$
  select _m069.chk(p_check, p_got is not distinct from p_want, format('got "%s", want "%s"', p_got, p_want)); $$;
-- The dialler would call them at p_t.
create function _m069.due(p_e uuid, p_t timestamptz) returns boolean language sql as $$
  select screening_v2.phone_due_row_dialable(p_e, p_t)
     and exists (select 1 from screening_v2.list_phone_due(p_t, 200, 60, p_e, false) d where d.id = p_e); $$;
-- What the sweep does with the session of p_e at p_t: null = left alone. The probe that wakes it must agree, except in a
-- race: probe and sweep are two looks, and the other session may commit between them.
create function _m069.sweep(p_e uuid, p_t timestamptz, p_race boolean default false) returns jsonb language plpgsql as $$
declare s uuid := (_m069.eng(p_e)).session_id; r jsonb; p boolean;
begin
  update screening_v2.call_sessions set status = 'completed', terminal_reason = 'conversation_complete', ended_at = p_t
   where id <> s and status = 'in_progress' and candidate_id in (select id from screening_v2.candidates where name like 'M069 %');
  p := (screening_v2.work_probe_phone(p_t) #>> '{sweeps,partialfin}')::boolean;
  r := screening_v2.finalize_phone_partial_sessions(50, 180, p_t);
  perform _m069.chk('the probe agrees with the sweep', p_race or p = ((r->>'examined')::integer > 0), p || ' ' || r::text);
  return (select x from jsonb_array_elements(r->'sessions') x where x->>'session_id' = s::text);
end;
$$;
-- The recording of the session of p_e was begun and never reported as stored; the session is quiet since p_t.
create function _m069.unstored(p_e uuid, p_t timestamptz) returns void language plpgsql as $$
begin
  alter table screening_v2.call_sessions disable trigger trg_v2_sessions_updated;
  update screening_v2.call_sessions set recording_egress_id = coalesce(recording_egress_id, 'EG_m069fixture'), recording_egress_status = 'active',
         updated_at = p_t where id = (_m069.eng(p_e)).session_id;
  alter table screening_v2.call_sessions enable trigger trg_v2_sessions_updated;
end;
$$;
-- What the sweep of forgotten recordings leaves of that session at p_t. The probe that wakes it must agree.
create function _m069.forgotten(p_e uuid, p_t timestamptz) returns text language plpgsql as $$
declare r jsonb; p boolean; v text;
begin
  p := (screening_v2.work_probe_phone(p_t, '{"full": true}') #>> '{sweeps,recstrand}')::boolean;
  begin
    r := screening_v2.sweep_phone_stranded_recordings(200, null, p_t);
    v := (select s.status || coalesce(' ' || s.terminal_reason, '') from screening_v2.call_sessions s where s.id = (_m069.eng(p_e)).session_id);
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  perform _m069.chk('the probe agrees with the recording sweep', p = ((r->>'examined')::integer > 0), p || ' ' || r::text);
  return v;
end;
$$;
-- The scorer's row and its report, as the assessment handler leaves them.
create function _m069.scored(p_e uuid, p_t timestamptz) returns void language plpgsql as $$
declare s uuid := (_m069.eng(p_e)).session_id;
begin
  insert into screening_v2.assessments (session_id, candidate_id, overall_score, recommendation, summary, raw, provenance, source)
  select s, x.candidate_id, 61, 'advance', 'fixture', '{}'::jsonb,
         '{"schema_version":1,"provider":"anthropic","requestedModel":"claude-sonnet-4-20250514","workload":"scoring","prompt_template_version":"2026-07-28.1","timestamp":"2026-07-28T12:00:00Z"}'::jsonb, 'phone'
    from screening_v2.call_sessions x where x.id = s;
  perform _m069.must('scored', screening_v2.apply_phone_event('internal', 'assessment.completed', null, p_e,
    'm069:' || s::text, null, null, p_t));
end;
$$;

do $$
declare
  e uuid; a uuid; b uuid; s uuid; t uuid; r jsonb; v text; n integer := 1000; q integer; i integer; w timestamptz; x record;
begin
  update screening_v2.whatsapp_control set tap_on = true, book_on = true, natural_on = true where control_key = 'default';
  perform _m069.pct(50);

  -- ═══ B. What follows on a hang-up ═══
  -- half way is the position: 4/9 and 6/13 are before it, 5/9 and 7/13 behind it
  for x in select * from (values (0, 9, 'next_day'), (4, 9, 'next_day'), (5, 9, 'quick'), (6, 13, 'next_day'), (7, 13, 'quick'),
                                 (8, 9, 'quick'), (9, 9, 'done'), (1, 2, 'quick')) c(pos, q, want) loop
    n := n + 1; e := _m069.fx('b' || n, 'eligible', n);
    a := _m069.talk(e, 'initial', _m069.at(0), x.pos, x.q);
    perform _m069.is('B ' || x.pos || '/' || x.q, _m069.now_at(e),
      case x.want when 'quick' then 'reconnecting quick' when 'done' then 'eligible done closed' else 'eligible ' || x.want || ' tomorrow' end);
    perform _m069.chk('B charge ' || x.pos || '/' || x.q, (_m069.eng(e)).reconnects_used = (x.want = 'quick')::integer
      and (_m069.att(a)).outcome_class = 'disconnected' and (_m069.eng(e)).session_id is not null, _m069.st(e));
    for i in 6..36 loop    -- the rest of the day, every 20 minutes
      perform _m069.chk('B same day ' || x.pos || '/' || x.q, _m069.due(e, _m069.at(0, i * 1200)) = (x.want = 'quick'), _m069.st(e));
      exit when x.want = 'quick';
    end loop;
    if x.want = 'next_day' then
      perform _m069.chk('B next day', _m069.due(e, _m069.at(1)), _m069.st(e));
      a := _m069.dial(e, 'initial', _m069.at(1));
    end if;
  end loop;

  -- one quick call per cycle: dropped again on it, and once more behind half way on the next day
  n := n + 1; e := _m069.fx('b' || n, 'eligible', n);
  a := _m069.talk(e, 'initial', _m069.at(0), 5);
  a := _m069.talk(e, 'reconnect', _m069.at(0, 600), 7);
  perform _m069.is('B dropped on the quick call', _m069.now_at(e), 'eligible next_day tomorrow');
  perform _m069.chk('B not again today', not _m069.due(e, _m069.at(0, 7200)));
  a := _m069.talk(e, 'initial', _m069.at(1), 8);
  perform _m069.is('B third call of ours', _m069.marks(e), 'quick next_day done');

  -- nobody answers the quick call: not today any more, also not through the same-day retry
  n := n + 1; e := _m069.fx('b' || n, 'eligible', n);
  a := _m069.talk(e, 'initial', _m069.at(0), 5);
  a := _m069.missed(e, 'reconnect', _m069.at(0, 600));
  perform _m069.is('B quick call unanswered', _m069.now_at(e), 'awaiting_retry - tomorrow');
  perform screening_v2.sweep_phone_same_day_retry(200, _m069.at(0, 6 * 3600));
  perform _m069.is('B after the retry sweep', (_m069.eng(e)).state, 'eligible');
  for i in 1..9 loop
    perform _m069.chk('B quiet that day', not _m069.due(e, _m069.at(0, i * 3600)), _m069.st(e));
  end loop;
  perform _m069.chk('B and the next day', _m069.due(e, _m069.at(1)), _m069.st(e));

  -- 101: nobody gets a quick call; outside calling hours neither, and no slot is made up
  perform _m069.pct(101);
  n := n + 1; e := _m069.fx('b' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 8);
  perform _m069.is('B 101', _m069.now_at(e), 'eligible next_day tomorrow');
  perform _m069.pct(50);
  n := n + 1; e := _m069.fx('b' || n, 'eligible', n);
  a := _m069.call(e, 'initial', _m069.at(0, 9 * 3600 + 3500)); s := _m069.agree(a, _m069.at(0, 9 * 3600 + 3530), 9); perform _m069.pos(s, 6);
  perform _m069.must('late', _m069.post(a, 'sip.participant_left', _m069.at(0, 10 * 3600 + 60), null, 'reconciliation'));
  perform _m069.chk('B after hours', _m069.now_at(e) = 'eligible next_day tomorrow' and _m069.live_slots(e) = 0, _m069.st(e));

  -- before the notice a hang-up is what it was: no mark
  n := n + 1; e := _m069.fx('b' || n, 'eligible', n); a := _m069.call(e, 'initial', _m069.at(0));
  perform _m069.must('early', _m069.post(a, 'sip.participant_left', _m069.at(0, 60)));
  perform _m069.chk('B before the notice', (_m069.att(a)).drop_rule is null and (_m069.att(a)).outcome_class = 'abandoned_pre_disclosure', _m069.st(e));

  -- two locks on the one quick call. The first: granted, never dialled because they rang us, dropped again
  n := n + 1; e := _m069.fx('E' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0, -400), 5);
  perform _m069.is('B granted', _m069.now_at(e), 'reconnecting quick');
  b := _m069.ring('E', n, true);
  perform _m069.must('B goes on', _m069.post(b, 'consent.resumed', _m069.at(0, 20)));
  perform _m069.must('B again', _m069.post(b, 'sip.participant_left', _m069.at(0, 60), null, 'reconciliation'));
  perform _m069.is('B granted once', _m069.now_at(e), 'eligible next_day tomorrow');
  -- the second: used on day 1; the notice of a new day starts the reconnect count again, not this
  n := n + 1; e := _m069.fx('E' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(-1), 5);
  a := _m069.talk(e, 'reconnect', _m069.at(-1, 600), 6);
  b := _m069.ring('E', n, true); s := _m069.agree(b, _m069.at(0, 30), 9);
  perform _m069.chk('B counted anew', (_m069.eng(e)).reconnects_used = 0 and screening_v2.phone_cycle_auto_dials(e) = 2, _m069.st(e));
  perform _m069.must('B hangs up', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.is('B once per cycle', _m069.now_at(e), 'eligible next_day tomorrow');

  -- ═══ C. The answers stay and are scored once ═══
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n);
  a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
  foreach w in array array[_m069.at(0, 700), _m069.at(0, 7200), _m069.at(0, 80000)] loop
    perform _m069.chk('C kept open at ' || w, _m069.sweep(e, w) is null and (select status from screening_v2.call_sessions where id = s) = 'in_progress');
  end loop;
  -- the next day: the opening again, the approved line for somebody who knows us, then the open question
  perform _m069.chk('C same day: no new notice', not screening_v2.phone_session_gate_stale(s, _m069.at(0, 7200)));
  perform _m069.chk('C no call of a later day yet', not screening_v2.phone_session_gate_stale(s) and screening_v2.phone_session_gate_stale(s, _m069.at(1))
    and not screening_v2.phone_session_callback_leg(s) and screening_v2.get_phone_assessment_state(s)->>'gate_recorded' = 'true');
  b := _m069.call(e, 'initial', _m069.at(1));
  perform _m069.chk('C new day: notice again', screening_v2.phone_session_gate_stale(s)
    and screening_v2.phone_session_callback_leg(s) and screening_v2.get_phone_assessment_state(s)->>'gate_recorded' = 'false');
  perform _m069.chk('C while it rings', _m069.sweep(e, _m069.at(1, 20)) is null);
  v := _m069.agree(b, _m069.at(1, 30), 9);
  perform _m069.chk('C same session', v = s::text and (_m069.att(b)).session_id = s);
  r := screening_v2.get_phone_assessment_state(s);
  perform _m069.chk('C goes on at the open question', r->>'gate_recorded' = 'true' and r->>'cursor' = '4' and r->>'next_key' = 'k5'
    and not screening_v2.phone_session_callback_leg(s), r::text);
  perform _m069.must('C second hang-up', _m069.post(b, 'sip.participant_left', _m069.at(1, 300), null, 'reconciliation'));
  perform _m069.is('C second day', _m069.now_at(e), 'eligible next_day tomorrow');
  a := _m069.talk(e, 'initial', _m069.at(2), 5);
  perform _m069.is('C third call', _m069.marks(e) || ' / ' || _m069.now_at(e), 'next_day next_day done / eligible done closed');
  -- nobody has scored it yet: no fourth call, on whatever day the sweep comes, and the chat promises none
  t := _m069.chat(e);
  perform _m069.chk('C no fourth call before the score', not _m069.due(e, _m069.at(3)) and not _m069.due(e, _m069.at(9)), _m069.st(e));
  perform _m069.is('C the chat then', screening_v2.whatsapp_book_check(t, _m069.at(3, 7200), false, _m069.at(3)) || ' '
    || screening_v2.whatsapp_natural_ack_code(t, false, _m069.at(3)) || ' ' || screening_v2.whatsapp_tap_press(t, _m069.at(3)), 'closed nat_none closed');
  perform _m069.chk('C nor does a tap bring one', not _m069.due(e, _m069.at(3, 60)));
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_sha256, matched_candidate_id, matched_engagement_id, greeting, created_at, updated_at)
  select _m069.cu('c' || n), screening_v2.sha256_hex(_m069.phone(n)), g.candidate_id, g.id, 'open', _m069.at(3), _m069.at(3) from screening_v2.phone_engagements g where g.id = e;
  perform _m069.is('C the key press then', _m069.key('c' || n, '1', n, 3 * 86400 + 60)->>'outcome', 'closed');
  perform _m069.chk('C nor does the key', not _m069.due(e, _m069.at(3, 120)));
  r := _m069.sweep(e, _m069.at(2, 600));
  perform _m069.chk('C scored', r->>'covered' = '5' and r->>'total' = '9' and r->>'score_suppressed' = 'false'
    and r->>'callback_booked' = 'false' and r->>'transitioned' = 'true' and r->>'never_started' = 'false', r::text);
  perform _m069.chk('C once', (select status from screening_v2.call_sessions where id = s) = 'completed');
  perform _m069.chk('C not again', _m069.sweep(e, _m069.at(2, 900)) is null);
  perform _m069.scored(e, _m069.at(2, 700));
  perform _m069.chk('C ends as a partial does', (_m069.eng(e)).state = 'completed' and not _m069.due(e, _m069.at(3)));

  perform _m069.chk('C an earlier mark, never a later one', screening_v2.phone_drop_earlier(s, a) and screening_v2.phone_drop_earlier(s, b)
    and not screening_v2.phone_drop_earlier(s, (select z.id from screening_v2.phone_call_attempts z where z.session_id = s order by z.attempt_seq limit 1)));
  -- the next day they hang up during the notice: a hang-up before it, no quick call, and the answers stay
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 6);
  a := _m069.missed(e, 'reconnect', _m069.at(0, 600));
  perform screening_v2.apply_phone_event('internal', 'day.rolled', null, e, 'm069roll:' || e::text, null, null, _m069.at(1, -7200));
  b := _m069.call(e, 'initial', _m069.at(1));
  perform _m069.must('C during the notice', _m069.post(b, 'sip.participant_left', _m069.at(1, 60)));
  perform _m069.chk('C during the notice', (_m069.att(b)).outcome_class = 'abandoned_pre_disclosure' and (_m069.att(b)).drop_rule is null
    and (_m069.eng(e)).state = 'eligible', _m069.st(e) || ' ' || _m069.marks(e));

  -- nothing left to ask: scored after the usual three minutes
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 9);
  perform _m069.chk('C all asked', _m069.sweep(e, _m069.at(0, 300 + 170)) is null and _m069.sweep(e, _m069.at(0, 300 + 181)) is not null);
  -- and when the last answer lands after the hang-up
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4, 5);
  perform _m069.is('C one left', _m069.now_at(e), 'reconnecting quick');
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 0, 1);
  perform _m069.pos((_m069.eng(e)).session_id, 1);
  perform _m069.chk('C late last answer', (_m069.att(a)).drop_rule = 'next_day' and _m069.sweep(e, _m069.at(0, 600)) is not null);

  -- written by the worker: the quick or the next call is not placed any more, and the interview is scored
  for x in select * from (values (8, 9, 0, 'quick'), (6, 9, 2, 'quick'), (0, 1, 0, 'next_day')) c(pos, q, more, had) loop
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), x.pos, x.q); s := (_m069.eng(e)).session_id;
    if x.q > 1 then
      begin
        r := _m069.answers(s, x.pos, case when x.more = 0 then null else x.more - 1 end, _m069.at(0, 302));
        perform _m069.is('C one still open', case when x.more = 0 then 'quick' else (_m069.att(a)).drop_rule end, 'quick');
        perform _m069.undo();
      exception when sqlstate 'M0690' then null; end;
    end if;
    perform _m069.is('C marked', (_m069.att(a)).drop_rule, x.had);
    r := _m069.answers(s, x.pos, case when x.more = 0 then null else x.more end, _m069.at(0, 302));
    perform _m069.chk('C written', r->>'status' = 'applied' and r->>'plan_complete' = 'true', r::text);
    perform _m069.is('C nothing left to ask', _m069.now_at(e), 'eligible done closed');
    perform _m069.chk('C no call any more', not _m069.due(e, _m069.at(0, 400)) and not _m069.due(e, _m069.at(1)), _m069.st(e));
    r := _m069.sweep(e, _m069.at(0, 600));
    perform _m069.chk('C all answers scored', r->>'covered' = r->>'total' and r->>'score_suppressed' = 'false', r::text);
    perform _m069.scored(e, _m069.at(0, 700));
    perform _m069.is('C completed', (_m069.eng(e)).state, 'completed');
  end loop;
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9);
  perform _m069.said(s, false); perform _m069.pos(s, 9); perform _m069.slot(e, _m069.at(1));
  perform _m069.must('C all asked, a slot', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.chk('C all asked: the slot goes', _m069.now_at(e) = 'eligible done closed' and _m069.live_slots(e) = 0, _m069.st(e));
  -- a booked time does not keep it open either, and the answer is not lost over it
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9);
  perform _m069.said(s, false); perform _m069.pos(s, 8); perform _m069.slot(e, _m069.at(1));
  perform _m069.must('C drop with a slot', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  v := _m069.st(e);
  r := _m069.answers(s, 8, null, _m069.at(0, 302));
  perform _m069.chk('C written with a slot', r->>'status' = 'applied' and (select current_question_index from screening_v2.call_sessions where id = s) = 9, r::text);
  perform _m069.is('C a slot, nothing left', _m069.now_at(e), 'eligible done closed');
  -- the slot goes with it: the chat names no booked time, and no promise counts as missed
  t := _m069.chat(e);
  perform _m069.chk('C the slot goes', _m069.live_slots(e) = 0 and screening_v2.whatsapp_book_status(t, _m069.at(0, 400))->>'booked' = 'false'
    and screening_v2.whatsapp_natural_ack_code(t, false, _m069.at(0, 400)) = 'nat_none' and not screening_v2.phone_engagement_callback_owed(e), _m069.st(e));
  perform _m069.chk('C no call at the slot', not _m069.due(e, _m069.at(1)) and not _m069.due(e, _m069.at(1, 120)), v || ' -> ' || _m069.st(e));
  -- while the call is still up nothing is decided, and without a mark the hang-up is the old one
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 1);
  perform _m069.pct(null);
  r := _m069.answers(s, 0, null, _m069.at(0, 60));
  perform _m069.chk('C on the call', (_m069.eng(e)).state = 'in_call' and (_m069.att(b)).drop_rule is null, _m069.st(e));
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 8);
  r := _m069.answers((_m069.eng(e)).session_id, 8, null, _m069.at(0, 302));
  perform _m069.is('C unmarked', _m069.now_at(e), 'reconnecting -');
  perform _m069.pct(50);

  -- agrees to the notice and hangs up before the first answer, on three days: three calls, then the end a screening
  -- without an answer has today (v = that end, with the switch off)
  v := null;
  for i in 0..1 loop
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n);
    if i = 0 then
      perform _m069.pct(null);
      a := _m069.talk(e, 'initial', _m069.at(0), 0); w := _m069.at(0, 7200);
    else
      perform _m069.pct(50);
      for q in 0..2 loop
        perform _m069.chk('C the call of day ' || q, q = 0 or _m069.due(e, _m069.at(q)), _m069.st(e));
        a := _m069.talk(e, 'initial', _m069.at(q), 0);
        perform _m069.chk('C none the same day', not _m069.due(e, _m069.at(q, 20000)));
      end loop;
      perform _m069.is('C three days', _m069.marks(e), 'next_day next_day done');
      perform _m069.chk('C no fourth', not _m069.due(e, _m069.at(3)) and not _m069.due(e, _m069.at(8)));
      w := _m069.at(2, 7200);
    end if;
    r := _m069.sweep(e, w); s := (_m069.eng(e)).session_id;
    insert into screening_v2.assessments (session_id, candidate_id, overall_score, recommendation, summary, raw, provenance, source,
                                          evidence_grade, evidence_reason, evidence_answered, evidence_planned)
    select s, z.candidate_id, null, 'hold', 'fixture', '{}'::jsonb,
           '{"schema_version":1,"provider":"anthropic","requestedModel":"claude-sonnet-4-20250514","workload":"scoring","prompt_template_version":"2026-07-28.1","timestamp":"2026-07-28T12:00:00Z"}'::jsonb,
           'phone', 'insufficient', 'no_candidate_speech', 0, 9
      from screening_v2.call_sessions z where z.id = s;
    perform _m069.must('C no answers', screening_v2.apply_phone_event('internal', 'assessment.completed', null, e, 'm069:' || s::text, null, null, w));
    r := (r - 'session_id' - 'attempt_id' - 'engagement_id') || (screening_v2.relabel_zero_answer_phone_engagement(e, md5('m069:owner')::uuid, w) - 'engagement_id' - 'session_id');
    r := r || (select jsonb_build_object('state', g.state, 'reason', g.state_reason, 'over', g.terminal_at is not null, 'session', z.status || '/' || z.terminal_reason, 'candidate', c.status)
            from screening_v2.phone_engagements g join screening_v2.call_sessions z on z.id = g.session_id join screening_v2.candidates c on c.id = g.candidate_id where g.id = e);
    perform _m069.is('C ends as without an answer today', r::text, coalesce(v, r::text)); v := r::text;
  end loop;
  perform _m069.chk('C that end', r @> '{"never_started": true, "state": "failed", "reason": "screening_abandoned", "over": true}', r::text);
  perform _m069.chk('C nothing stays open', not exists (select 1 from screening_v2.call_sessions z where z.candidate_id = (_m069.eng(e)).candidate_id
    and z.status in ('created', 'waiting', 'in_progress')) and (select count(*) from screening_v2.phone_call_attempts z where z.engagement_id = e) = 3);
  -- the same when no interview was ever opened: the dial limit ends it, without a fourth call
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n);
  for q in 0..2 loop
    b := _m069.call(e, 'initial', _m069.at(q)); perform _m069.must('C notice', _m069.post(b, 'disclosure.delivered', _m069.at(q, 20)));
    perform _m069.must('C gone', _m069.post(b, 'sip.participant_left', _m069.at(q, 40), null, 'reconciliation'));
    perform _m069.is('C no interview', _m069.now_at(e) || ' ' || coalesce((_m069.eng(e)).session_id::text, 'none'), 'eligible next_day tomorrow none');
  end loop;
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm069-out', 180, _m069.at(3));
  perform _m069.chk('C closed instead of a fourth call', r->>'reason' = 'dial_limit_reached' and (_m069.eng(e)).state = 'abandoned_no_answer'
    and (select count(*) from screening_v2.phone_call_attempts z where z.engagement_id = e) = 3, r::text);

  -- five days, longer for a booked slot
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 3);
  perform _m069.chk('C five days', _m069.sweep(e, _m069.at(5, 299)) is null);
  begin
    perform _m069.slot(e, _m069.at(9));
    perform _m069.chk('C a slot keeps it', _m069.sweep(e, _m069.at(6)) is null);
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  begin
    b := _m069.dial(e, 'initial', _m069.at(5, 290));
    perform _m069.chk('C not while we are calling', _m069.sweep(e, _m069.at(5, 310)) is null);
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  begin      -- on the line before the opening is agreed to, while the five days run out
    b := _m069.call(e, 'initial', _m069.at(5, 290));
    perform _m069.is('C on the line', (_m069.eng(e)).state, 'dialing');
    perform _m069.unstored(e, _m069.at(0, 300));
    perform _m069.is('C its recording neither', _m069.forgotten(e, _m069.at(5, 310)), 'in_progress');
    r := screening_v2.finalize_phone_partial_sessions(50, 180, _m069.at(5, 310));
    perform _m069.chk('C not under a call that is on', (select status from screening_v2.call_sessions where id = (_m069.eng(e)).session_id) = 'in_progress', r::text);
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  perform _m069.chk('C no longer', _m069.sweep(e, _m069.at(5, 301)) is not null);

  -- the recording was never reported as stored: a kept interview is not given up for it, nor under the next day's call
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 3); s := (_m069.eng(e)).session_id;
  perform _m069.unstored(e, _m069.at(0, 300));
  foreach w in array array[_m069.at(0, 10800), _m069.at(1), _m069.at(3), _m069.at(5, 299)] loop
    perform _m069.is('C recording, kept', _m069.forgotten(e, w), 'in_progress');
  end loop;
  begin
    perform _m069.pct(null);
    perform _m069.is('C recording, kept after switching off', _m069.forgotten(e, _m069.at(1)), 'in_progress');
    update screening_v2.phone_call_attempts set drop_rule = null where id = a;
    perform _m069.is('C recording, no mark', _m069.forgotten(e, _m069.at(1)), 'expired grace_timeout');
    perform _m069.unstored(e, _m069.at(0, 60));
    perform _m069.is('C recording, no mark, by the session alone', _m069.forgotten(e, _m069.at(0, 7400)), 'expired grace_timeout');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  begin
    b := _m069.call(e, 'initial', _m069.at(1));
    perform _m069.is('C recording, on the line', _m069.forgotten(e, _m069.at(1, 25)), 'in_progress');
    perform _m069.agree(b, _m069.at(1, 30), 9); perform _m069.unstored(e, _m069.at(0, 300));
    perform _m069.is('C recording, on the next call', (_m069.eng(e)).state || ' ' || _m069.forgotten(e, _m069.at(1, 90)), 'in_call in_progress');
    perform _m069.must('C hangs up', _m069.post(b, 'sip.participant_left', _m069.at(1, 100), null, 'reconciliation'));
    perform _m069.unstored(e, _m069.at(0, 300));
    perform _m069.is('C recording, kept again', _m069.marks(e) || ' ' || _m069.forgotten(e, _m069.at(1, 20000)), 'next_day next_day in_progress');
    -- the third call: over, and left to the closing sweep; if that one cannot end it, two hours later this one does
    b := _m069.talk(e, 'initial', _m069.at(2), 3); perform _m069.unstored(e, _m069.at(0, 300));
    perform _m069.is('C recording, over', _m069.marks(e) || ' ' || _m069.forgotten(e, _m069.at(2, 3600)), 'next_day next_day done in_progress');
    perform _m069.is('C recording, over for long', _m069.forgotten(e, _m069.at(2, 7600)), 'expired grace_timeout');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  -- the closing sweep ends it, and its recording is asked for as after any other call
  r := _m069.sweep(e, _m069.at(5, 301));
  perform _m069.chk('C recording, closed', r is not null
    and (select status from screening_v2.call_sessions where id = s) = 'completed'
    and exists (select 1 from screening_v2.job_queue q where q.name = 'recording.finalize' and q.payload->>'session_id' = s::text));

  -- the five days are over and the recording was never reported as stored: whichever sweep comes first, one score with
  -- the answers of both calls, no further call, and the screening is completed
  foreach v in array array['recording first', 'closing first'] loop
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n); w := _m069.at(6, 400);
    a := _m069.talk(e, 'initial', _m069.at(0), 3); s := (_m069.eng(e)).session_id;
    b := _m069.talk(e, 'initial', _m069.at(1), 5);
    perform _m069.unstored(e, _m069.at(1, 300));
    if v = 'recording first' then
      perform screening_v2.sweep_phone_stranded_recordings(200, null, w);
      perform _m069.is('C ' || v, (select x2.status || ' ' || x2.terminal_reason from screening_v2.call_sessions x2 where x2.id = s), 'expired grace_timeout');
      perform _m069.chk('C ' || v || ': no call in between', not _m069.due(e, w), _m069.st(e));
    end if;
    r := _m069.sweep(e, w + interval '1 minute');
    perform _m069.chk('C ' || v || ': handed to the scorer', r->>'covered' = '5' and r->>'score_suppressed' = 'false' and r->>'callback_booked' = 'false'
      and r->>'never_started' = 'false' and r->>'attempt_id' = b::text, coalesce(r::text, 'left alone'));
    if v = 'closing first' then
      perform _m069.is('C ' || v, _m069.forgotten(e, w + interval '3 hours'), 'completed conversation_complete');
    end if;
    perform _m069.chk('C ' || v || ': no call before the score', not _m069.due(e, w + interval '2 minutes'), _m069.st(e));
    perform _m069.scored(e, w + interval '3 minutes');
    perform screening_v2.sweep_phone_stranded_sessions(200, w + interval '1 hour');
    perform _m069.chk('C ' || v || ': completed with one score', (_m069.eng(e)).state = 'completed'
      and (select count(*) from screening_v2.assessments y where y.session_id = s) = 1
      and _m069.sweep(e, w + interval '1 hour') is null and not _m069.due(e, w + interval '1 day')
      and (select count(*) from screening_v2.phone_call_attempts z where z.engagement_id = e) = 2, _m069.st(e));
    perform _m069.chk('C ' || v || ': its recording is asked for', (select count(*) from screening_v2.job_queue q2
      where q2.name = 'recording.finalize' and q2.payload->>'session_id' = s::text) = 1);
  end loop;

  -- a wedged reconnect leaves the sweep as it was
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 6);
  perform _m069.chk('C waiting for the quick call', _m069.sweep(e, _m069.at(0, 1200)) is null);

  -- "call me later" on a later call: the session is not given up and the answers are scored in the end
  for i in 1..2 loop
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
    b := _m069.call(e, 'initial', _m069.at(1)); perform _m069.agree(b, _m069.at(1, 30), 9);
    if i = 1 then
      perform _m069.must('C deferral', _m069.post(b, 'callback.deferred_in_call', _m069.at(1, 90)));
      perform _m069.is('C deferred', _m069.now_at(e) || ' ' || (_m069.eng(e)).state_reason, 'eligible next_day tomorrow callback_deferred_in_call');
    else
      r := screening_v2.confirm_candidate_voice_callback(b, _m069.at(2, 3600), _m069.at(1, 90));
      perform _m069.chk('C time named on the call', r->>'status' = 'ok' and _m069.now_at(e) like 'scheduled next_day%' and _m069.live_slots(e) = 1, r::text);
      perform _m069.chk('C audit', exists (select 1 from screening_v2.audit_events y where y.target_id = r->>'appointment_id'
        and y.metadata @> '{"session_detached": false, "claim_released": false}'));
    end if;
    perform _m069.chk('C session kept', (_m069.eng(e)).session_id = s and (select phone_engagement_id from screening_v2.call_sessions where id = s) = e
      and screening_v2.phone_attempt_score_suppression(b) is null and _m069.sweep(e, _m069.at(1, 600)) is null, _m069.st(e));
    update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'engagement_cancelled' where engagement_id = e and status = 'confirmed';
    r := _m069.sweep(e, _m069.at(7));
    perform _m069.chk('C scored in the end', r->>'score_suppressed' = 'false' and r->>'callback_booked' = 'false', r::text);
    -- on a first call nothing is kept: as before
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9);
    if i = 1 then perform _m069.must('C deferral', _m069.post(b, 'callback.deferred_in_call', _m069.at(0, 90)));
    else r := screening_v2.confirm_candidate_voice_callback(b, _m069.at(1, 3600), _m069.at(0, 90)); end if;
    perform _m069.chk('C first call: given up as before', (_m069.eng(e)).session_id is null and (_m069.att(b)).drop_rule is null
      and screening_v2.phone_attempt_score_suppression(b) = (array['callback_deferred', 'callback_booked'])[i], _m069.st(e));
  end loop;
  -- the third deferral ends the screening, and a call our side gives up: the kept answers are still scored
  n := n + 1; e := _m069.fx('c' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
  b := _m069.call(e, 'initial', _m069.at(1)); perform _m069.agree(b, _m069.at(1, 30), 9);
  perform _m069.must('C abort', _m069.post(b, 'assessment.aborted', _m069.at(1, 90)));
  perform _m069.chk('C aborted', (_m069.eng(e)).state = 'failed' and (_m069.sweep(e, _m069.at(1, 600)))->>'score_suppressed' = 'false', _m069.st(e));

  -- nothing left to ask, and an older "call now" on the row: nobody brings a next call forward with it
  foreach i in array array[9, 8] loop
    n := n + 1; e := _m069.fx('c' || n, 'eligible', n);
    if i = 9 then       -- pressed while the call was on
      a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.pos(s, 9);
      update screening_v2.phone_engagements set state_reason = 'call_now' where id = e;
      perform _m069.must('C hangs up', _m069.post(a, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
    else                -- pressed while the last answer was on its way
      a := _m069.talk(e, 'initial', _m069.at(0), 8);
      update screening_v2.phone_engagements set state_reason = 'call_now' where id = e;
      r := _m069.answers((_m069.eng(e)).session_id, 8, null, _m069.at(0, 301));
    end if;
    perform _m069.chk('C no "call now" left at ' || i, _m069.now_at(e) = 'eligible done closed' and (_m069.eng(e)).state_reason is null, _m069.st(e));
  end loop;

  -- ═══ D. Calls they place, book or ask for ═══
  -- they ring us, on their own number: not one of the three, the same interview, and the wait is no obstacle
  n := n + 1; e := _m069.fx('E' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0, -3600), 3); s := (_m069.eng(e)).session_id;
  b := _m069.ring('E', n, true);
  perform _m069.chk('D the same screening', (_m069.att(b)).engagement_id = e and (_m069.att(b)).kind = 'inbound');
  perform _m069.must('D goes on', _m069.post(b, 'consent.resumed', _m069.at(0, 20)));
  perform _m069.must('D hangs up', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.chk('D inbound', _m069.now_at(e) = 'eligible next_day tomorrow' and screening_v2.phone_cycle_auto_dials(e) = 1
    and (_m069.att(b)).session_id = s, _m069.st(e));
  a := _m069.talk(e, 'initial', _m069.at(1), 3); perform _m069.is('D second of ours', (_m069.att(a)).drop_rule, 'next_day');
  a := _m069.talk(e, 'initial', _m069.at(2), 3); perform _m069.is('D third of ours', (_m069.att(a)).drop_rule, 'done');
  -- half way on a call they placed: the quick call
  n := n + 1; e := _m069.fx('E' || n, 'eligible', n); b := _m069.ring('E', n, true); s := _m069.agree(b, _m069.at(0, 30), 9); perform _m069.pos(s, 5);
  perform _m069.must('D hangs up', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.is('D inbound half way', _m069.now_at(e), 'reconnecting quick');

  -- "Call me now" in the chat, 1 on the call-back line, a time they or the team name: at once, not one of the three
  for i in 1..5 loop
    n := n + 1; e := _m069.fx('d' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
    insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                               last_outbound_at, last_activity_at, created_at, updated_at)
    select g.application_link_id, g.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), _m069.at(-1), _m069.at(-1), _m069.at(-1), _m069.at(-1)
      from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = e returning id into t;
    w := _m069.at(0, 7200);
    perform _m069.chk('D waits because of the hang-up', screening_v2.phone_drop_wait(e, w) and not _m069.due(e, w));
    if i = 1 then
      perform _m069.is('D the chat promises a call today', screening_v2.whatsapp_natural_ack_code(t, false, w), 'nat_ack');
      perform _m069.is('D tap', screening_v2.whatsapp_tap_press(t, w), 'stamped');
      v := 'initial';
    elsif i = 2 then
      insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_sha256, matched_candidate_id, matched_engagement_id, greeting, created_at, updated_at)
      select _m069.cu('d' || n), screening_v2.sha256_hex(_m069.phone(n)), g.candidate_id, g.id, 'open', w, w from screening_v2.phone_engagements g where g.id = e;
      perform _m069.is('D press 1', (_m069.key('d' || n, '1', n, 7200))->>'outcome', 'stamped');
      v := 'initial';
    else
      w := _m069.at(0, 10800);
      if i < 5 then
        perform _m069.is('D the chat takes the time', screening_v2.whatsapp_book_check(t, w, false, _m069.at(0, 7200)), 'ok');
      end if;
      r := screening_v2.schedule_phone_appointment(e, w, w + interval '30 minutes', (array['candidate_whatsapp','hr_manual','candidate_voice'])[i - 2], null, null, _m069.at(0, 7200));
      if i = 5 then
        perform _m069.chk('D not the other writers', r->>'status' = 'slot_not_yet_eligible', r::text);
        continue;
      end if;
      perform _m069.chk('D booked today', r->>'status' = 'ok' and (_m069.eng(e)).next_eligible_at = w, r::text);
      -- moved to an earlier time while the first one is booked
      w := w - interval '30 minutes'; v := 'scheduled';
      r := screening_v2.schedule_phone_appointment(e, w, w + interval '30 minutes', (array['candidate_whatsapp','hr_manual'])[i - 2], null,
             (r->>'version')::integer, _m069.at(0, 7300));
      perform _m069.chk('D moved earlier', r->>'status' = 'ok' and (_m069.eng(e)).next_eligible_at = w, r::text || _m069.st(e));
    end if;
    perform _m069.chk('D due at once', screening_v2.phone_due_row_dialable(e, w), _m069.st(e));
    b := _m069.dial(e, v, w + interval '1 second');
    perform _m069.chk('D not counted', screening_v2.phone_cycle_auto_dials(e) = 1, to_jsonb(_m069.att(b))::text);
    perform _m069.must('D up', _m069.post(b, 'call.answered', w + interval '10 seconds'));
    perform _m069.must('D goes on', _m069.post(b, 'consent.resumed', w + interval '20 seconds'));
    perform _m069.must('D drops', _m069.post(b, 'sip.participant_left', w + interval '90 seconds', null, 'reconciliation'));
    perform _m069.is('D and is kept again', _m069.now_at(e), 'eligible next_day tomorrow');
  end loop;

  -- "Call me now" is offered only while a press is honoured, and nobody is told of a call that does not come
  for x in select * from (values
      -- what happened,       offered, the chat's line, the press, a new round
      ('one early',            true,  'nat_ack',      'stamped',  false),
      ('one early, evening',   true,  'tap_out_of_hours', 'out_of_hours', false),
      ('one half way',         true,  'tap_soon',     'in_call',  false),
      ('two today',            false, 'tap_tomorrow', 'tomorrow', false),
      ('no answers left',      true,  'nat_none',     'closed',   false),
      ('line down just now',   false, 'tap_tomorrow', 'soon',     false),
      ('all asked',            false, 'nat_none',     'closed',   false),
      ('three calls',          false, 'nat_none',     'closed',   false)) c(what, fits, line, press, round) loop
    n := n + 1; e := _m069.fx('d' || n, 'eligible', n);
    w := case when x.what = 'three calls' then _m069.at(2, 7200) when x.what like '%evening' then _m069.at(0, 11.5 * 3600) else _m069.at(0, 7200) end;
    if x.what = 'one half way' then a := _m069.talk(e, 'initial', w - interval '10 minutes', 6);
    elsif x.what = 'all asked' then a := _m069.talk(e, 'initial', _m069.at(0), 9);
    else a := _m069.talk(e, 'initial', _m069.at(0), 3); end if;
    if x.what = 'three calls' then
      a := _m069.talk(e, 'initial', _m069.at(1), 3); a := _m069.talk(e, 'initial', _m069.at(2), 3);
    end if;
    insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_inbound_at,
                                               last_outbound_at, last_activity_at, created_at, updated_at)
    select g.application_link_id, g.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), w, _m069.at(-1), _m069.at(-1), _m069.at(-1), _m069.at(-1)
      from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = e returning id into t;
    if x.what = 'two today' then
      perform _m069.is('D the second call of the day', screening_v2.whatsapp_tap_press(t, _m069.at(0, 3600)), 'stamped');
      a := _m069.talk(e, 'initial', _m069.at(0, 3601), 4);
      update screening_v2.whatsapp_threads set tap_at = null, tap_outcome = null, tap_engagement_id = null where id = t;
    elsif x.what = 'no answers left' then
      update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit where id = e;
    elsif x.what = 'line down just now' then
      update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = _m069.at(0, 3600) where id = e;
      r := screening_v2.admit_phone_attempt(e, 'initial', 'm069', 180, _m069.at(0, 7000));
      update screening_v2.phone_call_attempts set state = 'abandoned', abandon_reason = 'infra_deferred', ended_at = _m069.at(0, 7010),
             lease_token = null, lease_owner = null where id = (r->>'attempt_id')::uuid;
      update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = _m069.tomorrow(_m069.at(0)) where id = e;
    end if;
    perform _m069.is('D ' || x.what || ': offered, said, pressed, a new round',
      concat_ws(' ', screening_v2.whatsapp_now_fits(e, w), screening_v2.whatsapp_natural_ack_code(t, false, w), screening_v2.whatsapp_ask_open(t, w)),
      concat_ws(' ', x.fits, x.line, x.round));
    perform screening_v2.whatsapp_ask_spent(t, w);
    perform _m069.chk('D ' || x.what || ': the interview stays open', (_m069.eng(e)).terminal_at is null, _m069.st(e));
    perform _m069.is('D ' || x.what || ': pressed', screening_v2.whatsapp_tap_press(t, w), x.press);
    perform _m069.chk('D ' || x.what || ': a call exactly when it was promised',
      case when x.what = 'one half way' then true else _m069.due(e, w + interval '1 minute') = (x.press = 'stamped') end, _m069.st(e));
  end loop;

  -- A round the chat opened. The call they asked for is not one of our three, those that follow a hang-up by themselves are. What they
  -- write after a hang-up makes the next call theirs when it asks for one, that one call only: a call now (also when it cannot
  -- go out before the next day), tomorrow, a time. A plain "thanks" gets the same words from us and asks for nothing,
  -- and what came before the hang-up asks for no call after it. One row
  -- is one call: its day, who asked, our calls so far, what they wrote how long before it, our answer.
  foreach v in array array['asked once', 'asks again', 'half way', 'late evening', 'tomorrow', 'a time', 'thanks', 'during it', 'one word, one call'] loop
    n := n + 1; e := _m069.their_round('d' || n, n); t := (select h.id from screening_v2.whatsapp_threads h
      join screening_v2.phone_engagements g on g.application_link_id = h.application_link_id where g.id = e);
    q := 0;
    for x in select * from (values
        ('asked once',   0, 0,     'initial',   'wa_tap', 0, null, null, null), ('asked once', 1, 0, 'initial', '-', 1, null, null, null),
        ('asked once',   2, 0,     'initial',   '-',      2, null, null, null), ('asked once', 3, 0, 'initial', '-', 3, null, null, null),
        ('asks again',   0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('asks again',   0, 7200,  'initial',   'wa_tap', 0, 'call me now', '0 hours',    'tap_calling'),
        ('asks again',   1, 0,     'initial',   '-',      1, null, null, null),
        ('asks again',   1, 7200,  'initial',   'wa_tap', 1, 'call me now', '0 hours',    'tap_calling'),
        ('asks again',   2, 0,     'initial',   '-',      2, null, null, null), ('asks again', 3, 0, 'initial', '-', 3, null, null, null),
        ('half way',     0, 0,     'initial',   'wa_tap', 0, null, null, null), ('half way', 0, 600, 'reconnect', '-', 1, null, null, null),
        ('half way',     1, 0,     'initial',   '-',      2, null, null, null), ('half way',   2, 0, 'initial', '-', 3, null, null, null),
        ('late evening', 0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('late evening', 1, 0,     'initial',   'wa_tap', 0, 'call me now', '13.5 hours', 'tap_out_of_hours'),
        ('late evening', 2, 0,     'initial',   '-',      1, null, null, null), ('late evening', 3, 0, 'initial', '-', 2, null, null, null),
        ('late evening', 4, 0,     'initial',   '-',      3, null, null, null),
        ('tomorrow',     0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('tomorrow',     1, 0,     'initial',   'wa_tap', 0, 'tomorrow',    '23 hours',   'tomorrow'),
        ('tomorrow',     2, 0,     'initial',   '-',      1, null, null, null), ('tomorrow', 3, 0, 'initial', '-', 2, null, null, null),
        ('tomorrow',     4, 0,     'initial',   '-',      3, null, null, null),
        ('a time',       0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('a time',       1, 10800, 'scheduled', '-',      0, 'at two',      '26 hours',   'bkok_202612081400'),
        ('a time',       2, 0,     'initial',   '-',      1, null, null, null), ('a time', 3, 0, 'initial', '-', 2, null, null, null),
        ('a time',       4, 0,     'initial',   '-',      3, null, null, null),
        ('thanks',       0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('thanks',       1, 0,     'initial',   '-',      1, 'thanks',      '13.5 hours', 'tap_out_of_hours'),
        ('thanks',       2, 0,     'initial',   '-',      2, 'thanks',      '23 hours',   'nat_ack'), ('thanks', 3, 0, 'initial', '-', 3, null, null, null),
        ('during it',    0, 0,     'initial',   'wa_tap', 0, null, null, null),
        ('during it',    1, 0,     'initial',   '-',      1, 'during it',   '86200 seconds', null),
        ('during it',    2, 0,     'initial',   '-',      2, null, null, null), ('during it', 3, 0, 'initial', '-', 3, null, null, null),
        ('one word, one call', 0, 0, 'initial', 'wa_tap', 0, null, null, null),
        ('one word, one call', 1, 0, 'nobody',  'wa_tap', 0, 'tomorrow',    '23 hours',   'tomorrow'),
        ('one word, one call', 2, 0, 'initial', '-',      1, null, null, null), ('one word, one call', 3, 0, 'initial', '-', 2, null, null, null),
        ('one word, one call', 4, 0, 'initial', '-',      3, null, null, null)
      ) c(story, day, secs, kind, asked, ours, said, back, answer) where c.story = v loop
      w := _m069.at(x.day, x.secs); q := q + 1;
      if x.back = '0 hours' then
        perform _m069.chk('D ' || v || ': no call by itself on that day', not _m069.due(e, w), _m069.st(e));
      end if;
      if x.said is not null then
        perform _m069.is('D ' || v || ': our answer before call ' || q, _m069.writes(e, t, x.said, w - x.back::interval, w), x.answer);
      end if;
      if x.day > 0 and x.back is distinct from '0 hours' and (_m069.eng(e)).state <> 'awaiting_retry' then
        perform _m069.chk('D ' || v || ': kept until then', _m069.sweep(e, w - interval '1 hour') is null and not _m069.due(e, w - interval '20 hours'), _m069.st(e));
      elsif (_m069.eng(e)).state = 'awaiting_retry' then
        perform screening_v2.apply_phone_event('internal', 'day.rolled', null, e, 'm069roll:' || e::text, null, null, w - interval '2 hours');
      end if;
      perform _m069.chk('D ' || v || ': call ' || q || ' goes out',
        case when x.kind = 'scheduled' then screening_v2.phone_due_row_dialable(e, w) else _m069.due(e, w) end, _m069.st(e));
      if x.kind = 'nobody' then
        a := _m069.missed(e, 'initial', w + interval '1 second');
      else
        a := _m069.talk(e, x.kind, w + interval '1 second', case v when 'half way' then 5 else 3 end);
      end if;
      perform _m069.is('D ' || v || ': call ' || q || ', who asked, ours so far',
        coalesce((_m069.att(a)).requested_by, '-') || ' ' || screening_v2.phone_cycle_auto_dials(e), x.asked || ' ' || x.ours);
      continue when x.kind = 'nobody';
      perform _m069.is('D ' || v || ': after call ' || q, _m069.now_at(e), case when x.ours = 3 then 'eligible done closed'
        when v = 'half way' and q = 1 then 'reconnecting quick' else 'eligible next_day tomorrow' end);
    end loop;
    perform _m069.is('D ' || v || ': no fourth of ours', screening_v2.whatsapp_tap_press(t, w + interval '2 hours'), 'closed');
    perform _m069.chk('D ' || v || ': nothing the day after', not _m069.due(e, w + interval '1 day'), _m069.st(e));
    r := _m069.sweep(e, w + interval '15 minutes');
    perform _m069.chk('D ' || v || ': scored after the last call', r->>'score_suppressed' = 'false' and r->>'attempt_id' = a::text
      and r->>'covered' = case v when 'half way' then '5' else '3' end, coalesce(r::text, 'left alone'));
    perform _m069.scored(e, w + interval '20 minutes');
    perform _m069.chk('D ' || v || ': completed, one score', (_m069.eng(e)).state = 'completed'
      and (select count(*) from screening_v2.assessments y where y.session_id = (_m069.eng(e)).session_id) = 1, _m069.st(e));
  end loop;
  q := null;

  -- a promised slot is kept: the wait never reaches past it, no quick call shortly before it, no dial before it
  for x in select * from (values (4, 2, 86400 * 0 + 14400, 'scheduled'), (6, 2, 300 + 540, 'scheduled'), (6, 2, 300 + 660, 'reconnecting'), (4, 2, 86400 * 3, 'scheduled')) c(pos, q, secs, want) loop
    n := n + 1; e := _m069.fx('d' || n, 'eligible', n);
    b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9); perform _m069.pos(s, x.pos);
    perform _m069.slot(e, _m069.at(0, x.secs));
    perform _m069.must('D drop with a slot', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
    perform _m069.chk('D slot ' || x.secs, (_m069.eng(e)).state = x.want and (x.want = 'reconnecting'
      or ((_m069.eng(e)).next_eligible_at = least(_m069.at(0, x.secs), _m069.tomorrow(_m069.at(0)))
          and not screening_v2.phone_due_row_dialable(e, _m069.at(0, x.secs - 1)) and screening_v2.phone_due_row_dialable(e, _m069.at(0, x.secs)))), _m069.st(e));
  end loop;
  -- a slot that has already begun is not a promise for later: no call right after the hang-up
  n := n + 1; e := _m069.fx('d' || n, 'eligible', n);
  b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9); perform _m069.slot(e, _m069.at(0, 200));
  perform _m069.must('D drop in the slot', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.chk('D slot begun', _m069.now_at(e) = 'eligible next_day tomorrow' and not _m069.due(e, _m069.at(0, 400)), _m069.st(e));

  -- ═══ E. Never a fourth call, never stuck ═══
  -- two calls nobody answers after the first: the third ends it, whatever ends the third
  foreach v in array array['call.no_answer', 'call.busy', 'sip.participant_left', 'consent.failed', 'candidate.deferred_pre_disclosure', 'crash', 'crash_in_call'] loop
    n := n + 1; e := _m069.fx('e' || n, 'eligible', n);
    a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
    b := _m069.missed(e, 'initial', _m069.at(1));
    perform _m069.chk('E still kept', _m069.sweep(e, _m069.at(1, 600)) is null and (_m069.att(a)).drop_rule = 'next_day');
    perform screening_v2.apply_phone_event('internal', 'day.rolled', null, e, 'm069roll:' || e::text, null, null, _m069.at(2, -7200));
    b := _m069.dial(e, 'initial', _m069.at(2));
    if v in ('sip.participant_left', 'consent.failed', 'candidate.deferred_pre_disclosure', 'crash_in_call') then
      perform _m069.must('E up', _m069.post(b, 'call.answered', _m069.at(2, 10)));
    end if;
    if v = 'crash_in_call' then perform _m069.agree(b, _m069.at(2, 30), 9); end if;
    if v like 'crash%' then
      perform screening_v2.reclaim_phone_attempt_leases(50, _m069.at(2, 1200));
      perform _m069.chk('E taken back', (_m069.att(b)).state = 'abandoned', to_jsonb(_m069.att(b))::text);
    else
      perform _m069.must('E ' || v, _m069.post(b, v, _m069.at(2, 40)));
    end if;
    perform _m069.chk('E over after ' || v, (_m069.eng(e)).state = 'eligible' and (_m069.eng(e)).terminal_at is null
      and (_m069.eng(e)).next_eligible_at >= _m069.tomorrow(_m069.at(2)) and _m069.marks(e) like '%done%' and _m069.marks(e) not like '%done%done%',
      _m069.st(e) || ' ' || _m069.marks(e));
    perform _m069.chk('E no fourth before the sweep', not _m069.due(e, _m069.at(3)) and not _m069.due(e, _m069.at(9)), _m069.st(e));
    perform _m069.chk('E nothing is said about a wait', not screening_v2.phone_drop_wait(e, _m069.at(2, 1300)));
    r := _m069.sweep(e, _m069.at(2, 1500));
    perform _m069.chk('E scored after ' || v, r->>'score_suppressed' = 'false' and r->>'transitioned' = 'true', coalesce(r::text, 'left alone'));
    perform _m069.chk('E no fourth after ' || v, not _m069.due(e, _m069.at(3)) and not _m069.due(e, _m069.at(4)), _m069.st(e));
    perform _m069.scored(e, _m069.at(2, 1600));
  end loop;
  -- hung up twice before the notice, or declined twice: same end, not "closed"
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  update screening_v2.phone_engagements set no_answer_limit = 1 where id = e;
  b := _m069.missed(e, 'initial', _m069.at(1));
  perform _m069.chk('E budget', (_m069.eng(e)).state = 'eligible' and _m069.marks(e) = 'done -' and _m069.sweep(e, _m069.at(1, 600)) is not null, _m069.st(e));
  -- three calls they asked for and did not answer: they are charged as today, and the answers are scored
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4); t := _m069.chat(e);
  for i in 0..2 loop
    w := _m069.at(i, 7200);
    perform _m069.is('E asked', screening_v2.whatsapp_tap_press(t, w), 'stamped');
    b := _m069.missed(e, 'initial', w + interval '1 second');
    perform _m069.chk('E asked, not ours', (_m069.att(b)).requested_by is not null and screening_v2.phone_cycle_auto_dials(e) = 1, to_jsonb(_m069.att(b))::text);
  end loop;
  perform _m069.chk('E asked three times', (_m069.eng(e)).terminal_at is null and _m069.marks(e) = 'done - - -' and not _m069.due(e, _m069.at(3)), _m069.st(e) || _m069.marks(e));
  r := _m069.sweep(e, _m069.at(2, 7900));
  perform _m069.chk('E asked: scored', r->>'covered' = '4' and r->>'score_suppressed' = 'false', coalesce(r::text, 'left alone'));
  perform _m069.scored(e, _m069.at(2, 8000));
  perform _m069.is('E asked: ends as a partial', (_m069.eng(e)).state, 'completed');
  -- with nothing kept, the end is the old one
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); update screening_v2.phone_engagements set no_answer_limit = 1 where id = e;
  b := _m069.missed(e, 'initial', _m069.at(0));
  perform _m069.chk('E nothing to score', (_m069.eng(e)).state = 'abandoned_no_answer' and (_m069.eng(e)).state_reason = 'no_answer_budget_exhausted', _m069.st(e));

  -- our worker dies on the quick call: no second one, and the interview is still kept
  foreach v in array array['ringing', 'talking'] loop
    n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 5);
    b := _m069.dial(e, 'reconnect', _m069.at(0, 600));
    if v = 'talking' then
      perform _m069.must('E up', _m069.post(b, 'call.answered', _m069.at(0, 610)));
      perform _m069.must('E goes on', _m069.post(b, 'consent.resumed', _m069.at(0, 620)));
    end if;
    perform screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1500));
    perform _m069.chk('E crash while ' || v, (_m069.eng(e)).state = 'eligible' and (_m069.eng(e)).next_eligible_at = _m069.tomorrow(_m069.at(0))
      and _m069.sweep(e, _m069.at(0, 7200)) is null and _m069.due(e, _m069.at(1)), _m069.st(e) || ' ' || _m069.marks(e));
  end loop;
  -- the same while the recording was not stored yet: the lost call does not end a kept interview, the third one does
  for q in 1..3 loop
    n := n + 1; e := _m069.fx('e' || n, 'eligible', n);
    if q = 1 then       -- no call before it: as today
      b := _m069.call(e, 'initial', _m069.at(1)); perform _m069.agree(b, _m069.at(1, 30), 9);
    else
      for i in 2..q loop a := _m069.talk(e, 'initial', _m069.at(i - 2), 4); end loop;
      b := _m069.call(e, 'initial', _m069.at(q - 1)); perform _m069.agree(b, _m069.at(q - 1, 30), 9);
    end if;
    w := _m069.at(greatest(1, q - 1));
    perform _m069.unstored(e, w);
    perform screening_v2.reclaim_phone_attempt_leases(50, w + interval '20 minutes');
    v := (select s2.status || coalesce(' ' || s2.terminal_reason, '') from screening_v2.call_sessions s2 where s2.id = (_m069.eng(e)).session_id);
    perform _m069.is('E lost with its recording, call ' || q, _m069.marks(e) || ' ' || v,
      case q when 1 then '- expired grace_timeout' when 2 then 'next_day next_day in_progress' else 'next_day next_day done expired grace_timeout' end);
    perform _m069.chk('E lost with its recording, scored ' || q, (_m069.sweep(e, w + interval '1 hour') is null) = (q = 2), _m069.st(e));
  end loop;
  -- a call that was admitted and never went out is none
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm069', 180, _m069.at(1));
  perform screening_v2.reclaim_phone_attempt_leases(50, _m069.at(1, 1200));
  perform _m069.chk('E never dialled', (_m069.att((r->>'attempt_id')::uuid)).state = 'abandoned' and screening_v2.phone_cycle_auto_dials(e) = 1);
  a := _m069.talk(e, 'initial', _m069.at(2), 4); perform _m069.is('E second real call', (_m069.att(a)).drop_rule, 'next_day');
  a := _m069.talk(e, 'initial', _m069.at(3), 4); perform _m069.is('E third real call', (_m069.att(a)).drop_rule, 'done');
  -- nor one the line refused
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  b := _m069.dial(e, 'initial', _m069.at(1)); perform _m069.must('E refused', _m069.post(b, 'call.failed', _m069.at(1, 20)));
  perform _m069.chk('E refused by the line', (_m069.att(b)).outcome_class = 'provider_error' and screening_v2.phone_cycle_auto_dials(e) = 1
    and _m069.sweep(e, _m069.at(1, 600)) is null, _m069.st(e));
  a := _m069.talk(e, 'initial', _m069.at(2), 4); perform _m069.is('E then the second', (_m069.att(a)).drop_rule, 'next_day');
  begin   -- a slot of theirs passed during the third call: that call is still owed to them
    b := _m069.call(e, 'initial', _m069.at(3)); perform _m069.agree(b, _m069.at(3, 30), 9);
    perform _m069.slot(e, _m069.at(3, 60));
    update screening_v2.phone_appointments set status = 'missed' where engagement_id = e;
    perform _m069.must('E third', _m069.post(b, 'sip.participant_left', _m069.at(3, 300), null, 'reconciliation'));
    perform _m069.is('E owed', _m069.now_at(e), 'eligible next_day tomorrow');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  begin   -- three used, and the line refuses the call they booked: they still get it
    a := _m069.call(e, 'initial', _m069.at(3)); perform _m069.agree(a, _m069.at(3, 30), 9);
    perform _m069.slot(e, _m069.at(4));
    perform _m069.must('E third', _m069.post(a, 'sip.participant_left', _m069.at(3, 300), null, 'reconciliation'));
    perform _m069.chk('E waits for the slot', (_m069.eng(e)).state = 'scheduled' and (_m069.att(a)).drop_rule = 'next_day', _m069.st(e));
    b := _m069.dial(e, 'scheduled', _m069.at(4)); perform _m069.must('E refused', _m069.post(b, 'call.failed', _m069.at(4, 20)));
    perform _m069.chk('E booked and refused', (_m069.att(a)).drop_rule = 'next_day' and (_m069.eng(e)).state = 'eligible'
      and _m069.sweep(e, _m069.at(4, 900)) is null, _m069.st(e) || ' ' || _m069.marks(e));
    perform _m069.chk('E the owed call goes out', _m069.due(e, _m069.at(5)));
    b := _m069.talk(e, 'initial', _m069.at(5), 4);
    perform _m069.is('E and after it the end', _m069.marks(e), 'next_day - next_day next_day - done');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  -- our own call just failed on the line: "Call me now" waits for its next try, as it does today
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  perform _m069.chk('E waits for them', screening_v2.phone_drop_wait(e, _m069.at(0, 1200)));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm069', 180, _m069.at(1));
  update screening_v2.phone_call_attempts set state = 'abandoned', abandon_reason = 'infra_deferred', ended_at = _m069.at(1, 5), lease_token = null, lease_owner = null
   where id = (r->>'attempt_id')::uuid;
  update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = _m069.at(1, 600) where id = e;
  perform _m069.chk('E waits for the line', not screening_v2.phone_drop_wait(e, _m069.at(1, 60)), _m069.st(e));

  -- the line breaks on its side: taken up again as before, but not by a fourth call
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 2, 9, 'sip.connection_aborted');
  perform _m069.is('E line broke', _m069.now_at(e), 'reconnecting -');
  a := _m069.talk(e, 'reconnect', _m069.at(0, 600), 2, 9, 'sip.connection_aborted');
  a := _m069.talk(e, 'reconnect', _m069.at(0, 1200), 2, 9, 'sip.connection_aborted');
  perform _m069.is('E line broke three times', _m069.now_at(e), 'eligible done closed');

  -- switched off with somebody waiting: kept, called, and ended as before
  n := n + 1; e := _m069.fx('e' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
  perform _m069.pct(null);
  perform _m069.chk('E off: still kept', _m069.sweep(e, _m069.at(0, 7200)) is null and _m069.due(e, _m069.at(1)) and screening_v2.phone_session_gate_stale(s, _m069.at(1)));
  a := _m069.talk(e, 'initial', _m069.at(1), 4);
  perform _m069.chk('E off: the old path', (_m069.eng(e)).state = 'reconnecting' and (_m069.att(a)).drop_rule is null, _m069.st(e));
  perform _m069.pct(50);

  -- ═══ F. Do-not-call and the like ═══
  -- the withdrawal arrives after the hang-up, while they wait or have a slot
  for i in 0..1 loop
    n := n + 1; e := _m069.fx('f' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9);
    if i = 1 then perform _m069.slot(e, _m069.at(1)); end if;
    perform _m069.must('F drop', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
    perform _m069.must('F late no', _m069.post(b, 'candidate.opt_out', _m069.at(0, 302)));
    perform _m069.chk('F late no', (_m069.eng(e)).state = 'opted_out' and (_m069.eng(e)).terminal_at is not null and _m069.live_slots(e) = 0
      and (select status || '/' || terminal_reason from screening_v2.call_sessions where id = s) = 'cancelled/candidate_opt_out'
      and exists (select 1 from screening_v2.phone_suppressions p where p.candidate_id = (_m069.eng(e)).candidate_id), _m069.st(e));
  end loop;
  -- "wrong person" as late: waiting, with a slot, before the quick call. Not called again and nothing scored
  foreach v in array array['wait', 'slot', 'quick'] loop
    n := n + 1; e := _m069.fx('f' || n, 'eligible', n); b := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(b, _m069.at(0, 30), 9);
    perform _m069.said(s, false); perform _m069.pos(s, case when v = 'quick' then 6 else 2 end);
    if v = 'slot' then perform _m069.slot(e, _m069.at(1)); end if;
    perform _m069.must('F drop', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
    perform _m069.is('F drop', (_m069.eng(e)).state, case v when 'wait' then 'eligible' when 'slot' then 'scheduled' else 'reconnecting' end);
    perform _m069.must('F late wrong person', _m069.post(b, 'candidate.wrong_number', _m069.at(0, 302)));
    perform _m069.chk('F late wrong person', (_m069.eng(e)).state = 'wrong_number' and (_m069.eng(e)).terminal_at is not null and _m069.live_slots(e) = 0
      and (select status || '/' || terminal_reason from screening_v2.call_sessions where id = s) = 'cancelled/wrong_number'
      and exists (select 1 from screening_v2.phone_suppressions p where p.candidate_id = (_m069.eng(e)).candidate_id and p.reason = 'wrong_number')
      and _m069.sweep(e, _m069.at(0, 600)) is null and not _m069.due(e, _m069.at(1)), _m069.st(e));
  end loop;
  -- on a call they placed it means only that somebody else rang: as before
  n := n + 1; e := _m069.fx('E' || n, 'eligible', n); b := _m069.ring('E', n, true); perform _m069.agree(b, _m069.at(0, 30), 9);
  perform _m069.must('F drop', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  r := _m069.post(b, 'candidate.wrong_number', _m069.at(0, 302));
  perform _m069.chk('F wrong person on their call', r->>'status' = 'ignored' and (_m069.eng(e)).terminal_at is null
    and not exists (select 1 from screening_v2.phone_suppressions p where p.candidate_id = (_m069.eng(e)).candidate_id), r::text || _m069.st(e));
  -- on the second day: refused the notice, "not interested", "do not call", wrong number. Nothing is scored
  foreach v in array array['disclosure.refused', 'candidate.not_interested', 'candidate.opt_out', 'candidate.wrong_number'] loop
    n := n + 1; e := _m069.fx('f' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4); s := (_m069.eng(e)).session_id;
    b := _m069.call(e, 'initial', _m069.at(1));
    if v <> 'disclosure.refused' then perform _m069.agree(b, _m069.at(1, 30), 9); end if;
    perform _m069.must('F ' || v, _m069.post(b, v, _m069.at(1, 60)));
    perform _m069.chk('F ' || v, (_m069.eng(e)).terminal_at is not null and (select status from screening_v2.call_sessions where id = s) = 'cancelled'
      and _m069.sweep(e, _m069.at(1, 600)) is null, _m069.st(e));
  end loop;
  -- on the do-not-call list from elsewhere: nobody will call, so nothing is held
  n := n + 1; e := _m069.fx('f' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  perform _m069.chk('F held', _m069.sweep(e, _m069.at(0, 600)) is null);
  for i in 1..2 loop      -- the person or the number alone is enough
    begin
      perform _m069.dnc(e);
      if i = 1 then update screening_v2.candidates set phone_e164 = _m069.phone(n + 500) where id = (_m069.eng(e)).candidate_id;
      else update screening_v2.phone_suppressions set candidate_id = null where candidate_id = (_m069.eng(e)).candidate_id; end if;
      perform _m069.chk('F not held by either', not screening_v2.phone_drop_session_held((_m069.eng(e)).session_id, a, _m069.at(0, 600)), i::text);
      perform _m069.undo();
    exception when sqlstate 'M0690' then null; end;
  end loop;
  perform _m069.dnc(e);
  perform _m069.chk('F not held', not screening_v2.phone_drop_session_held((_m069.eng(e)).session_id, a, _m069.at(0, 600)));
  -- a screening the team stops is over: not held
  n := n + 1; e := _m069.fx('f' || n, 'eligible', n); a := _m069.talk(e, 'initial', _m069.at(0), 4);
  perform _m069.must('F stopped', screening_v2.apply_phone_event('internal', 'hr.cancelled', null, e, 'm069stop:' || e::text, null, null, _m069.at(0, 900)));
  perform _m069.chk('F stopped', _m069.sweep(e, _m069.at(0, 1000)) is not null);

  -- ═══ G. Rights and limits ═══
  for x in select p.oid, p.proname from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace
            and p.proname in ('phone_drop_quick_percent', 'phone_drop_position', 'phone_cycle_auto_dials', 'phone_drop_earlier',
                              'phone_drop_session_held', 'phone_drop_recording_waits', 'phone_session_gate_stale', 'phone_drop_wait', 'phone_drop_over') loop
    i := coalesce(q, 0) + 1; q := i;
    perform _m069.chk('G ' || x.proname, has_function_privilege('service_role', x.oid, 'execute') and not has_function_privilege('anon', x.oid, 'execute')
      and not has_function_privilege('authenticated', x.oid, 'execute')
      and (select prosecdef and provolatile = 's' and proconfig = '{"search_path=pg_catalog, screening_v2"}' from pg_proc where oid = x.oid));
  end loop;
  perform _m069.chk('G nine helpers', q = 9, q::text);
  perform _m069.chk('G the writer', (select prosecdef and has_function_privilege('service_role', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
      from pg_proc p where p.oid = 'screening_v2.phone_drop_nothing_left(uuid, timestamptz)'::regprocedure));
  foreach i in array array[0, 102, -1] loop
    begin
      perform _m069.pct(i); raise exception 'm069: G % was taken', i;
    exception when check_violation then null; end;
  end loop;
  perform _m069.pct(null);
end;
$$;

-- ═══ H. "Call me now" before we know that they hung up ═══
-- The hang-up is reported up to a minute late. A request of the last two minutes before the report is done then: our answer, then
-- the call, and it is theirs. Times in seconds after 11:00: what they send, the report, what they send after it.
do $$
declare
  e uuid; a uuid; b uuid; s uuid; t uuid; e2 uuid; t2 uuid; n integer := 2500; x record; w timestamptz; k timestamptz; v text; i integer;
begin
 begin
  perform _m069.pct(50);
  update screening_v2.whatsapp_control set ever_on_at = _m069.at(-30) where control_key = 'default';      -- first messages have gone out before
  for x in select * from (values
      -- story,               start, they send, at,        report, position, our answers,          a call now
      ('button',                  0, 'button',   260,         300, 3, 'tap_calling',               true),
      ('typed',                   0, 'typed',    260,         300, 3, 'tap_calling',               true),
      ('typed, two minutes',      0, 'typed',    180,         300, 3, 'tap_calling',               true),
      ('typed, over two minutes', 0, 'typed',    179,         300, 3, '-',                         false),
      ('crossed the report',      0, 'button',   302,         300, 3, 'tap_calling',               true),
      ('middle of the call',      0, 'button',   100,         700, 3, '-',                         false),
      ('twice',                   0, 'button',   260,         300, 3, 'tap_calling',               true),
      ('and again after it',      0, 'button',   260,         300, 3, 'tap_calling',               true),
      ('then ok',                 0, 'button',   260,         300, 3, 'tap_calling',               true),
      ('then tomorrow',           0, 'button',   260,         300, 3, 'fallback',                  false),
      ('then at six',             0, 'button',   260,         300, 3, '-',                         false),
      ('we said tomorrow',        0, 'button',   260,         300, 3, '-',                         false),
      ('we asked them',           0, 'button',   260,         300, 3, '-',                         false),
      ('then not interested',     0, 'button',   260,         300, 3, 'confirm_no',                false),
      ('then stop',               0, 'button',   260,         300, 3, 'stop',                      false),
      ('then a time',             0, 'button',   260,         300, 3, '-',                         false),
      ('the team stops it',       0, 'button',   260,         300, 3, '-',                         false),
      ('the sender was down',     0, 'button',   260,         300, 3, '-',                         false),
      ('at night',            35700, 'button', 35970,       36030, 3, 'tap_out_of_hours',          false),
      ('all calls halted',        0, 'button',   260,         300, 3, 'tap_soon',                  false),
      ('halted, asked again',     0, 'button',   260,         300, 3, 'tap_soon',                  false),
      ('second call of the day',  0, 'button',  3860,        3900, 4, 'tap_tomorrow',              false),
      ('quick call on its way',   0, 'button',   260,         300, 6, '-',                         null),
      ('everything answered',     0, 'button',   260,         300, 9, '-',                         false),
      ('switch off',              0, 'button',   260,         300, 3, '-',                         null)
    ) c(what, start, sends, at, report, pos, answers, calls) loop
    n := n + 1; e := _m069.fx('h' || n, 'eligible', n); t := _m069.chat(e); w := _m069.at(0, x.start); k := _m069.at(0, x.report);
    if x.what = 'switch off' then perform _m069.pct(null); end if;
    if x.what = 'second call of the day' then
      perform _m069.talk(e, 'initial', w, 3);
      perform _m069.hears(e, 'button', _m069.at(0, 3590));
      perform _m069.is('H two today: the first', _m069.tick(t, _m069.at(0, 3591), true, _m069.at(0, 3590)), 'tap_calling');
      w := _m069.at(0, 3600);
    end if;
    a := _m069.call(e, 'initial', w); s := _m069.agree(a, w + interval '30 seconds', 9);
    perform _m069.said(s, false); perform _m069.pos(s, x.pos);
    update screening_v2.phone_call_attempts set lease_expires_at = k + interval '1 minute' where id = a;      -- the worker is on the line
    v := _m069.hears(e, x.sends, _m069.at(0, x.at))::text;
    perform _m069.chk('H ' || x.what || ': they are on the phone, nothing is said', v = '{"tap_in_call": 1}'
      and _m069.tick(t, _m069.at(0, x.at) + interval '1 second', true, w) = '-', v);
    perform _m069.is('H ' || x.what || ': kept', (select h.tap_in_call_at from screening_v2.whatsapp_threads h where h.id = t)::text,
      case when x.what <> 'switch off' then _m069.at(0, x.at) end::text);
    if x.what = 'twice' then perform _m069.hears(e, 'typed', k - interval '20 seconds'); end if;
    if x.what in ('then ok', 'then tomorrow', 'then at six') then perform _m069.hears(e, substr(x.what, 6), k - interval '20 seconds'); end if;
    -- the chat has just answered a message they sent before the press
    if x.what = 'we said tomorrow' then
      update screening_v2.whatsapp_threads set deferred_until = _m069.at(1), deferrals = 1, deferral_cycle = (_m069.eng(e)).cycle_number where id = t;
    elsif x.what = 'we asked them' then
      update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = k where id = t;
    end if;
    if x.what = 'then not interested' then perform _m069.hears(e, 'not int', k - interval '20 seconds'); end if;
    if x.what = 'middle of the call' then      -- the call goes on: the mark ends without the hang-up
      perform _m069.tick(t, _m069.at(0, x.at + 121), true, w);
      perform _m069.chk('H the mark ends while they talk', (select h.tap_in_call_at is null from screening_v2.whatsapp_threads h where h.id = t));
    end if;
    perform _m069.must('H the hang-up', _m069.post(a, 'sip.participant_left', k, null, 'reconciliation'));
    if x.what = 'then stop' then perform _m069.hears(e, 'stop', k + interval '2 seconds'); end if;
    if x.what = 'then a time' then perform _m069.slot(e, _m069.at(1, 7200)); end if;
    if x.what = 'the team stops it' then
      perform _m069.must('H stopped', screening_v2.apply_phone_event('internal', 'hr.cancelled', null, e, 'm069hstop:' || e::text, null, null, k + interval '2 seconds'));
    end if;
    if x.what like '%halted%' then
      update screening_v2.phone_control set halted_at = k, halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-0000-0000-000000000001' where control_key = 'default';
    end if;
    if x.what like '%again%' then perform _m069.hears(e, 'button', k + interval '2 seconds'); end if;
    if x.what = 'the sender was down' then k := k + interval '601 seconds'; end if;

    v := _m069.tick(t, k + interval '5 seconds', false, w);
    if x.calls then
      perform _m069.chk('H ' || x.what || ': no call before our answer is out', not _m069.due(e, k + interval '6 seconds'), _m069.st(e));
    end if;
    perform _m069.is('H ' || x.what || ': our answers', _m069.tick(t, k + interval '10 seconds', true, w), x.answers);
    perform _m069.is('H ' || x.what || ': and once only', _m069.tick(t, k + interval '15 seconds', true, w), x.answers);
    perform _m069.chk('H ' || x.what || ': the mark is gone', (select h.tap_in_call_at is null from screening_v2.whatsapp_threads h where h.id = t));
    if x.what like '%halted%' then
      update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
    end if;
    if x.calls is not null then
      for i in 1..3 loop
        perform _m069.chk('H ' || x.what || ': a call now', x.calls = case when i = 3 then _m069.due(e, k + interval '60 seconds')
          else screening_v2.phone_due_row_dialable(e, k + make_interval(secs => 20 * i)) end, _m069.st(e));
      end loop;
    else
      perform _m069.is('H ' || x.what || ': as without it', (_m069.eng(e)).state, 'reconnecting');
    end if;
    if x.calls then
      perform _m069.is('H ' || x.what || ': an ordinary press', (select h.tap_outcome || ' ' || (h.tap_engagement_id = e) from screening_v2.whatsapp_threads h where h.id = t), 'stamped true');
      b := _m069.dial(e, 'initial', k + interval '61 seconds');
      perform _m069.is('H ' || x.what || ': the call is theirs', (_m069.att(b)).requested_by || ' ' || screening_v2.phone_cycle_auto_dials(e), 'wa_tap 1');
      perform _m069.must('H nobody answers', _m069.post(b, 'call.no_answer', k + interval '100 seconds'));
      perform _m069.is('H ' || x.what || ': one call', _m069.tick(t, k + interval '110 seconds', true, w), x.answers || ' tap_missed');
      perform _m069.chk('H ' || x.what || ': and no second', not _m069.due(e, k + interval '120 seconds'), _m069.st(e));
    end if;
    if x.what = 'switch off' then perform _m069.pct(50); end if;
  end loop;

  -- What they say after the press may be filed under another application of theirs, and the same words twice are kept as `met`.
  foreach v in array array['a stop on another application', 'tomorrow, again'] loop
    n := n + 1; e := _m069.fx('h' || n, 'eligible', n); t := _m069.chat(e);
    if v like 'a stop%' then       -- a second application of the same person, the one we wrote about last
      insert into screening_v2.ashby_application_links (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id,
                                                        external_resume_file_handle, submitted_at)
      select md5('m069:link:other')::uuid, 'm069-app-other', 'm069-job-2', 'm069-stage-ai-2', md5('m069:map:2')::uuid, g.candidate_id, repeat('h', 64), _m069.at(-30)
        from screening_v2.phone_engagements g where g.id = e;
      insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, cycle_number, created_at, updated_at)
      select md5('m069:eng:other')::uuid, md5('m069:link:other')::uuid, g.candidate_id, g.role_id, 'eligible', 1, _m069.at(-20), _m069.at(-20)
        from screening_v2.phone_engagements g where g.id = e returning id into e2;
      t2 := _m069.chat(e2);
      update screening_v2.whatsapp_threads set last_outbound_at = _m069.at(0, -60), last_activity_at = _m069.at(0, -60) where id = t2;
    end if;
    a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.pos(s, 3);
    update screening_v2.phone_call_attempts set lease_expires_at = _m069.at(0, 360) where id = a;
    if v like 'tomorrow%' then perform _m069.hears(e, 'tomorrow', _m069.at(0, 255)); end if;
    if v like 'a stop%' then      -- the button names its own application
      perform screening_v2.whatsapp_apply_action(t, 'now', 'button', _m069.at(0, 260), false, true, _m069.at(0, 260));
      update screening_v2.whatsapp_threads set last_inbound_at = _m069.at(0, 260) where id = t;
    else perform _m069.hears(e, 'button', _m069.at(0, 260)); end if;
    perform _m069.chk('H ' || v || ': kept', (select h.tap_in_call_at = _m069.at(0, 260) from screening_v2.whatsapp_threads h where h.id = t));
    perform _m069.hears(e, case when v like 'a stop%' then 'stopish' else 'tomorrow' end, _m069.at(0, 270));
    perform _m069.is('H ' || v || ': filed', (select y.class || case when y.thread_id = t then '' else ' elsewhere' end
      from screening_v2.whatsapp_inbound_receipts y join screening_v2.whatsapp_threads h on h.id = y.thread_id
     where h.recipient_sha256 = (select o.recipient_sha256 from screening_v2.whatsapp_threads o where o.id = t) and y.received_at = _m069.at(0, 270)),
      case when v like 'a stop%' then 'stop_maybe elsewhere' else 'met' end);
    perform _m069.must('H the hang-up', _m069.post(a, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
    perform _m069.is('H ' || v || ': our answers', _m069.tick(t, _m069.at(0, 305), true, _m069.at(0)), case when v like 'a stop%' then '-' else 'fallback' end);
    perform _m069.chk('H ' || v || ': the mark is gone and nobody calls', (select h.tap_in_call_at is null and h.tap_at is null from screening_v2.whatsapp_threads h where h.id = t)
      and not _m069.due(e, _m069.at(0, 330)), _m069.st(e));
    if v like 'a stop%' then
      perform _m069.is('H our question is still open', (select h.pending_confirm from screening_v2.whatsapp_threads h where h.id = t2), 'stop');
    end if;
  end loop;

  -- An error in it: the mark is gone, the team sees it, and somebody else still gets "Sorry I missed you" in the same run.
  n := n + 1; e2 := _m069.fx('h' || n, 'eligible', n); t2 := _m069.chat(e2);
  perform _m069.hears(e2, 'button', _m069.at(0, 100));
  perform _m069.tick(t2, _m069.at(0, 101), true, _m069.at(0));
  perform _m069.missed(e2, 'initial', _m069.at(0, 110));
  n := n + 1; e := _m069.fx('h' || n, 'eligible', n); t := _m069.chat(e);
  a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.pos(s, 3);
  update screening_v2.phone_call_attempts set lease_expires_at = _m069.at(0, 360) where id = a;
  perform _m069.hears(e, 'button', _m069.at(0, 260));
  perform _m069.must('H the hang-up', _m069.post(a, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  begin
    execute $f$create or replace function screening_v2.whatsapp_tap_apply(p_thread_id uuid, p_action text, p_source text, p_at timestamptz,
      p_paused boolean, p_chat_enabled boolean, p_now timestamptz) returns text language plpgsql as 'begin raise exception ''fixture''; end;'$f$;
    perform _m069.is('H an error: the others go on', _m069.tick(t2, _m069.at(0, 305), true, _m069.at(0, 102)), 'tap_missed');
    perform _m069.chk('H an error: seen, and not again', (select h.tap_in_call_at is null and h.needs_team from screening_v2.whatsapp_threads h where h.id = t)
      and _m069.tick(t, _m069.at(0, 306), true, _m069.at(0)) = '-');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  perform _m069.is('H without the error', _m069.tick(t, _m069.at(0, 305), true, _m069.at(0)), 'tap_calling');
  perform _m069.undo();      -- interviews that wait would be in the way of the sweeps below
 exception when sqlstate 'M0690' then null; end;
end;
$$;

-- ═══ A. Switch off and no marks: nothing changes ═══
-- The live bodies with our blocks cut out (and the replaced line put back), under their own names.
create function _m069.without() returns integer language plpgsql as $$
declare f record; d text; n integer := 0;
begin
  for f in select p.oid from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace and p.prosrc like '%▼ 0269 drop rule%' loop
    d := pg_get_functiondef(f.oid);
    d := regexp_replace(d, '^[ ]*-- ▼ 0269 drop rule\n[ ]*-- was: ([^\n]*\n)(?:(?!▲)[\s\S])*?-- ▲ 0269 drop rule\n', '\1', 'gn');
    d := regexp_replace(d, '^[ ]*-- ▼ 0269 drop rule\n(?:(?!▲)[\s\S])*?-- ▲ 0269 drop rule\n', '', 'gn');
    if d ~ '0269|drop_' then raise exception 'm069: A not cut out: %', left(d, 90); end if;
    execute d; n := n + 1;
  end loop;
  return n;
end;
$$;
-- Everything the steps can leave behind, without the ids.
create function _m069.image(p_e uuid) returns text language sql stable as $$
  select regexp_replace(jsonb_build_object(
    'e', (select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_e),
    'a', (select jsonb_agg(to_jsonb(a) - 'created_at' order by a.attempt_seq) from screening_v2.phone_call_attempts a where a.engagement_id = p_e),
    'v', (select jsonb_agg(jsonb_build_array(v.source, v.event_type, v.applied, v.ignored_reason, v.received_at, v.metadata) order by v.received_at, v.event_type)
            from screening_v2.phone_call_events v where v.engagement_id = p_e),
    'p', (select jsonb_agg(to_jsonb(p) order by p.starts_at, p.status) from screening_v2.phone_appointments p where p.engagement_id = p_e),
    's', (select jsonb_agg(jsonb_build_array(s.status, s.terminal_reason, s.ended_at, s.current_question_index, s.phone_engagement_id is null) order by s.created_at, s.status)
            from screening_v2.call_sessions s where s.candidate_id = (_m069.eng(p_e)).candidate_id),
    'x', (select count(*) from screening_v2.phone_suppressions s where s.candidate_id = (_m069.eng(p_e)).candidate_id),
    'l', (select jsonb_agg(jsonb_build_array(l.action, l.metadata) order by l.action, l.metadata::text) from screening_v2.audit_events l
           where l.metadata->>'engagement_id' = p_e::text))::text,
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'id', 'g'); $$;
-- One story, step by step; every answer of a function goes into the text that is compared.
create function _m069.story(p_what text, p_n integer) returns text language plpgsql as $$
declare e uuid := _m069.fx('a' || p_n, 'eligible', p_n); a uuid; s uuid; t uuid; o text := ''; i integer; r jsonb;
begin
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  select g.application_link_id, g.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), _m069.at(-1), _m069.at(-1), _m069.at(-1), _m069.at(-1)
    from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id where g.id = e returning id into t;
  a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.said(s, false);
  perform _m069.pos(s, case when p_what like '%half%' then 6 when p_what like '%all%' then 9 else 3 end);
  if p_what like 'slot%' then perform _m069.slot(e, _m069.at(1)); end if;
  if p_what like '%late%' then i := 10 * 3600 + 60; else i := 300; end if;
  if p_what like '%unstored%' then perform _m069.unstored(e, _m069.at(0, 60)); end if;
  if p_what like '%crash%' then o := o || screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1200))::text;
  elsif p_what like '%confirm%' then o := o || (screening_v2.confirm_candidate_voice_callback(a, _m069.at(1, 3600), _m069.at(0, 90)) - 'appointment_id')::text;
  elsif p_what like '%defer%' then o := o || (_m069.post(a, 'callback.deferred_in_call', _m069.at(0, 90)) - 'event_id')::text;
  elsif p_what like '%abort%' then o := o || (_m069.post(a, 'assessment.aborted', _m069.at(0, 90)) - 'event_id')::text;
  else o := o || (_m069.post(a, case when p_what like '%broke%' then 'sip.connection_aborted' else 'sip.participant_left' end, _m069.at(0, i), null,
                             case when p_what like '%broke%' then 'livekit_webhook' else 'reconciliation' end) - 'event_id')::text; end if;
  o := o || _m069.image(e);
  if p_what like '%answer%' then
    o := o || _m069.answers(s, 6, null, _m069.at(0, i + 1))::text || _m069.answers(s, 7, 1, _m069.at(0, i + 2))::text || _m069.image(e);
  end if;
  if p_what like '%no%' then o := o || (_m069.post(a, 'candidate.opt_out', _m069.at(0, i + 2)) - 'event_id')::text || _m069.image(e); end if;
  if p_what like '%again%' then
    for i in 1..3 loop
      a := _m069.talk(e, 'reconnect', _m069.at(0, 600 * i), 3); o := o || _m069.image(e);
    end loop;
  elsif p_what like '%miss%' then
    a := _m069.missed(e, 'reconnect', _m069.at(0, 600)); o := o || _m069.image(e);
    o := o || screening_v2.sweep_phone_same_day_retry(200, _m069.at(0, 6 * 3600))::text || _m069.image(e);
  elsif p_what like '%lost%' then
    a := _m069.dial(e, 'reconnect', _m069.at(0, 600)); o := o || screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1500))::text || _m069.image(e);
  end if;
  o := o || coalesce(screening_v2.phone_attempt_score_suppression(a), '-') || screening_v2.phone_session_callback_leg(s)
         || (screening_v2.get_phone_assessment_state(s) - 'session_id')::text;
  foreach i in array array[400, 700, 1900, 7200, 86400, 90000] loop
    o := o || ' ' || screening_v2.phone_due_row_dialable(e, _m069.at(0, i))
           || coalesce(screening_v2.whatsapp_book_check(t, _m069.at(0, i + 3600), false, _m069.at(0, i)), '-')
           || coalesce(screening_v2.whatsapp_natural_ack_code(t, false, _m069.at(0, i)), '-')
           || screening_v2.whatsapp_now_fits(e, _m069.at(0, i));
  end loop;
  foreach i in array array[1, 2, 3, 4] loop
    begin
      if i = 1 then o := o || screening_v2.whatsapp_tap_press(t, _m069.at(0, 7200));
      elsif i = 2 then
        insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_sha256, matched_candidate_id, matched_engagement_id, greeting, created_at, updated_at)
        select _m069.cu('a' || p_n), screening_v2.sha256_hex(_m069.phone(p_n)), g.candidate_id, g.id, 'open', _m069.at(0, 7200), _m069.at(0, 7200)
          from screening_v2.phone_engagements g where g.id = e;
        o := o || coalesce(_m069.key('a' || p_n, '1', p_n, 7200)->>'outcome', '-');
      else o := o || (screening_v2.schedule_phone_appointment(e, _m069.at(0, 10800), _m069.at(0, 12600), (array['candidate_whatsapp', 'hr_manual'])[i - 2],
                       null, null, _m069.at(0, 7200)) - 'appointment_id' - 'superseded_appointment_id')::text; end if;
      o := o || _m069.image(e); perform _m069.undo();
    exception when sqlstate 'M0690' then null; end;
  end loop;
  if p_what like '%unstored%' then
    perform _m069.unstored(e, _m069.at(0, 60));
    o := o || (screening_v2.work_probe_phone(_m069.at(0, 80000), '{"full": true}') #>> '{sweeps,recstrand}')
           || screening_v2.sweep_phone_stranded_recordings(50, null, _m069.at(0, 80000))::text || _m069.image(e);
  end if;
  r := screening_v2.finalize_phone_partial_sessions(50, 180, _m069.at(0, 90000));
  return o || (r - 'sessions')::text || (select coalesce(jsonb_agg(x - 'session_id' - 'attempt_id' - 'engagement_id'), '[]')::text
    from jsonb_array_elements(r->'sessions') x where x->>'session_id' = s::text) || _m069.image(e);
end;
$$;
do $$
declare w text; v_live text; v_old text; v_on text; n integer := 1900; k integer := 0; d integer := 0; i integer;
begin
  foreach w in array array['drop', 'drop half', 'drop all', 'drop late', 'drop broke', 'drop again', 'drop half miss', 'drop half lost', 'drop no',
                           'drop late no', 'slot drop', 'slot drop half', 'slot drop no', 'crash', 'confirm', 'defer', 'abort', 'drop miss', 'drop half answer', 'slot drop half answer',
                           'drop unstored', 'crash unstored'] loop
    n := n + 1;
    begin v_live := _m069.story(w, n); raise exception using errcode = 'M0690'; exception when sqlstate 'M0690' then null; end;
    begin
      k := _m069.without();
      v_old := _m069.story(w, n); raise exception using errcode = 'M0690';
    exception when sqlstate 'M0690' then null; end;
    if v_live is distinct from v_old then
      -- the first difference, by halves: the texts are long
      n := 1; i := length(v_live);
      while n < i loop
        if left(v_live, (n + i) / 2) <> left(v_old, (n + i) / 2) then i := (n + i) / 2; else n := (n + i) / 2 + 1; end if;
      end loop;
      raise exception 'm069: A %: % <> %', w, substr(v_live, greatest(1, n - 150), 300), substr(v_old, greatest(1, n - 150), 300);
    end if;
    perform _m069.chk('A ' || w || ' tells something', length(v_live) > 3000, v_live);
    -- and the story does see the rule when it is on
    if w in ('drop', 'drop half again') then
      begin perform _m069.pct(50); v_on := _m069.story(w, n); raise exception using errcode = 'M0690'; exception when sqlstate 'M0690' then null; end;
      if v_on <> v_live then d := d + 1; end if;
    end if;
  end loop;
  perform _m069.chk('A bodies compared', k = 19, k::text);
  perform _m069.chk('A the comparison can fail', d = 1, d::text);
  raise notice 'M069 PASS: % functions, % stories with the switch off', k, n - 1900;
end;
$$;

rollback;
