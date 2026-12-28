-- =====================================================================
-- 0261 "Everyday times" (N16, N18): two connections at the same moment. The dialler lets a call start while the
-- candidate asks for a later one, or taps a time.
--
-- Loaded by scripts/test-whatsapp-natural.sh after whatsapp_natural_race.sql, COMMITTED; the same order of steps:
-- setup; connection 1 does its step and keeps its locks; connection 2 does its own; then the check. It uses the table
-- and the note of that file. All people, numbers and ids are invented.
-- =====================================================================
create function _wn.times_race_cases() returns text[] language sql immutable as $$
  select array['hold_then_dial', 'dial_then_hold', 'tap_then_dial', 'dial_then_tap'];
$$;

-- One of the time buttons (as in whatsapp_natural_times_assert.sql).
create function _wn.at_btn(p_eng uuid, p_slot timestamptz, p_at timestamptz) returns jsonb language sql as $$
  select _wn.tap_btn(p_eng, 'at', p_at, jsonb_build_object('book_slot', _wn.s12(p_slot)));
$$;

-- A warm application that is due now, with every part of the release on. The tap cases have the three times on screen.
create function _wn.times_race_setup(p_case text) returns void language plpgsql as $$
declare d integer := 300 + 2 * array_position(_wn.times_race_cases(), p_case); e uuid; tag text := 'wt-race-' || d; x timestamptz := _wn.at(d, 60);
begin
  e := _wn.warm(tag, lpad(d::text, 5, '8'), _wn.at(d, 0));
  perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default';
  if p_case like '%tap%' then
    -- a window that has begun: times to tap, no hold, so the call is still due
    perform _wn.item(e, jsonb_build_object('text', 'before 1 pm', 'class', 'other', 'nat', jsonb_build_object('v', 1, 'when',
      jsonb_build_object('k', 'win', 'from', _wn.s12(_wn.ist(d, '09:00')), 'to', _wn.s12(_wn.ist(d, '13:00'))))), _wn.at(d, 40));
    perform _wn.ok('N18', p_case || '/times_on_screen', _wn.last_reply(e) like 'bkopt\_%', _wn.last_reply(e));
    perform _wn.send_all(_wn.at(d, 40));
  end if;
  perform _wn.ok('N16', p_case || '/due', _wn.gate(e, x) = 'ok', _wn.gate(e, x));
  insert into _wn.race (k, bot, eng, x) values (p_case || '/times', 'times', e, x);
end;
$$;

create function _wn.times_race_step(p_k text, p_first boolean) returns jsonb language plpgsql as $$
declare r _wn.race%rowtype; op text; d integer;
begin
  select * into r from _wn.race where k = p_k;
  op := split_part(split_part(p_k, '/', 1), '_then_', case when p_first then 1 else 2 end);
  d := (r.x at time zone 'Asia/Kolkata')::date - date '2026-11-02';
  return case op
    when 'dial' then screening_v2.admit_phone_attempt(r.eng, 'initial', 'wn', 60, r.x)
    when 'hold' then _wn.item(r.eng, jsonb_build_object('text', 'after 6', 'class', 'other', 'nat', jsonb_build_object('v', 1, 'when',
      jsonb_build_object('k', 'win', 'from', _wn.s12(_wn.ist(d, '18:00')), 'to', _wn.s12(_wn.ist(d, '21:00'))))), r.x)
    else _wn.at_btn(r.eng, _wn.ist(d, '12:00'), r.x) end;
end;
$$;

-- Whatever the order was: either the call started and nothing was promised or booked, or it did not start and what they
-- asked for is kept.
create function _wn.times_race_check(p_k text, p_two boolean) returns text language plpgsql as $$
declare r _wn.race%rowtype; c text; dial jsonb; other jsonb; calls integer; t screening_v2.whatsapp_threads%rowtype; said text; s constant text := 'N16';
begin
  select * into r from _wn.race where k = p_k;
  c := split_part(p_k, '/', 1);
  if p_two then
    perform _wn.ok(s, p_k || '/really_at_the_same_time', r.b_start < r.a_end, r.b_start::text || ' ' || r.a_end::text);
  end if;
  dial := case when c like 'dial%' then r.a else r.b end;
  other := case when c like 'dial%' then r.b else r.a end;
  select count(*) into calls from screening_v2.phone_call_attempts a where a.engagement_id = r.eng;
  t := _wn.thread(r.eng); said := coalesce(_wn.last_reply(r.eng), '');   -- none while their phone rings
  if c like 'dial%' then
    perform _wn.ok(s, p_k || '/the_call_started', dial ->> 'status' = 'ok' and calls = 1, dial::text);
    perform _wn.ok(s, p_k || '/nothing_kept_that_is_untrue', t.deferred_until is null and _wn.appts(r.eng) = 0
      and said not like 'bkopth%' and said not like 'bkok%' and said not like 'bkmoved%', said || other::text);
  elsif c = 'hold_then_dial' then
    perform _wn.ok(s, p_k || '/no_call', dial ->> 'status' <> 'ok' and calls = 0, dial::text);
    perform _wn.ok(s, p_k || '/held_and_said', t.deferred_until > r.x and said like 'bkopth%', said);
  else
    perform _wn.ok(s, p_k || '/no_call', dial ->> 'status' <> 'ok' and calls = 0, dial::text);
    perform _wn.ok(s, p_k || '/booked_and_said', _wn.appts(r.eng) = 1 and said like 'bkok%', said || other::text);
  end if;
  return 'ok ' || p_k;
end;
$$;
