-- =====================================================================
-- m065_own_time_assert.sql: a caller's own time is booked although our wait still runs (migration 0265)
--
-- Run by scripts/test-m065-inbound.sh, which puts the fixtures and helpers of m065_pr1b_assert.sql (everything
-- before its section H) in front. One rolled-back transaction. Every call goes through the real functions: the
-- inbound answer, the events, the booking, the dialler's reads, admission, cancel and expiry.
-- at(0) is a Monday 11:00 IST, at(1) the next day at the same hour.
--   A booked and dialled at that time   B who still gets the refusal   C another rule refuses
--   D a second booking   E cancelled, missed, moved   F later the same day   G waits that need no change
-- =====================================================================

-- A person whose wait runs until p_wait rings, is answered, and asks for another time before the consent line,
-- as the worker route posts it. Returns the engagement.
create function _m065.asks(p_l text, p_n integer, p_wait timestamptz, p_event text default 'candidate.deferred_pre_disclosure',
                           p_meta jsonb default null) returns uuid language plpgsql as $$
declare a uuid; e uuid;
begin
  e := _m065.prior(p_l, p_n);
  update screening_v2.phone_engagements set next_eligible_at = p_wait where id = e and terminal_at is null;
  a := _m065.ring1(p_l, p_n, true);
  perform _m065.must('asks for another time', _m065.post(a, p_event, _m065.at(0, 40), p_meta));
  return (_m065.att(a)).engagement_id;
end;
$$;
create function _m065.slot_of(p_eng uuid) returns screening_v2.phone_appointments language sql stable as $$
  select * from screening_v2.phone_appointments where engagement_id = p_eng order by created_at desc, version limit 1; $$;
-- The dialler offers and admits the booked call at p_at, and not a second earlier.
create function _m065.rings_at(p_what text, p_eng uuid, p_at timestamptz) returns void language plpgsql as $$
declare r jsonb; early boolean; due boolean;
begin
  early := screening_v2.phone_due_row_dialable(p_eng, p_at - interval '1 second');
  r := screening_v2.admit_phone_attempt(p_eng, 'scheduled', 'm065-out', 180, p_at - interval '1 second');
  perform _m065.chk(p_what || ': not before', not early and r->>'status' = 'not_yet_eligible', r::text || _m065.st(p_eng));
  select exists (select 1 from screening_v2.list_phone_due(p_at, 200, 60, p_eng, false) d where d.id = p_eng) into due;
  perform _m065.chk(p_what || ': offered', due and screening_v2.phone_due_row_dialable(p_eng, p_at), _m065.st(p_eng));
  r := screening_v2.admit_phone_attempt(p_eng, 'scheduled', 'm065-out', 180, p_at);
  perform _m065.chk(p_what || ': admitted', r->>'status' = 'ok', r::text || _m065.st(p_eng));
  perform _m065.chk(p_what || ': slot used', (_m065.slot_of(p_eng)).status = 'fulfilled' and (_m065.eng(p_eng)).state = 'dialing');
end;
$$;

do $$
declare
  far constant timestamptz := '2099-01-01T05:30:00Z';
  e uuid; a uuid; r jsonb; w timestamptz; src text; l text; n integer := 0; k integer := 500; v integer; s uuid;
