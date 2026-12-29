-- =====================================================================
-- whatsapp_call_followups_assert.sql: a message after a missed booked call and after a call that got cut off (0270)
--
-- Run by scripts/test-whatsapp-call-followups.sh, which puts the fixtures of m065_pr1b_assert.sql and the helpers of
-- m069_drop_rule_assert.sql in front. One rolled-back transaction, every step through the real functions with its own
-- p_now; times in seconds after Monday 11:00 IST.
--   F the call got cut off   G who gets nothing   M a booked call was missed   P a press on the button   T they type
--   E an error
-- =====================================================================

-- A person with a chat who last wrote p_wrote seconds after 11:00 (null: never).
create function _m069.writer(p_n integer, p_wrote integer default -3600, p_lane text default null) returns uuid language plpgsql as $$
declare e uuid := _m069.fx('w' || p_n, 'eligible', p_n); t uuid := _m069.chat(e);
begin
  if p_lane = 'cold' then      -- the chat of a new lead who said yes to our first question (the dialler's lane stays as it is)
    update screening_v2.whatsapp_threads set lane = 'cold', question_sent_at = _m069.at(0, -7200), answer = 'yes', answer_at = _m069.at(0, -7000), answer_source = 'button' where id = t;
  end if;
  if p_wrote is not null then
    insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, thread_id, kind, class, received_at)
    values (screening_v2.sha256_hex('m069.w.' || p_n), t, 'text', 'other', _m069.at(0, p_wrote));
    update screening_v2.whatsapp_threads set last_inbound_at = _m069.at(0, p_wrote) where id = t;
  end if;
  return e;
