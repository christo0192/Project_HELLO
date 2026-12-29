-- =====================================================================
-- 0261 "Everyday times" on WhatsApp (M066 release B): behaviour on real rows.
--
-- CI: scripts/test-whatsapp-natural.sh, after scripts/phone-canary/fixtures.sql and every migration. The line
-- "@helpers here" is replaced by the helper part of whatsapp_natural_assert.sql, so both files share one set of
-- fixtures. ONE transaction, rolled back at the end. A failed check raises 'wn FAIL <scenario>/<check>'; on success the
-- last statement raises a NOTICE starting 'REPORT >>' with the count. A check names the ruling it proves (N16 to N18,
-- N47, or T5 for the soft no). Two connections: whatsapp_natural_times_race.sql.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

-- @helpers here

-- ── 0261 helpers ─────────────────────────────────────────────────────────
create function _wn.times(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set natural_times_on = p_on where control_key = 'default';
$$;
create function _wn.cyc(p_eng uuid) returns screening_v2.phone_engagements language sql stable as $$
  select e.* from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _wn.dial(p_eng uuid, p_kind text, p_at timestamptz) returns text language plpgsql as $$
declare r jsonb;
begin
  begin
    r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'wn', 5, p_at);
    raise exception using errcode = 'WN001', message = coalesce(r ->> 'mapping_status', r ->> 'status');
  exception when sqlstate 'WN001' then
    return sqlerrm;
  end;
end;
$$;
-- What the API adds for a wish about when.
create function _wn.win(p_from timestamptz, p_to timestamptz, p_bare boolean default false) returns jsonb language sql stable as $$
  select jsonb_build_object('k', 'win', 'from', _wn.s12(p_from), 'to', _wn.s12(p_to)) || case when p_bare then '{"bare":true}' else '{}' end::jsonb;
$$;
create function _wn.wish_item(p_text text, p_when jsonb, p_class text default 'other') returns jsonb language sql immutable as $$
  select jsonb_build_object('text', p_text, 'class', p_class, 'nat', jsonb_build_object('v', 1, 'when', p_when));
$$;
create function _wn.whens(p_eng uuid, p_text text, p_when jsonb, p_at timestamptz, p_class text default 'other') returns jsonb language sql as $$
  select _wn.item(p_eng, _wn.wish_item(p_text, p_when, p_class), p_at);
$$;
-- A due warm application with every part of the release on.
create function _wn.warm_on(p_tag text, p_digits text, p_day integer) returns uuid language plpgsql as $$
declare e uuid := _wn.warm(p_tag, p_digits, _wn.at(p_day, 0));
begin
  perform _wn.on(true); perform _wn.times(true); perform _wn.book(true); perform _wn.tap(true);
  return e;
