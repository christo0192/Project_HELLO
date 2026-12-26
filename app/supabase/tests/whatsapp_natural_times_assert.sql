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
    and screening_v2.whatsapp_natural_switch_state() = jsonb_build_object('status', 'ok', 'natural_on', true, 'version', c.version + 1, 'times_on', true));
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
  q := _wn.whens(e, 'after 8:55 pm', _wn.win(_wn.ist(d, '20:55'), _wn.ist(d, '21:00')), _wn.at(d, 10));
  perform _wn.ok(s, 'none_free', _wn.last_reply(e) like 'bklistx\_%' and (_wn.thread(e)).deferred_until = _wn.ist(d, '20:55'), _wn.last_reply(e));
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

  -- an exact time only this reader knows is asked back, never booked, never held
  d := d + 3; e := _wn.warm_on('wt-t03h', '03008', d);
  q := _wn.whens(e, '28 dec 5 pm', jsonb_build_object('k', 'at', 'slot', _wn.s12(_wn.ist(d + 2, '17:00'))), _wn.at(d, 10));
  perform _wn.ok(s, 'exact_is_asked', _wn.last_reply(e) = 'bkask_' || _wn.s12(_wn.ist(d + 2, '17:00')) and _wn.appts(e) = 0 and (_wn.thread(e)).deferred_until is null, _wn.last_reply(e));
  -- booking switched off: nothing of this
  perform _wn.book(false);
  q := _wn.whens(e, 'after 6', _wn.win(_wn.ist(d, '18:00'), _wn.ist(d, '21:00')), _wn.at(d, 14));
  perform _wn.ok(s, 'booking_off', q -> 'actions' ? 'chat' and (_wn.thread(e)).deferred_until is null, q::text);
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
  perform _wn.ok(s, 'after_stop', _wn.last_reply(e) = 'stop' and _wn.gate(e, _wn.ist(d, '18:30')) <> 'ok', q::text || _wn.last_reply(e));
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- T06 two applications: the hold covers both at once; the choice gets the times
-- ═════════════════════════════════════════════════════════════════════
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

do $$
declare n integer;
begin
  select count(*) into n from _wn.result;
  raise notice 'REPORT >> whatsapp natural times: % checks passed', n;
end;
$$;

rollback;
