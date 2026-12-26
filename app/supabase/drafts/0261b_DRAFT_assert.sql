-- 0261b DRAFT "Hinglish replies" (M066 release C): the checks for the draft beside this file. It runs inside the
-- transaction of the helpers of app/supabase/tests/whatsapp_natural_assert.sql, after the draft was applied twice
-- (scripts/test-whatsapp-natural.sh). Release B's assert file takes these over together with the draft.
-- All people, numbers and texts are invented.

create function _wn.hi(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set natural_hinglish_on = p_on where control_key = 'default';
$$;
create function _wn.voice_of(p_eng uuid) returns text language sql stable as $$
  select m.voice from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(p_eng) and m.purpose = 'reply'
   order by m.created_at desc, m.id desc limit 1;
$$;
-- One message of theirs, with the 24-hour window it opens: without it our question would not be sent.
create function _wn.typed(p_eng uuid, p_text text, p_at timestamptz, p_kind text default 'text') returns void language sql as $$
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at) values (_wn.tid(p_eng), 'in', p_kind, p_text, p_at);
  update screening_v2.whatsapp_threads set last_inbound_at = p_at where id = _wn.tid(p_eng);
$$;

do $$
declare
  s text := 'hinglish';
  e uuid;
  r record;
  v integer;
  j jsonb;
  d integer := 3;