end;
$$;
create function _wn.at_btn(p_eng uuid, p_slot timestamptz, p_at timestamptz) returns jsonb language sql as $$
  select _wn.tap_btn(p_eng, 'at', p_at, jsonb_build_object('book_slot', _wn.s12(p_slot)));
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T00 posture and switch (N47)
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T00_N47_switch'; r record; n integer := 0; c screening_v2.whatsapp_control%rowtype; v jsonb;
begin
  for r in select p.oid, p.proname, p.prosecdef, p.proconfig from pg_proc p join pg_namespace x on x.oid = p.pronamespace
            where x.nspname = 'screening_v2' and p.proname in ('whatsapp_natural_times_on', 'set_whatsapp_natural_part', 'whatsapp_natural_time_of',
              'whatsapp_natural_asked_time', 'whatsapp_natural_hold_until', 'whatsapp_natural_slot_code', 'whatsapp_natural_offer',
              'whatsapp_natural_when_time', 'whatsapp_natural_when_hold', 'whatsapp_natural_time_route', 'whatsapp_natural_soft') loop
    n := n + 1;
    perform _wn.ok(s, 'posture/' || r.proname, r.prosecdef and r.proconfig = array['search_path=pg_catalog, screening_v2']
      and not has_function_privilege('anon', r.oid, 'execute') and not has_function_privilege('authenticated', r.oid, 'execute')
      and has_function_privilege('service_role', r.oid, 'execute'));
  end loop;
  perform _wn.ok(s, 'eleven_functions', n = 11, n::text);
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wn.ok(s, 'ships_off', c.natural_times_on = false and not screening_v2.whatsapp_natural_times_on());
  v := screening_v2.set_whatsapp_natural_part('times', true, c.version + 1, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'conflict', v ->> 'status' = 'version_conflict', v::text);
  v := screening_v2.set_whatsapp_natural_part('times', true, c.version, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'on_but_natural_off', v ->> 'status' = 'ok' and not screening_v2.whatsapp_natural_times_on(), v::text);
  perform _wn.on(true);
  perform _wn.ok(s, 'on_with_natural', screening_v2.whatsapp_natural_times_on()
    and screening_v2.whatsapp_natural_switch_state() = jsonb_build_object('status', 'ok', 'natural_on', true, 'version', c.version + 1, 'times_on', true, 'natural_hinglish_on', false));
  perform _wn.ok(s, 'audit', (select count(*) from screening_v2.whatsapp_control_events where switch_name = 'natural_times' and turned_on and version = c.version + 1) = 1);
  perform _wn.ok(s, 'natural_untouched', (select natural_on from screening_v2.whatsapp_control where control_key = 'default'));
  v := screening_v2.set_whatsapp_natural_part('times', false, c.version + 1, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'off', v ->> 'status' = 'ok' and not screening_v2.whatsapp_natural_times_on());
  perform _wn.ok(s, 'invalid', screening_v2.set_whatsapp_natural_part('other', true, c.version + 2, null, _wn.at(0)) ->> 'status' = 'invalid_request'
    and screening_v2.set_whatsapp_natural_part(null, true, 1, null, _wn.at(0)) ->> 'status' = 'invalid_request'
    and screening_v2.set_whatsapp_natural_part('times', null, 1, null, _wn.at(0)) ->> 'status' = 'invalid_request');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T01 (N47) natural chat alone never sends anything of this release: the same answers and rows as without the wish
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T01_N47_times_off'; e uuid; d integer := 3; who text; w jsonb; a jsonb; b jsonb; i jsonb; k text;
begin
  foreach who in array array['warm', 'cold', 'two', 'lexy'] loop
    d := d + 4;
    e := case who when 'cold' then _wn.cold('wt-t01' || who, '0' || lpad(d::text, 2, '0') || '01', _wn.at(d, 0))
                  when 'lexy' then _wn.lexy('wt-t01' || who, '0' || lpad(d::text, 2, '0') || '01', _wn.at(d, 0))
                  else _wn.warm('wt-t01' || who, '0' || lpad(d::text, 2, '0') || '01', _wn.at(d, 0)) end;
    if who = 'two' then perform _wn.titled(e, 'First job'); perform _wn.second(e, 'wt-t01second', 'Second job', _wn.at(d, 1)); end if;
    perform _wn.on(true); perform _wn.times(false); perform _wn.book(true); perform _wn.tap(true);
    for w in select x from (values
        (_wn.wish_item('after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')))),
        (_wn.wish_item('dont call before 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), 'stop_maybe')),
        (_wn.wish_item('5 30', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d, '17:30'))))),
        (_wn.wish_item('after 9 pm', jsonb_build_object('k', 'refused', 'why', 'out_of_hours', 'hold', _wn.s12(_wn.ist(d, '21:00'))))),
        (_wn.wish_item('before or after lunch', '{"k":"ask"}')),
        ('{"text":"will let you know","class":"other","nat":{"v":1,"soft":true}}'::jsonb)) as v(x) loop
      a := _wn.try(e, w, _wn.at(d, 12));
      i := jsonb_set(w, '{nat}', '{"v":1}');
      b := _wn.try(e, i, _wn.at(d, 12));
      perform _wn.ok(s, who || '/' || (w ->> 'text'), a = b and a::text not like '%bkopt%' and a::text not like '%nat_soft%', a::text || ' <> ' || b::text);
    end loop;
    -- the claim says nothing new either
    if who = 'warm' then
      perform _wn.say(e, 'where is the office?', _wn.at(d, 14));
      i := _wn.claim(_wn.at(d, 15)) -> 'items' -> 0;
      perform _wn.ok(s, 'claim_as_before', i is not null and not i ? 'times' and not i ? 'not_before', i::text);
      -- a turn settled with a wish while the part is off: the list of before
      b := _wn.settle(i, 'again', jsonb_build_object('xpp', false, 'when', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.at(d, 15));
      perform _wn.ok(s, 'settle_is_the_list', b ->> 'status' = 'ok' and _wn.last_reply(e) like 'bklist\_%' and (_wn.thread(e)).deferred_until is null, b::text || _wn.last_reply(e));
    end if;
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T02 (N16, N18) a window: the hold, the three buttons, the tap
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T02_N16_window'; e uuid; d integer := 30; q jsonb; day text; k text; r text;
begin
  e := _wn.warm_on('wt-t02', '02001', d); day := to_char(date '2026-11-02' + d, 'YYYYMMDD');
  perform _wn.ok(s, 'callable_before', _wn.gate(e, _wn.at(d, 31)) = 'ok');
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
  perform _wn.ok(s, 'reply_says_the_day_and_three_times', _wn.last_reply(e) = 'bkopth_01800_' || day || '_01800_01900_02030' and _wn.all_replies(e) = 1, _wn.last_reply(e) || q::text);
  perform _wn.ok(s, 'held', (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00') and (_wn.thread(e)).times_hold_until = _wn.ist(d, '18:00')
    and (_wn.thread(e)).deferrals = 0 and (_wn.thread(e)).deferral_cycle = 1, to_jsonb(_wn.thread(e))::text);
  foreach k in array array['initial', 'no_answer_retry'] loop
    perform _wn.ok(s, k || '/not_before', _wn.gate(e, _wn.at(d, 31), k) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '17:59'), k) = 'wa_deferred');
    perform _wn.ok(s, k || '/from_then', _wn.gate(e, _wn.ist(d, '18:00'), k) = 'ok', _wn.gate(e, _wn.ist(d, '18:00'), k));
  end loop;
  perform _wn.ok(s, 'not_dialled', _wn.dial(e, 'initial', _wn.at(d, 60)) <> 'ok' and not screening_v2.phone_due_row_dialable(e, _wn.at(d, 60)));
  perform _wn.ok(s, 'nothing_booked_closed_or_answered', _wn.appts(e) = 0 and (_wn.thread(e)).answer is null and (_wn.thread(e)).closed_reason is null
    and (_wn.thread(e)).opted_out_at is null and (_wn.thread(e)).pending_confirm is null);
  -- the tap books that time and the reply names it
  q := _wn.at_btn(e, _wn.ist(d, '19:00'), _wn.at(d, 14)); perform _wn.send_all(_wn.at(d, 14));
  perform _wn.ok(s, 'tap_books', (_wn.live(e)).starts_at = _wn.ist(d, '19:00') and _wn.last_reply(e) = 'bkok_' || _wn.s12(_wn.ist(d, '19:00')), q::text || _wn.last_reply(e));
  perform _wn.ok(s, 'hold_ended_by_booking', (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.ist(d, '19:00'), 'scheduled') = 'ok');
  -- booked, and "after 6" fits it: told so; the booking stays
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 16)); perform _wn.send_all(_wn.at(d, 16));
  perform _wn.ok(s, 'booked_in_the_window', _wn.last_reply(e) = 'bkhave_' || _wn.s12(_wn.ist(d, '19:00')) and (_wn.live(e)).starts_at = _wn.ist(d, '19:00'), _wn.last_reply(e));
  -- booked, another window: the booking stays until they tap; no hold
  q := _wn.whens(e, 'kal subah', _wn.win(_wn.ist(d + 1, '09:00'), _wn.ist(d + 1, '12:00')), _wn.at(d, 18)); perform _wn.send_all(_wn.at(d, 18));
  perform _wn.ok(s, 'asks_to_move', _wn.last_reply(e) like 'bkoptm\_01900\_' || day || '\_1%' and (_wn.live(e)).starts_at = _wn.ist(d, '19:00')
    and (_wn.thread(e)).deferred_until is null, _wn.last_reply(e));
  q := _wn.at_btn(e, _wn.ist(d + 1, '10:00'), _wn.at(d, 20));
  perform _wn.ok(s, 'tap_moves', (_wn.live(e)).starts_at = _wn.ist(d + 1, '10:00') and _wn.last_reply(e) = 'bkmoved_' || _wn.s12(_wn.ist(d + 1, '10:00')), q::text || _wn.last_reply(e));
  perform _wn.quiet();

  -- a window that has begun: times, no hold, no "not before"
  d := d + 4; e := _wn.warm_on('wt-t02b', '02002', d); day := to_char(date '2026-11-02' + d, 'YYYYMMDD');
  q := _wn.whens(e, 'before 1 pm', _wn.win(_wn.ist(d, '09:00'), _wn.ist(d, '13:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'open_window', _wn.last_reply(e) like 'bkopt\_' || day || '\_0%' and (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.at(d, 31)) = 'ok', _wn.last_reply(e));
  -- the newest word counts: later, then earlier; a later "Call me tomorrow" is never moved back
  perform _wn.whens(e, 'after 7', _wn.win(_wn.ist(d, '19:00'), _wn.ist(d, '21:00')), _wn.at(d, 12));
  perform _wn.whens(e, 'no after 5', _wn.win(_wn.ist(d, '17:00'), _wn.ist(d, '21:00')), _wn.at(d, 13));
  perform _wn.ok(s, 'newest_word', (_wn.thread(e)).deferred_until = _wn.ist(d, '17:00'), (_wn.thread(e)).deferred_until::text);
  perform _wn.say(e, 'tomorrow', _wn.at(d, 14));
  r := (_wn.thread(e)).deferred_until::text;
  perform _wn.ok(s, 'tomorrow_counts_as_one', (_wn.thread(e)).deferrals = 1 and (_wn.thread(e)).deferred_until > _wn.ist(d + 1, '09:00') - interval '1 minute', to_jsonb(_wn.thread(e))::text);
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 15));
  perform _wn.ok(s, 'never_earlier_than_tomorrow', (_wn.thread(e)).deferred_until::text = r and (_wn.thread(e)).deferrals = 1);
  -- "Call me now" ends a hold
  perform _wn.quiet();
  d := d + 4; e := _wn.warm_on('wt-t02c', '02003', d);
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
  perform _wn.ok(s, 'held_c', _wn.gate(e, _wn.at(d, 45)) = 'wa_deferred');
  q := _wn.say(e, 'now', _wn.at(d, 46));
  perform _wn.ok(s, 'call_me_now_ends_it', _wn.gate(e, _wn.at(d, 47)) = 'ok', q::text || _wn.gate(e, _wn.at(d, 47)));
  perform _wn.quiet();
  -- a hold stays when the switch goes off: they asked for it
  d := d + 4; e := _wn.warm_on('wt-t02d', '02004', d);
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.times(false); perform _wn.on(false);
  perform _wn.ok(s, 'stays_switch_off', _wn.gate(e, _wn.at(d, 45)) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '18:01')) = 'ok');
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T03 (N17) one free time, quarter hours, none, a refused time, a sentence nobody can read, an exact time
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T03_N17_kinds'; e uuid; d integer := 60; q jsonb; day text;
begin
  e := _wn.warm_on('wt-t03a', '03001', d); day := to_char(date '2026-11-02' + d, 'YYYYMMDD');
  q := _wn.whens(e, 'before 10:30', _wn.win(_wn.ist(d, '10:00'), _wn.ist(d, '10:15')), _wn.ist(d, '10:00') - interval '20 minutes');
  perform _wn.ok(s, 'one_time_with_a_hold_is_a_button', _wn.last_reply(e) = 'bkopth_01000_' || day || '_01000', _wn.last_reply(e));
  q := _wn.whens(e, 'between 9:45 and 10', _wn.win(_wn.ist(d, '09:30'), _wn.ist(d, '09:45')), _wn.ist(d, '09:00') + interval '15 minutes');
  perform _wn.quiet();

  d := d + 3; e := _wn.warm_on('wt-t03b', '03002', d); day := to_char(date '2026-11-02' + d, 'YYYYMMDD');
  q := _wn.whens(e, '3:15 to 3:30', _wn.win(_wn.ist(d, '15:15'), _wn.ist(d, '15:30')), _wn.at(d, 10));
  perform _wn.ok(s, 'quarter_start', _wn.last_reply(e) = 'bkopth_01515_' || day || '_01515', _wn.last_reply(e));
  perform _wn.quiet();

  -- cold, not answered: nothing is due, so nothing is held; one free time is asked as an exact time is
  d := d + 3; e := _wn.cold('wt-t03c', '03003', _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.book(true);
  q := _wn.whens(e, '3 to 3:30', _wn.win(_wn.ist(d, '15:00'), _wn.ist(d, '15:30')), _wn.at(d, 10));
  perform _wn.ok(s, 'one_free_is_asked', _wn.last_reply(e) = 'bkask_' || _wn.s12(_wn.ist(d, '15:00')) and (_wn.thread(e)).deferred_until is null, _wn.last_reply(e));
  perform _wn.quiet();

  -- nothing free in the window: the list; the call waits all the same
  d := d + 3; e := _wn.warm_on('wt-t03d', '03004', d);
  perform _wn.attempt(e, _wn.at(d, 2), 'ended', 'no_answer', false); perform _wn.attempt(e, _wn.at(d, 5), 'ended', 'no_answer', false);   -- two calls today: no more
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'none_free', _wn.last_reply(e) like 'bklistx\_%' and (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00'), _wn.last_reply(e));
  perform _wn.quiet();

  -- "after 9 pm": no call today, and the list with the calling hours
  d := d + 3; e := _wn.warm_on('wt-t03e', '03005', d);
  q := _wn.whens(e, 'after 9 pm', jsonb_build_object('k', 'refused', 'why', 'out_of_hours', 'hold', _wn.s12(_wn.ist(d, '21:00'))), _wn.at(d, 10));
  perform _wn.ok(s, 'after_nine', _wn.last_reply(e) like 'bklisth\_%' and _wn.gate(e, _wn.ist(d, '20:59')) = 'wa_deferred' and _wn.gate(e, _wn.at(d + 1, 60)) = 'ok', _wn.last_reply(e));
  perform _wn.quiet();

  -- not readable and a call is due: "Which time suits you?", at most two hours; an earlier hold is not shortened
  d := d + 3; e := _wn.warm_on('wt-t03f', '03006', d);
  q := _wn.whens(e, 'before 5 or after 8', '{"k":"ask"}', _wn.at(d, 35));
  perform _wn.ok(s, 'unread_asks', _wn.last_reply(e) like 'bklist\_%' and (_wn.thread(e)).deferred_until = _wn.at(d, 155), _wn.last_reply(e));
  perform _wn.ok(s, 'two_hours', _wn.gate(e, _wn.at(d, 154)) = 'wa_deferred' and _wn.gate(e, _wn.at(d, 155)) = 'ok');
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 36));
  perform _wn.whens(e, 'before or after that', '{"k":"ask"}', _wn.at(d, 37));
  perform _wn.ok(s, 'unread_never_shortens', (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00'));
  perform _wn.quiet();
  -- not readable and nothing due: the chat
  d := d + 3; e := _wn.cold('wt-t03g', '03007', _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.book(true);
  q := _wn.whens(e, 'before 5 or after 8', '{"k":"ask"}', _wn.at(d, 10));
  perform _wn.ok(s, 'unread_not_due_is_chat', q -> 'actions' ? 'chat' and _wn.all_replies(e) = 0 and (_wn.thread(e)).deferred_until is null, q::text);
  perform _wn.quiet();

  -- an exact time only this reader knows is asked back and never booked; a due call waits for it (N103)
  d := d + 3; e := _wn.warm_on('wt-t03h', '03008', d);
  q := _wn.whens(e, '28 dec 5 pm', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d + 2, '17:00'))), _wn.at(d, 10));
  perform _wn.ok(s, 'exact_is_asked', _wn.last_reply(e) = 'bkask_' || _wn.s12(_wn.ist(d + 2, '17:00')) and _wn.appts(e) = 0 and (_wn.thread(e)).deferred_until = _wn.ist(d + 2, '17:00')
    and _wn.gate(e, _wn.ist(d + 2, '16:59')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d + 2, '17:00')) = 'ok', _wn.last_reply(e));
  -- booking switched off: nothing of this, the hold stays as it was
  perform _wn.book(false);
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 14));
  perform _wn.ok(s, 'booking_off', q -> 'actions' ? 'chat' and (_wn.thread(e)).deferred_until = _wn.ist(d + 2, '17:00'), q::text);
  -- codes from outside the format are dropped
  perform _wn.book(true);
  perform _wn.ok(s, 'bad_slots', screening_v2.whatsapp_natural_time_of(_wn.wish_item('x', '{"k":"win","from":"202613011800","to":"2026"}')) is null
    and screening_v2.whatsapp_natural_time_of(_wn.wish_item('x', '{"k":"at","slot":"soon"}')) is null
    and screening_v2.whatsapp_natural_time_of(_wn.wish_item('x', '{"k":"book"}')) is null
    and screening_v2.whatsapp_natural_time_of(_wn.wish_item('x', '"after 6"')) is null);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T04 cold applications: a hold only when the call may go out; a wish is no consent; the tap is
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T04_cold'; e uuid; d integer := 100; q jsonb; k text;
begin
  foreach k in array array['unanswered', 'said_yes', 'reached'] loop
    d := d + 3;
    e := _wn.cold('wt-t04' || k, '04' || d, _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.book(true); perform _wn.tap(true);
    if k = 'said_yes' then perform _wn.say(e, 'yes', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5)); end if;
    if k = 'reached' then perform _wn.attempt(e, _wn.at(d, 2), 'ended', 'no_answer', false); end if;
    q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
    perform _wn.ok(s, k || '/hold', ((_wn.thread(e)).deferred_until is not null) = (k <> 'unanswered'), to_jsonb(_wn.thread(e))::text);
    perform _wn.ok(s, k || '/words', _wn.last_reply(e) like case when k = 'unanswered' then 'bkopt\_%' else 'bkopth\_01800\_%' end, _wn.last_reply(e));
    perform _wn.ok(s, k || '/no_consent_from_a_wish', (_wn.thread(e)).answer is not distinct from case when k = 'said_yes' then 'yes' end and _wn.appts(e) = 0
      and _wn.gate(e, _wn.at(d, 60)) <> 'ok', _wn.gate(e, _wn.at(d, 60)));
    q := _wn.at_btn(e, _wn.ist(d, '19:00'), _wn.at(d, 14));
    perform _wn.ok(s, k || '/tap', (_wn.live(e)).starts_at = _wn.ist(d, '19:00') and (_wn.thread(e)).answer = 'yes', q::text);
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T05 "don't call me before 6" is a time; every other STOP phrase stays the STOP question
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T05_stop_wins'; e uuid; o uuid; d integer := 120; q jsonb; k text;
begin
  e := _wn.warm_on('wt-t05a', '05001', d);
  q := _wn.whens(e, 'dont call me before 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10), 'stop_maybe');
  perform _wn.ok(s, 'not_before_is_a_hold', _wn.last_reply(e) like 'bkopth\_01800\_%' and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred'
    and (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).opted_out_at is null, q::text || _wn.last_reply(e));
  perform _wn.quiet();
  -- anything the hold cannot keep: a window with an end, the whole day, a lone number, an unread sentence, an exact time
  for k, q in select * from (values
      ('ends', _wn.win(_wn.ist(200, '09:00'), _wn.ist(200, '18:00'))), ('starts_and_ends', _wn.win(_wn.ist(200, '14:00'), _wn.ist(200, '18:00'))),
      ('whole_day', _wn.win(_wn.ist(200, '09:00'), _wn.ist(200, '21:00'))), ('bare', _wn.win(_wn.ist(200, '18:00'), _wn.ist(200, '21:00'), true)),
      ('unread', '{"k":"ask"}'::jsonb), ('exact', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(200, '18:00')))),
      ('refused', jsonb_build_object('k', 'refused', 'why', 'out_of_hours', 'hold', _wn.s12(_wn.ist(200, '21:00'))))) v(a, b) loop
    d := d + 3; e := _wn.warm_on('wt-t05b' || k, '05' || d, d);
    perform _wn.whens(e, 'dont call me ...', q, _wn.at(d, 10), 'stop_maybe');
    perform _wn.ok(s, 'stop_question/' || k, _wn.last_reply(e) = 'confirm_stop' and (_wn.thread(e)).pending_confirm = 'stop' and (_wn.thread(e)).deferred_until is null, _wn.last_reply(e));
    perform _wn.quiet();
  end loop;
  -- a call is booked before that time: the STOP question, as before
  d := d + 3; e := _wn.warm_on('wt-t05c', '05002', d);
  perform _wn.at_btn(e, _wn.ist(d, '17:00'), _wn.at(d, 8));
  perform _wn.ok(s, 'booked_first', (_wn.live(e)).starts_at = _wn.ist(d, '17:00'));
  perform _wn.whens(e, 'dont call me before 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10), 'stop_maybe');
  perform _wn.ok(s, 'booked_earlier_is_the_stop_question', _wn.last_reply(e) = 'confirm_stop' and (_wn.live(e)).id is null, _wn.last_reply(e));
  perform _wn.quiet();
  -- the STOP question is open: a time does not answer it; it goes again and the call stays held
  d := d + 3; e := _wn.warm_on('wt-t05d', '05003', d);
  perform _wn.say(e, 'stopish', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  foreach k in array array['other', 'stop_maybe'] loop
    q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10), k);
    perform _wn.ok(s, 'open_question/' || k, _wn.last_reply(e) = 'confirm_stop' and (_wn.thread(e)).pending_confirm = 'stop' and _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_confirm'
      and _wn.replies_like(e, 'bkopt') = 0, q::text || _wn.last_reply(e));
  end loop;
  -- a STOP is a STOP, whatever is read next to it, and nothing goes out after it
  q := _wn.item(e, _wn.word('stop') || jsonb_build_object('nat', jsonb_build_object('v', 1, 'when', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')))), _wn.at(d, 12));
  perform _wn.ok(s, 'stop', (_wn.thread(e)).opted_out_at is not null, q::text);
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 14));
  perform _wn.ok(s, 'after_stop', _wn.last_reply(e) = 'stop' and _wn.dial(e, 'initial', _wn.ist(d, '18:30')) <> 'ok', q::text || _wn.last_reply(e) || _wn.dial(e, 'initial', _wn.ist(d, '18:30')));
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T06 two applications: the hold covers both at once; the choice gets the times
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T06_two_roles'; a uuid; b uuid; d integer := 170; q jsonb; k text; e uuid; o uuid;
begin
  foreach k in array array['choose', 'quiet', 'paused', 'stop_phrase'] loop
    d := d + 5;
    a := _wn.warm_on('wt-t06a' || k, '06' || d, d); perform _wn.titled(a, 'Sales Associate');
    b := _wn.second(a, 'wt-t06b' || k, 'Support Associate', _wn.at(d, 1));
    if k = 'quiet' then update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, 100) where id = _wn.tid(b); end if;
    if k = 'paused' then update screening_v2.whatsapp_control set paused_at = _wn.at(d, 5), pause_reason = 'manual' where control_key = 'default'; end if;
    q := _wn.whens(a, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10), case when k = 'stop_phrase' then 'stop_maybe' else 'other' end);
    perform _wn.ok(s, k || '/both_held', (_wn.thread(a)).deferred_until = _wn.ist(d, '18:00') and (_wn.thread(b)).deferred_until = _wn.ist(d, '18:00')
      and _wn.gate(a, _wn.ist(d, '17:59')) = 'wa_deferred' and _wn.gate(b, _wn.ist(d, '17:59')) = 'wa_deferred', q::text);
    if k in ('quiet', 'paused') then
      perform _wn.ok(s, k || '/no_reply_team_sees', _wn.all_replies(a) + _wn.all_replies(b) = 0 and ((_wn.thread(a)).needs_team or (_wn.thread(b)).needs_team), q::text);
      update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
    else
      perform _wn.ok(s, k || '/asks_which', _wn.replies(a, 'nat_role') + _wn.replies(b, 'nat_role') = 1 and _wn.replies_like(a, 'bk') + _wn.replies_like(b, 'bk') = 0, q::text);
      perform _wn.send_all(_wn.at(d, 10));
      q := _wn.say(a, 'Support Associate', _wn.at(d, 12));
      perform _wn.ok(s, k || '/chosen_gets_the_times', _wn.last_reply(b) like 'bkopth\_01800\_%' and _wn.replies_like(a, 'bk') = 0 and _wn.waits(b) = 0, q::text || coalesce(_wn.last_reply(b), '-'));
    end if;
    perform _wn.quiet();
  end loop;

  -- a STOP phrase with nothing to move, on two applications: the STOP question, never "which one?"
  d := d + 5;
  a := _wn.cold('wt-t06c', '06001', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wt-t06d', 'Support Associate', _wn.at(d, 1), 'cold');
  perform _wn.on(true); perform _wn.times(true); perform _wn.book(true);
  q := _wn.whens(a, 'dont call before 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10), 'stop_maybe');
  perform _wn.ok(s, 'nothing_to_move_is_stop_question', _wn.replies(a, 'confirm_stop') + _wn.replies(b, 'confirm_stop') = 1 and _wn.replies(a, 'nat_role') + _wn.replies(b, 'nat_role') = 0, q::text);
  perform _wn.quiet();

  -- N17: "6" and "evening" count only right after our own question for a time, and then belong to that question
  d := d + 5;
  a := _wn.warm_on('wt-t06e', '06002', d); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wt-t06f', 'Support Associate', _wn.at(d, 1));
  q := _wn.whens(a, 'evening', _wn.win(_wn.ist(d, '17:00'), _wn.ist(d, '20:00'), true), _wn.at(d, 8));
  perform _wn.ok(s, 'bare_without_a_question', (_wn.thread(a)).deferred_until is null and (_wn.thread(b)).deferred_until is null and _wn.replies_like(a, 'bk') + _wn.replies_like(b, 'bk') = 0, q::text);
  perform screening_v2.whatsapp_book_list(_wn.tid(b), '', false, _wn.at(d, 9)); perform _wn.send_all(_wn.at(d, 9));
  q := _wn.whens(a, 'evening', _wn.win(_wn.ist(d, '17:00'), _wn.ist(d, '20:00'), true), _wn.at(d, 11));
  perform _wn.ok(s, 'bare_after_our_question', _wn.last_reply(b) like 'bkopth\_01700\_%', q::text || _wn.last_reply(b));
  perform _wn.quiet();

  -- one booked, one due: the booking keeps its time, the other call waits
  d := d + 5;
  a := _wn.warm_on('wt-t06g', '06003', d); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wt-t06h', 'Support Associate', _wn.at(d, 1));
  perform _wn.at_btn(a, _wn.ist(d, '16:00'), _wn.at(d, 8));
  q := _wn.whens(a, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'booking_kept_other_held', (_wn.live(a)).starts_at = _wn.ist(d, '16:00') and (_wn.thread(a)).deferred_until is null
    and (_wn.thread(b)).deferred_until = _wn.ist(d, '18:00') and _wn.gate(a, _wn.ist(d, '16:00'), 'scheduled') = 'ok', q::text);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T07 a colleague in the chat, a burst, the phone ringing, the call done, "not interested?" open
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T07_other_states'; e uuid; d integer := 230; q jsonb; r jsonb; v timestamptz;
begin
  e := _wn.warm_on('wt-t07a', '07001', d);
  update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, 100), needs_team = false where id = _wn.tid(e);
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'colleague', _wn.all_replies(e) = 0 and (_wn.thread(e)).needs_team and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred', q::text);
  perform _wn.quiet();

  -- part of a burst: held at once, answered in one chat turn
  d := d + 3; e := _wn.warm_on('wt-t07b', '07002', d);
  perform _wn.say(e, 'what is the salary?', _wn.at(d, 10));
  q := _wn.item(e, _wn.wish_item('call after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.at(d, 10) + interval '2 seconds');
  perform _wn.ok(s, 'burst', _wn.all_replies(e) = 0 and _wn.waits(e) = 2 and (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00'), q::text);
  r := _wn.claim(_wn.at(d, 11)) -> 'items' -> 0;
  perform _wn.ok(s, 'the_model_knows', r ->> 'times' = 'true' and r ->> 'not_before' = _wn.s12(_wn.ist(d, '18:00')), r::text);
  q := _wn.settle(r, 'again', jsonb_build_object('xpp', false, 'when', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.at(d, 11));
  perform _wn.ok(s, 'chat_turn_offers', q ->> 'status' = 'ok' and _wn.last_reply(e) like 'bkopth\_01800\_%' and _wn.all_replies(e) = 1 and _wn.waits(e) = 0, q::text || _wn.last_reply(e));
  perform _wn.ok(s, 'once', _wn.settle(r, 'again', jsonb_build_object('xpp', false, 'when', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.at(d, 11)) ->> 'status' <> 'ok' and _wn.all_replies(e) = 1);
  perform _wn.quiet();
  -- "tomorrow" is no hold of ours: the item says nothing about it
  d := d + 3; e := _wn.warm_on('wt-t07c', '07003', d);
  perform _wn.say(e, 'tomorrow', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  perform _wn.say(e, 'what is the salary?', _wn.at(d, 10));
  r := _wn.claim(_wn.at(d, 11)) -> 'items' -> 0;
  perform _wn.ok(s, 'tomorrow_is_not_ours', r ->> 'times' = 'true' and r ->> 'not_before' is null and r ->> 'state' = 'deferred', r::text);
  perform _wn.quiet();

  -- the phone rings: no hold, no words
  d := d + 3; e := _wn.warm_on('wt-t07d', '07004', d);
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  perform _wn.attempt(e, _wn.at(d, 39), 'ringing', null, false, _wn.at(d, 42));
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 40));
  perform _wn.ok(s, 'ringing', _wn.all_replies(e) = 0 and (_wn.thread(e)).deferred_until is null, q::text);
  update screening_v2.phone_engagements set state = 'eligible' where id = e;
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'no_answer', ended_at = _wn.at(d, 43), lease_expires_at = null, lease_owner = null where engagement_id = e;
  perform _wn.quiet();

  -- the call is done
  d := d + 3; e := _wn.warm_on('wt-t07e', '07005', d);
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 9), updated_at = _wn.at(d, 9) where id = e;
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 40));
  perform _wn.ok(s, 'done', _wn.last_reply(e) = 'nat_done' and (_wn.thread(e)).deferred_until is null, q::text);
  perform _wn.quiet();

  -- "Are you not interested?" is open: a time does not free the call by itself; the tap does
  d := d + 3; e := _wn.warm_on('wt-t07f', '07006', d);
  perform _wn.say(e, 'no', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
  perform _wn.ok(s, 'no_open/still_held', _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_confirm' and _wn.last_reply(e) like 'bkopth\_%', q::text || _wn.last_reply(e));
  q := _wn.at_btn(e, _wn.ist(d, '19:00'), _wn.at(d, 14));
  perform _wn.ok(s, 'no_open/tap_books', (_wn.live(e)).starts_at = _wn.ist(d, '19:00') and _wn.gate(e, _wn.ist(d, '19:00'), 'scheduled') = 'ok', q::text);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T08 a soft no: one line, once in 7 days; it books, holds and closes nothing
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T08_soft_no'; e uuid; b uuid; d integer := 260; q jsonb; k text; soft constant jsonb := '{"text":"will let you know","class":"other","nat":{"v":1,"soft":true}}'; g text;
begin
  e := _wn.warm_on('wt-t08a', '08001', d);
  q := _wn.item(e, soft, _wn.at(d, 35)); perform _wn.send_all(_wn.at(d, 35));
  perform _wn.ok(s, 'warm', _wn.last_reply(e) = 'nat_soft' and _wn.all_replies(e) = 1, q::text);
  perform _wn.ok(s, 'warm/nothing_changed', _wn.gate(e, _wn.at(d, 40)) = 'ok' and _wn.appts(e) = 0 and (_wn.thread(e)).deferred_until is null
    and (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer is null);
  q := _wn.item(e, soft, _wn.at(d + 5, 36));
  perform _wn.ok(s, 'warm/second_is_the_chat', q -> 'actions' ? 'chat' and _wn.replies(e, 'nat_soft') = 1, q::text);
  perform _wn.quiet();

  d := d + 10; e := _wn.cold('wt-t08b', '08002', _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.book(true);
  q := _wn.item(e, soft, _wn.at(d, 35)); perform _wn.send_all(_wn.at(d, 35));
  perform _wn.ok(s, 'cold', _wn.last_reply(e) = 'nat_soft_cold' and (_wn.thread(e)).needs_team and _wn.gate(e, _wn.at(d, 40)) <> 'ok' and (_wn.thread(e)).answer is null, q::text);
  perform screening_v2.whatsapp_reconcile(_wn.at(d + 4, 0), 50);
  perform _wn.ok(s, 'cold/not_closed_as_no_reply', (_wn.thread(e)).closed_reason is null and (_wn.cyc(e)).terminal_at is null, to_jsonb(_wn.thread(e))::text);
  perform _wn.quiet();

  -- where it says nothing true, the chat answers (or the open question is kept)
  foreach k in array array['booking_off', 'no_open', 'stop_open', 'colleague', 'tomorrow', 'done', 'burst'] loop
    d := d + 8; e := _wn.warm_on('wt-t08c' || k, '08' || d, d);
    if k = 'booking_off' then perform _wn.book(false); end if;
    if k = 'no_open' then perform _wn.say(e, 'no', _wn.at(d, 8)); elsif k = 'stop_open' then perform _wn.say(e, 'stopish', _wn.at(d, 8));
    elsif k = 'colleague' then update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, 100) where id = _wn.tid(e);
    elsif k = 'tomorrow' then perform _wn.say(e, 'tomorrow', _wn.at(d, 8));
    elsif k = 'done' then update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 9), updated_at = _wn.at(d, 9) where id = e;
    elsif k = 'burst' then perform _wn.say(e, 'what is the salary?', _wn.at(d, 35)); end if;
    perform _wn.send_all(_wn.at(d, 9));
    q := _wn.item(e, soft, _wn.at(d, 35) + interval '1 second');
    perform _wn.ok(s, k || '/not_said', _wn.replies_like(e, 'nat_soft') = 0 and (_wn.thread(e)).closed_reason is null, q::text);
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T09 the hold beside release A's rules (N63 to N66)
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T09_N63_hold'; e uuid; d integer := 400; q jsonb; k text; w jsonb; x integer; v timestamptz; z integer;
begin
  -- N63: "call me now", then "after 6": the press is over. No "I'll call you soon", no "I couldn't call you"
  foreach k in array array['ok', 'yes', 'want', 'followup', 'now_again'] loop
    d := d + 4; e := _wn.warm_on('wt-t09a' || k, '091' || lpad((d % 100)::text, 2, '0'), d);
    w := _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'));
    perform _wn.say(e, 'now', _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.ok(s, k || '/pressed', _wn.last_reply(e) = 'tap_calling' and (_wn.thread(e)).tap_outcome = 'stamped', _wn.last_reply(e));
    v := (_wn.thread(e)).tap_outcome_at;
    q := _wn.whens(e, 'after 6', w, _wn.at(d, 21)); perform _wn.send_all(_wn.at(d, 21));
    perform _wn.ok(s, k || '/held', _wn.last_reply(e) like 'bkopth\_01800\_%' and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred'
      and _wn.gate(e, _wn.ist(d, '18:00')) = 'ok' and not screening_v2.whatsapp_tap_honoured(e, _wn.at(d, 21))
      and (_wn.thread(e)).tap_outcome = 'soon' and (_wn.thread(e)).tap_outcome_at = v, q::text || _wn.last_reply(e));
    x := _wn.all_replies(e);
    if k = 'followup' then
      for z in 22..60 loop perform screening_v2.whatsapp_tap_followups(_wn.at(d, z), 50); end loop;
      perform _wn.ok(s, k || '/silent', _wn.all_replies(e) = x, _wn.last_reply(e));
    elsif k = 'now_again' then
      q := _wn.say(e, 'now', _wn.at(d, 23)); perform _wn.send_all(_wn.at(d, 23));   -- 0268: it rings once our reply was sent
      perform _wn.ok(s, k || '/ends_the_hold', _wn.last_reply(e) = 'tap_calling' and (_wn.thread(e)).deferred_until is null
        and _wn.gate(e, _wn.at(d, 23)) = 'ok' and _wn.untrue(e, _wn.at(d, 23)) is null, q::text || _wn.last_reply(e));
    else
      q := _wn.say(e, k, _wn.at(d, 23));
      perform _wn.ok(s, k || '/nothing_untrue', _wn.last_reply(e) not in ('tap_calling', 'tap_soon', 'tap_lapsed') and (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00')
        and _wn.appts(e) = 0, q::text || _wn.last_reply(e));
    end if;
    perform _wn.quiet();
  end loop;

  -- N64: "ok" two seconds after "after 6": one answer, and what they said stands
  d := d + 4; e := _wn.warm_on('wt-t09b', '09201', d);
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 20));
  q := _wn.item(e, _wn.word('ok'), _wn.at(d, 20) + interval '2 seconds');
  select count(*) into x from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e) and m.purpose = 'reply' and m.status not in ('skipped', 'failed');
  perform _wn.ok(s, 'n64/one_answer', x <= 1 and x + _wn.waits(e) >= 1, q::text || x || '/' || _wn.waits(e) || _wn.last_reply(e));
  perform _wn.ok(s, 'n64/hold_stands', (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00') and _wn.appts(e) = 0 and _wn.gate(e, _wn.ist(d, '17:00')) = 'wa_deferred');
  perform _wn.quiet();

  -- N65: after "no" to the STOP question a time never makes the call earlier; a tapped time is their own word
  d := d + 4; e := _wn.warm_on('wt-t09c', '09202', d);
  perform _wn.say(e, 'stopish', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  perform _wn.say(e, 'no', _wn.at(d, 9)); perform _wn.send_all(_wn.at(d, 9));
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 12)); perform _wn.send_all(_wn.at(d, 12));
  perform _wn.ok(s, 'n65/not_today', _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '20:59')) = 'wa_deferred'
    and _wn.gate(e, _wn.ist(d + 1, '10:30')) = 'ok', q::text || _wn.last_reply(e));
  q := _wn.at_btn(e, _wn.ist(d, '19:00'), _wn.at(d, 14));
  perform _wn.ok(s, 'n65/tap_books', (_wn.live(e)).starts_at = _wn.ist(d, '19:00') and _wn.gate(e, _wn.ist(d, '19:00'), 'scheduled') = 'ok', q::text);
  perform _wn.quiet();

  -- N66: "are you not interested?" is open: a time keeps it open with its own time; "yes" after the offer closes nothing
  d := d + 4; e := _wn.warm_on('wt-t09d', '09203', d);
  perform _wn.say(e, 'no', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  v := (_wn.thread(e)).pending_confirm_at;
  perform _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
  perform _wn.ok(s, 'n66/still_open', (_wn.thread(e)).pending_confirm = 'no' and (_wn.thread(e)).pending_confirm_at = v and (_wn.thread(e)).deferred_until = _wn.ist(d, '18:00'));
  q := _wn.say(e, 'yes', _wn.at(d, 12));
  perform _wn.ok(s, 'n66/yes_closes_nothing', (_wn.thread(e)).answer is null and (_wn.thread(e)).closed_reason is null and _wn.appts(e) = 0
    and _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_confirm', q::text || _wn.last_reply(e));
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T13 (N88, N90) which application: only one that can still be called; "not today" and "not before <day>"
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T13_N88_N90'; e uuid; b uuid; d integer := 700; n integer := 0; k text; w text; q jsonb; x integer;
begin
  foreach k in array array['both_live', 'ended', 'done', 'job_off', 'no_dial_left', 'closed_thread'] loop
    foreach w in array array['yes', 'now', 'after6'] loop
      d := d + 4; n := n + 1;
      e := _wn.warm_on('wt-t13a' || n, '13' || (100 + n), d); perform _wn.tap(true); perform _wn.titled(e, 'Sales Associate');
      b := _wn.second(e, 'wt-t13b' || n, 'Support Associate', _wn.at(d, 1));
      case k
        when 'ended' then
          update screening_v2.phone_engagements set state = 'dialing' where id = b;
          update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = _wn.at(d, 5) where id = b;
        when 'done' then
          update screening_v2.phone_engagements set state = 'dialing' where id = b; update screening_v2.phone_engagements set state = 'in_call' where id = b;
          update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 5) where id = b;
        when 'job_off' then
          update screening_v2.ashby_job_mappings set status = 'paused' where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(b));
        when 'no_dial_left' then update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit where id = b;
        when 'closed_thread' then update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_not_interested', closed_at = _wn.at(d, 5), answer = 'no', answer_at = _wn.at(d, 5) where id = _wn.tid(b);
        else null;
      end case;
      q := case w when 'after6' then _wn.item(e, _wn.wish_item('after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), 'other') - 'thread_hint', _wn.at(d, 20))
                  else _wn.item(e, _wn.word(w) - 'thread_hint', _wn.at(d, 20)) end;
      x := _wn.replies(e, 'nat_role') + _wn.replies(b, 'nat_role');
      if k = 'both_live' then
        perform _wn.ok(s, k || '/' || w || '/asks_which', x = 1, q::text || coalesce(_wn.last_reply(e), '-'));
      else
        perform _wn.ok(s, k || '/' || w || '/takes_the_one_left', x = 0 and _wn.all_replies(b) = 0 and _wn.all_replies(e) = 1
          and (_wn.last_reply(e) like case w when 'now' then 'tap_calling' when 'after6' then 'bkopth\_%' else '%' end), q::text || coalesce(_wn.last_reply(e), '-') || coalesce(_wn.last_reply(b), '-'));
      end if;
      perform _wn.quiet();
    end loop;
  end loop;

  -- "not today": no call today, from 09:00 on the next day as before; the offer is for that day
  d := d + 4; e := _wn.warm_on('wt-t13c', '13901', d);
  q := _wn.whens(e, 'not today', _wn.win(_wn.ist(d + 1, '09:00'), _wn.ist(d + 1, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'not_today/held', (_wn.thread(e)).deferred_until = _wn.ist(d + 1, '09:00') and _wn.dial(e, 'initial', _wn.ist(d, '20:50')) = 'wa_deferred'
    and _wn.gate(e, _wn.ist(d + 1, '09:00')) = 'ok', q::text || _wn.dial(e, 'initial', _wn.ist(d, '20:50')));
  perform _wn.ok(s, 'not_today/offer', _wn.last_reply(e) like 'bkopth\_10900\_%\_10900%', _wn.last_reply(e));
  perform _wn.quiet();
  -- "not before Monday", a week ahead at most: too far to offer, the call waits all the same; a day more is not a hold
  foreach x in array array[5, 7, 8] loop
    d := d + 12; n := n + 1; e := _wn.warm_on('wt-t13d' || n, '13' || (100 + n), d);
    q := _wn.whens(e, 'not before monday', jsonb_build_object('k', 'refused', 'why', 'too_far', 'hold', _wn.s12(_wn.ist(d + x, '09:00'))), _wn.at(d, 10));
    perform _wn.ok(s, 'not_before_day/' || x, _wn.last_reply(e) like 'bklistf%'
      and case when x = 8 then (_wn.thread(e)).deferred_until is null else (_wn.thread(e)).deferred_until = _wn.ist(d + x, '09:00')
                 and _wn.gate(e, _wn.ist(d + x - 1, '20:50')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d + x, '09:00')) <> 'wa_deferred' end,
      q::text || _wn.last_reply(e) || coalesce((_wn.thread(e)).deferred_until::text, '-'));
    perform _wn.quiet();
  end loop;
  -- never earlier than another rule allows: "call me tomorrow" stands when "after 6" is said after it
  d := d + 4; e := _wn.warm_on('wt-t13e', '13902', d);
  perform _wn.say(e, 'tomorrow', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'never_earlier', _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_deferred' and _wn.dial(e, 'initial', _wn.ist(d, '18:30')) = 'wa_deferred', q::text || _wn.gate(e, _wn.ist(d, '18:30')));
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T14 (N97, N98) a repeated typed "call me now"; what the model is told after the ten minutes of a press
-- ═════════════════════════════════════════════════════════════════════
create function _wn.times_halt(p_at timestamptz) returns void language sql as $$
  update screening_v2.phone_control set halted_at = p_at, halt_reason = case when p_at is not null then 'operator_pause' end,
         halt_actor_id = case when p_at is not null then _wn.actor() end where control_key = 'default';
$$;
create function _wn.times_press(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select _wn.tap_btn(p_eng, 'yes', p_at, '{"tap":true,"label":"Call me now"}');
$$;
create function _wn.times_rings_in(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare v uuid;
begin
  update screening_v2.phone_engagements set state = 'dialing' where id = p_eng;
  update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = p_at - interval '1 minute' where id = p_eng;
  v := _wn.eng(_wn.link_of(p_eng), 'eligible', 2);
  update screening_v2.phone_engagements set inbound_only = true, state_reason = 'inbound_waiting', no_answer_limit = 1, created_at = p_at where id = v;
  return v;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'T14_N97_N98'; e uuid; b uuid; v uuid; d integer := 1300; n integer := 0; i integer; x integer; y integer; k text; q jsonb; it jsonb; t timestamptz; c text;
begin
  foreach k in array array['drop', 'halt', 'night', 'other', 'off'] loop
    d := d + 4; n := n + 1; e := _wn.warm_on('wt-t14' || n, '14' || (100 + n), d); perform _wn.on(k <> 'off');
    t := case when k = 'night' then _wn.ist(d, '21:30') else _wn.at(d, 30) end;
    if k = 'other' then
      perform _wn.titled(e, 'Sales Associate'); b := _wn.second(e, 'wt-t14b' || n, 'Support Associate', _wn.at(d, 1));
      perform _wn.times_press(e, _wn.at(d, 28)); perform _wn.send_all(_wn.at(d, 28));
      -- both calls of the day are used on the other application (since 0268 they may ask for the second one)
      perform _wn.attempt(b, _wn.at(d, 28), 'ended', 'no_answer', false); perform _wn.attempt(b, _wn.at(d, 29), 'ended', 'no_answer', false);
    elsif k = 'drop' then
      perform _wn.attempt(e, _wn.at(d, 5), 'ended', 'disconnected', true);
      update screening_v2.phone_engagements set state = 'dialing' where id = e; update screening_v2.phone_engagements set state = 'in_call' where id = e;
      update screening_v2.phone_engagements set state = 'reconnecting' where id = e;
    end if;
    if k in ('drop', 'halt', 'off') then perform _wn.times_halt(_wn.at(d, 21)); end if;
    x := _wn.all_replies(e);
    for i in 0..5 loop
      q := _wn.item(e, _wn.word('now') || jsonb_build_object('thread_hint', _wn.tid(e)), t + make_interval(secs => i * 20));
      perform _wn.send_all(t + make_interval(secs => i * 20 + 2));
      if k = 'off' then continue; end if;
      perform _wn.ok(s, k || '/' || i || '/once', _wn.all_replies(e) - x = 1, q::text || (_wn.all_replies(e) - x) || coalesce(_wn.last_reply(e), '-'));
      perform _wn.ok(s, k || '/' || i || '/true', _wn.untrue(e, t + make_interval(secs => i * 20)) is null and _wn.last_reply(e) <> 'tap_calling', _wn.untrue(e, t));
      perform _wn.ok(s, k || '/' || i || '/team', i = 0 or (_wn.thread(e)).needs_team);
    end loop;
    if k = 'off' then
      perform _wn.ok(s, 'off/as_before', _wn.all_replies(e) - x >= 5, (_wn.all_replies(e) - x)::text);
    else
      -- the button is answered every time as before (N61)
      y := _wn.all_replies(e); q := _wn.times_press(e, t + interval '5 minutes'); perform _wn.send_all(t + interval '5 minutes');
      perform _wn.ok(s, k || '/button', _wn.all_replies(e) - y = 1, q::text);
      -- a new day is a new situation
      if k in ('drop', 'halt') then
        y := _wn.all_replies(e); q := _wn.item(e, _wn.word('now') || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d + 1, 30));
        perform _wn.ok(s, k || '/next_day', _wn.all_replies(e) - y = 1, q::text || _wn.last_reply(e));
      end if;
    end if;
    perform _wn.times_halt(null); perform _wn.quiet();
  end loop;

  -- another answer in between: again, but three times a day at most
  foreach x in array array[2, 3] loop
    d := d + 4; n := n + 1; e := _wn.warm_on('wt-t14' || n, '14' || (100 + n), d); perform _wn.times_halt(_wn.at(d, 4));
    for i in 1..x loop
      perform _wn.put(_wn.tid(e), 'tap_soon', _wn.at(d, 5 + i * 4)); perform _wn.put(_wn.tid(e), 'tap_missed', _wn.at(d, 7 + i * 4));
    end loop;
    y := _wn.all_replies(e); q := _wn.item(e, _wn.word('now') || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d, 40));
    perform _wn.ok(s, 'day_limit/' || x, _wn.all_replies(e) - y = case when x = 2 then 1 else 0 end and (_wn.thread(e)).needs_team = (x = 3), q::text || (_wn.all_replies(e) - y) || _wn.last_reply(e));
    perform _wn.times_halt(null); perform _wn.quiet();
  end loop;
  -- "Calling you now" is a new call each time
  d := d + 4; n := n + 1; e := _wn.warm_on('wt-t14' || n, '14' || (100 + n), d);
  for i in 0..2 loop
    q := _wn.item(e, _wn.word('now') || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d, 30 + i * 12)); perform _wn.send_all(_wn.at(d, 30 + i * 12));
    perform _wn.ok(s, 'calling/' || i, _wn.replies(e, 'tap_calling') = i + 1 and screening_v2.whatsapp_tap_honoured(e, _wn.at(d, 30 + i * 12)), q::text || _wn.last_reply(e));
  end loop;
  perform _wn.quiet();

  -- N98: rang in, pressed, the halt came: 15 minutes, an hour and a day later the model is told that a call is coming
  foreach k in array array['15 min', '1 hour', 'next day', 'no press', 'not interested', 'ended', 'off'] loop
    d := d + 4; n := n + 1; e := _wn.warm_on('wt-t14' || n, '14' || (100 + n), d); v := _wn.times_rings_in(e, _wn.at(d, 5));
    if k <> 'no press' then
      q := _wn.times_press(e, _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
      perform _wn.ok(s, 'n98/' || k || '/pressed', _wn.last_reply(e) = 'tap_calling' and not (select inbound_only from screening_v2.phone_engagements where id = v), q::text || _wn.last_reply(e));
    end if;
    perform _wn.times_halt(_wn.at(d, 21));
    if k = 'not interested' then perform _wn.tap_btn(e, 'no', _wn.at(d, 25)); perform _wn.send_all(_wn.at(d, 25)); end if;
    if k = 'ended' then
      update screening_v2.phone_engagements set state = 'dialing' where id = v;
      update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = _wn.at(d, 26) where id = v;
    end if;
    t := case k when '1 hour' then _wn.at(d, 80) when 'next day' then _wn.at(d + 1, 20) else _wn.at(d, 35) end;
    if k = 'off' then perform _wn.on(false); end if;
    q := _wn.item(e, '{"text":"when will you call","class":"other","nat":{"v":1}}', t);
    it := _wn.claim(t + interval '1 minute') -> 'items' -> 0; c := concat_ws(' ', it ->> 'state', it ->> 'call', it ->> 'lane');
    if k in ('15 min', '1 hour', 'next day') then
      perform _wn.ok(s, 'n98/' || k, it ->> 'state' = 'notice_sent' and it ->> 'call' = 'live', c || q::text);
      perform _wn.times_halt(null);
      perform _wn.ok(s, 'n98/' || k || '/true', _wn.dial(v, 'initial', _wn.ist(d + 2, '10:30')) = 'ok', _wn.dial(v, 'initial', _wn.ist(d + 2, '10:30')));
    elsif k <> 'off' then
      perform _wn.ok(s, 'n98/' || k, it is null or it ->> 'call' <> 'live' or it ->> 'state' not in ('notice_sent', 'yes'), c || q::text);
    end if;
    perform _wn.times_halt(null); perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T15 (N103) the findings of the review: "not interested" beside a press, far days, exact times, long holds, the team's
-- booking, a meeting, a press while the bot writes
-- ═════════════════════════════════════════════════════════════════════
create function _wn.sec(p_day integer, p_min integer, p_sec integer) returns timestamptz language sql immutable as $$
  select _wn.at(p_day, p_min) + make_interval(secs => p_sec);
$$;
-- A button tapped at p_at that we handle at p_now.
create function _wn.late_btn(p_eng uuid, p_choice text, p_at timestamptz, p_now timestamptz, p_more jsonb default '{}') returns jsonb language sql as $$
  select _wn.item(p_eng, jsonb_build_object('kind', 'button', 'choice', p_choice, 'label', p_choice, 'thread_hint', _wn.tid(p_eng),
    'nat', '{"v":1}'::jsonb) || p_more, p_at, p_now);
$$;
create function _wn.far(p_eng uuid, p_until timestamptz, p_at timestamptz) returns jsonb language plpgsql as $$
declare q jsonb;
begin
  q := _wn.whens(p_eng, 'not before that day', jsonb_build_object('k', 'refused', 'why', 'too_far', 'hold', _wn.s12(p_until)), p_at);
  perform _wn.send_all(p_at);
  return q;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'T15_N103'; e uuid; b uuid; d integer := 1500; n integer := 0; q jsonb; it jsonb; k text; m boolean; f text; at17 timestamptz; c text;
  press constant jsonb := '{"tap":true,"label":"Call me now"}';
begin
  -- B1: the call of the team at 17:00; a press and a "no" within seconds. The "no" is our last word, so the call does not go out
  foreach m in array array[false, true] loop foreach k in array array['press_then_no', 'late_no', 'late_press'] loop
    d := d + 4; n := n + 1; f := concat_ws('/', 'B1', case when m then 'on' else 'off' end, k); at17 := _wn.ist(d, '17:00');
    e := _wn.warm('wt-t15' || n, '15' || (100 + n), _wn.at(d, 0)); perform _wn.on(m); perform _wn.book(true); perform _wn.tap(true);
    perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    if k = 'late_press' then
      perform _wn.late_btn(e, 'no', _wn.sec(d, 20, 5), _wn.sec(d, 20, 6));
      q := _wn.late_btn(e, 'yes', _wn.sec(d, 20, 2), _wn.sec(d, 20, 9), press);
    else
      perform _wn.late_btn(e, 'yes', _wn.sec(d, 20, 3), _wn.sec(d, 20, 6), press);
      q := _wn.late_btn(e, 'no', _wn.sec(d, 20, case k when 'late_no' then 1 else 4 end), _wn.sec(d, 20, 9));
      perform _wn.ok(s, f || '/told', _wn.last_reply(e) = 'not_interested', _wn.last_reply(e));
    end if;
    perform _wn.send_all(_wn.at(d, 21));
    perform _wn.ok(s, f || '/not_called', _wn.gate(e, at17, 'scheduled') = 'wa_declined' and _wn.dial(e, 'scheduled', at17) <> 'ok'
      and screening_v2.whatsapp_said_no(e) and (_wn.thread(e)).needs_team, _wn.gate(e, at17, 'scheduled') || q::text);
    perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press);
    perform _wn.ok(s, f || '/newer_press', _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.dial(e, 'scheduled', at17) = 'ok' and _wn.last_reply(e) = 'tap_booked', _wn.gate(e, at17, 'scheduled'));
    perform _wn.quiet();
  end loop; end loop;

  -- B2: a far day counts in days: said at 08:30 for seven days on
  foreach k in array array['7', '8'] loop
    d := d + 12; n := n + 1; e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
    q := _wn.far(e, _wn.ist(d + 1 + k::integer, '09:00'), _wn.ist(d + 1, '08:30'));
    c := 'B2/' || k || '_days';
    perform _wn.ok(s, c, (_wn.thread(e)).deferred_until is not distinct from case when k = '7' then _wn.ist(d + 8, '09:00') end, q::text);
    perform _wn.ok(s, c || '/that_morning', (_wn.gate(e, _wn.ist(d + 1, '09:30')) = 'wa_deferred') = (k = '7')
      and (_wn.dial(e, 'initial', _wn.ist(d + 1, '09:30')) = 'ok') = (k = '8'), _wn.gate(e, _wn.ist(d + 1, '09:30')));
    perform _wn.ok(s, c || '/until', k = '8' or (_wn.gate(e, _wn.ist(d + 8, '08:59')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d + 8, '09:01')) = 'ok'));
    perform _wn.quiet();
  end loop;

  -- B3: a named exact time holds until then while our question is open
  foreach k in array array['strict', 'everyday', 'unanswered', 'tap', 'other_time', 'now', 'times_off', 'team_booked'] loop
    d := d + 4; n := n + 1; f := 'B3/' || k; e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
    if k = 'times_off' then perform _wn.times(false); end if;
    if k = 'team_booked' then perform _wn.booked(e, _wn.ist(d, '17:00'), 'hr_manual', _wn.at(d, 5)); end if;
    if k = 'everyday' then
      q := _wn.whens(e, '6', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00'))), _wn.at(d, 40));
    else
      q := _wn.item(e, jsonb_build_object('text', 'call me at 6 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
        'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00')))), _wn.at(d, 40));
    end if;
    perform _wn.send_all(_wn.at(d, 40));
    if k = 'times_off' then
      perform _wn.ok(s, f, _wn.gate(e, _wn.at(d, 50)) = 'ok' and (_wn.thread(e)).deferred_until is null and _wn.last_reply(e) like 'bkask%', _wn.last_reply(e));
    elsif k = 'team_booked' then
      perform _wn.ok(s, f, (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.ist(d, '17:00'), 'scheduled') = 'ok', _wn.last_reply(e));
    else
      perform _wn.ok(s, f || '/asked', _wn.last_reply(e) like 'bkask%' and _wn.appts(e) = 0, _wn.last_reply(e));
      perform _wn.ok(s, f || '/held', _wn.gate(e, _wn.at(d, 50)) = 'wa_deferred' and _wn.dial(e, 'initial', _wn.at(d, 50)) <> 'ok'
        and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '18:01')) = 'ok', _wn.gate(e, _wn.at(d, 50)));
      case k
        when 'unanswered' then
          perform _wn.beat(_wn.ist(d, '18:01'));
          perform _wn.ok(s, f, _wn.dial(e, 'initial', _wn.ist(d, '18:01')) = 'ok', _wn.dial(e, 'initial', _wn.ist(d, '18:01')));
        when 'tap' then
          perform _wn.at_btn(e, _wn.ist(d, '18:00'), _wn.at(d, 60)); perform _wn.send_all(_wn.at(d, 60));
          perform _wn.ok(s, f, _wn.appts(e) = 1 and (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.ist(d, '18:00'), 'scheduled') = 'ok'
            and _wn.last_reply(e) like 'bkok%', _wn.last_reply(e));
        when 'other_time' then
          perform _wn.whens(e, '4', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d, '16:00'))), _wn.at(d, 60));
          perform _wn.ok(s, f, (_wn.thread(e)).deferred_until = _wn.ist(d, '16:00'), (_wn.thread(e)).deferred_until::text);
        when 'now' then
          q := _wn.say(e, 'now', _wn.at(d, 60)); perform _wn.send_all(_wn.at(d, 60));   -- 0268: it rings once our reply was sent
          perform _wn.ok(s, f, _wn.gate(e, _wn.at(d, 60)) = 'ok' and _wn.last_reply(e) = 'tap_calling' and _wn.untrue(e, _wn.at(d, 60)) is null, q::text);
        else null;
      end case;
    end if;
    perform _wn.quiet();
  end loop;

  -- B4: during a hold of several days nobody is told "tomorrow"; on its last day before, they are
  foreach k in array array['ok', 'yes', 'want', 'no'] loop foreach m in array array[false, true] loop
    d := d + 9; n := n + 1; f := concat_ws('/', 'B4', k, case when m then 'day_before' else 'days_before' end); e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
    perform _wn.far(e, _wn.ist(d + 5, '09:00'), _wn.at(d, 40));
    q := _wn.say(e, k, _wn.at(d + case when m then 4 else 1 end, 100)); perform _wn.send_all(_wn.at(d + case when m then 4 else 1 end, 100));
    perform _wn.ok(s, f, _wn.last_reply(e) = case when m then 'tomorrow' else 'nat_when' end
      and _wn.untrue(e, _wn.at(d + case when m then 4 else 1 end, 100)) is null, _wn.last_reply(e) || q::text);
    perform _wn.ok(s, f || '/still_held', _wn.gate(e, _wn.ist(d + 4, '20:00')) = 'wa_deferred');
    perform _wn.quiet();
  end loop; end loop;

  -- B5: a call the team books during a hold of ours is placed; "Call me tomorrow" keeps its rule
  foreach k in array array['hr_manual', 'candidate_voice', 'system_deferral', 'call_me_tomorrow', 'hold_then_tomorrow'] loop
    d := d + 9; n := n + 1; f := 'B5/' || k; e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
    if k <> 'call_me_tomorrow' then perform _wn.far(e, _wn.ist(d + 5, '09:00'), _wn.at(d, 40)); end if;
    if k like '%tomorrow' then perform _wn.say(e, 'tomorrow', _wn.at(d, 50)); perform _wn.send_all(_wn.at(d, 50)); end if;
    at17 := case when k like '%tomorrow' then _wn.ist(d, '17:00') else _wn.ist(d + 1, '11:00') end;
    q := _wn.booked(e, at17, case when k like '%tomorrow' then 'hr_manual' else k end, _wn.at(d, 90));
    perform _wn.ok(s, f || '/booked', q ->> 'status' = 'ok', q::text);
    perform _wn.ok(s, f, (_wn.gate(e, at17, 'scheduled') = 'ok') = (k in ('hr_manual', 'candidate_voice'))
      and (_wn.dial(e, 'scheduled', at17) = 'ok') = (k in ('hr_manual', 'candidate_voice')), _wn.gate(e, at17, 'scheduled') || ' ' || _wn.dial(e, 'scheduled', at17));
    perform _wn.ok(s, f || '/no_other_call', _wn.gate(e, _wn.at(d, 100)) = 'wa_deferred', _wn.gate(e, _wn.at(d, 100)));
    perform _wn.quiet();
  end loop;

  -- B6: "in a meeting from 3 to 4" reaches us as a question with a hold to its end
  d := d + 4; n := n + 1; e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
  q := _wn.whens(e, 'in a meeting from 3 to 4', jsonb_build_object('k', 'ask', 'hold', _wn.s12(_wn.ist(d, '16:00'))), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
  perform _wn.ok(s, 'B6', _wn.gate(e, _wn.ist(d, '15:05')) = 'wa_deferred' and _wn.dial(e, 'initial', _wn.ist(d, '15:05')) <> 'ok' and _wn.gate(e, _wn.ist(d, '16:01')) = 'ok'
    and _wn.last_reply(e) like 'bklist%' and _wn.last_reply(e) not like 'bkopt%', _wn.last_reply(e) || q::text);
  perform _wn.quiet();

  -- B7: a press while the bot writes is the newer word; one before it began is not
  foreach k in array array['while', 'before'] loop
    d := d + 4; n := n + 1; f := 'B7/' || k; e := _wn.warm_on('wt-t15' || n, '15' || (100 + n), d);
    if k = 'before' then perform _wn.late_btn(e, 'yes', _wn.sec(d, 39, 30), _wn.sec(d, 39, 30), press); perform _wn.send_all(_wn.sec(d, 39, 31)); end if;
    perform _wn.say(e, 'where is the office?', _wn.at(d, 40));
    perform _wn.item(e, _wn.wish_item('call me after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.sec(d, 40, 2));
    it := _wn.claim(_wn.sec(d, 40, 10)) -> 'items' -> 0;
    perform _wn.ok(s, f || '/claimed', it is not null);
    if k = 'while' then perform _wn.late_btn(e, 'yes', _wn.sec(d, 40, 12), _wn.sec(d, 40, 12), press); perform _wn.send_all(_wn.sec(d, 40, 12)); end if;
    q := _wn.settle(it, 'again', jsonb_build_object('xpp', false, 'when', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00'))), _wn.sec(d, 40, 16)); perform _wn.send_all(_wn.sec(d, 40, 16));
    if k = 'while' then
      perform _wn.ok(s, f, _wn.gate(e, _wn.sec(d, 40, 17)) = 'ok' and _wn.dial(e, 'initial', _wn.sec(d, 40, 17)) = 'ok' and _wn.last_reply(e) = 'tap_calling'
        and _wn.all_replies(e) = 1 and (_wn.thread(e)).tap_outcome = 'stamped', q::text || _wn.last_reply(e) || _wn.all_replies(e));
    else
      perform _wn.ok(s, f, _wn.gate(e, _wn.sec(d, 40, 17)) = 'wa_deferred' and _wn.last_reply(e) like 'bkopth%', q::text || _wn.last_reply(e));
    end if;
    perform _wn.quiet();
  end loop;
end;
$$;
-- ═════════════════════════════════════════════════════════════════════
-- T16 (N112) a second "no" after a press; a named exact time while the team is in the chat; the call the team booked
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T16_N112'; e uuid; b uuid; d integer := 1900; n integer := 0; q jsonb; k text; r text; m boolean; f text; at17 timestamptz;
  press constant jsonb := '{"tap":true,"label":"Call me now"}';
begin
  -- F1: "Not interested", then "Call me now" (or the team books), then "Not interested" again: we say "we won't call you",
  -- so no call goes out. A press after that frees it again.
  foreach r in array array['press', 'team_books'] loop foreach k in array array['ten_minutes', 'three_seconds'] loop
    d := d + 4; n := n + 1; f := concat_ws('/', 'F1', r, k); at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t16' || n, '16' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.ok(s, f || '/first_no', _wn.gate(e, at17, 'scheduled') = 'wa_declined', _wn.gate(e, at17, 'scheduled'));
    if r = 'press' then
      perform _wn.late_btn(e, 'yes', _wn.sec(d, 30, 0), _wn.sec(d, 30, 5), press); perform _wn.send_all(_wn.sec(d, 30, 5));
    else
      at17 := _wn.ist(d, '18:00');
      q := screening_v2.schedule_phone_appointment(e, at17, _wn.ist(d, '18:30'), 'hr_manual', _wn.actor(), (_wn.live(e)).version, _wn.sec(d, 30, 5));
      perform _wn.ok(s, f || '/moved', q ->> 'status' = 'ok', q::text);
    end if;
    perform _wn.ok(s, f || '/freed', _wn.gate(e, at17, 'scheduled') = 'ok' and not screening_v2.whatsapp_said_no(e), _wn.gate(e, at17, 'scheduled'));
    if k = 'ten_minutes' then q := _wn.late_btn(e, 'no', _wn.at(d, 40), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
    else q := _wn.late_btn(e, 'no', _wn.sec(d, 30, 3), _wn.sec(d, 30, 8)); perform _wn.send_all(_wn.sec(d, 30, 8)); end if;
    perform _wn.ok(s, f || '/told_again', _wn.last_reply(e) = 'not_interested' and _wn.replies(e, 'not_interested') = 2, q::text || _wn.last_reply(e));
    perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'wa_declined' and _wn.dial(e, 'scheduled', at17) <> 'ok' and screening_v2.whatsapp_said_no(e),
      _wn.gate(e, at17, 'scheduled') || ' ' || _wn.dial(e, 'scheduled', at17));
    perform _wn.late_btn(e, 'yes', _wn.at(d, 60), _wn.at(d, 60), press); perform _wn.send_all(_wn.at(d, 60));
    perform _wn.ok(s, f || '/newer_press', _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.last_reply(e) = 'tap_booked', _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
    perform _wn.quiet();
  end loop; end loop;

  -- F1, natural chat off: the second "no" is silent and stamps nothing, as today
  d := d + 4; n := n + 1; at17 := _wn.ist(d, '17:00'); e := _wn.warm('wt-t16' || n, '16' || (100 + n), _wn.at(d, 0));
  perform _wn.on(false); perform _wn.book(true); perform _wn.tap(true); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
  perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
  perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
  q := to_jsonb(_wn.thread(e)) - array['last_inbound_at', 'last_activity_at', 'updated_at'];
  perform _wn.late_btn(e, 'no', _wn.at(d, 40), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
  perform _wn.ok(s, 'F1/off/as_today', _wn.replies(e, 'not_interested') = 1 and _wn.gate(e, at17, 'scheduled') = 'ok'
    and (_wn.thread(e)).answer_at = _wn.at(d, 20) and q ->> 'closed_at' is not distinct from to_jsonb(_wn.thread(e)) ->> 'closed_at', _wn.gate(e, at17, 'scheduled'));
  perform _wn.quiet();

  -- F2: a colleague holds the chat. A named exact time is kept as "after 6" is: no call before it, no reply from the bot
  foreach k in array array['strict', 'everyday', 'after', 'times_off', 'booked', 'not_quiet_any_more'] loop
    d := d + 4; n := n + 1; f := 'F2/' || k; e := _wn.warm_on('wt-t16' || n, '16' || (100 + n), d);
    if k = 'times_off' then perform _wn.times(false); end if;
    if k = 'booked' then perform _wn.booked(e, _wn.ist(d, '17:00'), 'hr_manual', _wn.at(d, 5)); end if;
    update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, case when k = 'not_quiet_any_more' then 39 else 120 end), needs_team = false where id = _wn.tid(e);
    if k = 'everyday' then q := _wn.whens(e, '6', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00'))), _wn.at(d, 40));
    elsif k = 'after' then q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 40));
    else q := _wn.item(e, jsonb_build_object('text', 'call me at 6 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
           'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00')))), _wn.at(d, 40)); end if;
    perform _wn.send_all(_wn.at(d, 40));
    if k = 'not_quiet_any_more' then
      perform _wn.ok(s, f, _wn.last_reply(e) like 'bkask%' and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred', _wn.last_reply(e));
    else
      perform _wn.ok(s, f || '/team_answers', _wn.all_replies(e) = 0 and (_wn.thread(e)).needs_team and _wn.appts(e) = case when k = 'booked' then 1 else 0 end, q::text);
      if k = 'times_off' then
        perform _wn.ok(s, f, (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.at(d, 50)) = 'ok', _wn.gate(e, _wn.at(d, 50)));
      elsif k = 'booked' then
        perform _wn.ok(s, f, (_wn.thread(e)).deferred_until is null and _wn.gate(e, _wn.ist(d, '17:00'), 'scheduled') = 'ok', _wn.gate(e, _wn.ist(d, '17:00'), 'scheduled'));
      else
        perform _wn.ok(s, f, _wn.gate(e, _wn.at(d, 50)) = 'wa_deferred' and _wn.dial(e, 'initial', _wn.at(d, 50)) <> 'ok'
          and _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '18:01')) = 'ok', _wn.gate(e, _wn.at(d, 50)));
      end if;
    end if;
    perform _wn.quiet();
  end loop;

  -- F2 with two applications, a colleague in one of them: both calls wait
  foreach k in array array['strict', 'everyday'] loop
    d := d + 5; n := n + 1; f := 'F2/two_roles/' || k; e := _wn.warm_on('wt-t16' || n, '16' || (100 + n), d); perform _wn.titled(e, 'Sales Associate');
    b := _wn.second(e, 'wt-t16b' || k, 'Support Associate', _wn.at(d, 1));
    update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, 100) where id = _wn.tid(b);
    if k = 'everyday' then q := _wn.whens(e, 'call at 6', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00'))), _wn.at(d, 10));
    else q := _wn.item(e, jsonb_build_object('text', 'call me at 6 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
           'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d, '18:00')))), _wn.at(d, 10)); end if;
    perform _wn.ok(s, f, _wn.gate(e, _wn.ist(d, '17:59')) = 'wa_deferred' and _wn.gate(b, _wn.ist(d, '17:59')) = 'wa_deferred' and _wn.all_replies(e) + _wn.all_replies(b) = 0,
      _wn.gate(e, _wn.ist(d, '17:59')) || _wn.gate(b, _wn.ist(d, '17:59')) || q::text);
    perform _wn.quiet();
  end loop;

  -- N80: the claim tells the chat that our team set the time; a call they booked on WhatsApp is not that
  foreach k in array array['hr_manual', 'candidate_whatsapp', 'none'] loop
    d := d + 4; n := n + 1; e := _wn.warm_on('wt-t16' || n, '16' || (100 + n), d);
    if k <> 'none' then perform _wn.booked(e, _wn.ist(d, '17:00'), k, _wn.at(d, 5)); end if;
    perform _wn.say(e, 'what is the work about?', _wn.at(d, 10));
    q := _wn.claim(_wn.at(d, 15)) -> 'items' -> 0;
    perform _wn.ok(s, 'team_call/claim/' || k, (q ->> 'team_call')::boolean = (k = 'hr_manual'), q::text);
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T17 (N112, item 6) our "I don't have that detail" line offers more about the role: a "no" to it is a goodbye
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T17_N112_no_detail'; e uuid; d integer := 2200; n integer := 0; q jsonb; i jsonb; x text; w text; b text; at0 timestamptz;
begin
  foreach x in array array['I can tell you more about the role.',
                           'I can tell you more about the role or set a time for the call.',
                           'You can ask me anything else about the role.',
                           'You can ask me about the work or the location.',
                           'You can ask me about the work.',
                           'You can ask me about the location.',
                           'Main role ke baare mein aur bata sakti hoon.',
                           'Main role ke baare mein aur bata sakti hoon, ya call ka time set kar sakti hoon.',
                           'Aap role ke baare mein kuch aur pooch sakte hain.',
                           'Aap kaam ya location ke baare mein pooch sakte hain.',
                           'Aap kaam ke baare mein pooch sakte hain.',
                           'Aap location ke baare mein pooch sakte hain.'] loop
    n := n + 1; b := case when n in (1, 2) then 'I don''t have that detail here. ' when n < 7 then 'That one I don''t know either. '
                          when n in (7, 8) then 'Yeh detail mere paas nahi hai. ' else 'Yeh bhi mujhe nahi pata. ' end || x;
    perform _wn.ok(s, 'form/' || x, screening_v2.whatsapp_natural_else_form(b) and screening_v2.whatsapp_natural_else_form(b || e' \n')
      and screening_v2.whatsapp_natural_kind('reply', null, 'chat', 'en', b) = 'chat_q' and screening_v2.whatsapp_natural_kind('reply', null, 'handoff', 'en', b) is null, b);
    perform _wn.ok(s, 'form/not_at_the_end/' || x, not screening_v2.whatsapp_natural_else_form(b || ' Work starts at 9.')
      and screening_v2.whatsapp_natural_kind('reply', null, 'chat', 'en', b || ' Work starts at 9.') is null);

    -- Christy, cold, nothing answered yet: the "no" is no "not interested"; "yes" is for the chat; STOP and plain words as ever
    d := d + 4; e := _wn.cold('wt-t17c' || n, '17' || (200 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.send_all(_wn.at(d, 0));
    perform _wn.say(e, 'is there a cab facility?', _wn.at(d, 5)); i := _wn.claim(_wn.at(d, 6)) -> 'items' -> 0;
    perform _wn.settle(i, 'chat', jsonb_build_object('kind', 'reply', 'text', b), _wn.at(d, 6)); perform _wn.send_all(_wn.at(d, 6));
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/no/' || x, q -> 'r' -> 'actions' ? 'nat_bye' and q -> 'w' -> 'threads' -> 0 ->> 'answer' is null
      and q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' is null, q::text);
    q := _wn.try(e, _wn.word('yes'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/yes_is_for_the_chat/' || x, q -> 'r' -> 'actions' ? 'chat' and q -> 'w' -> 'threads' -> 0 ->> 'answer' is null, q::text);
    q := _wn.try(e, _wn.word('ok'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/ok_is_no_consent/' || x, q -> 'w' -> 'threads' -> 0 ->> 'answer' is null and q -> 'r' -> 'actions' ? 'nat_call', q::text);
    q := _wn.try(e, _wn.word('want'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/call_me_consents/' || x, q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'yes', q::text);
    q := _wn.try(e, _wn.word('notint'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/not_interested_closes/' || x, q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is not null, q::text);
    q := _wn.try(e, _wn.word('stop'), _wn.at(d, 7));
    perform _wn.ok(s, 'christy/stop/' || x, q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is not null, q::text);
    perform _wn.quiet();

    -- Lexy: the same, and the invitation stays open
    d := d + 4; e := _wn.lexy('wt-t17l' || n, '17' || (300 + n), _wn.at(d, 0)); perform _wn.send_all(_wn.at(d, 0));
    perform _wn.say(e, 'is there a cab facility?', _wn.at(d, 5)); i := _wn.lclaim(_wn.at(d, 6)) -> 'items' -> 0;
    perform _wn.settle(i, 'lexy', jsonb_build_object('kind', 'unknown', 'text', b, 'topic', 'cab', 'fixed', false), _wn.at(d, 6)); perform _wn.send_all(_wn.at(d, 6));
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 7));
    perform _wn.ok(s, 'lexy/no/' || x, q -> 'r' -> 'actions' ? 'nat_bye' and q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' is null
      and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' is null, q::text);
    perform _wn.quiet();
  end loop;

  -- the short first line alone offers nothing: a "no" is asked as before, and closes nothing
  d := d + 4; e := _wn.cold('wt-t17short', '17400', _wn.at(d, 0)); perform _wn.send_all(_wn.at(d, 0));
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 5), 'I don''t have that detail here.');
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 6));
  perform _wn.ok(s, 'short/no_asks', q -> 'r' -> 'actions' ? 'nat_confirm' and q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null, q::text);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T18 (N112, item 7) a typed "no" after "Not interested" and a later press or booking: the call can go out, so we ask
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T18_N112_typed_no'; e uuid; d integer := 2400; n integer := 0; q jsonb; r text; w text; k text; f text; at17 timestamptz; t jsonb;
  press constant jsonb := '{"tap":true,"label":"Call me now"}';
begin
  foreach r in array array['press', 'team_books'] loop foreach w in array array['no', 'notint'] loop
    foreach k in array array['yes', 'notint', 'tap_no', 'no', 'want', 'silence', 'press'] loop
      d := d + 4; n := n + 1; f := concat_ws('/', r, w, k); at17 := _wn.ist(d, '17:00');
      e := _wn.warm_on('wt-t18' || n, '18' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
      perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
      if r = 'press' then
        perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
      else
        at17 := _wn.ist(d, '18:00');
        perform screening_v2.schedule_phone_appointment(e, at17, _wn.ist(d, '18:30'), 'hr_manual', _wn.actor(), (_wn.live(e)).version, _wn.at(d, 30));
      end if;
      perform _wn.ok(s, f || '/freed', _wn.gate(e, at17, 'scheduled') = 'ok', _wn.gate(e, at17, 'scheduled'));
      q := _wn.item(e, _wn.word(w), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
      perform _wn.ok(s, f || '/asked', _wn.last_reply(e) = 'confirm_no' and _wn.gate(e, at17, 'scheduled') = 'wa_confirm'
        and _wn.dial(e, 'scheduled', at17) <> 'ok' and _wn.appts(e) = case r when 'press' then 1 else 2 end, q::text || _wn.gate(e, at17, 'scheduled'));
      if k = 'silence' then
        perform screening_v2.whatsapp_natural_expire(_wn.at(d + 3, 0));
        perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') <> 'ok' and _wn.dial(e, 'scheduled', at17) <> 'ok', _wn.gate(e, at17, 'scheduled'));
      elsif k = 'press' then
        perform _wn.late_btn(e, 'yes', _wn.at(d, 50), _wn.at(d, 50), press); perform _wn.send_all(_wn.at(d, 50));
        perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.last_reply(e) = 'tap_booked', _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
      else
        if k = 'tap_no' then q := _wn.late_btn(e, 'no', _wn.at(d, 50), _wn.at(d, 50)); else q := _wn.item(e, _wn.word(k), _wn.at(d, 50)); end if;
        perform _wn.send_all(_wn.at(d, 50));
        if k in ('yes', 'notint', 'tap_no') then
          perform _wn.ok(s, f, _wn.last_reply(e) = 'not_interested' and _wn.gate(e, at17, 'scheduled') = 'wa_declined'
            and _wn.dial(e, 'scheduled', at17) <> 'ok' and screening_v2.whatsapp_said_no(e), q::text || _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
          -- now nothing can go out: a third "not interested" gets no answer
          perform _wn.item(e, _wn.word('notint'), _wn.at(d, 60)); perform _wn.send_all(_wn.at(d, 60));
          perform _wn.ok(s, f || '/then_silent', _wn.replies(e, 'confirm_no') = 1 and _wn.replies(e, 'not_interested') = 2 and _wn.gate(e, at17, 'scheduled') = 'wa_declined'
            and (_wn.thread(e)).pending_confirm is null);
          -- and a press after that is a new wish
          perform _wn.late_btn(e, 'yes', _wn.at(d, 70), _wn.at(d, 70), press); perform _wn.send_all(_wn.at(d, 70));
          perform _wn.ok(s, f || '/newer_press', _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.last_reply(e) = 'tap_booked', _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
        else
          perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.last_reply(e) = 'nat_still' and not screening_v2.whatsapp_said_no(e),
            q::text || _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
        end if;
      end if;
      perform _wn.quiet();
    end loop;
  end loop; end loop;

  -- nothing can go out: silence, as before (warm after "Not interested", cold closed, the call done)
  foreach r in array array['warm', 'cold', 'done'] loop foreach w in array array['no', 'notint'] loop
    d := d + 4; n := n + 1; f := concat_ws('/', 'silent', r, w); at17 := _wn.ist(d, '17:00');
    if r = 'cold' then
      e := _wn.cold('wt-t18' || n, '18' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.times(true); perform _wn.send_all(_wn.at(d, 0));
    else
      e := _wn.warm_on('wt-t18' || n, '18' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    end if;
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    if r = 'done' then
      perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
      update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 35) where id = e;
    end if;
    n := n + 0; t := to_jsonb(_wn.all_replies(e));
    q := _wn.item(e, _wn.word(w), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
    perform _wn.ok(s, f, to_jsonb(_wn.all_replies(e)) = t and (_wn.thread(e)).pending_confirm is null, q::text || _wn.last_reply(e));
    perform _wn.quiet();
  end loop; end loop;

  -- item 6 goes first: "no" to "anything else?" is a goodbye, also after the press; the words "not interested" are asked about
  foreach r in array array['Five days. Anything else I can help with?', 'I don''t have that detail here. I can tell you more about the role.'] loop
    d := d + 4; n := n + 1; at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t18' || n, '18' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
    perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 35), r);
    q := _wn.try(e, _wn.word('notint'), _wn.at(d, 40));
    perform _wn.ok(s, 'else_first/not_interested/' || r, q -> 'r' -> 'actions' ? 'nat_confirm' and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' = 'no', q::text);
    q := _wn.item(e, _wn.word('no'), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
    perform _wn.ok(s, 'else_first/no/' || r, _wn.last_reply(e) = 'nat_bye' and _wn.gate(e, at17, 'scheduled') = 'ok' and (_wn.thread(e)).pending_confirm is null,
      q::text || _wn.gate(e, at17, 'scheduled'));
    perform _wn.quiet();
    -- the other order: our question is open, then the chat answers something and offers more. "No" is the goodbye, and the
    -- question still holds the call
    d := d + 4; n := n + 1; at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t18' || n, '18' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
    perform _wn.item(e, _wn.word('notint'), _wn.at(d, 35)); perform _wn.send_all(_wn.at(d, 35));
    perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 38), r);
    q := _wn.item(e, _wn.word('no'), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
    perform _wn.ok(s, 'question_first/no/' || r, _wn.last_reply(e) = 'nat_bye' and _wn.gate(e, at17, 'scheduled') = 'wa_confirm' and _wn.dial(e, 'scheduled', at17) <> 'ok',
      q::text || _wn.last_reply(e) || _wn.gate(e, at17, 'scheduled'));
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T19 (N128) after a "no" whose call was freed: true sentences, the newest "no" counts, and the team is told
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T19_N128_second_no'; e uuid; e2 uuid; d integer := 2800; n integer := 0; q jsonb; r text; w text; k text; f text; at17 timestamptz; h boolean;
  press constant jsonb := '{"tap":true,"label":"Call me now"}';
begin
  -- B2-1: the call goes out, so "call me" is not answered with "I can't call you", and the next "no" is asked about
  foreach r in array array['press', 'team_books'] loop
    d := d + 4; n := n + 1; f := 'B2-1/' || r; at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t19' || n, '19' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    -- before anything freed it: the call is off, and both answers are as before
    q := _wn.try(e, _wn.word('want'), _wn.at(d, 25));
    perform _wn.ok(s, f || '/off_none', q::text like '%nat_none%', q::text);
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 25));
    perform _wn.ok(s, f || '/off_silent', q -> 'r' -> 'actions' ? 'nat_quiet' and (q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm') is null, q::text);
    if r = 'press' then perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
    else perform screening_v2.schedule_phone_appointment(e, at17, _wn.ist(d, '17:30'), 'hr_manual', _wn.actor(), (_wn.live(e)).version, _wn.at(d, 30)); end if;
    perform _wn.ok(s, f || '/freed', _wn.gate(e, at17, 'scheduled') = 'ok', _wn.gate(e, at17, 'scheduled'));
    q := _wn.item(e, _wn.word('want'), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
    perform _wn.ok(s, f || '/call_me', _wn.last_reply(e) = 'tap_booked' and _wn.gate(e, at17, 'scheduled') = 'ok', _wn.last_reply(e) || q::text);
    q := _wn.item(e, _wn.word('no'), _wn.at(d, 50)); perform _wn.send_all(_wn.at(d, 50));
    perform _wn.ok(s, f || '/no_asks', _wn.last_reply(e) = 'confirm_no' and _wn.gate(e, at17, 'scheduled') = 'wa_confirm'
      and _wn.dial(e, 'scheduled', at17) <> 'ok', _wn.last_reply(e) || _wn.gate(e, at17, 'scheduled') || q::text);
    perform _wn.quiet();
  end loop;

  -- B2-2: a press from before the second "no" that arrives after it changes nothing; a newer one does
  foreach k in array array['tap', 'typed'] loop
    d := d + 4; n := n + 1; f := 'B2-2/' || k; at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t19' || n, '19' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
    if k = 'typed' then perform _wn.item(e, _wn.word('notint'), _wn.at(d, 35)); perform _wn.send_all(_wn.at(d, 35)); q := _wn.item(e, _wn.word('yes'), _wn.at(d, 40));
    else q := _wn.late_btn(e, 'no', _wn.at(d, 40), _wn.at(d, 40)); end if;
    perform _wn.send_all(_wn.at(d, 40));
    perform _wn.ok(s, f || '/off', _wn.gate(e, at17, 'scheduled') = 'wa_declined' and (_wn.thread(e)).answer_at = _wn.at(d, 40), _wn.gate(e, at17, 'scheduled') || (_wn.thread(e)).answer_at);
    q := _wn.late_btn(e, 'yes', _wn.at(d, 39), _wn.at(d, 42), press); perform _wn.send_all(_wn.at(d, 42));
    perform _wn.ok(s, f || '/older_press', _wn.gate(e, at17, 'scheduled') = 'wa_declined' and _wn.dial(e, 'scheduled', at17) <> 'ok'
      and _wn.last_reply(e) <> 'tap_booked', _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e) || q::text);
    perform _wn.late_btn(e, 'yes', _wn.at(d, 45), _wn.at(d, 46), press); perform _wn.send_all(_wn.at(d, 46));
    perform _wn.ok(s, f || '/newer_press', _wn.gate(e, at17, 'scheduled') = 'ok' and _wn.last_reply(e) = 'tap_booked', _wn.gate(e, at17, 'scheduled') || _wn.last_reply(e));
    -- an older "no" that arrives late never moves the clock back
    perform _wn.late_btn(e, 'no', _wn.at(d, 10), _wn.at(d, 47));
    perform _wn.ok(s, f || '/older_no', (_wn.thread(e)).answer_at = _wn.at(d, 40), (_wn.thread(e)).answer_at::text);
    perform _wn.quiet();
  end loop;
  -- an open STOP question is not answered by "Not interested": it stays open
  d := d + 4; n := n + 1; at17 := _wn.ist(d, '17:00');
  e := _wn.warm_on('wt-t19' || n, '19' || (100 + n), d); perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
  perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
  perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
  perform _wn.item(e, _wn.word('stopish'), _wn.at(d, 35)); perform _wn.send_all(_wn.at(d, 35));
  perform _wn.ok(s, 'stop_question/open', (_wn.thread(e)).pending_confirm = 'stop', (_wn.thread(e)).pending_confirm);
  perform _wn.late_btn(e, 'no', _wn.at(d, 40), _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
  perform _wn.ok(s, 'stop_question/stays', (_wn.thread(e)).pending_confirm = 'stop' and _wn.gate(e, at17, 'scheduled') <> 'ok', coalesce((_wn.thread(e)).pending_confirm, '-') || _wn.gate(e, at17, 'scheduled'));
  perform _wn.quiet();

  -- B2-4: the second "no" tells the team what the first one does: the phone is ringing, or a cycle stays open and refused
  foreach r in array array['ringing', 'new_cycle', 'nothing_open'] loop foreach k in array array['tap', 'typed'] loop
    continue when r = 'nothing_open' and k = 'typed';   -- nothing is asked then (T18)
    d := d + 4; n := n + 1; f := concat_ws('/', 'B2-4', r, k); at17 := _wn.ist(d, '17:00');
    e := _wn.warm_on('wt-t19' || n, '19' || (100 + n), d);
    if r = 'ringing' then perform _wn.booked(e, _wn.ist(d, '10:00'), 'hr_manual', _wn.at(d, 5)); end if;
    perform _wn.late_btn(e, 'no', _wn.at(d, 20), _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20)); e2 := e;
    if r = 'ringing' then
      perform _wn.late_btn(e, 'yes', _wn.at(d, 30), _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
    elsif r = 'new_cycle' then
      e2 := _wn.eng(_wn.link_of(e), 'eligible', 2); update screening_v2.phone_engagements set created_at = _wn.at(d, 30) where id = e2;
    end if;
    if k = 'typed' then perform _wn.item(e2, _wn.word('notint'), _wn.at(d, 50)); perform _wn.send_all(_wn.at(d, 50)); end if;
    if r = 'ringing' then
      update screening_v2.phone_engagements set state = 'dialing' where id = e; perform _wn.attempt(e, _wn.at(d, 54), 'ringing', null, false, _wn.at(d, 57));
    end if;
    update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
    if k = 'tap' then q := _wn.late_btn(e2, 'no', _wn.at(d, 55), _wn.at(d, 55)); else q := _wn.item(e2, _wn.word('yes'), _wn.at(d, 55)); end if;
    perform _wn.send_all(_wn.at(d, 55));
    perform _wn.ok(s, f, _wn.last_reply(e) = 'not_interested' and (_wn.thread(e)).needs_team = (r <> 'nothing_open')
      and (r = 'nothing_open' or screening_v2.whatsapp_said_no(e2)), _wn.last_reply(e) || (_wn.thread(e)).needs_team || q::text);
    perform _wn.quiet();
  end loop; end loop;

  -- F3: "in a meeting, 3 to 4": the buttons of that hour, and an ordinary call only after it; the button they press is kept
  foreach k in array array['route', 'burst'] loop
    d := d + 4; n := n + 1; f := 'F3/' || k; e := _wn.warm_on('wt-t19' || n, '19' || (100 + n), d);
    q := _wn.win(_wn.ist(d, '15:00'), _wn.ist(d, '16:00')) || jsonb_build_object('hold', _wn.s12(_wn.ist(d, '16:00')));
    if k = 'burst' then
      h := screening_v2.whatsapp_natural_when_hold(_wn.tid(e), q, _wn.at(d, 20)); -- _wn.thread is stable: a statement of its own
      perform _wn.ok(s, f || '/hold', h and (_wn.thread(e)).deferred_until = _wn.ist(d, '16:00'), concat_ws(' ', h, (_wn.thread(e)).deferred_until));
    else
      q := _wn.whens(e, 'in a meeting, 3 to 4', q, _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
      perform _wn.ok(s, f || '/buttons', _wn.last_reply(e) like 'bkopth\_01500\_%\_01500\_01530', _wn.last_reply(e));
      perform _wn.ok(s, f || '/hold', _wn.gate(e, _wn.ist(d, '15:30')) = 'wa_deferred' and _wn.gate(e, _wn.ist(d, '16:00')) = 'ok', _wn.gate(e, _wn.ist(d, '15:30')) || _wn.gate(e, _wn.ist(d, '16:00')));
      perform _wn.at_btn(e, _wn.ist(d, '15:00'), _wn.at(d, 25)); perform _wn.send_all(_wn.at(d, 25));
      perform _wn.ok(s, f || '/pressed', _wn.gate(e, _wn.ist(d, '15:00'), 'scheduled') = 'ok' and (_wn.live(e)).starts_at = _wn.ist(d, '15:00') and (_wn.thread(e)).deferred_until is null, _wn.gate(e, _wn.ist(d, '15:00'), 'scheduled'));
    end if;
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T10 (release C) "Hinglish replies": its switch, the language of a chat, N50
-- ═════════════════════════════════════════════════════════════════════
create function _wn.hi(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set natural_hinglish_on = p_on where control_key = 'default';
$$;
create function _wn.voice_of(p_eng uuid) returns text language sql stable as $$
  select m.voice from screening_v2.whatsapp_messages m where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply'
   order by m.created_at desc, m.id desc limit 1;
$$;
-- One message of theirs, with the 24-hour window it opens: without it our question would not be sent.
create function _wn.typed(p_eng uuid, p_text text, p_at timestamptz, p_kind text default 'text') returns void language sql as $$
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at) values (_wn.tid(p_eng), 'in', p_kind, p_text, p_at);
  update screening_v2.whatsapp_threads set last_inbound_at = p_at where id = _wn.tid(p_eng);
$$;

call _wn.count_rows();
do $$
declare
  s text := 'T10_N47_hinglish';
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

-- ═════════════════════════════════════════════════════════════════════
-- T11 (release C, N70) the approved AI line in front of a fixed text
-- ═════════════════════════════════════════════════════════════════════
create function _wn.led(p_item jsonb, p_fn text, p_args jsonb, p_now timestamptz, p_lead text default 'I am the line.') returns jsonb language sql as $$
  select screening_v2.whatsapp_natural_settle_led((p_item ->> 'thread_id')::uuid, (p_item ->> 'claimed_at')::timestamptz, p_fn, p_args, p_lead, p_now);
$$;
-- The replies of a thread since a moment, as code:led:stored words.
create function _wn.sent(p_eng uuid, p_from timestamptz) returns text language sql stable as $$
  select coalesce(string_agg(m.reply_code || ':' || m.led || ':' || coalesce(c.body, '-'), '|' order by m.created_at, m.id), '')
    from screening_v2.whatsapp_messages m left join screening_v2.whatsapp_chat_messages c on c.id = m.chat_message_id
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply' and m.created_at >= p_from;
$$;
create function _wn.ask(p_eng uuid, p_text text, p_at timestamptz) returns void language sql as $$
  select _wn.item(p_eng, jsonb_build_object('text', p_text, 'class', 'other', 'nat', '{"v":1}'::jsonb), p_at);
$$;

call _wn.count_rows();
do $$
declare
  s text := 'T11_N70_ai_line';
  e uuid;
  j jsonb;
  r jsonb;
  v text;
  n integer;
  v_nat boolean;
  d integer := 3;
begin
  perform _wn.quiet();
  foreach v_nat in array array[true, false] loop
    v := case when v_nat then 'on/' else 'off/' end;

    -- Christy: a question to confirm. The state is that of the plain settle, one row, one message for the sender
    d := d + 1;
    e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
    perform _wn.on(v_nat);
    perform _wn.ask(e, 'are you a bot? leave me alone', _wn.at(d, 1));
    j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
    perform _wn.ok(s, v || 'claimed', j ->> 'thread_id' = _wn.tid(e)::text, j::text);
    r := _wn.led(j, 'chat', '{"kind":"confirm","action":"stop"}', _wn.at(d, 5));
    perform _wn.ok(s, v || 'confirm', r ->> 'status' = 'ok' and (r ->> 'led')::boolean and _wn.sent(e, _wn.at(d, 5)) = 'confirm_stop:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 5)));
    -- today's rule for a STOP the model proposes: two buttons and no state
    perform _wn.ok(s, v || 'confirm_state', (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).opted_out_at is null);
    r := screening_v2.whatsapp_claim(_wn.at(d, 5), 20);
    perform _wn.ok(s, v || 'one_message', (select count(*) = 1 and bool_and(x ->> 'reply_code' = 'confirm_stop' and x ->> 'text' = 'I am the line.')
                                             from jsonb_array_elements(r -> 'items') x where x ->> 'thread_id' = _wn.tid(e)::text), r::text);
    update screening_v2.whatsapp_messages set status = 'sent', sent_at = _wn.at(d, 5) + interval '2 seconds' where thread_id = _wn.tid(e) and status = 'sending';

    -- the next turn reads both parts, in their order; the staff view has one message with the code and the line
    perform _wn.ask(e, 'where is the job?', _wn.at(d, 7));
    j := _wn.claim(_wn.at(d, 11)) -> 'items' -> 0;
    select string_agg(coalesce(h ->> 'code', h ->> 'text'), '|' order by o) into v from jsonb_array_elements(j -> 'chat') with ordinality x(h, o) where h ->> 'from' = 'christy' and h ->> 'kind' <> 'template';
    perform _wn.ok(s, v_nat || '/history', v = 'I am the line.|confirm_stop', j::text);
    v := case when v_nat then 'on/' else 'off/' end;
    r := screening_v2.whatsapp_thread_messages(_wn.tid(e));
    perform _wn.ok(s, v || 'panel', (select count(*) = 1 from jsonb_array_elements(r) x where x ->> 'code' = 'confirm_stop' and x ->> 'text' = 'I am the line.')
      and (select count(*) = 0 from jsonb_array_elements(r) x where x ->> 'code' = 'chat'), r::text);

    -- after STOP nothing goes, the line neither
    update screening_v2.whatsapp_threads set opted_out_at = _wn.at(d, 11) where id = _wn.tid(e);
    r := _wn.led(j, 'chat', '{"kind":"confirm","action":"no"}', _wn.at(d, 12));
    perform _wn.ok(s, v || 'after_stop', _wn.sent(e, _wn.at(d, 12)) = '', r::text || _wn.sent(e, _wn.at(d, 12)));

    -- Lexy
    d := d + 1;
    e := _wn.lexy('wnai' || d, (82000 + d)::text, _wn.at(d));
    perform _wn.ask(e, 'are you a bot? not interested', _wn.at(d, 1));
    j := _wn.lclaim(_wn.at(d, 5)) -> 'items' -> 0;
    r := _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 5));
    perform _wn.ok(s, v || 'lexy', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 5)) = 'lexy_confirm_no:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 5)));
    perform _wn.send_all(_wn.at(d, 5) + interval '2 seconds');
    perform _wn.ask(e, 'where is the job?', _wn.at(d, 7));
    j := _wn.lclaim(_wn.at(d, 11)) -> 'items' -> 0;
    select string_agg(coalesce(h ->> 'code', h ->> 'text'), '|' order by o) into v from jsonb_array_elements(j -> 'chat') with ordinality x(h, o) where h ->> 'from' = 'lexy' and h ->> 'kind' <> 'template';
    perform _wn.ok(s, v_nat || '/lexy_history', v = 'I am the line.|lexy_confirm_no', j::text);
    v := case when v_nat then 'on/' else 'off/' end;

    -- a turn that is not ours any more, and requests that are no requests
    r := _wn.led(jsonb_build_object('thread_id', _wn.tid(e), 'claimed_at', _wn.at(d, 9)), 'chat', '{"kind":"confirm","action":"no"}', _wn.at(d, 12));
    perform _wn.ok(s, v || 'wrong_bot', r ->> 'status' = 'invalid_request' and _wn.sent(e, _wn.at(d, 12)) = '', r::text);
    select count(*) into n from screening_v2.whatsapp_chat_messages where thread_id = _wn.tid(e);
    foreach r in array array[_wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), ' '), _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), null),
                             _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), repeat('x', 301)), _wn.led(j, 'tap', '{}', _wn.at(d, 12)), _wn.led(j, 'finish', '{}', _wn.at(d, 12))] loop
      perform _wn.ok(s, v || 'invalid', r ->> 'status' = 'invalid_request' and n = (select count(*) from screening_v2.whatsapp_chat_messages where thread_id = _wn.tid(e)), r::text);
    end loop;
  end loop;

  -- natural chat: superseded puts nothing in front of anything; asking again; a ringing phone gets the line alone
  perform _wn.on(true);
  d := d + 1;
  e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
  perform _wn.ask(e, 'are you a bot? ok call me', _wn.at(d, 1));
  j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.ask(e, 'hello?', _wn.at(d, 6));
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 7));
  perform _wn.ok(s, 'superseded', r ->> 'status' = 'superseded' and _wn.sent(e, _wn.at(d, 7)) = '', r::text);
  j := _wn.claim(_wn.at(d, 12)) -> 'items' -> 0;
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 13));
  perform _wn.ok(s, 'again', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 13)) like 'nat\_%:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 13)));

  d := d + 1;
  e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
  perform _wn.ask(e, 'are you a bot? ok call me', _wn.at(d, 1));
  j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.attempt(e, _wn.at(d, 5), 'ringing', null, false, _wn.at(d, 10));
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 6));
  perform _wn.ok(s, 'ringing', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 6)) = 'chat:false:I am the line.', r::text || _wn.sent(e, _wn.at(d, 6)));

  perform _wn.ok(s, 'grants', not exists (
    select 1 from pg_proc p join pg_namespace x on x.oid = p.pronamespace, unnest(array['anon', 'authenticated']) who
     where x.nspname = 'screening_v2' and p.proname like 'whatsapp\_%' and has_function_privilege(who, p.oid, 'execute')));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T12 (N81, no switch) "Not interested": no call planned or booked before it goes out, whoever booked it
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T12_N81_said_no'; e uuid; v uuid; d integer := 700; n integer := 0; q jsonb; src text; k text; m boolean; b boolean; f text; at17 timestamptz;
begin
  foreach b in array array[true, false] loop foreach m in array array[false, true] loop
    foreach src in array array['candidate_voice', 'hr_manual', 'none'] loop
      foreach k in array array['stays', 'press', 'press_refused', 'team_books', 'voice_books', 'system_books', 'new_cycle', 'missed'] loop
        continue when src = 'none' and k in ('press', 'press_refused', 'missed', 'stays', 'system_books', 'voice_books', 'team_books');
        d := d + 4; n := n + 1; f := concat_ws('/', case when m then 'on' else 'off' end, case when not b then 'booking off' end, src, k); at17 := _wn.ist(d, '17:00');
        e := _wn.warm('wt-t12' || n, '12' || (100 + n), _wn.at(d, 0));
        perform _wn.on(m); perform _wn.tap(k <> 'press_refused'); perform _wn.book(b);
        if src <> 'none' then
          perform _wn.booked(e, at17, src, _wn.at(d, 5));
          perform _wn.ok(s, f || '/before', _wn.gate(e, at17, 'scheduled') = 'ok' and not screening_v2.whatsapp_said_no(e), _wn.gate(e, at17, 'scheduled'));
        end if;
        q := _wn.tap_btn(e, 'no', _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
        perform _wn.ok(s, f || '/told', _wn.last_reply(e) = 'not_interested', q::text || _wn.last_reply(e));
        if src <> 'none' then
          perform _wn.ok(s, f || '/blocked', _wn.gate(e, at17, 'scheduled') = 'wa_declined' and _wn.dial(e, 'scheduled', at17) <> 'ok'
            and not screening_v2.phone_due_row_dialable(e, at17) and screening_v2.whatsapp_said_no(e) and (_wn.thread(e)).needs_team
            and (_wn.live(e)).id is not null and _wn.untrue(e, _wn.at(d, 10)) is null, _wn.gate(e, at17, 'scheduled') || coalesce(_wn.untrue(e, _wn.at(d, 10)), ''));
        end if;
        case k
          when 'stays' then
            q := _wn.say(e, 'hello', _wn.at(d, 20));
            perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'wa_declined', q::text);
          when 'press' then
            q := _wn.say(e, 'now', _wn.at(d, 20));
            perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'ok' and not screening_v2.whatsapp_said_no(e) and _wn.last_reply(e) = 'tap_booked', q::text || _wn.last_reply(e));
          when 'press_refused' then   -- the button is switched off: nothing is promised, nothing goes out
            q := _wn.say(e, 'now', _wn.at(d, 20));
            perform _wn.ok(s, f, _wn.gate(e, at17, 'scheduled') = 'wa_declined' and _wn.last_reply(e) not like 'tap\_%', q::text || _wn.last_reply(e));
          when 'team_books', 'voice_books', 'system_books' then
            q := screening_v2.schedule_phone_appointment(e, _wn.ist(d, '18:00'), _wn.ist(d, '18:30'),
              case k when 'team_books' then 'hr_manual' when 'voice_books' then 'candidate_voice' else 'system_deferral' end,
              case when k = 'team_books' then _wn.actor() end, (_wn.live(e)).version, _wn.at(d, 30));
            perform _wn.ok(s, f || '/moved', q ->> 'status' = 'ok', q::text);
            perform _wn.ok(s, f, (_wn.gate(e, _wn.ist(d, '18:00'), 'scheduled') = 'ok') = (k <> 'system_books')
              and screening_v2.whatsapp_said_no(e) = (k = 'system_books'), _wn.gate(e, _wn.ist(d, '18:00'), 'scheduled'));
          when 'new_cycle' then
            if src = 'none' then perform _wn.ok(s, f || '/closed', (_wn.cyc(e)).terminal_at is not null);
            else update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d, 30) where id = e; end if;
            v := _wn.eng(_wn.link_of(e), 'eligible', 2);
            update screening_v2.phone_engagements set created_at = _wn.at(d, 40), updated_at = _wn.at(d, 40) where id = v;
            perform _wn.ok(s, f, not screening_v2.whatsapp_said_no(v) and _wn.gate(v, _wn.at(d, 60)) <> 'wa_declined', _wn.gate(v, _wn.at(d, 60)));
          when 'missed' then          -- the booked time passed: the next dial of that cycle is no other call
            update screening_v2.phone_appointments set status = 'missed', updated_at = _wn.ist(d, '18:00') where engagement_id = e;
            update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null where id = e;
            perform _wn.ok(s, f, _wn.gate(e, _wn.ist(d, '18:30')) = 'wa_declined' and _wn.gate(e, _wn.ist(d + 1, '11:00'), 'no_answer_retry') = 'wa_declined'
              and _wn.gate(e, _wn.ist(d + 1, '11:00'), 'reconnect') = 'ok');
        end case;
        perform _wn.quiet();
      end loop;
    end loop;

    -- a "no" they tapped before the call was booked, and that reaches us after: we answer it last, so it holds (N103)
    d := d + 4; n := n + 1; e := _wn.warm('wt-t12' || n, '12' || (100 + n), _wn.at(d, 0)); perform _wn.on(m); perform _wn.book(b);
    perform _wn.booked(e, _wn.ist(d, '17:00'), 'candidate_voice', _wn.at(d, 12));
    q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', 'no', 'label', 'no', 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb), _wn.at(d, 10), _wn.at(d, 13));
    perform _wn.ok(s, concat_ws('/', case when m then 'on' else 'off' end, case when not b then 'booking off' end, 'older_no'), _wn.gate(e, _wn.ist(d, '17:00'), 'scheduled') = 'wa_declined' and (_wn.thread(e)).needs_team, q::text);
    perform _wn.quiet();

    -- cold: as today, only a yes of theirs frees it; the page says it also when the team has booked since
    d := d + 4; n := n + 1; e := _wn.cold('wt-t12' || n, '12' || (100 + n), _wn.at(d, 0)); perform _wn.on(m); perform _wn.book(b);
    perform _wn.tap_btn(e, 'yes', _wn.at(d, 3)); perform _wn.booked(e, _wn.ist(d, '17:00'), 'candidate_voice', _wn.at(d, 5));
    perform _wn.tap_btn(e, 'no', _wn.at(d, 10));
    q := screening_v2.schedule_phone_appointment(e, _wn.ist(d, '18:00'), _wn.ist(d, '18:30'), 'hr_manual', _wn.actor(), (_wn.live(e)).version, _wn.at(d, 30));
    perform _wn.ok(s, 'cold/moved', q ->> 'status' = 'ok', q::text);
    perform _wn.ok(s, concat_ws('/', case when m then 'on' else 'off' end, case when not b then 'booking off' end, 'cold'), _wn.gate(e, _wn.ist(d, '18:00'), 'scheduled') = 'wa_declined' and screening_v2.whatsapp_said_no(e), _wn.gate(e, _wn.ist(d, '18:00'), 'scheduled'));
    perform _wn.quiet();
  end loop; end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T20 (N132, 0264, no switch) their "no" was lifted by a later press or booking: an older time button is told the truth
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'T20_N132_older_button'; e uuid; d integer := 3600; n integer := 0; q jsonb; f text; m boolean; k text; r text; w text; b text;
  at17 timestamptz; t timestamptz; w0 screening_v2.whatsapp_threads%rowtype; w1 screening_v2.whatsapp_threads%rowtype; p0 text; p1 text; want text; o uuid; ctl screening_v2.phone_routing_control%rowtype;
  press constant jsonb := '{"tap":true,"label":"Call me now"}';
  -- F1 of the review: no call can go out at all, with a booking of the team and (_free) without one
  blocked constant text[] := array['job_paused', 'consent_gone', 'consent_over', 'consent_part', 'no_consent', 'lane_off', 'job_paused_free', 'consent_gone_free', 'consent_over_free', 'consent_part_free', 'no_consent_free', 'lane_off_free'];