end;
$$;
create function _m069.thr(p_e uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select t.* from screening_v2.whatsapp_threads t join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id where e.id = p_e; $$;
-- What we wrote since p_from (seconds) once the sender ran at p_at.
create function _m069.told(p_e uuid, p_at integer, p_from integer default 0) returns text language sql as $$
  select _m069.tick((_m069.thr(p_e)).id, _m069.at(0, p_at), true, _m069.at(0, p_from)); $$;
-- A time booked by p_src, and our call at that time, which rings and ends with p_event after 40 seconds.
create function _m069.booked(p_e uuid, p_src text, p_at integer, p_event text default 'call.no_answer') returns uuid language plpgsql as $$
declare a uuid; r jsonb;
begin
  if p_src = 'candidate_whatsapp' then      -- with our "Done. I'll call you ..." sent
    perform _m069.writes(p_e, (_m069.thr(p_e)).id, 'a time', _m069.at(0, p_at - 1800), _m069.at(0, p_at));
  else
    r := screening_v2.schedule_phone_appointment(p_e, _m069.at(0, p_at), _m069.at(0, p_at + 1800), p_src, null, null, _m069.at(0, p_at - 1800));
    perform _m069.chk('booked by ' || p_src, r->>'status' = 'ok', r::text);
  end if;
  a := _m069.dial(p_e, 'scheduled', _m069.at(0, p_at));
  if p_event is not null then perform _m069.must(p_event, _m069.post(a, p_event, _m069.at(0, p_at + 40))); end if;
  return a;
end;
$$;
-- What they type at p_t, as the API reads it (whatsapp-call-followups-migration.test.ts holds these lines to its reader).
create function _m069.types(p_e uuid, p_text text, p_t integer) returns text language sql as $$
  select (select string_agg(k, ' ') from jsonb_object_keys(screening_v2.whatsapp_record_inbound(jsonb_build_array(w.item::jsonb || jsonb_build_object(
      'mid_sha', screening_v2.sha256_hex('m069.in.' || gen_random_uuid()), 'from_sha', screening_v2.sha256_hex(c.phone_e164), 'kind', 'text',
      'at', to_char(_m069.at(0, p_t) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), true, _m069.at(0, p_t)) -> 'actions') k)
    from screening_v2.phone_engagements g join screening_v2.candidates c on c.id = g.candidate_id
    join (
    select '{"text":"yes","class":"yes","nat":{"v":1,"ans":"yes","plain":true}}'
    union all select '{"text":"ok","class":"yes","nat":{"v":1,"ans":"ok"}}'
    union all select '{"text":"call me","class":"yes","call_ask":true,"nat":{"v":1,"ans":"want"}}'
    union all select '{"text":"haan","class":"yes","nat":{"v":1,"ans":"yes"}}'
    union all select '{"text":"theek hai","class":"yes","nat":{"v":1,"ans":"ok"}}'
    union all select '{"text":"haan call karo","class":"yes","call_ask":true,"nat":{"v":1,"ans":"want"}}'
    union all select '{"text":"no","class":"no","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"nahi","class":"no","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"not now","class":"other","nat":{"v":1}}'
    union all select '{"text":"abhi nahi","class":"other","nat":{"v":1}}'
    union all select '{"text":"later","class":"other","nat":{"v":1,"when":{"k":"ask"}}}'
    union all select '{"text":"baad mein","class":"other","nat":{"v":1,"when":{"k":"ask"}}}'
    union all select '{"text":"what is the salary?","class":"other","nat":{"v":1}}'
    union all select '{"text":"no thanks","class":"no","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"thanks","class":"other","nat":{"v":1}}'
    union all select '{"text":"no no","class":"other","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"nahi nahi","class":"other","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"nope thanks","class":"other","nat":{"v":1,"ans":"no"}}'
    union all select '{"text":"ok thanks","class":"other","nat":{"v":1,"ans":"ok"}}'
    union all select '{"text":"tomorrow","class":"tomorrow","nat":{"v":1}}'
    union all select '{"text":"not interested","class":"no","nat":{"v":1,"ans":"not_int"}}'
    ) w(item) on w.item::jsonb ->> 'text' = p_text where g.id = p_e; $$;
create function _m069.follow(p boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set call_followups_on = p where control_key = 'default'; $$;

do $$
declare e uuid; e2 uuid; a uuid; b uuid; s uuid; t uuid; n integer := 3000; x record; v text; z text; l text; m text; q text; i integer;
begin
  update screening_v2.whatsapp_control set tap_on = true, book_on = true, natural_on = true, paused_at = null, pause_reason = null,
         ever_on_at = _m069.at(-30) where control_key = 'default';
  perform _m069.pct(50);
  perform _m069.chk('off by default', (select not c.call_followups_on from screening_v2.whatsapp_control c where c.control_key = 'default')
    and not screening_v2.whatsapp_call_followups_on());

  -- ═══ F. The call got cut off ═══
  -- off: nothing is said or noted; switched on later, the old call is left alone
  n := n + 1; e := _m069.writer(n); a := _m069.talk(e, 'initial', _m069.at(0), 3);
  perform _m069.is('F off', _m069.told(e, 330), '-');
  perform _m069.chk('F off leaves no mark', (_m069.thr(e)).call_followup_attempt_id is null and (_m069.thr(e)).cut_off_engagement_id is null);
  perform _m069.follow(true);
  perform _m069.is('F over ten minutes ago', _m069.told(e, 901), '-');
  foreach v in array array['tap_on', 'natural_on', 'call_followups_on'] loop
    execute format('update screening_v2.whatsapp_control set %I = false where control_key = ''default''', v);
    perform _m069.is('F without ' || v, _m069.told(e, 890), '-');
    execute format('update screening_v2.whatsapp_control set %I = true where control_key = ''default''', v);
  end loop;
  perform _m069.is('F in time', _m069.told(e, 890), 'call_cut_off');

  -- 20 seconds after we know, once
  n := n + 1; e := _m069.writer(n); a := _m069.talk(e, 'initial', _m069.at(0), 3);
  perform _m069.is('F not at once', _m069.told(e, 319), '-');
  perform _m069.is('F told', _m069.told(e, 320), 'call_cut_off');
  perform _m069.is('F once', _m069.told(e, 321) || '/' || _m069.told(e, 880), 'call_cut_off/call_cut_off');
  perform _m069.chk('F noted', (_m069.thr(e)).call_followup_attempt_id = a and (_m069.thr(e)).cut_off_engagement_id = e);
  perform _m069.chk('F the round is as it was', _m069.now_at(e) = 'eligible next_day tomorrow' and not _m069.due(e, _m069.at(0, 900)), _m069.st(e));
  -- the next day's call breaks off too: once per round
  update screening_v2.whatsapp_threads set last_inbound_at = _m069.at(1, -60) where id = (_m069.thr(e)).id;
  a := _m069.talk(e, 'initial', _m069.at(1), 4);
  perform _m069.is('F once per round', _m069.now_at(e) || ' ' || _m069.told(e, 86400 + 330, 86400), 'eligible next_day tomorrow -');

  -- whoever placed or asked for the call
  n := n + 1; e := _m069.writer(n);
  perform _m069.hears(e, 'button', _m069.at(0, -30)); perform _m069.is('F asked for', _m069.told(e, -29, -30), 'tap_calling');
  a := _m069.talk(e, 'initial', _m069.at(0), 3);
  perform _m069.is('F a call they asked for', (_m069.att(a)).requested_by || ' ' || _m069.told(e, 305) || ' ' || _m069.told(e, 325), 'wa_tap - call_cut_off');
  n := n + 1; e := _m069.writer(n); a := _m069.booked(e, 'candidate_whatsapp', 3600, null);
  perform _m069.must('F picked up', _m069.post(a, 'call.answered', _m069.at(0, 3610))); s := _m069.agree(a, _m069.at(0, 3630), 9); perform _m069.pos(s, 3);
  perform _m069.must('F hangs up', _m069.post(a, 'sip.participant_left', _m069.at(0, 3900), null, 'reconciliation'));
  perform _m069.is('F a booked call', _m069.told(e, 3925, 3600), 'call_cut_off');
  n := n + 1; e := _m069.writer(n);
  b := (_m069.ans('w' || n, _m069.phone(n), _m069.at(0)) ->> 'attempt_id')::uuid;
  perform _m069.must('F they rang', _m069.post(b, 'call.answered', _m069.at(0, 5))); perform _m069.must('F human', _m069.post(b, 'classify.human', _m069.at(0, 5)));
  s := _m069.agree(b, _m069.at(0, 30), 9); perform _m069.pos(s, 3);
  perform _m069.must('F hangs up', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.is('F they rang us', (_m069.att(b)).kind || ' ' || _m069.told(e, 325), 'inbound call_cut_off');

  -- the quick call breaks off: only then nobody rings back today
  n := n + 1; e := _m069.writer(n); a := _m069.talk(e, 'initial', _m069.at(0), 5);
  perform _m069.is('F a quick call is coming', _m069.told(e, 330), '-');
  a := _m069.talk(e, 'reconnect', _m069.at(0, 600), 7);
  perform _m069.is('F the quick call broke off', _m069.told(e, 930), 'call_cut_off');

  -- pressed during the call: that is done (0269) and nothing more is said
  n := n + 1; e := _m069.writer(n);
  a := _m069.call(e, 'initial', _m069.at(0)); s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.pos(s, 3);
  update screening_v2.phone_call_attempts set lease_expires_at = _m069.at(0, 360) where id = a;
  perform _m069.hears(e, 'button', _m069.at(0, 200));
  perform _m069.must('F hangs up', _m069.post(a, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.is('F pressed before we knew', _m069.told(e, 305) || '/' || _m069.told(e, 330), 'tap_calling/tap_calling');

  -- ═══ G. Who gets nothing ═══ (each case is undone; without the change every one of them would be told)
  for x in select * from (values ('nothing', 'call_cut_off'), ('never wrote', '-'), ('wrote a day ago', '-'), ('wrote almost a day ago', 'call_cut_off'),
      ('call me later', '-'), ('not interested, late', '-'), ('stop, late', 'any'), ('wrong person, late', '-'), ('booked on the call', '-'),
      ('everything answered', '-'), ('last answer late', '-'), ('scored', '-'), ('before the consent', '-'), ('voicemail', '-'), ('0269 off', '-'),
      ('the line broke', '-'), ('taken back', '-'), ('opted out', '-'), ('closed', '-'), ('answered no', '-'), ('question open', '-'),
      ('stop open elsewhere', '-'), ('colleague', '-'), ('colleague elsewhere', '-'), ('paused', '-'), ('halted', '-'), ('do not call', '-'),
      ('team stopped', '-'), ('wrote after it', '-'), ('wrote in the last minute', '-'), ('they rang', '-'), ('call on another application', '-'),
      ('asked for tomorrow', '-'), ('time booked since', '-'), ('at night', '-')) c(what, want) loop
    n := n + 1;
    begin
      e := _m069.writer(n, case x.what when 'never wrote' then null when 'wrote a day ago' then -86400 + 320 when 'wrote almost a day ago' then -86400 + 340 else -3600 end);
      t := (_m069.thr(e)).id;
      if x.what like '%elsewhere' or x.what like '%another application' then
        insert into screening_v2.ashby_application_links (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id,
                                                          external_resume_file_handle, submitted_at)
        select md5('m069:link:other')::uuid, 'm069-app-other', 'm069-job-2', 'm069-stage-ai-2', md5('m069:map:2')::uuid, g.candidate_id, repeat('h', 64), _m069.at(-30)
          from screening_v2.phone_engagements g where g.id = e;
        insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, cycle_number, created_at, updated_at)
        select md5('m069:eng:other')::uuid, md5('m069:link:other')::uuid, g.candidate_id, g.role_id, 'eligible', 1, _m069.at(-20), _m069.at(-20)
          from screening_v2.phone_engagements g where g.id = e returning id into e2;
        perform _m069.chat(e2);
      end if;
      if x.what = '0269 off' then perform _m069.pct(null); end if;
      if x.what = 'at night' then
        a := _m069.call(e, 'initial', _m069.at(0, 35700)); s := _m069.agree(a, _m069.at(0, 35730), 9); perform _m069.pos(s, 3);
        perform _m069.must('G late', _m069.post(a, 'sip.participant_left', _m069.at(0, 36030), null, 'reconciliation'));
        perform _m069.is('G at night', _m069.now_at(e) || ' ' || _m069.told(e, 36055), 'eligible next_day tomorrow -');
        perform _m069.undo();
      end if;
      a := _m069.call(e, 'initial', _m069.at(0));
      if x.what = 'before the consent' then
        perform _m069.must('G gone', _m069.post(a, 'sip.participant_left', _m069.at(0, 300)));
      elsif x.what = 'voicemail' then
        perform _m069.must('G machine', _m069.post(a, 'classify.machine', _m069.at(0, 300)));
      else
        s := _m069.agree(a, _m069.at(0, 30), 9); perform _m069.said(s, false);
        perform _m069.pos(s, case x.what when 'everything answered' then 9 when 'last answer late' then 4 else 3 end);
        if x.what = 'last answer late' then perform _m069.pct(101); perform _m069.pos(s, 8); end if;
        if x.what = 'booked on the call' then
          perform _m069.chk('G a time on the call', screening_v2.confirm_candidate_voice_callback(a, _m069.at(1, 3600), _m069.at(0, 290))->>'status' = 'ok');
        elsif x.what = 'call me later' then
          -- with answers kept from an earlier call this too is marked next_day
          perform _m069.must('G first', _m069.post(a, 'sip.participant_left', _m069.at(0, 200), null, 'reconciliation'));
          update screening_v2.whatsapp_threads set call_followup_attempt_id = a where id = t;
          perform _m069.hears(e, 'button', _m069.at(0, 205)); perform _m069.told(e, 206);
          a := _m069.call(e, 'initial', _m069.at(0, 220)); perform _m069.must('G goes on', _m069.post(a, 'consent.resumed', _m069.at(0, 240)));
          perform _m069.must('G later', _m069.post(a, 'callback.deferred_in_call', _m069.at(0, 300)));
          perform _m069.is('G later is marked too', (_m069.att(a)).drop_rule || ' ' || (_m069.att(a)).outcome_class, 'next_day callback_deferred');
        elsif x.what = 'taken back' then
          perform screening_v2.reclaim_phone_attempt_leases(50, _m069.at(0, 1200));
          perform _m069.chk('G taken back', (_m069.att(a)).state = 'abandoned');
        else
          perform _m069.must('G hangs up', _m069.post(a, case when x.what = 'the line broke' then 'sip.connection_aborted' else 'sip.participant_left' end,
            _m069.at(0, 300), null, case when x.what = 'the line broke' then 'livekit_webhook' else 'reconciliation' end));
        end if;
      end if;
      case x.what
        when 'not interested, late' then perform _m069.post(a, 'candidate.not_interested', _m069.at(0, 303));
        when 'stop, late' then perform _m069.must('G stop', _m069.post(a, 'candidate.opt_out', _m069.at(0, 303)));
        when 'wrong person, late' then perform _m069.must('G wrong', _m069.post(a, 'candidate.wrong_number', _m069.at(0, 303)));
        when 'last answer late' then perform _m069.answers(s, 8, null, _m069.at(0, 303));
        when 'scored' then update screening_v2.call_sessions set status = 'completed', terminal_reason = 'conversation_complete', ended_at = _m069.at(0, 303) where id = s;
        when 'opted out' then update screening_v2.whatsapp_threads set opted_out_at = _m069.at(0, 303) where id = t;
        when 'closed' then update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_undeliverable', closed_at = _m069.at(0, 303) where id = t;
        when 'answered no' then update screening_v2.whatsapp_threads set answer = 'no', answer_at = _m069.at(0, 303), answer_source = 'text' where id = t;
        when 'question open' then update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = _m069.at(0, 303) where id = t;
        when 'stop open elsewhere' then update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = _m069.at(0, 303) where id = (_m069.thr(e2)).id;
        when 'colleague' then update screening_v2.whatsapp_threads set staff_quiet_until = _m069.at(0, 900) where id = t;
        when 'colleague elsewhere' then update screening_v2.whatsapp_threads set staff_quiet_until = _m069.at(0, 900) where id = (_m069.thr(e2)).id;
        when 'paused' then update screening_v2.whatsapp_control set paused_at = _m069.at(0, 303), pause_reason = 'fixture' where control_key = 'default';
        when 'halted' then update screening_v2.phone_control set halted_at = _m069.at(0, 303), halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-0000-0000-000000000001' where control_key = 'default';
        when 'do not call' then perform _m069.dnc(e);
        when 'team stopped' then perform _m069.must('G team', screening_v2.apply_phone_event('internal', 'hr.cancelled', null, e, 'm069g:' || e::text, null, null, _m069.at(0, 303)));
        when 'wrote after it' then perform _m069.hears(e, 'tomorrow', _m069.at(0, 310)); update screening_v2.whatsapp_threads set deferred_until = null where id = t;
        when 'wrote in the last minute' then
          insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, thread_id, kind, class, received_at)
          values (screening_v2.sha256_hex('m069.last'), t, 'text', 'other', _m069.at(0, 270));
        when 'they rang' then
          insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_sha256, matched_candidate_id, matched_engagement_id, greeting, created_at, updated_at)
          select _m069.cu('g' || n), (_m069.thr(e)).recipient_sha256, g.candidate_id, g.id, 'open', _m069.at(0, 310), _m069.at(0, 310) from screening_v2.phone_engagements g where g.id = e;
        when 'call on another application' then
          insert into screening_v2.phone_call_attempts select (jsonb_populate_record(null::screening_v2.phone_call_attempts, to_jsonb(y) || jsonb_build_object(
              'id', md5('m069:att:other'), 'engagement_id', e2, 'admitted_at', _m069.at(0, 310), 'state', 'ringing', 'outcome_class', null, 'ended_at', null, 'answered_at', null,
              'classified_at', null, 'session_id', null, 'drop_rule', null, 'lease_token', md5('m069:lease'), 'lease_owner', 'm069', 'lease_expires_at', _m069.at(0, 900),
              'participant_identity', 'phone-' || md5('m069:att:other')::uuid, 'recording_session_id', null, 'room_name', 'phone-other'))).* from screening_v2.phone_call_attempts y where y.id = a;
        when 'asked for tomorrow' then update screening_v2.whatsapp_threads set deferred_until = _m069.at(1), deferrals = 1, deferral_cycle = 1 where id = t;
        when 'time booked since' then perform _m069.slot(e, _m069.at(1, 7200));
        else null;
      end case;
      z := _m069.told(e, 330, 207); v := z || '/' || _m069.told(e, 800, 207);
      if x.want = 'any' then perform _m069.chk('G ' || x.what, v !~ 'cut_off|missed', v);
      elsif x.what = 'wrote after it' then perform _m069.chk('G ' || x.what, v !~ 'cut_off', v);
      else perform _m069.is('G ' || x.what, v, x.want || '/' || x.want); end if;
      perform _m069.undo();
    exception when sqlstate 'M0690' then null; end;
  end loop;

  -- ═══ M. A booked call was missed ═══
  for x in select * from (values
      ('in the chat',            'candidate_whatsapp', 'call.no_answer', 'tap_missed'),
      ('busy',                   'candidate_whatsapp', 'call.busy',      'tap_missed'),
      ('on the phone',           'candidate_voice',    'call.no_answer', 'tap_missed'),
      ('voicemail',              'candidate_whatsapp', 'voicemail',      'tap_missed'),
      ('0269 off',               'candidate_whatsapp', 'call.no_answer', 'tap_missed'),
      ('off',                    'candidate_whatsapp', 'call.no_answer', '-'),
      ('never wrote',            'candidate_voice',    'call.no_answer', '-'),
      ('a time we set',          'system_deferral',    'call.no_answer', '-'),
      ('never rang',             'candidate_whatsapp', 'call.failed',    '-'),
      ('not interested',         'candidate_whatsapp', 'no',             '-'),      -- stored as `declined`
      ('wrote after it',         'candidate_whatsapp', 'call.no_answer', '-'),
      ('wrote while it rang',    'candidate_whatsapp', 'call.no_answer', '-'),
      ('calls held',             'candidate_whatsapp', 'call.no_answer', '-'),
      ('colleague',              'candidate_whatsapp', 'call.no_answer', '-'),
      ('stop open',              'candidate_whatsapp', 'call.no_answer', '-'),
      ('not a booked call',      null,                 'call.no_answer', '-')) c(what, src, event, want) loop
    n := n + 1;
    begin
      if x.what = '0269 off' then perform _m069.pct(null); elsif x.what = 'off' then perform _m069.follow(false); end if;
      e := _m069.writer(n, case when x.what = 'never wrote' then null else -3600 end); t := (_m069.thr(e)).id;
      if x.src is null then a := _m069.missed(e, 'initial', _m069.at(0, 3600));
      elsif x.event = 'voicemail' then
        a := _m069.booked(e, x.src, 3600, null);
        perform _m069.must('M picked up', _m069.post(a, 'call.answered', _m069.at(0, 3620))); perform _m069.must('M machine', _m069.post(a, 'classify.machine', _m069.at(0, 3640)));
      elsif x.event = 'no' then
        a := _m069.booked(e, x.src, 3600, null);
        perform _m069.must('M picked up', _m069.post(a, 'call.answered', _m069.at(0, 3610))); perform _m069.agree(a, _m069.at(0, 3630), 9);
        perform _m069.must('M no', _m069.post(a, 'candidate.not_interested', _m069.at(0, 3640)));
        perform _m069.is('M no is stored as', (_m069.att(a)).outcome_class, 'declined');
      else a := _m069.booked(e, x.src, 3600, x.event); end if;
      if x.what like 'wrote %' then
        insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, thread_id, kind, class, received_at)
        values (screening_v2.sha256_hex('m069.m'), t, 'text', 'other', _m069.at(0, case x.what when 'wrote after it' then 3641 else 3620 end));
      elsif x.what = 'calls held' then
        update screening_v2.phone_control set halted_at = _m069.at(0, 3641), halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-0000-0000-000000000001' where control_key = 'default';
      elsif x.what = 'colleague' then update screening_v2.whatsapp_threads set staff_quiet_until = _m069.at(0, 9000) where id = t;
      elsif x.what = 'stop open' then update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = _m069.at(0, 3641) where id = t; end if;
      perform _m069.is('M ' || x.what || ' (' || (_m069.att(a)).kind || ' ' || coalesce((_m069.att(a)).outcome_class, '-') || ')',
        _m069.told(e, 3641, 3600) || '/' || _m069.told(e, 3650, 3600) || '/' || _m069.told(e, 4230, 3600), x.want || '/' || x.want || '/' || x.want);
      perform _m069.undo();
    exception when sqlstate 'M0690' then null; end;
  end loop;
  n := n + 1; e := _m069.writer(n); a := _m069.booked(e, 'candidate_whatsapp', 35970);      -- rings until ten seconds after nine
  perform _m069.is('M calling hours over', _m069.told(e, 36015, 35970) || '/' || _m069.told(e, 36300, 35970), '-/-');
  -- a tap nobody has followed up yet covers the same call: one message, the tap's
  n := n + 1; e := _m069.writer(n); a := _m069.booked(e, 'candidate_whatsapp', 3600);
  update screening_v2.whatsapp_threads set tap_at = (_m069.att(a)).created_at - interval '1 second', tap_outcome = 'stamped', tap_outcome_at = _m069.at(0, 3500),
         tap_engagement_id = e, tap_followup_at = null where id = (_m069.thr(e)).id;
  perform _m069.chk('M left to the tap', screening_v2.whatsapp_call_followup_code((_m069.thr(e)).id, _m069.at(0, 3645)) is null
    or (_m069.thr(e)).tap_at <= _m069.at(0, 3645) - interval '6 hours');
  -- the next booked call is missed too: once per call, not per round
  n := n + 1; e := _m069.writer(n); a := _m069.booked(e, 'candidate_whatsapp', 3600);
  perform _m069.is('M first', _m069.told(e, 3645, 3600), 'tap_missed');
  update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = _m069.at(0, 7000) where id = e;
  a := _m069.booked(e, 'candidate_whatsapp', 10800);
  perform _m069.is('M second', _m069.told(e, 10845, 10800), 'tap_missed');

  -- ═══ P. A press on the button ═══ (0269 on and off; the first and the second call of the day)
  foreach v in array array['on', 'off'] loop
    perform _m069.pct(case v when 'on' then 50 end);
    n := n + 1; e := _m069.writer(n); a := _m069.booked(e, 'candidate_whatsapp', 3600);
    perform _m069.is('P missed, 0269 ' || v, _m069.told(e, 3645, 3600), 'tap_missed');
    perform _m069.hears(e, 'button', _m069.at(0, 3660));
    perform _m069.is('P missed, pressed, 0269 ' || v, _m069.told(e, 3665, 3650), 'tap_calling');
    perform _m069.chk('P missed, the call, 0269 ' || v, screening_v2.phone_due_row_dialable(e, _m069.at(0, 3700)), _m069.st(e));
    a := _m069.missed(e, 'initial', _m069.at(0, 3720));
    perform _m069.is('P their call missed: once, 0269 ' || v, _m069.told(e, 3765, 3700) || '/' || _m069.told(e, 3800, 3700), 'tap_missed/tap_missed');
    if v = 'on' then      -- three unanswered calls are not reached: the round is open, both calls of the day are used
      perform _m069.hears(e, 'button', _m069.at(0, 3810));
      perform _m069.is('P missed twice, pressed', _m069.told(e, 3815, 3805), 'tap_tomorrow');
    end if;
  end loop;
  perform _m069.pct(50);
  foreach v in array array['button', 'ok'] loop
    n := n + 1; e := _m069.writer(n); a := _m069.talk(e, 'initial', _m069.at(0), 3);
    perform _m069.is('P cut off', _m069.told(e, 325), 'call_cut_off');
    perform _m069.hears(e, v, _m069.at(0, 340));
    perform _m069.is('P cut off, ' || v, _m069.told(e, 345, 330), 'tap_calling');
    perform _m069.chk('P cut off, the call', screening_v2.phone_due_row_dialable(e, _m069.at(0, 380)), _m069.st(e));
    a := _m069.call(e, 'initial', _m069.at(0, 400)); perform _m069.agree(a, _m069.at(0, 430), 9);
    perform _m069.must('P again', _m069.post(a, 'sip.participant_left', _m069.at(0, 700), null, 'reconciliation'));
    perform _m069.is('P cut off twice: no second one', _m069.told(e, 730, 390), '-');
    perform _m069.hears(e, 'button', _m069.at(0, 740));
    perform _m069.is('P both calls used', _m069.told(e, 745, 735), 'tap_tomorrow');
  end loop;
  n := n + 1; e := _m069.writer(n);
  b := (_m069.ans('w' || n, _m069.phone(n), _m069.at(0)) ->> 'attempt_id')::uuid;
  perform _m069.must('P they rang', _m069.post(b, 'call.answered', _m069.at(0, 5))); perform _m069.must('P human', _m069.post(b, 'classify.human', _m069.at(0, 5)));
  s := _m069.agree(b, _m069.at(0, 30), 9); perform _m069.pos(s, 3);
  perform _m069.must('P hangs up', _m069.post(b, 'sip.participant_left', _m069.at(0, 300), null, 'reconciliation'));
  perform _m069.is('P they rang, cut off', _m069.told(e, 325), 'call_cut_off');
  perform _m069.hears(e, 'button', _m069.at(0, 340));
  perform _m069.is('P they rang, pressed', _m069.told(e, 345, 330), 'tap_calling');

  -- ═══ T. They type instead of pressing ═══ (new and warm leads; missed booked call, missed "Call me now", cut off, and today's
  -- "I couldn't call you"; 0269 on and off)
  update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default';
  foreach l in array array['warm', 'cold'] loop
    foreach m in array array['booked', 'booked, 0269 off', 'pressed', 'cut off', 'lapsed'] loop
      for x in select * from (values
          ('yes', 'press'), ('ok', 'press'), ('call me', 'press'), ('haan', 'press'), ('theek hai', 'press'), ('haan call karo', 'press'),
          ('no', 'no'), ('no thanks', 'no'), ('nahi', 'no'), ('later', 'times'), ('baad mein', 'times'),
          ('not now', 'chat'), ('abhi nahi', 'chat'), ('what is the salary?', 'chat')) c(txt, want) loop
        n := n + 1; v := 'T ' || l || ', ' || m || ', ' || x.txt;
        begin
          perform _m069.pct(case when m like '%off' and m <> 'cut off' then null else 50 end);
          e := _m069.writer(n, -3600, nullif(l, 'warm')); t := (_m069.thr(e)).id;
          if m like 'booked%' then perform _m069.booked(e, 'candidate_whatsapp', 100);
          elsif m = 'pressed' then perform _m069.hears(e, 'button', _m069.at(0, 80)); perform _m069.told(e, 85); perform _m069.missed(e, 'initial', _m069.at(0, 100));
          elsif m = 'cut off' then perform _m069.talk(e, 'initial', _m069.at(0), 3);
          else perform screening_v2.whatsapp_queue_reply(t, 'tap_lapsed', _m069.at(0, 320)); end if;
          perform _m069.is(v || ': told', _m069.told(e, 325, 105), case m when 'cut off' then 'call_cut_off' when 'lapsed' then 'tap_lapsed' else 'tap_missed' end);
          z := _m069.types(e, x.txt, 360); q := _m069.told(e, 365, 350);
          perform _m069.chk(v, case x.want when 'press' then z = 'tap_stamped' and q = 'tap_calling' when 'times' then q like 'bklist%'
            when 'no' then case when m = 'cut off' then q = 'confirm_no' else q like 'bklist%' end      -- cut off: 0271 asks whether they are interested
            else z = 'chat' and (_m069.thr(e)).chat_pending_at is not null end, z || ' / ' || q);
          perform _m069.chk(v || ': the call', case x.want when 'press' then (_m069.thr(e)).tap_outcome = 'stamped' and screening_v2.phone_due_row_dialable(e, _m069.at(0, 400))
            else (_m069.thr(e)).tap_at is null or (_m069.thr(e)).tap_at < _m069.at(0, 100) end, _m069.st(e));
          perform _m069.undo();
        exception when sqlstate 'M0690' then null; end;
      end loop;
    end loop;
  end loop;
  perform _m069.pct(50);
  -- both calls of the day used; the calling hours over; something else of ours came after it: no call, but an answer
  foreach v in array array['yes', 'ok', 'haan'] loop
    n := n + 1; e := _m069.writer(n); perform _m069.booked(e, 'candidate_whatsapp', 100); perform _m069.told(e, 145);
    perform _m069.hears(e, 'button', _m069.at(0, 160)); perform _m069.told(e, 165); perform _m069.missed(e, 'initial', _m069.at(0, 200));
    perform _m069.is('T both used', _m069.told(e, 245, 200), 'tap_missed');
    perform _m069.is('T both used, ' || v, _m069.types(e, v, 300) || ' ' || _m069.told(e, 305, 290), 'tap_tomorrow tap_tomorrow');
    n := n + 1; e := _m069.writer(n); perform _m069.booked(e, 'candidate_whatsapp', 35900); perform _m069.told(e, 35945);
    perform _m069.is('T at night, ' || v, _m069.types(e, v, 36100) || ' ' || _m069.told(e, 36105, 36090), 'tap_out_of_hours tap_out_of_hours');
    n := n + 1; e := _m069.writer(n); perform _m069.booked(e, 'candidate_whatsapp', 100); perform _m069.told(e, 145);
    perform screening_v2.whatsapp_queue_reply((_m069.thr(e)).id, 'nat_file', _m069.at(0, 200)); perform _m069.told(e, 205);
    perform _m069.is('T not the last word any more, ' || v, _m069.types(e, v, 300) || ' ' || _m069.told(e, 305, 290), 'nat_now nat_now');
    perform _m069.chk('T and no call', (_m069.thr(e)).tap_at is null);

    -- "Calling you now", and that call is cut off as the second one of the round: no second message, but a yes gets the day.
    -- Missed and nothing sent (more than ten minutes ago): the question. Switched off: silence, as before.
    foreach i in array array[1, 2, 3] loop
      n := n + 1;
      begin
        e := _m069.writer(n);
        if i = 1 then
          perform _m069.talk(e, 'initial', _m069.at(0), 3); perform _m069.told(e, 325); perform _m069.hears(e, 'button', _m069.at(0, 340)); perform _m069.told(e, 345);
          perform _m069.talk(e, 'initial', _m069.at(0, 400), 4); perform _m069.is('T no second one', _m069.told(e, 730, 390), '-');
          perform _m069.is('T cut off twice, ' || v, _m069.types(e, v, 800) || ' ' || _m069.told(e, 805, 790), 'nat_tap tap_tomorrow');
        else
          perform _m069.booked(e, 'candidate_whatsapp', 100); if i = 3 then perform _m069.follow(false); end if;
          perform _m069.is('T missed, not told, ' || v || i, _m069.types(e, v, 900) || ' ' || _m069.told(e, 905, 890), case i when 2 then 'nat_now nat_now' else 'nat_quiet -' end);
        end if;
        perform _m069.undo();
      exception when sqlstate 'M0690' then null; end;
    end loop;
  end loop;
  -- hours after a missed call nobody was told of: a question back for "ok", the chat for "thanks", never a call by itself
  foreach v in array array['ok', 'yes', 'thanks'] loop
    n := n + 1; e := _m069.writer(n); perform _m069.booked(e, 'candidate_whatsapp', 100);
    z := _m069.types(e, v, 18000) || ' ' || _m069.told(e, 18005, 17990);
    perform _m069.is('T five hours later, ' || v, z, case v when 'thanks' then 'chat -' else 'nat_now nat_now' end);
    perform _m069.chk('T five hours later, no call: ' || v, (_m069.thr(e)).tap_at is null and (_m069.eng(e)).state_reason is distinct from 'call_now', _m069.st(e));
  end loop;
  -- Nobody told them, and it is no plain yes: as with the switch off, so a no never gets "Shall I call you now?"
  foreach v in array array['no', 'no no', 'nahi nahi', 'nope thanks', 'no thanks', 'ok thanks', 'thanks'] loop
    foreach i in array array[1, 2] loop
      n := n + 1;
      begin
        e := _m069.writer(n); perform _m069.booked(e, 'candidate_whatsapp', 100); perform _m069.follow(i = 2);
        z := _m069.types(e, v, 900) || ' ' || _m069.told(e, 905, 890);
        if i = 1 then q := z; else perform _m069.is('T no plain yes, ' || v, z, q); end if;
        perform _m069.chk('T no plain yes: no question, no call: ' || v, z !~ 'nat_now|tap_' and (_m069.thr(e)).tap_at is null, z);
        perform _m069.undo();
      exception when sqlstate 'M0690' then null; end;
    end loop;
  end loop;
  -- a lone "6" after "When should I call you?" is still a time
  n := n + 1; e := _m069.writer(n); t := (_m069.thr(e)).id;
  perform screening_v2.whatsapp_queue_reply(t, 'nat_when', _m069.at(0, 50)); perform _m069.told(e, 55); perform _m069.missed(e, 'initial', _m069.at(0, 100));
  insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, thread_id, kind, class, received_at) values (screening_v2.sha256_hex('m069.six'), t, 'text', 'other', _m069.at(0, 900));
  perform _m069.chk('T a lone number', screening_v2.whatsapp_natural_asked_time(t, _m069.at(0, 900), screening_v2.sha256_hex('m069.six'), _m069.at(0, 900)));
  -- What they typed while it rang, and our answer to that, is the later word: a yes after it calls nobody and reopens nothing.
  foreach l in array array['warm', 'cold'] loop
    foreach m in array array['tomorrow', 'not interested'] loop
      foreach v in array array['ok', 'haan'] loop
        foreach i in array array[1, 2] loop
          n := n + 1;
          begin
            e := _m069.writer(n, -3600, nullif(l, 'warm')); perform _m069.follow(i = 2); a := _m069.booked(e, 'candidate_whatsapp', 100, null);
            perform _m069.types(e, m, 110); perform _m069.told(e, 115);
            perform _m069.post(a, 'call.no_answer', _m069.at(0, 140));
            perform _m069.is('T no "missed you" on top, ' || l || ', ' || m, _m069.told(e, 145, 141), '-');
            t := (_m069.thr(e)).id; q := (_m069.thr(e)).answer;
            z := _m069.types(e, v, 900) || ' ' || _m069.told(e, 905, 890);
            perform _m069.chk('T typed while it rang, ' || l || ', ' || m || ', ' || v || i, z !~ 'nat_now|tap_calling' and (_m069.thr(e)).tap_at is null
              and (_m069.eng(e)).state_reason is distinct from 'call_now', z);
            if m = 'not interested' and l = 'cold' then
              perform _m069.is('T the no stays, ' || v || i, q || ' ' || (_m069.thr(e)).answer, 'no no');
              perform _m069.chk('T no new round, ' || v || i, (select count(*) = 1 from screening_v2.phone_engagements g where g.application_link_id = (_m069.eng(e)).application_link_id));
            end if;
            perform _m069.undo();
          exception when sqlstate 'M0690' then null; end;
        end loop;
      end loop;
    end loop;
  end loop;
  -- after "Calling you now" and before that call: still a closing word
  n := n + 1; e := _m069.writer(n); perform _m069.hears(e, 'button', _m069.at(0, 100)); perform _m069.told(e, 105);
  perform _m069.is('T a closing word', _m069.types(e, 'ok', 110) || ' ' || _m069.told(e, 115, 108), 'nat_quiet -');

  -- ═══ E. An error in it: the tap's own follow-up still goes out, and the next run catches up ═══
  n := n + 1; e2 := _m069.writer(n); perform _m069.hears(e2, 'button', _m069.at(0, 100)); perform _m069.told(e2, 101);
  perform _m069.missed(e2, 'initial', _m069.at(0, 110));
  n := n + 1; e := _m069.writer(n); a := _m069.talk(e, 'initial', _m069.at(0), 3);
  begin
    execute $f$create or replace function screening_v2.whatsapp_call_followups(p_now timestamptz, p_limit integer) returns integer
      language plpgsql as 'begin raise exception ''fixture''; end;'$f$;
    perform _m069.is('E the others go on', _m069.told(e2, 325, 105) || ' ' || _m069.told(e, 325), 'tap_missed -');
    perform _m069.undo();
  exception when sqlstate 'M0690' then null; end;
  perform _m069.is('E without the error', _m069.told(e, 325), 'call_cut_off');
end;
$$;

rollback;