begin
  -- ═══ A. Booked, and dialled at that time ═══
  foreach w in array array[_m065.at(1, 5 * 3600), _m065.at(2), far] loop
    foreach l in array array['E','A','R'] loop
      k := k + 1;
      begin
        e := _m065.asks(l, k, w);
        perform _m065.chk('A the wait came back', (_m065.eng(e)).next_eligible_at = w and (_m065.eng(e)).state in ('eligible','reconnecting'), _m065.st(e));
        r := _m065.book(e, 'candidate_voice', _m065.at(1));
        perform _m065.chk('A booked ' || l || ' ' || w, r->>'status' = 'ok' and (_m065.eng(e)).state = 'scheduled'
          and (_m065.eng(e)).next_eligible_at = _m065.at(1) and _m065.live_slots(e) = 1, r::text || _m065.st(e));
        perform _m065.rings_at('A ' || l || ' ' || w, e, _m065.at(1));
        n := n + 1;
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;
  end loop;
  -- The same after real calls of ours: two nobody answered, then the day rolls. Its wait is set later in the day.
  begin
    e := _m065.fx('t520', 'eligible', 520);
    a := _m065.dial(e, 'initial', _m065.at(-1, 3600));
    perform _m065.must('A first no answer', _m065.post(a, 'call.no_answer', _m065.at(-1, 3630)));
    update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null where id = e;
    a := _m065.dial(e, 'no_answer_retry', _m065.at(-1, 6 * 3600));
    perform _m065.must('A second no answer', _m065.post(a, 'call.no_answer', _m065.at(-1, 6 * 3600 + 30)));
    perform screening_v2.sweep_phone_day_rolled(200, _m065.at(0, -7200));
    perform _m065.chk('A the day rolled', (_m065.eng(e)).state = 'eligible' and (_m065.eng(e)).no_answer_attempts = 2, _m065.st(e));
    update screening_v2.phone_engagements set next_eligible_at = _m065.at(1, 3600) where id = e;
    a := _m065.ring1('T', 520, true);
    perform _m065.must('A asks', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 40)));
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    perform _m065.chk('A after our calls', r->>'status' = 'ok', r::text || _m065.st(e));
    perform _m065.rings_at('A after our calls', e, _m065.at(1));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- ═══ B. Who still gets the refusal, with the wait as it was ═══
  foreach src in array array['hr_manual','candidate_whatsapp','system_deferral'] loop
    begin
      e := _m065.asks('E', 530, _m065.at(1, 3600));
      r := _m065.book(e, src, _m065.at(1));
      perform _m065.chk('B ' || src, r->>'status' = 'slot_not_yet_eligible' and (r->>'next_eligible_at')::timestamptz = _m065.at(1, 3600)
        and (_m065.eng(e)).next_eligible_at = _m065.at(1, 3600) and _m065.live_slots(e) = 0, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  -- A call of ours, also when an inbound one came before it.
  foreach l in array array['no inbound call', 'an inbound call before'] loop
    begin
      e := _m065.fx('t531', 'eligible', 531);
      if l = 'an inbound call before' then
        a := _m065.ring1('T', 531, true);
        perform _m065.must('B ended', _m065.post(a, 'sip.participant_left', _m065.at(0, 20), null, 'reconciliation'));
        update screening_v2.phone_engagements set next_eligible_at = null where id = e;
      end if;
      a := _m065.dial(e, 'initial', _m065.at(0, 30));
      perform _m065.must('B answered', _m065.post(a, 'call.answered', _m065.at(0, 35)));
      perform _m065.must('B deferred', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 40)));
      update screening_v2.phone_engagements set next_eligible_at = _m065.at(1, 3600) where id = e;
      r := _m065.book(e, 'candidate_voice', _m065.at(1));
      perform _m065.chk('B our call, ' || l, r->>'status' = 'slot_not_yet_eligible' and (_m065.eng(e)).next_eligible_at = _m065.at(1, 3600)
        and _m065.live_slots(e) = 0, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  -- The person asked not to be called: refused as before; the same by the number alone.
  foreach l in array array['person', 'number'] loop
    begin
      e := _m065.asks('E', 532, _m065.at(1, 3600));
      perform _m065.dnc(e);
      if l = 'number' then update screening_v2.phone_suppressions set candidate_id = null where candidate_id = (_m065.eng(e)).candidate_id; end if;
      r := _m065.book(e, 'candidate_voice', _m065.at(1));
      perform _m065.chk('B do not call, ' || l, r->>'status' = 'slot_not_yet_eligible' and (_m065.eng(e)).next_eligible_at = _m065.at(1, 3600)
        and _m065.live_slots(e) = 0, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  -- The inbound call never reached the bot: nobody named a time on it, so the wait stands. Also on a cycle that
  -- only the call opened, whose wait is the short one after it ended.
  foreach l in array array['E', 'N'] loop
    begin
      e := _m065.prior(l, 534);
      update screening_v2.phone_engagements set next_eligible_at = _m065.at(1, 3600) where id = e and terminal_at is null;
      a := _m065.ring1(l, 534, false);
      perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', _m065.at(0, 20));
      e := (_m065.att(a)).engagement_id; w := (_m065.eng(e)).next_eligible_at;
      r := screening_v2.schedule_phone_appointment(e, w - interval '10 seconds', w + interval '15 minutes', 'candidate_voice', null, null, _m065.at(0, 25));
      perform _m065.chk('B never connected ' || l, w > _m065.at(0, 35) and (_m065.att(a)).answered_at is null and r->>'status' = 'slot_not_yet_eligible'
        and (_m065.eng(e)).next_eligible_at = w and _m065.live_slots(e) = 0, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  -- Somebody else was on the phone: an ordinary screening keeps its wait, a marked one its hold.
  foreach l in array array['E', 'N'] loop
    begin
      e := _m065.asks(l, 533, _m065.at(1, 3600), 'candidate.deferred_pre_disclosure', '{"inbound_deferral":"wrong_person"}');
      update screening_v2.phone_engagements set next_eligible_at = _m065.at(1, 3600) where id = e;
      r := _m065.book(e, 'candidate_voice', _m065.at(1));
      perform _m065.chk('B wrong person ' || l, r->>'status' = case l when 'E' then 'slot_not_yet_eligible' else 'engagement_terminal' end
        and (_m065.eng(e)).next_eligible_at = _m065.at(1, 3600) and _m065.live_slots(e) = 0, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- ═══ C. Another rule refuses: the wait does not move ═══
  begin
    e := _m065.asks('E', 540, _m065.at(2));
    insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, prior_engagement_state, kind, state, outcome_class, ist_date, ist_day_seq, admitted_at, dial_started_at, ended_at)
    select e, 90 + g, 0, 'eligible', 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_m065.at(1)), g, _m065.at(-1), _m065.at(-1), _m065.at(-1, 30) from generate_series(1, 2) g;
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    perform _m065.chk('C the day is used up', r->>'status' = 'daily_attempt_exists' and (_m065.eng(e)).next_eligible_at = _m065.at(2) and _m065.live_slots(e) = 0, r::text || _m065.st(e));
    r := _m065.book(e, 'candidate_voice', _m065.at(1, 12 * 3600));
    perform _m065.chk('C at night', r->>'status' = 'window_closed' and (_m065.eng(e)).next_eligible_at = _m065.at(2), r::text);
    r := _m065.book(e, 'candidate_voice', _m065.at(0, 30));
    perform _m065.chk('C in the past', r->>'status' = 'slot_in_past' and (_m065.eng(e)).next_eligible_at = _m065.at(2), r::text);
    update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _m065.at(0, 50) where id = e;
    r := _m065.book(e, 'candidate_voice', _m065.at(1, 3600));
    perform _m065.chk('C closed', r->>'status' = 'engagement_terminal' and (_m065.eng(e)).next_eligible_at = _m065.at(2), r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- ═══ D. A second booking ═══
  begin
    e := _m065.asks('E', 550, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    s := (r->>'appointment_id')::uuid; v := (r->>'version')::integer;
    r := _m065.book(e, 'candidate_voice', _m065.at(1, -3600));
    perform _m065.chk('D without the version', r->>'status' = 'appointment_exists' and (_m065.eng(e)).next_eligible_at = _m065.at(1)
      and (_m065.slot_of(e)).id = s, r::text || _m065.st(e));
    r := screening_v2.schedule_phone_appointment(e, _m065.at(1, -3600), _m065.at(1, -1800), 'candidate_voice', null, v + 7, _m065.at(0, 61));
    perform _m065.chk('D with a stale version', r->>'status' = 'version_conflict' and (_m065.eng(e)).next_eligible_at = _m065.at(1), r::text);
    r := screening_v2.schedule_phone_appointment(e, _m065.at(1, -3600), _m065.at(1, -1800), 'candidate_voice', null, v, _m065.at(0, 62));
    perform _m065.chk('D an hour earlier', r->>'status' = 'ok' and (r->>'superseded_appointment_id')::uuid = s and _m065.live_slots(e) = 1
      and (_m065.eng(e)).next_eligible_at = _m065.at(1, -3600), r::text || _m065.st(e));
    perform _m065.rings_at('D an hour earlier', e, _m065.at(1, -3600));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  -- The person rings again and moves the slot of the first call, whose wait is short now.
  begin
    e := _m065.asks('E', 551, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    r := _m065.ans('E551b', _m065.phone(551), _m065.at(0, 600)); a := (r->>'attempt_id')::uuid;
    perform _m065.must('D second call', _m065.post(a, 'call.answered', _m065.at(0, 605)));
    perform _m065.must('D second call human', _m065.post(a, 'classify.human', _m065.at(0, 605)));
    r := _m065.must('D second wish', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 640)));
    perform _m065.chk('D slot kept', r->>'engagement_state' = 'scheduled' and _m065.live_slots(e) = 1, r::text || _m065.st(e));
    r := screening_v2.schedule_phone_appointment(e, _m065.at(1, 4 * 3600), _m065.at(1, 4 * 3600 + 1800), 'candidate_voice', null, 1, _m065.at(0, 641));
    perform _m065.chk('D four hours later', r->>'status' = 'ok' and _m065.live_slots(e) = 1 and (_m065.eng(e)).next_eligible_at = _m065.at(1), r::text || _m065.st(e));
    perform _m065.chk('D not at the old time', not screening_v2.phone_due_row_dialable(e, _m065.at(1, 60))
      and not exists (select 1 from screening_v2.list_phone_due(_m065.at(1, 60), 200, 60, e, false) d where d.id = e), _m065.st(e));
    r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, _m065.at(1, 4 * 3600));
    perform _m065.chk('D admitted at the new time', r->>'status' = 'ok', r::text || _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- ═══ E. Cancelled, missed, moved by the team ═══
  begin
    e := _m065.asks('E', 560, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    r := screening_v2.cancel_phone_appointment((r->>'appointment_id')::uuid, 'candidate_request', null, null, _m065.at(0, 3600));
    -- The same as for every cancelled slot (0042): the wait is the moment of the cancel.
    perform _m065.chk('E cancelled', r->>'status' = 'ok' and (_m065.eng(e)).state = 'eligible' and (_m065.eng(e)).next_eligible_at = _m065.at(0, 3600), r::text || _m065.st(e));
    r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, _m065.at(1));
    perform _m065.chk('E no booked call left', r->>'status' = 'kind_not_admissible', r::text);
    r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1));
    perform _m065.chk('E an ordinary call may follow', r->>'status' = 'ok', r::text || _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin
    e := _m065.asks('E', 561, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    perform screening_v2.expire_phone_appointments(900, 50, _m065.at(1, 3000));
    perform _m065.chk('E missed', (_m065.slot_of(e)).status = 'missed' and (_m065.eng(e)).state = 'eligible'
      and (_m065.eng(e)).next_eligible_at = _m065.at(1, 3000), _m065.st(e));
    r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1, 3001));
    perform _m065.chk('E called after the miss', r->>'status' = 'ok', r::text || _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin
    e := _m065.asks('E', 562, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    r := screening_v2.schedule_phone_appointment(e, _m065.at(1, -3600), _m065.at(1, -1800), 'hr_manual', md5('m065:owner')::uuid, 1, _m065.at(0, 70));
    perform _m065.chk('E the team, before the wished time', r->>'status' = 'slot_not_yet_eligible' and _m065.live_slots(e) = 1
      and (_m065.eng(e)).next_eligible_at = _m065.at(1), r::text || _m065.st(e));
    r := screening_v2.schedule_phone_appointment(e, _m065.at(2), _m065.at(2, 1800), 'hr_manual', md5('m065:owner')::uuid, 1, _m065.at(0, 71));
    perform _m065.chk('E the team, a day later', r->>'status' = 'ok', r::text || _m065.st(e));
    r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, _m065.at(2));
    perform _m065.chk('E admitted a day later', r->>'status' = 'ok', r::text || _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  -- Nobody answers the booked call: the ordinary retry rule takes over, no call follows at once.
  begin
    e := _m065.asks('E', 563, far);
    r := _m065.book(e, 'candidate_voice', _m065.at(1));
    a := _m065.dial(e, 'scheduled', _m065.at(1));
    perform _m065.must('E no answer', _m065.post(a, 'call.no_answer', _m065.at(1, 30)));
    r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'm065-out', 180, _m065.at(1, 60));
    perform _m065.chk('E waits for the retry rule', (_m065.eng(e)).state = 'awaiting_retry' and (_m065.eng(e)).no_answer_attempts = 1
      and r->>'status' = 'state_not_admissible', r::text || _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- ═══ F. Later the same day: the database books and dials it (the worker route decides whether to ask) ═══
  begin
    e := _m065.asks('E', 570, null);
    r := _m065.book(e, 'candidate_voice', _m065.at(0, 6 * 3600));
    perform _m065.chk('F today', r->>'status' = 'ok' and (_m065.eng(e)).next_eligible_at = _m065.at(0, 6 * 3600), r::text || _m065.st(e));
    perform _m065.rings_at('F today', e, _m065.at(0, 6 * 3600));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- ═══ G. No wait, or one that ends before the slot: not written ═══
  foreach w in array array[null, _m065.at(1, -7200)] loop
    begin
      e := _m065.asks('E', 580, w);
      update screening_v2.phone_engagements set next_eligible_at = w where id = e;
      r := _m065.book(e, 'candidate_voice', _m065.at(1));
      perform _m065.chk('G ' || coalesce(w::text, 'none'), r->>'status' = 'ok' and (_m065.eng(e)).next_eligible_at is not distinct from w, r::text || _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  perform _m065.chk('A ran', n = 9, n::text);
  raise notice 'm065 own time assertions: PASS';
end;
$$;

rollback;