begin
  select * into ctl from screening_v2.phone_routing_control where control_key = 'default';
  -- m: natural chat and everyday times on or off. k: what lifted the "no". r: what stands now. w: which button
  foreach m in array array[false, true] loop foreach k in array array['press', 'team_books', 'new_cycle', 'never'] loop
    foreach r in array array['booked', 'own', 'none', 'ringing', 'talking', 'waiting', 'question', 'stop_question', 'stop', 'suppressed', 'no_calls_left', 'number', 'job_closed',
        -- a call that is on now is on, also when the next one would be refused
        'ringing_paused', 'talking_paused', 'ringing_no_consent', 'talking_no_consent',
        'job_paused', 'consent_gone', 'consent_over', 'consent_part', 'no_consent', 'lane_off', 'job_paused_free', 'consent_gone_free', 'consent_over_free', 'consent_part_free', 'no_consent_free', 'lane_off_free'] loop
      foreach w in array array['typed', 'row', 'yes_button', 'times_button'] loop
        continue when k = 'never' and r not in ('booked', 'none', 'ringing') or k = 'team_books' and r in ('waiting', 'own')
          or k = 'new_cycle' and r not in ('booked', 'none') and not r = any (blocked);
        continue when w <> 'row' and r not in ('booked', 'none');   -- one road is enough for the rest
        continue when w = 'typed' and m;                             -- typed words with natural chat on: T19 and N128
        d := d + 4; n := n + 1; f := concat_ws('/', case when m then 'on' else 'off' end, k, r, w); at17 := _wn.ist(d, '17:00');
        e := _wn.warm('wt-t20' || n, '2' || (1000 + n), _wn.at(d, 0)); perform _wn.on(m); perform _wn.times(m); perform _wn.book(true); perform _wn.tap(true);
        perform _wn.booked(e, at17, 'hr_manual', _wn.at(d, 5));
        perform _wn.tap_btn(e, 'no', _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
        if k = 'press' then perform _wn.tap_btn(e, 'yes', _wn.at(d, 30), press); perform _wn.send_all(_wn.at(d, 30));
        elsif k = 'team_books' then perform screening_v2.schedule_phone_appointment(e, at17, _wn.ist(d, '17:30'), 'hr_manual', _wn.actor(), (_wn.live(e)).version, _wn.at(d, 30));
        elsif k = 'new_cycle' then   -- the first one is over, the team opened another
          update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where id = (_wn.live(e)).id;
          update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d, 30) where id = e;
          e := _wn.eng(_wn.link_of(e), 'eligible', 2); update screening_v2.phone_engagements set created_at = _wn.at(d, 31), updated_at = _wn.at(d, 31) where id = e;
          if r = 'booked' or r = any (blocked) and r not like '%\_free' then perform screening_v2.schedule_phone_appointment(e, at17, _wn.ist(d, '17:30'), 'hr_manual', _wn.actor(), null, _wn.at(d, 32)); end if;
        end if;
        perform _wn.ok(s, f || '/freed', screening_v2.whatsapp_natural_freed(_wn.tid(e)) = (k <> 'never'), _wn.gate(e, at17, 'scheduled'));
        if r = 'own' then   -- a booking of theirs that is still there
          update screening_v2.phone_appointments set source = 'candidate_whatsapp' where id = (_wn.live(e)).id;
        elsif k <> 'new_cycle' and (r in ('none', 'waiting', 'no_calls_left') or r like any (array['ringing%', 'talking%', '%\_free'])) then   -- the booked time is gone, the cycle is open
          update screening_v2.phone_appointments set status = case when r like any (array['ringing%', 'talking%']) then 'fulfilled' else 'missed' end, updated_at = _wn.at(d, 33) where engagement_id = e;
          update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null where id = e;
        end if;
        if r like 'ringing%' then update screening_v2.phone_engagements set state = 'dialing' where id = e; perform _wn.attempt(e, _wn.at(d, case when k = 'never' then 15 else 39 end), 'ringing', null, false, _wn.at(d, 60));
        elsif r like 'talking%' then update screening_v2.phone_engagements set state = 'dialing' where id = e; update screening_v2.phone_engagements set state = 'in_call' where id = e; perform _wn.attempt(e, _wn.at(d, 38), 'human', null, false, _wn.at(d, 60));
        elsif r = 'waiting' then perform _wn.tap_btn(e, 'yes', _wn.at(d, 38), press); perform _wn.send_all(_wn.at(d, 38));
        elsif r in ('question', 'stop_question') then
          update screening_v2.whatsapp_threads set pending_confirm = case r when 'question' then 'no' else 'stop' end, pending_confirm_at = _wn.at(d, 36) where id = _wn.tid(e);
        elsif r = 'stop' then perform _wn.say(e, 'stop', _wn.at(d, 36)); perform _wn.send_all(_wn.at(d, 36));
        elsif r = 'suppressed' then insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
          select p.candidate_id, _wn.digest_of(e), 'operator', 'operator' from screening_v2.phone_engagements p where p.id = e;
        elsif r = 'no_calls_left' then update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit where id = e;
        elsif r = 'number' then update screening_v2.candidates set phone_valid = false where id = (select p.candidate_id from screening_v2.phone_engagements p where p.id = e);
        elsif r = 'job_closed' then update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = _wn.link_of(e);
        end if;
        if r like 'job_paused%' or r like '%\_paused' then update screening_v2.ashby_job_mappings set status = 'paused' where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(e));
        elsif r like 'consent_gone%' then update screening_v2.consent_records set status = 'withdrawn' where candidate_id = (select p.candidate_id from screening_v2.phone_engagements p where p.id = e);
        elsif r like 'consent_over%' then update screening_v2.consent_records set expires_at = _wn.at(d, 35) where candidate_id = (select p.candidate_id from screening_v2.phone_engagements p where p.id = e);
        elsif r like 'consent_part%' then update screening_v2.consent_records set consents = consents[1:1] where candidate_id = (select p.candidate_id from screening_v2.phone_engagements p where p.id = e);
        elsif r like '%no_consent%' then delete from screening_v2.consent_records where candidate_id = (select p.candidate_id from screening_v2.phone_engagements p where p.id = e);
        elsif r like 'lane_off%' then update screening_v2.phone_routing_control set warm_on = false, warm_first_on_at = _wn.at(1, 0) where control_key = 'default'; end if;
        update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
        w0 := _wn.thread(e); t := _wn.at(d, 40);
        select string_agg(to_jsonb(ap)::text, ',' order by ap.id) into p0 from screening_v2.phone_appointments ap where ap.engagement_id = e;
        p0 := coalesce(p0, 'none') || (select to_jsonb(p)::text from screening_v2.phone_engagements p where p.id = e) || (select count(*) from screening_v2.phone_call_attempts);
        select x.id into o from screening_v2.whatsapp_messages x where x.thread_id = _wn.tid(e) and x.purpose = 'reply' order by x.created_at desc, x.id desc limit 1;
        q := case w
          when 'typed' then _wn.item(e, jsonb_build_object('text', 'call me at 7 pm', 'class', 'other', 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d, '19:00')))), t)
          when 'row' then _wn.tap_btn(e, 'pick', t, jsonb_build_object('book_slot', _wn.s12(_wn.ist(d, '19:00'))))
          when 'yes_button' then _wn.tap_btn(e, 'at', t, jsonb_build_object('book_slot', _wn.s12(_wn.ist(d, '19:00'))))
          else _wn.tap_btn(e, 'times', t) end;
        w1 := _wn.thread(e);
        select max(x.reply_code) into b from screening_v2.whatsapp_messages x where x.thread_id = _wn.tid(e) and x.purpose = 'reply' and x.created_at >= t and x.id is distinct from o;
        want := case when r = 'stop' then null when r like 'talking%' and k <> 'never' then null
          when k = 'never' or r in ('suppressed', 'no_calls_left', 'number', 'job_closed') or r = any (blocked) or k = 'team_books' and r = 'none' then 'tap_closed'
          when r = 'question' then 'confirm_no' when r = 'stop_question' then 'confirm_stop'
          when r = 'booked' then 'bktaken_' || _wn.s12(at17) when r = 'own' then 'bkhave_' || _wn.s12(at17)
          when r like 'ringing%' or r = 'waiting' then 'tap_calling' else 'tap_soon' end;
        perform _wn.ok(s, f, b is not distinct from want, coalesce(b, 'silence') || ' for ' || coalesce(want, 'silence') || ' ' || q::text);
        -- only a text: nothing is planned, moved or dialled, and it is no press
        select string_agg(to_jsonb(ap)::text, ',' order by ap.id) into p1 from screening_v2.phone_appointments ap where ap.engagement_id = e;
        p1 := coalesce(p1, 'none') || (select to_jsonb(p)::text from screening_v2.phone_engagements p where p.id = e) || (select count(*) from screening_v2.phone_call_attempts);
        perform _wn.ok(s, f || '/only_a_text', p1 = p0
          and (w1.answer, w1.answer_at, w1.closed_reason, w1.pending_confirm, w1.tap_at, w1.tap_outcome, w1.tap_outcome_at, w1.tap_engagement_id, w1.book_tap_at, w1.book_changes, w1.deferred_until, w1.opted_out_at)
            is not distinct from (w0.answer, w0.answer_at, w0.closed_reason, w0.pending_confirm, w0.tap_at, w0.tap_outcome, w0.tap_outcome_at, w0.tap_engagement_id, w0.book_tap_at, w0.book_changes, w0.deferred_until, w0.opted_out_at), to_jsonb(w1)::text);
        perform _wn.ok(s, f || '/team', w1.needs_team = coalesce(r = 'stop' or want in ('tap_closed', 'tap_soon', 'confirm_stop', 'confirm_no') or want like 'bktaken%', false), w1.needs_team::text);
        perform _wn.quiet();
        if r = 'suppressed' then delete from screening_v2.phone_suppressions where phone_sha256 = _wn.digest_of(e); end if;
        if r like 'job_paused%' or r like '%\_paused' then update screening_v2.ashby_job_mappings set status = 'enabled' where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(e)); end if;
        if r like 'lane_off%' then update screening_v2.phone_routing_control c set warm_on = ctl.warm_on, warm_first_on_at = ctl.warm_first_on_at where c.control_key = 'default'; end if;
        if r like any (array['ringing%', 'talking%']) then update screening_v2.phone_call_attempts set state = 'ended', ended_at = _wn.at(d, 61) where engagement_id = e;
          update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d, 61) where id = e; end if;
      end loop;
    end loop;
  end loop; end loop;
end;
$$;

call _wn.count_rows();
do $$
declare n integer;
begin
  select count(*) into n from _wn.result;
  raise notice 'REPORT >> whatsapp natural times: % checks passed', n;
end;
$$;

rollback;