begin
  -- off at apply time, and off whatever else is on
  perform _wn.ok(s, 'ships_off', not (select natural_hinglish_on from screening_v2.whatsapp_control where control_key = 'default'));
  perform _wn.on(true);
  perform _wn.ok(s, 'natural_alone_is_not_hinglish', not screening_v2.whatsapp_natural_hinglish_on());
  perform _wn.on(false); perform _wn.hi(true);
  perform _wn.ok(s, 'hinglish_alone_is_nothing', not screening_v2.whatsapp_natural_hinglish_on());

  -- one text
  for r in select * from (values
    ('Kya kaam hai ye?', 'hi'), ('मुझे बताइए', 'hi'), ('mujhe call nahi chahiye', 'hi'), ('Where is the office?', 'en'), ('ok', null), ('ok ji', null), ('yes', null),
    ('Call me now', null), ('Don''t call me', null), ('Don’t call me', null), ('Yes, call me', null), ('haan', null), ('', null), (null, null), ('👍', null), ('Is the ghar near?', 'en'), ('call me ji please', null),
    ('My name is Diya Kar and I live in Pune', null), ('kal subah call kar lo', 'hi'), ('kar lo', 'hi')
  ) as x(t, want) loop
    perform _wn.ok(s, 'text/' || coalesce(r.t, 'null'), screening_v2.whatsapp_natural_text_voice(r.t) is not distinct from r.want,
                   screening_v2.whatsapp_natural_text_voice(r.t));
  end loop;

  -- the voice of a reply: every combination of the two switches, and the newest message that says a language
  perform _wn.on(true);
  e := _wn.warm('wnhi1', '81001', _wn.at(d));
  perform _wn.typed(e, 'kya kaam hai ye?', _wn.at(d, 1));
  perform _wn.put(_wn.tid(e), 'nat_bye', _wn.at(d, 2));
  perform _wn.ok(s, 'voice/hi', _wn.voice_of(e) = 'hi', _wn.voice_of(e));
  perform _wn.typed(e, 'ok', _wn.at(d, 3));
  perform _wn.typed(e, 'Not interested', _wn.at(d, 4), 'button');
  perform _wn.put(_wn.tid(e), 'nat_bye', _wn.at(d, 5));
  perform _wn.ok(s, 'voice/short_and_taps_keep_it', _wn.voice_of(e) = 'hi');
  perform _wn.typed(e, 'Where is your office located?', _wn.at(d, 6));
  perform _wn.put(_wn.tid(e), 'nat_bye', _wn.at(d, 7));
  perform _wn.ok(s, 'voice/english_again', _wn.voice_of(e) = 'en');
  perform _wn.typed(e, 'kya kaam hai ye?', _wn.at(d, 8));
  perform _wn.hi(false);
  perform _wn.put(_wn.tid(e), 'nat_bye', _wn.at(d, 9));
  perform _wn.ok(s, 'voice/natural_alone_en', _wn.voice_of(e) = 'en');
  perform _wn.on(false); perform _wn.hi(true);
  perform _wn.put(_wn.tid(e), 'fallback', _wn.at(d, 10));
  perform _wn.ok(s, 'voice/natural_off_null', _wn.voice_of(e) is null);

  -- N50: a yes to the Hinglish question closes; "ok" and a thumb do not; "nahi" keeps; the English question still
  -- needs the plain words
  perform _wn.on(true);
  for r in select * from (values
    ('hi', 'haan', true, '81011'), ('hi', 'yes', true, '81012'), ('hi', 'ok', false, '81013'), ('hi', 'no', false, '81014'), ('hi', 'want', false, '81015'), ('hi', 'thumb', false, '81016'),
    ('en', 'haan', false, '81017'), ('en', 'yes', true, '81018')
  ) as x(lang, w, closes, digits) loop
    d := d + 1;
    e := _wn.cold('wnhi' || r.digits, r.digits, _wn.at(d));
    perform _wn.typed(e, case r.lang when 'hi' then 'kya kaam hai ye?' else 'What is the work about?' end, _wn.at(d, 1));
    perform screening_v2.whatsapp_natural_ask_no(_wn.tid(e), _wn.at(d, 2), _wn.at(d, 2));
    perform _wn.send_all(_wn.at(d, 2));
    perform _wn.ok(s, 'n50/' || r.lang || '_' || r.w || '/asked', _wn.last_reply(e) = 'confirm_no' and _wn.voice_of(e) = r.lang
      and exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e) and m.reply_code = 'confirm_no' and m.status = 'sent'), _wn.last_reply(e) || _wn.voice_of(e));
    perform _wn.say(e, r.w, _wn.at(d, 3));
    perform _wn.ok(s, 'n50/' || r.lang || '_' || r.w, ((_wn.thread(e)).answer is not distinct from 'no') = r.closes, coalesce((_wn.thread(e)).answer, 'null') || '/' || _wn.last_reply(e));
    if r.w = 'no' then
      perform _wn.ok(s, 'n50/no_keeps', (_wn.thread(e)).pending_confirm is null and _wn.last_reply(e) in ('nat_call', 'nat_still'), _wn.last_reply(e));
    end if;
  end loop;

  -- the claim tells the worker; the switch state tells the panel
  d := d + 1;
  e := _wn.warm('wnhi3', '81031', _wn.at(d));
  perform _wn.item(e, '{"text":"kya kaam hai ye?","class":"other","nat":{"v":1}}', _wn.at(d, 1));
  j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.ok(s, 'claim', j ->> 'natural' = 'true' and j ->> 'hinglish' = 'true' and j ->> 'team_call' = 'false', j::text);
  -- N80: a time that our team set; one that the candidate booked on WhatsApp is not that
  for r in select * from (values ('hr_manual', 'scheduled', true), ('candidate_voice', 'confirmed', true), ('candidate_whatsapp', 'scheduled', false), ('hr_manual', 'cancelled', false)) x(src, st, want) loop
    delete from screening_v2.phone_appointments where engagement_id = e;
    insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
    values (e, _wn.at(d + 1), _wn.at(d + 1) + interval '15 minutes', screening_v2.phone_ist_date(_wn.at(d + 1)), r.st, r.src, _wn.at(d), _wn.at(d));
    perform _wn.ok(s, 'team_call/' || r.src || '_' || r.st, screening_v2.whatsapp_natural_team_call(_wn.tid(e)) = r.want);
  end loop;
  perform _wn.ok(s, 'state', (screening_v2.whatsapp_natural_switch_state() ->> 'natural_hinglish_on')::boolean);

  -- the switch: compare and set, one audit row
  select version into v from screening_v2.whatsapp_control where control_key = 'default';
  perform _wn.ok(s, 'switch/conflict', screening_v2.set_whatsapp_natural_hinglish_switch(false, v - 1, _wn.actor(), _wn.at(d)) ->> 'status' = 'version_conflict');
  perform _wn.ok(s, 'switch/invalid', screening_v2.set_whatsapp_natural_hinglish_switch(null, v, _wn.actor(), _wn.at(d)) ->> 'status' = 'invalid_request');
  j := screening_v2.set_whatsapp_natural_hinglish_switch(false, v, _wn.actor(), _wn.at(d));
  perform _wn.ok(s, 'switch/off', j = jsonb_build_object('status', 'ok', 'version', v + 1)
    and not screening_v2.whatsapp_natural_hinglish_on()
    and (select count(*) from screening_v2.whatsapp_control_events where switch_name = 'natural_hinglish' and not turned_on) = 1, j::text);
  perform _wn.ok(s, 'grants', not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon', 'authenticated']) who
     where n.nspname = 'screening_v2' and (p.proname like 'whatsapp\_natural\_%' or p.proname like 'set\_whatsapp\_natural%') and has_function_privilege(who, p.oid, 'execute')));
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wn.result;
  raise notice 'REPORT >> whatsapp hinglish draft: % checks passed', n;
end;
$$;

rollback;
