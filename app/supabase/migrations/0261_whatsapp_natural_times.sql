-- 0261_whatsapp_natural_times.sql: M066 release B, "Everyday times" in the WhatsApp chat.
--
-- Candidates write "after 6", "not before 5:30", "between 4 and 6", "kal shaam ko". Until now only one exact time was read;
-- everything else went to the chat, and a planned call could still ring before the time they had just named. With this
-- release Christy offers up to three free times as buttons, and a planned call waits until the time they named.
--
-- OFF BY DEFAULT, a switch of its own (ruling N47): whatsapp_control.natural_times_on. Nothing here runs unless natural_on
-- AND natural_times_on are on (whatsapp_natural_times_on()), and the API arm WHATSAPP_NATURAL_ENABLED is on.
--
-- What it does (rulings N16 to N18):
--   a window ("after 6", "between 4 and 6", "tomorrow evening")   up to three free times in it, as buttons (bkopt_...); a
--                                                                 tap books that time (the existing `at` button)
--   ... that starts later, and a call is due that is not booked   the call is held until the window starts, for the day
--                                                                 they named only, and the text says so (bkopth_...)
--   ... while a call is booked                                    the booking stays; times to move it to (bkoptm_...)
--   a before or after sentence nobody can read, a call due        "Which time suits you?" (the existing list) and the call
--                                                                 waits until they answer, at most two hours
--   "will let you know", "dekhte hain"                            one line, once in 7 days (nat_soft, nat_soft_cold)
--
-- THE HOLD is today's "Call me tomorrow" field (deferred_until of this cycle), so every dial path already honours it and
-- one dial rule changes: a call the team books during this hold is placed (N103). It is not counted as a put-off. It only ever makes a call later: it never places one, never
-- cancels a booking, never closes an application. A booking or "Call me now" ends it, as they end "Call me tomorrow".
-- It stays when the switch goes off (they did ask for it).
-- Calling hours, do not call, STOP, two calls a day and three per cycle: untouched.
--
-- Also here, for release C (M066 "Hinglish replies" and the AI line), so that there is one 0261:
--   natural_hinglish_on, a switch of its own under natural_on, off by default: a fixed reply is marked `hi` when the
--   candidate's newest typed message that says a language is Hinglish; a yes to the Hinglish closing question closes (N50)
--   whatsapp_natural_settle_led (N70): the approved AI line in front of the fixed text a turn sends. No switch: it acts
--   only when the API calls it
-- WITHOUT A SWITCH, one correction of today (ruling N81): a person taps "Not interested", we say we won't call, and a call
-- booked by voice or by the team went out all the same. Now every call of that application planned or booked before the
-- "no" is refused in the gate (wa_declined), whoever booked it. Free again only by something later: a press of "Call me
-- now", a booking of theirs, a call the team books, a new cycle. The candidate page says it (whatsapp_said_no).
--
-- RE-DECLARED, each body as it was plus hunks marked 0261 that only add lines (the strip-back test takes them out again):
--   from 0260: whatsapp_natural_voice_set, whatsapp_natural_switch_state, whatsapp_natural_kind, whatsapp_natural_open_ask,
--              whatsapp_natural_wish, whatsapp_natural_pick, whatsapp_natural_route, whatsapp_natural_claim,
--              whatsapp_natural_lexy_claim, whatsapp_natural_settle, whatsapp_natural_else_form, whatsapp_natural_ack_code,
--              whatsapp_book_gate
--   from 0246: whatsapp_book_ask, phone_whatsapp_gate
--   one changed line, marked `ai line` (a reply with the AI line in front of it counts as its fixed text too):
--              whatsapp_natural_history (0260), whatsapp_chat_claim (0235), whatsapp_lexy_chat_claim (0231)
-- Lock order: threads of the number in id order (never a wait for a second one), then each engagement, as a booking does.
--
-- APPLYING IT: columns with a constant default or none (no table is rewritten), one check constraint. All its table locks
-- are taken at the start, without waiting for one while holding another (N102). Applies twice. ROLLBACK: switch natural_times_on and natural_hinglish_on off.

set local lock_timeout = '10s';

-- @locks begin
-- Every table this file changes is locked here, all four or none (N102). The functions that run every few seconds disagree
-- about the order (the sender takes messages, then threads; an inbound message takes threads, then messages), so a
-- migration that waits for one table while it holds another can deadlock with one of the two. This one never waits with a
-- lock in its hands: when a table is busy the inner block gives back what it had, and it tries again. Once all four are
-- held they stay held until this transaction commits.
do $$
declare
  v_until timestamptz := clock_timestamp() + interval '45 seconds';
begin
  loop
    begin
      lock table screening_v2.whatsapp_messages, screening_v2.whatsapp_threads, screening_v2.whatsapp_control,
                 screening_v2.whatsapp_control_events in access exclusive mode nowait;
      exit;
    exception when lock_not_available then
      if clock_timestamp() >= v_until then
        raise exception '0261: the WhatsApp tables were busy for 45 seconds. Nothing was changed; apply it again.'
          using errcode = 'lock_not_available';
      end if;
    end;
    perform pg_sleep(0.1);
  end loop;
end;
$$;
-- @locks end

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Schema and switch.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_control
  add column if not exists natural_times_on boolean not null default false,
  add column if not exists natural_hinglish_on boolean not null default false;
alter table screening_v2.whatsapp_threads
  add column if not exists times_hold_until timestamptz null;
alter table screening_v2.whatsapp_messages
  add column if not exists led boolean not null default false;

alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap',
    'staff_reply', 'book', 'natural', 'natural_times', 'natural_hinglish')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

comment on column screening_v2.whatsapp_control.natural_times_on is
  '"Everyday times" (part of natural chat): read "after 6" and the like. Works only while natural_on is on.';
comment on column screening_v2.whatsapp_threads.times_hold_until is
  'The time before which they asked not to be called, when deferred_until came from their words (0261) and not from '
  '"Call me tomorrow". Ours only while it equals deferred_until.';

comment on column screening_v2.whatsapp_control.natural_hinglish_on is
  '"Hinglish replies" under Natural chat: counts only while natural_on is on too (N47). Off = English fixed replies.';
comment on column screening_v2.whatsapp_messages.led is
  'A fixed reply (its code) with a line in front of it: chat_message_id holds that line, the text itself follows it.';

create or replace function screening_v2.whatsapp_natural_times_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.natural_on and c.natural_times_on
                     from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- The switch of one part of natural chat. Compare-and-set on version, one audit row. Another part is one more line in
-- each of the two CASEs, one column and one name in the constraint above.
create or replace function screening_v2.set_whatsapp_natural_part(
  p_part text, p_on boolean, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_part is null or p_part not in ('times') or p_on is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  update screening_v2.whatsapp_control
     set natural_times_on = case when p_part = 'times' then p_on else natural_times_on end,
         version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'natural_' || p_part, p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. The wish in a message, the hold, the times.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- What the API read about WHEN (nat.when, natural-time.ts), or null when it may not be used: a switch is off, the words
-- already have a meaning of their own, or a slot in it is not a quarter hour.
-- A STOP phrase ("don't call ...") counts only when all it says is "not before <time>": that can be kept in full. "Don't
-- call after 6" cannot (the hold has a start, no end), so it stays the STOP question.
create or replace function screening_v2.whatsapp_natural_time_of(p_item jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  w jsonb := p_item -> 'nat' -> 'when';
begin
  if jsonb_typeof(w) is distinct from 'object' or p_item ->> 'kind' is distinct from 'text'
     or coalesce(p_item ->> 'class', '') not in ('other', 'stop_maybe') or coalesce(p_item ->> 'tap', '') = 'true'
     or p_item -> 'nat' ->> 'ans' is not null
     or not screening_v2.whatsapp_natural_times_on() or not screening_v2.whatsapp_book_on() then
    return null;
  end if;
  if (w ->> 'k' = 'win' and (screening_v2.whatsapp_book_slot(w ->> 'from') is null or screening_v2.whatsapp_book_slot(w ->> 'to') is null))
     or (w ->> 'k' = 'at' and screening_v2.whatsapp_book_slot(w ->> 'slot') is null)
     or (w ->> 'hold' is not null and screening_v2.whatsapp_book_slot(w ->> 'hold') is null)
     or coalesce(w ->> 'k', '') not in ('win', 'at', 'refused', 'ask') then
    return null;
  end if;
  if p_item ->> 'class' = 'stop_maybe'
     and not (w ->> 'k' = 'win' and right(w ->> 'to', 4) = '2100' and right(w ->> 'from', 4) <> '0900'
              and coalesce(w ->> 'bare', '') <> 'true') then
    return null;
  end if;
  return w;
end;
$$;

-- Is our newest message to them a question for a time? Only then a lone "6", "evening" or "9 to 6" means one (N17).
create or replace function screening_v2.whatsapp_natural_asked_time(
  p_thread_id uuid, p_at timestamptz, p_mid text, p_now timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  q jsonb := screening_v2.whatsapp_natural_open_ask(p_thread_id, p_at, p_mid, p_now);
begin
  return coalesce(
    (q ->> 'state' = 'fresh' and q ->> 'kind' in ('book', 'times'))
    or ((q ->> 'said')::boolean and q ->> 'newest_code' in ('nat_when', 'nat_when_call')
        and (q ->> 'said_at')::timestamptz > p_now - interval '24 hours'), false);
end;
$$;

-- N88: could a call still go out for this application? One that cannot be called any more (its call is over, closed, no
-- dial left, the job is off) is left out of "which application is this about?"; when one is left, it is taken. Someone
-- who rang in after theirs ended can be called when they ask, so that one stays. Read only.
create or replace function screening_v2.whatsapp_natural_callable(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select screening_v2.whatsapp_natural_rang_in(t.id)
           or (screening_v2.whatsapp_natural_call_state(t.application_link_id) = 'live'
               and exists (select 1 from screening_v2.ashby_application_links l
                             join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
                            where l.id = t.application_link_id and m.status = 'enabled')
               and (t.pending_confirm is not null
                    or screening_v2.whatsapp_book_check(t.id, screening_v2.whatsapp_ist_at(p_now, 1, time '11:00'), false, p_now)
                       is distinct from 'closed'))
      from screening_v2.whatsapp_threads t where t.id = p_thread_id), false);
$$;

-- N97: is this fixed answer to a typed "call me now" said enough? The newest fixed reply of the day says it already, or
-- they got it three times today. "Calling you now" never counts: each one is a new call. Read only.
create or replace function screening_v2.whatsapp_natural_now_said(p_thread_id uuid, p_code text, p_but uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_code <> 'tap_calling' and coalesce(
           (array_agg(m.reply_code order by m.created_at desc, m.id desc))[1] = p_code or count(*) filter (where m.reply_code = p_code) >= 3, false)
    from screening_v2.whatsapp_messages m
   where m.thread_id = p_thread_id and m.purpose = 'reply' and m.id is distinct from p_but and m.status not in ('failed', 'skipped')
     and m.reply_code not in ('chat', 'chat_tap', 'staff', 'handoff')
     and screening_v2.phone_ist_date(m.created_at) = screening_v2.phone_ist_date(p_now);
$$;

-- THE HOLD (N16): no call to this number before p_until, for every application of it with a call that is due and not
-- booked (they are busy, whichever role calls). True when a call was held. Never a wait for another thread's lock; the
-- engagement is locked as a booking locks it, so a dial admitted in the same moment is either seen here or sees this.
-- The newest word counts: "after 5" after "after 7" is 5. "Call me tomorrow" is never moved earlier. p_keep: only later.
create or replace function screening_v2.whatsapp_natural_hold_until(
  p_thread_id uuid, p_until timestamptz, p_keep boolean, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_id    uuid;
  v_t     screening_v2.whatsapp_threads%rowtype;
  v_e     screening_v2.phone_engagements%rowtype;
  v_until timestamptz;
  v_held  boolean := false;
begin
  if p_until is null or p_now is null or p_until <= p_now
     or screening_v2.phone_ist_date(p_until) > screening_v2.phone_ist_date(p_now) + 7 then   -- days, not hours (N103)
    return false;
  end if;
  for v_id in
    select t.id from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = (select x.recipient_sha256 from screening_v2.whatsapp_threads x where x.id = p_thread_id)
       and t.lane in ('warm', 'cold') and t.opted_out_at is null and t.closed_reason is null
     order by t.id
       for update skip locked
  loop
    select * into v_t from screening_v2.whatsapp_threads where id = v_id;
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_t.application_link_id::text));
    perform 1 from screening_v2.ashby_application_links where id = v_t.application_link_id for update;
    select e.* into v_e from screening_v2.phone_engagements e
     where e.application_link_id = v_t.application_link_id
     and not (e.inbound_only and e.terminal_at is null)
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1
       for update;
    -- today's rule of "Call me tomorrow", and no booking: a booked call is never touched
    continue when v_e.id is null or v_e.terminal_at is not null
      or v_e.state not in ('pending_prereqs', 'eligible', 'awaiting_retry')
      or v_t.answer is not distinct from 'no'
      or (v_t.lane = 'cold' and v_t.answer is distinct from 'yes'
          and screening_v2.phone_engagement_reached_dials(v_e.id) = 0)
      or exists (select 1 from screening_v2.phone_appointments ap
                  where ap.engagement_id = v_e.id and ap.status in ('scheduled', 'confirmed'));
    v_until := p_until;
    if v_t.deferral_cycle = v_e.cycle_number and v_t.deferred_until > p_until
       and (coalesce(p_keep, false) or v_t.times_hold_until is distinct from v_t.deferred_until) then
      v_until := v_t.deferred_until;
    end if;
    update screening_v2.whatsapp_threads
       set times_hold_until = case when v_until = p_until then p_until else times_hold_until end,
           deferred_until = v_until,
           deferrals = case when deferral_cycle = v_e.cycle_number then deferrals else 0 end,
           deferral_cycle = v_e.cycle_number,
           -- N63: an earlier "Call me now" that has not been dialled is over: their newer word is a later time. No "I'll
           -- call you soon" and no "I couldn't call you" for it. It stays the ask it was in every other rule.
           tap_outcome = case when tap_outcome = 'stamped' and screening_v2.whatsapp_tap_honoured(v_e.id, p_now)
                              then 'soon' else tap_outcome end,
           updated_at = p_now
     where id = v_id;
    v_held := true;
  end loop;
  return v_held;
end;
$$;

-- One slot in a reply code: how many days after the day of the code, and HHMM.
create or replace function screening_v2.whatsapp_natural_slot_code(p_slot timestamptz, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select (screening_v2.phone_ist_date(p_slot) - screening_v2.phone_ist_date(p_now))::text
         || to_char(p_slot at time zone 'Asia/Kolkata', 'HH24MI');
$$;

-- Up to three free times in a window, each checked as a booking is: the first, the one in the middle, the last. The start
-- of the window and its half hours; when none is free, its quarter hours. p_hold: a call was held until then.
create or replace function screening_v2.whatsapp_natural_offer(
  p_thread_id uuid, p_from timestamptz, p_to timestamptz, p_hold timestamptz, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_xpp  boolean := coalesce(p_xpp, false);
  v_own  timestamptz;
  v_free timestamptz[];
  v_n    integer;
  v_code text;
  v_step integer;
begin
  select ap.starts_at into v_own
    from screening_v2.whatsapp_threads t
    join lateral (select e.id from screening_v2.phone_engagements e
                   where e.application_link_id = t.application_link_id
                   and not (e.inbound_only and e.terminal_at is null)
                   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) e on true
    join screening_v2.phone_appointments ap on ap.engagement_id = e.id
   where t.id = p_thread_id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  -- the booked time already fits what they say
  if v_own >= p_from and v_own < p_to then
    perform screening_v2.whatsapp_book_answer(p_thread_id, 'have', v_own, 'ask', v_xpp, p_now);
    return 'when_have';
  end if;
  foreach v_step in array array[30, 15] loop
    select array_agg(x.s order by x.s) into v_free
      from (select p_from as s
            union
            select g from generate_series(date_trunc('hour', p_from), p_to, make_interval(mins => v_step)) as g) x
     where x.s >= p_from and x.s < p_to
       and screening_v2.whatsapp_book_check(p_thread_id, x.s, v_xpp, p_now) = 'ok';
    exit when v_free is not null;
  end loop;
  v_n := coalesce(cardinality(v_free), 0);
  if v_n = 0 then
    -- why not at all (closed, a slot booked on a call, the phone is ringing ...): the answers of booking; else the list
    v_code := screening_v2.whatsapp_book_check(p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, time '11:00'), v_xpp, p_now);
    if v_code in ('closed', 'stop_pending', 'in_call', 'taken', 'none') then
      perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, null, 'ask', v_xpp, p_now);
      return 'when_' || v_code;
    end if;
    perform screening_v2.whatsapp_book_list(p_thread_id, 'x', v_xpp, p_now);
    return 'when_list';
  end if;
  if v_n = 1 and p_hold is null then
    return screening_v2.whatsapp_book_ask(p_thread_id, v_free[1], v_xpp, p_now);
  end if;
  v_code := case when p_hold is not null then 'bkopth_' || screening_v2.whatsapp_natural_slot_code(p_hold, p_now) || '_'
                 when v_own is not null then 'bkoptm_' || screening_v2.whatsapp_natural_slot_code(v_own, p_now) || '_'
                 else 'bkopt_' end
            || to_char(screening_v2.phone_ist_date(p_now), 'YYYYMMDD') || '_'
            || screening_v2.whatsapp_natural_slot_code(v_free[1], p_now);
  if v_n >= 3 then
    v_code := v_code || '_' || screening_v2.whatsapp_natural_slot_code(v_free[(v_n + 1) / 2], p_now);
  end if;
  if v_n >= 2 then
    v_code := v_code || '_' || screening_v2.whatsapp_natural_slot_code(v_free[v_n], p_now);
  end if;
  perform screening_v2.whatsapp_book_say(p_thread_id, v_code, p_now);
  return 'when_offer';
end;
$$;

-- Do what a read wish asks for. Null only for a sentence nobody can read while no call is due (the chat answers it).
create or replace function screening_v2.whatsapp_natural_when_time(
  p_thread_id uuid, p_when jsonb, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_k    text := p_when ->> 'k';
  v_from timestamptz := screening_v2.whatsapp_book_slot(p_when ->> 'from');
  v_hold timestamptz := screening_v2.whatsapp_book_slot(p_when ->> 'hold');
  v_held boolean := false;
begin
  if v_k = 'win' then
    -- N128: "in a meeting, 3 to 4" may be the meeting: the buttons of that hour, an ordinary call only after it
    v_held := screening_v2.whatsapp_natural_hold_until(p_thread_id, coalesce(v_hold, v_from), false, p_now);
  elsif v_k = 'refused' and v_hold is not null then
    v_held := screening_v2.whatsapp_natural_hold_until(p_thread_id, v_hold, false, p_now);
  elsif v_k = 'ask' then
    v_held := screening_v2.whatsapp_natural_hold_until(p_thread_id, coalesce(v_hold, p_now + interval '2 hours'), true, p_now);
  elsif v_k = 'at' then   -- also when a colleague holds the chat and nobody asks "shall I call you at ...?" (N112)
    v_held := screening_v2.whatsapp_natural_hold_until(p_thread_id, screening_v2.whatsapp_book_slot(p_when ->> 'slot'), false, p_now);
  end if;
  -- a colleague holds the chat: the call waits, they answer
  if exists (select 1 from screening_v2.whatsapp_threads t where t.id = p_thread_id and t.staff_quiet_until > p_now) then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
    return 'book_quiet';
  end if;
  -- N27: they rang in after their screening had ended, and nobody dials that cycle: no time is offered for it
  if v_k in ('win', 'at', 'refused') and screening_v2.whatsapp_natural_rang_in(p_thread_id) then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_none', p_now);
  end if;
  if v_k = 'win' then
    return screening_v2.whatsapp_natural_offer(
      p_thread_id, v_from, screening_v2.whatsapp_book_slot(p_when ->> 'to'), case when v_held then v_from end, p_xpp, p_now);
  elsif v_k = 'at' then
    return screening_v2.whatsapp_book_ask(p_thread_id, screening_v2.whatsapp_book_slot(p_when ->> 'slot'), coalesce(p_xpp, false), p_now);
  elsif v_k = 'refused' then
    return screening_v2.whatsapp_book_list(
      p_thread_id, case p_when ->> 'why' when 'out_of_hours' then 'h' when 'too_far' then 'f' else 'x' end,
      coalesce(p_xpp, false), p_now);
  elsif v_held then
    perform screening_v2.whatsapp_book_list(p_thread_id, '', coalesce(p_xpp, false), p_now);
    return 'when_ask';
  end if;
  return null;
end;
$$;

-- Only the hold of a wish (their message is answered another way: by the chat, or after "which one is this about?").
create or replace function screening_v2.whatsapp_natural_when_hold(p_thread_id uuid, p_when jsonb, p_now timestamptz)
returns boolean
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case p_when ->> 'k'
    when 'win' then screening_v2.whatsapp_natural_hold_until(
                      p_thread_id, screening_v2.whatsapp_book_slot(coalesce(p_when ->> 'hold', p_when ->> 'from')), false, p_now)
    when 'refused' then screening_v2.whatsapp_natural_hold_until(p_thread_id, screening_v2.whatsapp_book_slot(p_when ->> 'hold'), false, p_now)
    when 'ask' then screening_v2.whatsapp_natural_hold_until(
                      p_thread_id, coalesce(screening_v2.whatsapp_book_slot(p_when ->> 'hold'), p_now + interval '2 hours'), true, p_now)
    when 'at' then screening_v2.whatsapp_natural_hold_until(p_thread_id, screening_v2.whatsapp_book_slot(p_when ->> 'slot'), false, p_now)
    else false end;
$$;

-- An inbound message with a wish about WHEN. Null: go on as release A does. The hold comes first on every path: it only
-- makes a call later, and the answer may take a moment.
create or replace function screening_v2.whatsapp_natural_time_route(
  p_thread_id uuid, p_when jsonb, p_item jsonb, p_action text, p_mid text, p_at timestamptz,
  p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_call text;
  v_wish jsonb := jsonb_build_object('kind', 'when') || p_when;
  v_xpp  boolean := coalesce(p_item ->> 'book_xpp', '') = 'true';
  v_ask  text;
  v_held boolean;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null or v_thr.lane = 'lexy' then
    return null;
  end if;
  if p_when ->> 'bare' = 'true' and not (p_action = 'other' and screening_v2.whatsapp_natural_asked_time(v_thr.id, p_at, p_mid, p_now)) then
    return null;
  end if;
  -- "don't call me before 6" with a call booked for 5: the booking stays only when they move it, so the STOP question
  -- goes, as before (it takes the booking back)
  if p_item ->> 'class' = 'stop_maybe' and exists (
       select 1 from screening_v2.whatsapp_threads t
         join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
         join screening_v2.phone_appointments ap on ap.engagement_id = e.id
        where t.recipient_sha256 = v_thr.recipient_sha256 and ap.status in ('scheduled', 'confirmed')
          and ap.starts_at < screening_v2.whatsapp_book_slot(p_when ->> 'from')) then
    return case when p_action <> 'stop_maybe'
                then screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now) end;
  end if;
  v_call := screening_v2.whatsapp_natural_call_state(v_thr.application_link_id);
  if p_action in ('nat_role', 'nat_role_act', 'nat_chat') then
    v_held := screening_v2.whatsapp_natural_when_hold(v_thr.id, p_when, p_now);
    -- a STOP phrase is a time only when a call could be moved; else the STOP question, as before
    if not v_held and p_item ->> 'class' = 'stop_maybe' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if p_action <> 'nat_chat' and (v_held or p_when ->> 'k' <> 'ask') then
      return screening_v2.whatsapp_natural_ask_role(v_thr.id, true, v_wish, p_now);
    end if;
    return null;
  end if;
  -- a STOP phrase where no call is left to move: the STOP question, as before
  if p_action = 'stop_maybe' and (v_call <> 'live' or v_thr.closed_reason is not null or v_thr.pending_confirm = 'stop') then
    return null;
  end if;
  if v_call = 'done' then
    return case when p_when ->> 'k' = 'ask' then null else screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now) end;
  end if;
  v_held := screening_v2.whatsapp_natural_when_hold(v_thr.id, p_when, p_now);
  -- an open STOP question, here or on another application of the number, is answered first
  if v_thr.pending_confirm = 'stop' then
    return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
  end if;
  select screening_v2.whatsapp_natural_hold(e.id, p_now) ->> 'ask' into v_ask from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not (e.inbound_only and e.terminal_at is null)
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
  if v_ask = 'stop' and v_call = 'live' then
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;
  -- a STOP phrase that moves no call and stands beside no booking: the STOP question, as before
  if p_item ->> 'class' = 'stop_maybe' and not v_held and not exists (
       select 1 from screening_v2.whatsapp_threads t
         join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
         join screening_v2.phone_appointments ap on ap.engagement_id = e.id
        where t.recipient_sha256 = v_thr.recipient_sha256 and ap.status in ('scheduled', 'confirmed')) then
    return case when p_action <> 'stop_maybe'
                then screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now) end;
  end if;
  -- part of a burst the chat is about to answer: it reads the time there
  if coalesce(p_chat, false) and not coalesce(p_paused, false) and v_thr.chat_pending_at is not null
     and exists (select 1 from screening_v2.whatsapp_chat_messages cm
                  where cm.thread_id = v_thr.id and cm.awaiting and cm.created_at > p_now - interval '24 hours') then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  if screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
    if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
      return 'kept';
    end if;
    return screening_v2.whatsapp_natural_ask_role(v_thr.id, true, v_wish, p_now);
  end if;
  return screening_v2.whatsapp_natural_when_time(v_thr.id, p_when, v_xpp, p_now);
end;
$$;

-- "Will let you know", "dekhte hain": neither a yes nor a no. One line with two buttons, once in 7 days on a thread; it
-- books nothing, holds nothing, closes nothing. Null: the chat answers it (a question of ours is open, no call is planned,
-- said already).
create or replace function screening_v2.whatsapp_natural_soft(
  p_thread_id uuid, p_paused boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_code text;
begin
  if not screening_v2.whatsapp_natural_times_on() or coalesce(p_paused, false) then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.lane not in ('warm', 'cold') or v_thr.opted_out_at is not null or v_thr.closed_reason is not null
     or v_thr.pending_confirm in ('stop', 'no') or v_thr.staff_quiet_until > p_now
     or screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) <> 'live'
     or screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now)
     or (v_thr.chat_pending_at is not null and exists (
          select 1 from screening_v2.whatsapp_chat_messages cm
           where cm.thread_id = v_thr.id and cm.awaiting and cm.created_at > p_now - interval '24 hours'))
     or exists (select 1 from screening_v2.whatsapp_messages m
                 where m.thread_id = v_thr.id and m.reply_code in ('nat_soft', 'nat_soft_cold')
                   and m.status not in ('failed', 'skipped') and m.created_at > p_now - interval '7 days') then
    return null;
  end if;
  v_code := screening_v2.whatsapp_natural_ack_code(v_thr.id, false, p_now);
  if v_code = 'nat_call' then
    v_code := 'nat_soft_cold';
  elsif v_code = 'nat_ack' and screening_v2.whatsapp_book_on() then
    v_code := 'nat_soft';
  else
    return null;
  end if;
  -- a cold question with any reply is the team's too, as with every typed word on it
  if v_thr.lane = 'cold' then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  end if;
  return screening_v2.whatsapp_natural_say(v_thr.id, v_code, p_now);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2b. Release C: the switch "Hinglish replies", the language of a chat, and the AI line in front of a fixed text.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_natural_hinglish_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.natural_on and c.natural_hinglish_on from screening_v2.whatsapp_control c
                    where c.control_key = 'default'), false);
$$;

-- Compare-and-set on version, one audit row. It sends nothing and starts no call.
create or replace function screening_v2.set_whatsapp_natural_hinglish_switch(
  p_on boolean, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_on is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  update screening_v2.whatsapp_control
     set natural_hinglish_on = p_on, version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'natural_hinglish', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- What one typed message says: hi (Devanagari, or two Hinglish words), en (three words, none of them Hinglish), null
-- (too short to tell, or words we told them to type). The API holds the same list and rule (natural-manners.ts
-- chatVoiceOf); a test compares both.
create or replace function screening_v2.whatsapp_natural_text_voice(p_text text)
returns text
language plpgsql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_words text[];
  v_hi    integer;
  v_weak  integer;
begin
  if p_text ~ '[ऀ-ॿ]' then
    return 'hi';
  end if;
  v_words := array(select m[1] from regexp_matches(lower(translate(coalesce(p_text, ''), '''’', '')), '([a-z]+)', 'g') m);
  select count(*) into v_hi from unnest(v_words) w where w = any (string_to_array(
    'hai|hain|kya|nahi|nhi|kitna|kitni|kaise|kab|kahan|mujhe|aap|aapka|batao|bataiye|hoga|hogi|karna|karu|yaar|bhai|chahiye|milega|milegi|kuch|mein|toh|bhi|abhi|kaam|theek|acha|accha|ji|haan|na|ka|ki|ke|se|ko|par|ho|gaya|gayi|gaye|hoon|hu|raha|rahi|rahe|aayega|aayegi|hone|hona|samjhu|samjha|karo|kar|lo|diya|dijiye|kijiye|sakte|sakti|wala|wali|haath|mera|meri|mere|tum|aapko|kal|aaj|pehle|baad', '|'));
  -- names, English words and small words: in a message of four words or more they do not say Hinglish on their own (N80)
  select count(*) into v_weak from unnest(v_words) w where w in ('diya', 'kar', 'lo', 'ho', 'par', 'se', 'na');
  if v_hi >= 2 and not (cardinality(v_words) >= 4 and v_weak = v_hi) then
    return 'hi';
  end if;
  if v_hi = 0 and cardinality(v_words) >= 3 and array_to_string(v_words, ' ') not in (
    'call me now', 'yes call me', 'yes call then', 'not interested', 'other times', 'change time', 'cancel this time',
    'see times', 'call me tomorrow', 'call me today', 'call me later', 'call me', 'stop all calls', 'stop all messages',
    'dont call me', 'pick a time', 'keep the invite') then
    return 'en';
  end if;
  return null;
end;
$$;

-- The newest of their last 10 typed messages on this thread that says something. Taps never count. Nothing: English.
create or replace function screening_v2.whatsapp_natural_voice_for(p_thread_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select x.v from (
      select screening_v2.whatsapp_natural_text_voice(cm.body) as v, cm.created_at, cm.seq
        from screening_v2.whatsapp_chat_messages cm
       where cm.thread_id = p_thread_id and cm.direction = 'in' and cm.kind = 'text' and cm.body is not null
       order by cm.created_at desc, cm.seq desc nulls last
       limit 10) x
     where x.v is not null
     order by x.created_at desc, x.seq desc nulls last
     limit 1), 'en');
$$;

-- N80: the newest cycle of this application has a live appointment that the candidate did not book on WhatsApp.
create or replace function screening_v2.whatsapp_natural_team_call(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_appointments ap
     where ap.status in ('scheduled', 'confirmed') and ap.source is distinct from 'candidate_whatsapp'
       and ap.engagement_id = (select e.id from screening_v2.phone_engagements e
                                 join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                                where t.id = p_thread_id
                                and not (e.inbound_only and e.terminal_at is null)
                                order by e.cycle_number desc, e.created_at desc, e.id desc limit 1));
$$;

-- p_fn and p_args as for whatsapp_natural_settle, which decides everything and does everything. The line changes no state:
-- it goes in front of the reply that settle has just queued. When that settle sent nothing (their phone is ringing) the
-- line goes on its own; never after STOP, "not interested" or the STOP question, and never when the turn was not ours.
create or replace function screening_v2.whatsapp_natural_settle_led(
  p_thread_id uuid, p_claimed_at timestamptz, p_fn text, p_args jsonb, p_lead text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_before uuid[];
  v_reply  uuid;
  v_line   uuid;
  v_res    jsonb;
begin
  if p_lead is null or btrim(p_lead) = '' or char_length(p_lead) > 300
     or p_fn is null or p_fn not in ('chat', 'book', 'again', 'lexy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  perform 1 from screening_v2.whatsapp_threads where id = p_thread_id for update;
  v_before := array(select m.id from screening_v2.whatsapp_messages m where m.thread_id = p_thread_id and m.status = 'queued');
  v_res := screening_v2.whatsapp_natural_settle(p_thread_id, p_claimed_at, p_fn, p_args, p_now);
  if v_res ->> 'status' is distinct from 'ok' then
    return v_res;
  end if;
  select m.id into v_reply from screening_v2.whatsapp_messages m
   where m.thread_id = p_thread_id and m.status = 'queued' and m.purpose = 'reply' and m.chat_message_id is null
     and m.id <> all (v_before)
   order by m.created_at, m.id limit 1;
  if v_reply is null then
    select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
    if v_res ->> 'sent' is distinct from 'none' or v_thr.opted_out_at is not null or v_thr.pending_confirm = 'stop'
       or v_thr.closed_reason = 'whatsapp_not_interested'
       or exists (select 1 from screening_v2.whatsapp_lexy_invites i
                   where i.thread_id = p_thread_id and i.closed_reason = 'not_interested') then
      return v_res;
    end if;
  end if;
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (p_thread_id, 'out', 'text', btrim(p_lead), p_now)
  returning id into v_line;
  if v_reply is null then
    perform screening_v2.whatsapp_queue_reply(p_thread_id, 'chat', p_now, v_line);
    return v_res || jsonb_build_object('sent', 'chat');
  end if;
  update screening_v2.whatsapp_messages set chat_message_id = v_line, led = true where id = v_reply;
  return v_res || jsonb_build_object('led', true);
end;
$$;

-- N81: did they tap "Not interested" after this cycle's call was planned or booked, with nothing later that asks for a
-- call? Later is: a press of "Call me now" that was not refused, a live booking made since (theirs or the team's), a new
-- cycle. True: no call of this cycle goes out, whoever booked it, and the candidate page says why. Read only; no switch.
-- The "no" counts from the moment we answered it: answer_at is when they tapped, tap_outcome_at when we handled the press, so
-- a press just before the "no" would look later (N103).
-- A second "no" after such a press changes no answer, but we say "We won't call you" once more: that reply counts too (N112).
-- A cold lead is as today: after the "no" only a yes of theirs frees a call, so nothing else is looked at.
create or replace function screening_v2.whatsapp_said_no(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.whatsapp_threads t on t.application_link_id = l.id
      cross join lateral (select greatest(t.answer_at, t.closed_at, (
        select max(m.created_at) from screening_v2.whatsapp_messages m
         where m.thread_id = t.id and m.purpose = 'reply' and m.reply_code = 'not_interested')) as said_at) n
     where e.id = p_engagement_id and t.lane in ('warm', 'cold') and t.answer = 'no'
       and (l.call_lane is not distinct from 'cold' or (
       e.created_at <= n.said_at
       and not coalesce(t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow', 'booked') and t.tap_outcome_at > n.said_at, false)
       and not exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed') and ap.source <> 'system_deferral'
                          and ap.created_at > n.said_at))));
$$;

-- N128: they said no, and a later press or booking freed the call: it can go out again.
create or replace function screening_v2.whatsapp_natural_freed(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
     where t.id = p_thread_id and t.answer = 'no' and e.terminal_at is null and not e.inbound_only
       and not screening_v2.whatsapp_said_no(e.id));
$$;

-- N112, N128: "not interested" once more. The question about it is answered (an open STOP question stays), an older press
-- that arrives later no longer counts, and the team is told where the first "no" would tell them: the phone is ringing, or
-- a cycle stays open that is now refused. Before the reply is queued: that one makes the call refused.
create or replace function screening_v2.whatsapp_natural_no_kept(p_thread_id uuid, p_at timestamptz, p_now timestamptz)
returns void
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  update screening_v2.whatsapp_threads t
     set answer_at = greatest(t.answer_at, p_at),
         pending_confirm_at = case when t.pending_confirm = 'no' then null else t.pending_confirm_at end,
         pending_confirm = case when t.pending_confirm = 'no' then null else t.pending_confirm end,
         needs_team = t.needs_team or screening_v2.whatsapp_natural_freed(t.id) or exists (
           select 1 from screening_v2.phone_engagements e
            where e.application_link_id = t.application_link_id and e.terminal_at is null and not e.inbound_only
              and (e.state not in ('pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled') or e.created_at > t.answer_at)),
         updated_at = p_now
   where t.id = p_thread_id and t.answer = 'no';
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Re-declared, each body as it was plus the marked hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_natural_voice_set()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.purpose = 'reply' and new.voice is null and screening_v2.whatsapp_natural_on() then
    new.voice := 'en';
    -- ▼ 0261 times hinglish voice
    if screening_v2.whatsapp_natural_hinglish_on() then
      new.voice := screening_v2.whatsapp_natural_voice_for(new.thread_id);
    end if;
    -- ▲ 0261 times hinglish voice
    -- A question that holds the calls (N25, N26) settles an earlier "call me now" on the threads it holds: no "I
    -- couldn't call you just now" and no "I'll call you soon" while it is open. Skip locked: never waits for a thread.
    if new.reply_code in ('confirm_no', 'confirm_stop', 'lexy_confirm_stop') then
      update screening_v2.whatsapp_threads set tap_followup_at = new.created_at
       where id in (select t.id from screening_v2.whatsapp_threads t
                     where t.recipient_sha256 = new.recipient_sha256
                       and (new.reply_code <> 'confirm_no' or t.id = new.thread_id)
                       and t.tap_at is not null and t.tap_followup_at is null
                     order by t.id for update skip locked);
    end if;
  end if;
  return new;
end;
$$;

create or replace function screening_v2.whatsapp_natural_switch_state()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  -- ▼ 0261 times state
  return jsonb_build_object('status', 'ok', 'natural_on', coalesce(v_ctl.natural_on, false), 'version', v_ctl.version,
                            'times_on', v_ctl.natural_times_on, 'natural_hinglish_on', v_ctl.natural_hinglish_on);
  -- ▲ 0261 times state
  return jsonb_build_object('status', 'ok', 'natural_on', coalesce(v_ctl.natural_on, false), 'version', v_ctl.version);
end;
$$;

create or replace function screening_v2.whatsapp_natural_kind(
  p_purpose text, p_variant text, p_code text, p_voice text, p_body text)
returns text
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when p_purpose = 'cold_question' then 'cold_first'
    when p_purpose = 'warm_notice' then case when p_variant = 'tap' then 'tap_notice' else 'notice' end
    when p_purpose in ('lexy_invite', 'lexy_reminder') then 'lx_first'
    when p_code like 'bkask\_%' then 'book'
    when p_code like 'bklist%' then 'times'
    -- ▼ 0261 times kind
    when p_code like 'bkopt%' then 'times'
    when p_code in ('nat_soft', 'nat_soft_cold') then 'said'
    -- ▲ 0261 times kind
    when p_code in ('confirm_yes', 'nat_call', 'nat_fb_b') then 'call_cold'
    when p_code = 'fallback_buttons' and p_voice is not null then 'call_cold'
    when p_code in ('chat_tap', 'tap_missed', 'tap_lapsed', 'nat_now') then 'call'
    when p_code = 'confirm_tomorrow' then 'tomorrow'
    when p_code = 'confirm_no' then 'not_int'
    when p_code = 'confirm_stop' then 'stop'
    when p_code = 'nat_role' then 'role'
    when p_code = 'lexy_confirm_no' then 'lx_not_int'
    when p_code = 'lexy_confirm_stop' then 'lx_stop'
    -- ▼ 0261 times no detail
    when p_code = 'chat' and screening_v2.whatsapp_natural_else_form(p_body) then 'chat_q'
    -- ▲ 0261 times no detail
    when p_code = 'chat' then case when p_body ~ '\?[^[:alnum:]]*$' then 'chat_q' end
    when p_code like 'bkok\_%' or p_code like 'bkmoved\_%' or p_code like 'bkhave\_%' or p_code like 'bktaken\_%'
      or p_code in ('bkcancelled', 'bknone', 'stop', 'not_interested', 'tomorrow', 'no_more_deferrals', 'late_yes',
                    'yes_in_hours', 'yes_soon', 'yes_out_of_hours', 'tap_calling', 'tap_soon', 'tap_out_of_hours',
                    'tap_tomorrow', 'tap_booked', 'tap_closed', 'nat_ack', 'nat_when', 'nat_when_call', 'nat_bye',
                    'nat_still', 'nat_done', 'nat_none', 'lexy_booked', 'lexy_booked_info', 'lexy_cancel_how',
                    'lexy_not_interested', 'lexy_link') then 'said'
  end;
$$;

create or replace function screening_v2.whatsapp_natural_else_form(p_body text)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((regexp_match(p_body, '([^.!?' || chr(10) || ']*)\?[^[:alnum:]]*$'))[1]
    ~* '(anything|something) else|any (other|more|further)|any questions?|other questions?|aur kuch|kuch aur|koi (aur )?sawaa?l',
    -- ▼ 0261 times no detail
    -- N112: the second sentence of "I don't have that detail here" and "That one I don't know either": it offers more
    -- about the role, so a "no" to it is a goodbye. The same sentences are in the API (a test compares them).
    exists (select 1 from unnest(array['I can tell you more about the role.',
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
                               'Aap location ke baare mein pooch sakte hain.']) as x
             where right(regexp_replace(p_body, '\s+$', ''), length(x)) = x),
    -- ▲ 0261 times no detail
    false);
$$;

create or replace function screening_v2.whatsapp_natural_open_ask(
  p_thread_id uuid, p_at timestamptz, p_mid text, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_from text;
  v_new  screening_v2.whatsapp_messages%rowtype;
  r      record;
  v_k    text;
  v_said boolean := false;
  v_fresh boolean;
  v_n    integer := 0;
begin
  select t.recipient_sha256 into v_from from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  select m.* into v_new
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
   where t.recipient_sha256 = v_from and m.status not in ('failed', 'skipped')
   order by m.created_at desc, m.id desc
   limit 1;
  for r in
    select m.*, cm.body from screening_v2.whatsapp_messages m
      left join screening_v2.whatsapp_chat_messages cm on cm.id = m.chat_message_id
     where m.thread_id = p_thread_id and m.status not in ('failed', 'skipped')
     order by m.created_at desc, m.id desc
     limit 10
  loop
    v_n := v_n + 1;
    v_k := screening_v2.whatsapp_natural_kind(r.purpose, r.variant, r.reply_code, r.voice, r.body);
    if v_n = 1 then
      v_said := coalesce(v_k = 'said', false) and r.id = v_new.id;
    end if;
    exit when v_k in ('said', 'notice');
    -- a chat question that is not the newest word any more asks nothing
    continue when v_k is null or (v_k = 'chat_q' and r.id is distinct from v_new.id);
    v_fresh := r.id = v_new.id and r.status in ('sent', 'delivered', 'read') and r.sent_at is not null
               and p_at is not null and date_trunc('second', r.sent_at) <= p_at
               and r.created_at > p_now - interval '24 hours'
               and not exists (
                 select 1 from screening_v2.whatsapp_threads t
                   join screening_v2.whatsapp_inbound_receipts x on x.thread_id = t.id
                  where t.recipient_sha256 = v_from and x.provider_sha256 is distinct from p_mid
                    and x.kind <> 'reaction' and x.received_at > r.created_at
                    -- a filler (N59) or an answer met by the question already on their phone (N60) leaves it open
                    and coalesce(x.class, '') not in ('filler', 'met'));
    return jsonb_build_object(
      -- ▼ 0261 times hinglish ask
      'voice', r.voice,
      -- ▲ 0261 times hinglish ask
      'state', case when v_fresh then 'fresh' else 'stale' end, 'kind', v_k, 'code', r.reply_code, 'id', r.id,
      'slot', case when v_k = 'book' then substr(r.reply_code, 7) end,
      'old', r.created_at <= p_now - interval '24 hours',
      'else', v_k = 'chat_q' and screening_v2.whatsapp_natural_else_form(r.body),
      'newest_here', v_new.thread_id = p_thread_id, 'newest_code', v_new.reply_code, 'said', v_said, 'said_at', v_new.created_at);
  end loop;
  return jsonb_build_object('state', 'none', 'newest_here', coalesce(v_new.thread_id = p_thread_id, false),
                            'newest_code', v_new.reply_code, 'said', v_said, 'said_at', v_new.created_at);
end;
$$;

create or replace function screening_v2.whatsapp_natural_wish(
  p_thread_id uuid, p_wish jsonb, p_at timestamptz, p_xpp boolean, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_kind text := p_wish ->> 'kind';
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  -- ▼ 0261 times wish
  if v_kind = 'when' and v_thr.lane is distinct from 'lexy' and screening_v2.whatsapp_natural_times_on()
     and screening_v2.whatsapp_book_on() then
    if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
    end if;
    if (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
         where e.application_link_id = v_thr.application_link_id
         and not (e.inbound_only and e.terminal_at is null)
         order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) ->> 'ask' = 'stop' then
      return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_when_time(p_thread_id, p_wish, p_xpp, p_now);
  end if;
  -- ▲ 0261 times wish
  if v_thr.lane = 'lexy' or v_kind is null or v_kind not in ('at', 'refused', 'tomorrow')
     or (v_kind <> 'tomorrow' and not screening_v2.whatsapp_book_on()) then
    return null;
  end if;
  if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
  end if;
  if (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
       where e.application_link_id = v_thr.application_link_id
       and not (e.inbound_only and e.terminal_at is null)
       order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) ->> 'ask' = 'stop' then
    return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
  end if;
  if screening_v2.whatsapp_natural_rang_in(p_thread_id) then   -- N27
    return screening_v2.whatsapp_natural_rang(p_thread_id, '{}'::jsonb, 'text', v_kind, p_at, p_xpp, p_paused, p_chat, p_now);
  end if;
  if v_kind = 'tomorrow' then
    return screening_v2.whatsapp_apply_action(p_thread_id, 'tomorrow', 'text', p_at, p_paused, p_chat, p_now);
  end if;
  return screening_v2.whatsapp_book_apply(
    p_thread_id, case v_kind when 'at' then 'book_ask' else 'book_refused' end,
    case v_kind when 'at' then p_wish ->> 'slot' else p_wish ->> 'why' end, 'text', p_at, coalesce(p_xpp, false), p_now);
end;
$$;

create or replace function screening_v2.whatsapp_natural_open_threads(p_digest text, p_now timestamptz)
returns uuid[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(array_agg(t.id order by t.last_outbound_at desc, t.id), '{}'::uuid[])
    from screening_v2.whatsapp_threads t
   where t.recipient_sha256 = p_digest and t.last_outbound_at > p_now - interval '7 days'
     and t.opted_out_at is null
     -- ▼ 0261 times callable
     and (t.lane = 'lexy' or t.pending_confirm = 'stop' or screening_v2.whatsapp_natural_callable(t.id, p_now))
     -- ▲ 0261 times callable
     and screening_v2.whatsapp_thread_open(t.id, p_now)
     and (t.lane = 'lexy' or t.pending_confirm = 'stop'
          or screening_v2.whatsapp_natural_call_state(t.application_link_id) <> 'done');
$$;

create or replace function screening_v2.whatsapp_natural_once(
  p_from text, p_seen jsonb, p_item jsonb, p_mid text, p_done text, p_at timestamptz, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_new screening_v2.whatsapp_messages%rowtype;
  v_n   integer;
begin
  if p_item ->> 'kind' = 'button' or (p_seen ->> 'at')::timestamptz is null
     or (p_seen ->> 'at')::timestamptz <= p_now - interval '60 seconds'
     or p_done in ('yes', 'no', 'tomorrow', 'stop', 'stop_maybe', 'link', 'late_yes', 'tap_stamped', 'book_take_ok',
                   'book_take_moved', 'book_cancel_ok', 'chat', 'interviewed_chat') then
    return false;
  end if;
  select count(*) into v_n
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
   where t.recipient_sha256 = p_from and m.created_at >= p_now - interval '1 millisecond'
     and not (p_seen -> 'ids') ? m.id::text;
  if v_n <> 1 then
    return false;
  end if;
  select m.* into v_new
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
   where t.recipient_sha256 = p_from and m.created_at >= p_now - interval '1 millisecond'
     and not (p_seen -> 'ids') ? m.id::text;
  -- ▼ 0261 times once
  -- "ok" written before they could read our offer of times: the plain list would ask the same thing once more
  if v_new.reply_code like 'bklist\_%' then
    select coalesce(max(o.reply_code), v_new.reply_code) into v_new.reply_code from screening_v2.whatsapp_messages o
     where (p_seen -> 'ids') ? o.id::text and o.thread_id = v_new.thread_id and o.reply_code like 'bkopt%';
  end if;
  -- ▲ 0261 times once
  if v_new.purpose <> 'reply' or v_new.status <> 'queued' or v_new.reply_code in ('confirm_stop', 'lexy_confirm_stop')
     or (v_new.chat_message_id is not null and v_new.reply_code <> 'nat_role')
     or not exists (
       select 1 from screening_v2.whatsapp_messages o
        where (p_seen -> 'ids') ? o.id::text and o.created_at = (p_seen ->> 'at')::timestamptz
          and o.thread_id = v_new.thread_id and o.reply_code = v_new.reply_code
          -- N64: only words written before they could read ours; later ones are an answer to it
          and (o.sent_at is null or p_at <= o.sent_at + interval '5 seconds')
          and (select c.body from screening_v2.whatsapp_chat_messages c where c.id = o.chat_message_id)
              is not distinct from (select c.body from screening_v2.whatsapp_chat_messages c where c.id = v_new.chat_message_id))
     -- a "no" asked about anew (a booking came between) is held by this very message
     or exists (select 1 from screening_v2.whatsapp_threads t
                 where t.id = v_new.thread_id and t.pending_confirm = 'no' and t.pending_confirm_at >= p_now) then
    return false;
  end if;
  update screening_v2.whatsapp_threads set thumb_message_id = null where thumb_message_id = v_new.id;
  delete from screening_v2.whatsapp_messages where id = v_new.id;
  delete from screening_v2.whatsapp_chat_messages where id = v_new.chat_message_id;
  -- whatever the words were: the question already on its way stays open for their next answer (N64)
  update screening_v2.whatsapp_inbound_receipts set class = 'met' where provider_sha256 = p_mid;
  return true;
end;
$$;

create or replace function screening_v2.whatsapp_natural_tap(
  p_thread_id uuid, p_seen jsonb, p_item jsonb, p_action text, p_done text, p_at timestamptz, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_inv  screening_v2.whatsapp_lexy_invites%rowtype;
  v_code text;
  -- ▼ 0261 times now declare
  v_twice uuid;
  -- ▲ 0261 times now declare
begin
  -- N86: a time typed while the call rings or is on: no words now, but the team sees it
  if p_item ->> 'kind' = 'text' and p_item -> 'book' ->> 'kind' in ('at', 'refused')
     and (p_done like '%\_in\_call' or (p_done = 'nat_quiet' and screening_v2.whatsapp_natural_talking(p_thread_id, p_now))) then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  end if;
  -- ▼ 0261 times now once
  -- N97: the answer to a typed "call me now" that they have already is not sent again: the team sees it instead
  if p_item ->> 'kind' = 'text' and p_done like 'tap\_%' then
    select m.id into v_twice from screening_v2.whatsapp_messages m
     where m.thread_id = p_thread_id and m.purpose = 'reply' and m.status = 'queued' and m.chat_message_id is null
       and m.created_at >= p_now - interval '1 millisecond' and not (p_seen -> 'ids') ? m.id::text
       and screening_v2.whatsapp_natural_now_said(p_thread_id, m.reply_code, m.id, p_now)
     order by m.created_at desc limit 1;
    if v_twice is not null then
      update screening_v2.whatsapp_threads
         set needs_team = true, updated_at = p_now, thumb_message_id = nullif(thumb_message_id, v_twice) where id = p_thread_id;
      delete from screening_v2.whatsapp_messages where id = v_twice;
      return;
    end if;
  end if;
  -- ▲ 0261 times now once
  -- a button; and a typed "call me now" when no call rings or is about to: the line dropped and nobody can call back
  -- (N84), or their press of before can no longer go out (N85)
  if (p_item ->> 'kind' is distinct from 'button' and coalesce(p_done, '') not in ('tap_in_call', 'tap_again'))
     or p_done in ('opted_out', 'no_thread', 'chat', 'interviewed_chat', 'stop') then
    return;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null or v_thr.opted_out_at is not null or exists (
       select 1 from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
        where t.recipient_sha256 = v_thr.recipient_sha256 and m.created_at >= p_now - interval '1 millisecond'
          and not (p_seen -> 'ids') ? m.id::text) then
    return;
  end if;
  if exists (
       select 1 from (select cm.kind, cm.body, cm.created_at from screening_v2.whatsapp_chat_messages cm
                       where cm.thread_id = v_thr.id and cm.direction = 'in'
                       order by cm.seq desc nulls last, cm.created_at desc offset 1 limit 1) b
        where b.kind = 'button' and b.body is not distinct from left(p_item ->> 'label', 64)
          and b.created_at > p_at - interval '60 seconds') then
    return;
  end if;
  if v_thr.lane <> 'lexy' and screening_v2.whatsapp_natural_talking(v_thr.id, p_now) then
    return;   -- N63: they are on the phone with us
  end if;
  if v_thr.lane = 'lexy' then
    select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = v_thr.id;
    v_code := case when v_inv.closed_reason = 'not_interested' then 'lexy_not_interested'
                   when v_inv.closed_reason = 'booked' then 'lexy_booked_info'
                   when v_thr.pending_confirm = 'stop' then 'lexy_confirm_stop'
                   when v_thr.pending_confirm = 'no' then 'lexy_confirm_no'
                   else 'lexy_unknown' end;
  elsif p_action = 'no' and v_thr.answer is not distinct from 'no' then
    v_code := 'not_interested';
    -- ▼ 0261 times no kept
    -- N112: the question "are you not interested?" is answered with it
    perform screening_v2.whatsapp_natural_no_kept(v_thr.id, p_at, p_now);
    -- ▲ 0261 times no kept
  else
    v_code := screening_v2.whatsapp_natural_ack_code(v_thr.id, coalesce(p_item ->> 'book_xpp', '') = 'true', p_now);
    if v_code in ('confirm_stop', 'lexy_confirm_stop') then
      perform screening_v2.whatsapp_natural_ack(v_thr.id, false, p_now);   -- on the thread that asked it
      return;
    end if;
    if v_code is null and p_item ->> 'kind' is distinct from 'button' then
      return;
    end if;
    v_code := coalesce(v_code, 'tap_calling');   -- null: their phone is ringing, or about to (whatsapp_natural_ringing)
  end if;
  -- ▼ 0261 times now again
  if p_item ->> 'kind' = 'text' and screening_v2.whatsapp_natural_now_said(v_thr.id, v_code, null, p_now) then   -- N97
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return;
  end if;
  -- ▲ 0261 times now again
  perform screening_v2.whatsapp_natural_say(v_thr.id, v_code, p_now);
end;
$$;

create or replace function screening_v2.whatsapp_natural_pick(
  p_from text, p_thread_id uuid, p_action text, p_item jsonb, p_mid text, p_at timestamptz,
  p_paused boolean, p_chat boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_nat    jsonb := p_item -> 'nat';
  v_kind   text := p_item ->> 'kind';
  v_class  text := p_item ->> 'class';
  v_same   jsonb := jsonb_build_object('thread', p_thread_id, 'action', p_action);
  v_text   text := lower(btrim(regexp_replace(coalesce(p_item ->> 'text', ''), '\s+', ' ', 'g')));
  v_xpp    boolean := coalesce(p_item ->> 'book_xpp', '') = 'true';
  v_acting boolean;
  v_asked  boolean;
  v_match  boolean;
  v_new    record;
  v_open   uuid[];
  v_hits   uuid[];
  v_to     uuid;
  v_titles integer;
  v_id     uuid;
  v_ask    jsonb;
  -- ▼ 0261 times pick declare
  v_when   jsonb := screening_v2.whatsapp_natural_time_of(p_item);
  -- ▲ 0261 times pick declare
begin
  for v_id in select t.id from screening_v2.whatsapp_threads t
               where t.recipient_sha256 = p_from order by t.id for update loop
    v_titles := coalesce(v_titles, 0) + 1;
  end loop;
  if coalesce(v_titles, 0) < 2 or p_action = 'stop' or v_class = 'stop' or p_item ->> 'choice' = 'stop' then
    return v_same;
  end if;
  select m.* into v_new
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
   where t.recipient_sha256 = p_from and m.status not in ('failed', 'skipped')
   order by m.created_at desc, m.id desc
   limit 1;

  -- a tap on "1. <title>": only on the newest question of that kind (an older one numbered other roles)
  if v_kind = 'button' and v_nat ->> 'pick' = 'true' then
    select t.id into v_to from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from
       and t.role_slot = case v_nat ->> 'role' when 'a' then 1 when 'b' then 2 when 'c' then 3 end;
    if v_to is not null and exists (
         select 1 from screening_v2.whatsapp_messages m
          where m.provider_sha256 = p_item ->> 'context_sha'
            and m.id = (select m2.id from screening_v2.whatsapp_threads t2
                          join screening_v2.whatsapp_messages m2 on m2.thread_id = t2.id
                         where t2.recipient_sha256 = p_from and m2.reply_code = 'nat_role'
                           and m2.status not in ('failed', 'skipped')
                         order by m2.created_at desc, m2.id desc limit 1)) then
      return screening_v2.whatsapp_natural_chosen(v_to, p_item, p_mid, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    v_open := screening_v2.whatsapp_natural_open_threads(p_from, p_now);
    v_to := coalesce(v_open[1], p_thread_id);
    if v_to is null then
      return v_same;
    end if;
    if cardinality(v_open) < 2 then
      return screening_v2.whatsapp_natural_chosen(v_to, p_item, p_mid, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    update screening_v2.whatsapp_inbound_receipts set thread_id = v_to where provider_sha256 = p_mid;
    update screening_v2.whatsapp_threads set last_inbound_at = greatest(coalesce(last_inbound_at, p_at), p_at) where id = v_to;
    return jsonb_build_object('done', screening_v2.whatsapp_natural_ask_role(v_to, false, null, p_now));
  end if;

  -- a quoted message or a button always names its own application
  v_match := (coalesce(p_item ->> 'context_sha', '') <> '' and exists (
                select 1 from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
                 where m.provider_sha256 = p_item ->> 'context_sha' and t.recipient_sha256 = p_from))
             or (coalesce(p_item ->> 'thread_hint', '') <> '' and p_thread_id::text = p_item ->> 'thread_hint');
  if v_match or p_thread_id is null then
    return v_same;
  end if;

  v_open := screening_v2.whatsapp_natural_open_threads(p_from, p_now);
  v_asked := coalesce(v_new.reply_code = 'nat_role' and v_new.created_at > p_now - interval '24 hours', false);
  -- ▼ 0261 times pick
  -- "6" or "evening" right after our own question for a time belongs to that question
  if v_when ->> 'bare' = 'true' then
    if v_new.thread_id is not null and screening_v2.whatsapp_natural_asked_time(v_new.thread_id, p_at, p_mid, p_now) then
      return jsonb_build_object('thread', v_new.thread_id, 'action', null);
    end if;
    v_when := null;
  end if;
  -- "don't call before 6" is a time here, not a STOP phrase
  if v_when is not null then
    v_class := 'other';
  end if;
  -- ▲ 0261 times pick
  -- a STOP phrase never asks which application, and never chooses one: it acts at once (N28)
  if v_class = 'stop_maybe' then
    return jsonb_build_object('thread', coalesce(v_open[1], p_thread_id), 'action', null);
  end if;
  -- N59: "hmm" straight after a question belongs to that question, whichever application asked it
  if v_kind = 'text' and v_nat ->> 'filler' = 'true'
     and screening_v2.whatsapp_natural_open_ask(v_new.thread_id, p_at, p_mid, p_now) ->> 'state' = 'fresh' then
    return jsonb_build_object('thread', v_new.thread_id, 'action', null);
  end if;
  -- words that would act on an application. The API leaves `tap` and `book` out when there is nothing to say, so each
  -- part is made false, never null (N29)
  v_acting := v_kind = 'text' and (coalesce(v_nat ->> 'ans', '') <> ''
                                   or coalesce(v_class in ('yes', 'no', 'tomorrow'), false)
                                   or coalesce(p_item ->> 'tap', '') = 'true'
                                   or coalesce(p_item -> 'book' ->> 'kind', '') in ('at', 'refused'));

  -- ▼ 0261 times pick acts
  v_acting := v_acting or v_when is not null;
  -- ▲ 0261 times pick acts
  -- right after the question: "1", or a text that is a title or a part of one. A longer sentence that names a role
  -- never chooses (N28)
  if v_asked and v_kind = 'text' and v_text <> '' then
    if coalesce(v_nat ->> 'role', '') in ('a', 'b', 'c') then
      select array_agg(t.id) into v_hits from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from
         and t.role_slot = case v_nat ->> 'role' when 'a' then 1 when 'b' then 2 else 3 end;
    elsif not v_acting then
      v_text := btrim(v_text, ' .!,');
      select array_agg(t.id) into v_hits from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from and t.role_slot is not null and v_text <> ''
         and (v_text = lower(screening_v2.whatsapp_natural_title(t.id))
              or (length(v_text) >= 4 and position(v_text in lower(screening_v2.whatsapp_natural_title(t.id))) > 0));
    end if;
    if cardinality(v_hits) = 1 then
      return screening_v2.whatsapp_natural_chosen(v_hits[1], p_item, p_mid, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
  end if;

  -- an answer, a time or "tomorrow" belongs to the question it answers: the newest message on their phone (N31). The
  -- notice with buttons offers now, tomorrow or no call: a clock time answers none of them, so it asks which (N39)
  if v_acting and not v_asked then
    v_ask := screening_v2.whatsapp_natural_open_ask(v_new.thread_id, p_at, p_mid, p_now);
  end if;
  -- ▼ 0261 times pick notice
  if v_when is not null and v_ask ->> 'kind' = 'tap_notice' then
    v_ask := null;   -- a time answers none of the notice's buttons, as a clock time (N39)
  end if;
  -- ▲ 0261 times pick notice
  if v_ask ->> 'state' = 'fresh'
     and not (v_ask ->> 'kind' = 'tap_notice' and coalesce(p_item -> 'book' ->> 'kind', '') in ('at', 'refused')) then
    return jsonb_build_object('thread', v_new.thread_id, 'action', null);
  end if;
  select t.id into v_to from screening_v2.whatsapp_threads t
   where t.recipient_sha256 = p_from and t.role_until > p_now and t.id = any (v_open)
   order by t.role_until desc limit 1;
  if v_to is not null then
    update screening_v2.whatsapp_threads set role_until = p_now + interval '24 hours' where id = v_to;
    return jsonb_build_object('thread', v_to, 'action', null);
  end if;
  if cardinality(v_open) = 1 then
    return jsonb_build_object('thread', v_open[1], 'action', null);
  end if;
  if cardinality(v_open) = 0 then
    return jsonb_build_object('thread', p_thread_id, 'action', null);   -- the newest written one
  end if;
  select count(distinct lower(screening_v2.whatsapp_natural_title(x.id))) into v_titles from unnest(v_open) as x(id);
  if v_titles < 2 or v_kind <> 'text' then
    return jsonb_build_object('thread', v_open[1], 'action', null);
  end if;
  -- ▼ 0261 times pick quiet
  -- the call waits all the same, whoever answers them
  if v_when is not null and (coalesce(p_paused, false) or exists (
       select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.staff_quiet_until > p_now)) then
    perform screening_v2.whatsapp_natural_when_hold(v_open[1], v_when, p_now);
  elsif v_kind = 'text' and p_item -> 'book' ->> 'kind' = 'at' and screening_v2.whatsapp_natural_times_on()
        and screening_v2.whatsapp_book_on() and exists (
          select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.staff_quiet_until > p_now) then
    perform screening_v2.whatsapp_natural_when_hold(
      v_open[1], jsonb_build_object('k', 'at', 'slot', p_item -> 'book' ->> 'slot'), p_now);   -- "call me at 6 pm" (N112)
  end if;
  -- ▲ 0261 times pick quiet
  -- paused, or a colleague holds one of the threads: as before (kept for the team, no reply)
  if coalesce(p_paused, false) or exists (select 1 from screening_v2.whatsapp_threads t
                                           where t.recipient_sha256 = p_from and t.staff_quiet_until > p_now) then
    return jsonb_build_object('thread', v_open[1], 'action', 'ambiguous');
  end if;
  -- They wrote on without choosing: ordinary words go to the chat of the newest application, the question is not asked
  -- again (N29). Words that act may not act on an application nobody named: "yes" to "which one?" gets the question once
  -- more, and only once in a row; after that the chat takes those too.
  if v_asked and (not v_acting or coalesce((
       select m.reply_code from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
        where t.recipient_sha256 = p_from and m.status not in ('failed', 'skipped') and m.id <> v_new.id
        order by m.created_at desc, m.id desc limit 1), '') = 'nat_role') then
    return jsonb_build_object('thread', case when v_new.thread_id = any (v_open) then v_new.thread_id else v_open[1] end,
                              'action', case when v_acting then 'nat_chat' end);
  end if;
  -- asked today, never chosen, and the bot has answered since: ordinary words go on in the chat that answered (N29)
  if not v_acting and v_new.purpose = 'reply' and v_new.thread_id = any (v_open) and v_new.created_at > p_now - interval '24 hours'
     and exists (select 1 from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
                  where t.recipient_sha256 = p_from and m.reply_code = 'nat_role' and m.status not in ('failed', 'skipped')
                    and m.created_at > p_now - interval '24 hours') then
    return jsonb_build_object('thread', v_new.thread_id, 'action', null);
  end if;
  return jsonb_build_object('thread', v_open[1], 'action', case when v_acting then 'nat_role_act' else 'nat_role' end);
end;
$$;

create or replace function screening_v2.whatsapp_natural_route(
  p_thread_id uuid, p_item jsonb, p_kind text, p_action text, p_mid text, p_at timestamptz,
  p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_nat    jsonb := p_item -> 'nat';
  v_ans    text := v_nat ->> 'ans';
  v_plain  boolean := coalesce((v_nat ->> 'plain')::boolean, false);
  v_type   text := v_nat ->> 'mtype';
  v_xpp    boolean := coalesce(p_item ->> 'book_xpp', '') = 'true';
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_q      jsonb;
  v_k      text;
  v_fresh  boolean;
  v_said   boolean;
  v_call   text;
  v_lexy   boolean;
  v_open   boolean;
  v_over   boolean;
  v_done   text;
  v_code   text;
  v_held   boolean;
  v_rang   boolean;
  v_not    timestamptz;   -- their newest "no" to the STOP question, on any application of the number
  -- a time or "tomorrow" in this message, kept if we must ask which application it is about (N39)
  v_wish   jsonb := case when p_item -> 'book' ->> 'kind' in ('at', 'refused') then p_item -> 'book'
                         when p_item ->> 'class' = 'tomorrow' then '{"kind":"tomorrow"}'::jsonb end;
  -- ▼ 0261 times route declare
  v_when   jsonb := screening_v2.whatsapp_natural_time_of(p_item);
  -- ▲ 0261 times route declare
begin
  -- ▼ 0261 times route
  if v_when is not null and p_action in ('other', 'stop_maybe', 'nat_role', 'nat_role_act', 'nat_chat') then
    v_done := screening_v2.whatsapp_natural_time_route(p_thread_id, v_when, p_item, p_action, p_mid, p_at, p_paused, p_chat, p_now);
    if v_done is not null then
      return v_done;
    end if;
  end if;
  if v_nat ->> 'soft' = 'true' and p_action = 'other' and p_kind = 'text' and v_ans is null then
    v_done := screening_v2.whatsapp_natural_soft(p_thread_id, p_paused, p_now);
    if v_done is not null then
      return v_done;
    end if;
  end if;
  -- ▲ 0261 times route
  if jsonb_typeof(v_nat) is distinct from 'object' or p_action in ('stop', 'stop_maybe') then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null then
    return null;
  end if;
  if p_action in ('nat_role', 'nat_role_act') then
    -- an ordinary message, a time or "tomorrow" waits for the choice and is answered after it; "yes", "call me" and
    -- the like are asked again there
    return screening_v2.whatsapp_natural_ask_role(
      p_thread_id, p_action = 'nat_role' or (v_ans is null and (coalesce(p_chat, false) or v_wish is not null)), v_wish, p_now);
  end if;
  if p_action = 'nat_chat' then
    return screening_v2.whatsapp_natural_chat(p_thread_id, p_at, p_paused, p_chat, p_now);
  end if;
  v_lexy := v_thr.lane = 'lexy';
  v_call := case when v_lexy then 'live' else screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) end;

  -- N26: calls to this number wait for the answer to a STOP question asked on ANOTHER application
  v_rang := screening_v2.whatsapp_natural_rang_in(v_thr.id);
  v_held := not v_lexy and (v_call = 'live' or v_rang) and v_thr.pending_confirm is distinct from 'stop' and coalesce((
    select h ->> 'ask' = 'stop' from (
      select screening_v2.whatsapp_natural_hold(e.id, p_now) as h from screening_v2.phone_engagements e
       where e.application_link_id = v_thr.application_link_id
       and not (e.inbound_only and e.terminal_at is null)
       order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) x), false);

  -- N25, N26, N30, N45: a wish for a call from BEFORE the open question (it arrives late) never frees the call
  -- N82: nor one from before their "no" to the STOP question (either bot asked it), however late we handle it
  select max(n.not_stop_at) into v_not from screening_v2.whatsapp_threads n where n.recipient_sha256 = v_thr.recipient_sha256;
  if ((v_thr.pending_confirm_at > p_at and (v_thr.pending_confirm = 'stop' or v_thr.pending_confirm = 'no')) or v_not > p_at)
     and not v_lexy and (p_action in ('now', 'tap_off', 'tomorrow') or (p_kind = 'button' and p_action = 'yes')
                         or (p_kind = 'button' and p_item ->> 'choice' in ('pick', 'at', 'times'))) then
    return 'stale';
  end if;
  -- N83: that "no" ended an earlier "Call me now": the next one is a new request, not the same one again
  if v_thr.tap_outcome = 'stamped' and v_thr.tap_outcome_at <= v_not then
    update screening_v2.whatsapp_threads set tap_outcome = 'soon' where id = v_thr.id;
    v_thr.tap_outcome := 'soon';
  end if;

  -- N36: the "Call me later" button of the open STOP question means what a typed "no" to it means
  if p_kind = 'button' and p_action = 'later' and v_thr.pending_confirm = 'stop' and not v_lexy then
    return screening_v2.whatsapp_natural_not_stop(v_thr.id, 'button', p_at, p_paused, p_chat, p_now);
  end if;
  -- N65: Lexy's button for it acts as before; calls to the number wait for the next calling day
  if p_kind = 'button' and v_lexy and p_action in ('later', 'keep') and v_thr.pending_confirm = 'stop' then
    update screening_v2.whatsapp_threads set not_stop_at = p_now where id = v_thr.id;
  end if;

  -- 1. buttons: new only after the screening call, while a question holds the call, and for a second Yes
  if p_kind = 'button' then
    if v_call = 'done' and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                            or p_item ->> 'choice' in ('pick', 'at', 'times', 'unbook')) then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    -- "Call me" in any form while the number is held: nothing is promised; the open question goes again. The tap
    -- still answers "Are you not interested?" here, and the team sees it.
    if v_held and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                   or p_item ->> 'choice' in ('pick', 'at', 'times')) then
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null
       where id = v_thr.id and pending_confirm_at <= p_at;
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    if p_action = 'tap_off' and v_thr.pending_confirm = 'stop' and not v_lexy then   -- N63
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    if v_rang and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                   or p_item ->> 'choice' in ('pick', 'at', 'times', 'unbook')) then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'button', p_action, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    -- N25: the first question's Yes tapped again answers "Are you not interested?" too (today it changes nothing)
    if p_action = 'yes' and v_thr.lane = 'cold' and v_thr.answer = 'yes' and v_thr.pending_confirm = 'no'
       and not screening_v2.whatsapp_tap_takes(v_thr.id, p_action, 'button', p_now) then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    return null;
  end if;

  -- 2. a voice note, a file, anything else we cannot read: one honest line per 60 seconds; the team sees it
  if p_kind in ('media', 'other') and v_type in ('voice', 'file', 'other') then
    v_code := case v_type when 'voice' then '[voice note]' when 'file' then '[file]' else '[a message that cannot be shown here]' end;
    if p_kind = 'media' then
      update screening_v2.whatsapp_chat_messages set body = v_code
       where body is null and id = (select cm.id from screening_v2.whatsapp_chat_messages cm
                                     where cm.thread_id = v_thr.id and cm.direction = 'in'
                                     order by cm.seq desc nulls last, cm.created_at desc limit 1);
    else
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr.id, 'in', 'media', v_code, p_at);
    end if;
    update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
      return 'kept';
    end if;
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = v_thr.id and m.reply_code in ('nat_voice', 'nat_file', 'nat_other')
                  and m.status not in ('failed', 'skipped') and m.created_at > p_now - interval '60 seconds') then
      return 'nat_media_again';
    end if;
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_' || v_type, p_now);
  end if;
  if p_kind <> 'text' then
    return null;
  end if;

  -- N59: a filler alone ("hmm", "...") straight after an open question of ours: no reply, the question stands. A
  -- second one gets the question again; to a question of the chat, or which application, the chat answers it.
  if v_nat ->> 'filler' = 'true' and v_ans is null and not exists (
       select 1 from screening_v2.whatsapp_chat_messages cm
        where cm.thread_id = v_thr.id and cm.awaiting and cm.wish is null and cm.created_at > p_now - interval '24 hours') then
    v_q := screening_v2.whatsapp_natural_open_ask(v_thr.id, p_at, p_mid, p_now);
    if v_q ->> 'state' = 'fresh' then
      if not exists (
           select 1 from screening_v2.whatsapp_threads t
             join screening_v2.whatsapp_inbound_receipts x on x.thread_id = t.id
             join screening_v2.whatsapp_messages m on m.id = (v_q ->> 'id')::uuid
            where t.recipient_sha256 = v_thr.recipient_sha256 and x.class = 'filler' and x.received_at > m.created_at
              and x.provider_sha256 is distinct from p_mid) then
        update screening_v2.whatsapp_inbound_receipts set class = 'filler' where provider_sha256 = p_mid;
        return 'nat_quiet';
      end if;
      if v_q ->> 'kind' not in ('chat_q', 'role', 'lx_first') then
        return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
      end if;
    end if;
  end if;

  -- 3. words that ask for nothing here: the chat, as before
  if v_ans is null and p_action = 'other' and coalesce(p_item -> 'book' ->> 'kind', '') not in ('at', 'refused') then
    return null;
  end if;
  -- ▼ 0261 times route quiet
  -- "call me at 6 pm" while a colleague holds the chat: they answer, nobody asks "shall I call you at 6?", and a due call
  -- does not ring before 6 all the same (N112)
  if v_ans is null and p_action in ('other', 'yes') and coalesce(p_item ->> 'tap', '') <> 'true'
     and p_item -> 'book' ->> 'kind' = 'at' and v_thr.staff_quiet_until > p_now and not v_lexy and v_call = 'live'
     and screening_v2.whatsapp_natural_times_on() and screening_v2.whatsapp_book_on() then
    perform screening_v2.whatsapp_natural_when_hold(
      v_thr.id, jsonb_build_object('k', 'at', 'slot', p_item -> 'book' ->> 'slot'), p_now);
  end if;
  -- ▲ 0261 times route quiet
  -- 4. messages are waiting for an answer: only a STOP acts; everything else is part of the same burst
  if coalesce(p_chat, false) and not coalesce(p_paused, false)
     and (v_thr.chat_pending_at is not null
          or (v_lexy and exists (select 1 from screening_v2.whatsapp_lexy_invites i
                                  where i.thread_id = v_thr.id and i.chat_pending_at is not null)))
     and exists (select 1 from screening_v2.whatsapp_chat_messages cm
                  where cm.thread_id = v_thr.id and cm.awaiting and cm.created_at > p_now - interval '24 hours') then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  -- 5. a time, "tomorrow" or "call me now" keeps its own path, except after the screening call
  if v_ans is null or p_action in ('now', 'tomorrow') then
    if v_call = 'done' and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                            or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    if v_held and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                   or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    -- N31: like a yes or a no, it is not acted on when the newest message on their phone is about another application
    if (p_action in ('now', 'tomorrow', 'yes', 'tap_off') or coalesce(p_item -> 'book' ->> 'kind', '') in ('at', 'refused'))
       and screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
      if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
        update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
         where id = v_thr.id;
        return 'kept';
      end if;
      return screening_v2.whatsapp_natural_ask_role(
        v_thr.id, v_ans is null and (coalesce(p_chat, false) or v_wish is not null), v_wish, p_now);
    end if;
    if v_rang and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                   or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'text', p_action, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    return null;
  end if;

  v_q := screening_v2.whatsapp_natural_open_ask(v_thr.id, p_at, p_mid, p_now);
  v_k := v_q ->> 'kind';
  v_fresh := v_q ->> 'state' = 'fresh';
  v_said := coalesce((v_q ->> 'said')::boolean, false);
  -- a confirmation nobody answered is still open whatever was said after it
  if not v_fresh and v_thr.pending_confirm in ('stop', 'no') then
    v_k := case when v_lexy then 'lx_' else '' end || case v_thr.pending_confirm when 'stop' then 'stop' else 'not_int' end;
    v_q := v_q || jsonb_build_object('kind', v_k);
    v_said := false;
  end if;
  -- N41: a "yes" after the screening is no closing word to what we said before that call; nor from somebody whose calls
  -- are over and who rang in (N27)
  if v_said and v_ans = 'yes' and (v_call = 'done' or v_rang) and (v_q ->> 'said_at')::timestamptz < (
       select e.terminal_at from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not (e.inbound_only and e.terminal_at is null)
        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) then
    v_said := false;
  end if;

  -- N53: a booking or a cycle made since is the later word: no answer typed now belongs to that old question. N66: but
  -- while that question is still the newest message on their phone, "yes", "haan" and "ok" are about it, never about the
  -- call: it is asked again (a new time, so it holds). A thumbs up repeats it, as every fresh question.
  if v_k = 'not_int' and not (v_fresh and v_ans = 'thumb') and v_thr.pending_confirm = 'no' and v_call = 'live' and (
       select screening_v2.whatsapp_natural_later_word(e.id, v_thr.pending_confirm_at) from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not (e.inbound_only and e.terminal_at is null)
        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) is not null then
    if v_fresh and v_ans in ('yes', 'ok') then
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    v_k := null; v_fresh := false;
    v_q := v_q || '{"kind":null,"state":"none"}'::jsonb;
  end if;

  -- 6. "Do you want us to stop all calls and messages to this number?" A yes that speaks of a call ("yes call", "yes
  -- you can") is no yes to that: it goes again (N56)
  if v_k in ('stop', 'lx_stop') and v_ans <> 'thumb' then
    if v_fresh and v_ans = 'yes' and coalesce(v_nat ->> 'call', '') <> 'true' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'stop', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_fresh and v_ans = 'no' then
      if v_lexy then
        update screening_v2.whatsapp_threads set not_stop_at = p_now where id = v_thr.id;   -- N65
        return screening_v2.whatsapp_apply_action(v_thr.id, 'later', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_not_stop(v_thr.id, 'text', p_at, p_paused, p_chat, p_now);   -- N36
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- 7. a colleague holds the chat: only an answer to our own fresh question acts
  if v_thr.staff_quiet_until > p_now and not v_fresh then
    update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    return 'kept';
  end if;

  -- 8. the newest message on their phone is about another application: ask which one
  if v_ans <> 'thumb' and screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
    return screening_v2.whatsapp_natural_ask_role(v_thr.id, false, null, p_now);
  end if;

  -- 9. thumbs up
  if v_ans = 'thumb' then
    if v_said then
      return 'nat_quiet';
    end if;
    return coalesce(screening_v2.whatsapp_natural_thumb(v_thr.id, v_q, v_xpp, p_now),
                    screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now));
  end if;

  -- 10. "Are you not interested in this role?" closes only on a plain yes or on words that say so
  if v_k in ('not_int', 'lx_not_int') then
    -- ▼ 0261 times hinglish yes
    -- N50: the Hinglish question asks "shall I close it?": any yes to it closes. The English one ("Are you not
    -- interested?") needs the plain words, and Lexy's question stays English.
    v_plain := v_plain or (not v_lexy and coalesce(v_q ->> 'voice' = 'hi', false));
    -- ▲ 0261 times hinglish yes
    if v_fresh and (v_ans = 'not_int' or (v_ans = 'yes' and v_plain)) then
      v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'button', p_at, p_paused, p_chat, p_now);
      -- ▼ 0261 times no kept
      -- N112: they had said no before (then a press or a booking freed the call): the call is off again, and they are told
      if v_done = 'no_again' and not v_lexy then
        perform screening_v2.whatsapp_natural_no_kept(v_thr.id, p_at, p_now);
        return screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
      end if;
      -- ▲ 0261 times no kept
      if not v_lexy then
        update screening_v2.whatsapp_threads set answer_source = 'confirm'
         where id = v_thr.id and v_done = 'no' and answer = 'no';
      end if;
      return v_done;
    end if;
    if v_fresh and v_ans in ('no', 'want') then
      if v_lexy then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'keep', 'button', p_at, p_paused, p_chat, p_now);
      end if;
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id and pending_confirm = 'no';
      return screening_v2.whatsapp_natural_say(
        v_thr.id, case when v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null
                            and v_call = 'live' then 'nat_call' else 'nat_still' end, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- N26: a yes to a call cannot be kept while the number is held: the open STOP question goes again
  if v_held and v_ans in ('yes', 'ok', 'want') and not v_said and not (v_fresh and v_k = 'chat_q') then
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;

  -- 11. Lexy: the rest is hers already; a "no" to "anything else?" simply ends, a closing "ok" gets no reply
  if v_lexy then
    if v_k = 'chat_q' and v_fresh then
      if v_ans = 'no' then
        if (v_q ->> 'else')::boolean then
          return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_bye', p_now);
        end if;
        return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
      end if;
      if v_ans <> 'not_int' then
        return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
      end if;
    end if;
    if v_said and ((v_ans = 'ok' and v_q ->> 'newest_code' <> 'lexy_link')
                   or v_q ->> 'newest_code' in ('nat_bye', 'nat_still', 'lexy_not_interested')) and v_ans <> 'want' then
      return 'nat_quiet';
    end if;
    if v_ans = 'want' and p_action <> 'yes' then
      return null;                       -- "call me" is a question for her chat, as before
    end if;
    v_done := screening_v2.whatsapp_apply_action(
      v_thr.id, case when v_ans in ('no', 'not_int') then 'no' else 'yes' end, 'text', p_at, p_paused, p_chat, p_now);
    perform screening_v2.whatsapp_natural_after(v_thr.id, v_done, p_now);
    return v_done;
  end if;

  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null and v_call = 'live';
  v_over := v_call <> 'live' or v_thr.closed_reason is not null or v_thr.answer is not distinct from 'no';

  -- ▼ 0261 times no freed
  -- N128: "We won't call you", then our team booked it again: the call goes out, so this "no" is no closing word (14)
  if v_said and v_ans = 'no' and v_q ->> 'newest_code' in ('nat_none', 'not_interested') and v_call = 'live'
     and screening_v2.whatsapp_natural_freed(v_thr.id) then
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;
  -- ▲ 0261 times no freed
  -- 12. after our own confirmation a closing word gets no reply, as between people
  if v_said and (v_ans = 'ok' or (v_ans = 'yes' and not v_open)
                 or (v_ans = 'no' and v_q ->> 'newest_code' in ('nat_bye', 'nat_still', 'nat_done', 'nat_none', 'not_interested'))) then
    return 'nat_quiet';
  end if;

  -- 13. the chat's own question: a "yes" to it is for the chat
  if v_k = 'chat_q' and v_fresh then
    if v_ans = 'yes' then
      return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'no' and (v_q ->> 'else')::boolean then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_bye', p_now);
    end if;
    v_k := null;
  end if;

  -- 14. the call is over, or the application is closed
  if v_over then
    if v_ans in ('no', 'not_int') then
      if v_thr.answer is not distinct from 'no' or v_thr.closed_reason = 'whatsapp_not_interested' then
        -- ▼ 0261 times no again
        -- N112: they said no, and a later press or booking freed the call: it can go out again, so this no is asked about
        -- (the question holds every call). Else there is nothing to say.
        if v_call = 'live' and exists (
             select 1 from screening_v2.phone_engagements e
              where e.application_link_id = v_thr.application_link_id and e.terminal_at is null
                and not screening_v2.whatsapp_said_no(e.id) and not (e.inbound_only and e.terminal_at is null)) then
          return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
        end if;
        -- ▲ 0261 times no again
        return 'nat_quiet';
      end if;
      if v_ans = 'not_int' and p_action = 'no' and v_thr.lane = 'cold' then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    if v_call = 'done' then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    if v_rang and v_ans in ('yes', 'want') then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'text', 'yes', p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    if v_thr.lane = 'cold' and v_ans in ('yes', 'want') and v_thr.answer is distinct from 'yes' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);  -- a late yes
    end if;
    -- ▼ 0261 times booked again
    -- N128: our team booked it again after their "no": "I can't call you" would not be true
    if v_call = 'live' and screening_v2.whatsapp_natural_team_call(v_thr.id) and screening_v2.whatsapp_natural_freed(v_thr.id) then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'tap_booked', p_now);
    end if;
    -- ▲ 0261 times booked again
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_none', p_now);
  end if;

  -- 15. words that say not interested, with no confirmation open: as before (cold closes, warm asks). Only the words
  -- of before close (p_action `no`); the new short ones are asked first (N55), here and in 14 and 16
  if v_ans = 'not_int' then
    if v_thr.lane = 'cold' and p_action = 'no' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;

  -- 16. a cold question not answered yet: consent only for a call they were just asked about, or asked for
  if v_open and v_k is distinct from 'book' and v_k is distinct from 'times' then
    if v_ans in ('yes', 'ok') and v_fresh and v_k in ('cold_first', 'call_cold') then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'want' and coalesce((v_q ->> 'newest_here')::boolean, false) then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'no' then
      if v_fresh and v_k = 'cold_first' and p_action = 'no' then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_call', p_now);
  end if;

  -- 17. an answer to a fresh question
  if v_fresh and v_k = 'book' then
    if not screening_v2.whatsapp_book_on() then
      return screening_v2.whatsapp_book_apply(v_thr.id, 'book_off', null, 'text', p_at, v_xpp, p_now);
    end if;
    if v_ans in ('yes', 'ok') then
      v_done := screening_v2.whatsapp_book_apply(v_thr.id, 'book_take', v_q ->> 'slot', 'text', p_at, v_xpp, p_now);
      update screening_v2.whatsapp_threads set answer_source = 'text'
       where id = v_thr.id and v_thr.answer is null and answer = 'yes' and v_done in ('book_take_ok', 'book_take_moved');
      if v_done = 'book_take_again' then
        perform screening_v2.whatsapp_natural_say(v_thr.id, 'bkhave_' || (v_q ->> 'slot'), p_now);
      elsif v_done = 'book_take_stale' then
        return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
      end if;
      return v_done;
    end if;
    if v_ans = 'no' then
      return screening_v2.whatsapp_book_apply(v_thr.id, 'book_decline', null, 'text', p_at, v_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;
  if v_fresh and v_k = 'times' then
    if v_ans = 'no' then
      return screening_v2.whatsapp_natural_when(v_thr.id, false, v_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;
  if v_fresh and v_k in ('call', 'tap_notice') then
    if v_ans = 'no' then
      return screening_v2.whatsapp_natural_when(v_thr.id, true, v_xpp, p_now);
    end if;
    -- "ok" to the notice, or "I am interested" with no word for a call (the API marks those `call_ask`): we ask (N38)
    if v_k = 'tap_notice' and (v_ans = 'ok' or (v_ans = 'want' and coalesce(p_item ->> 'call_ask', '') <> 'true')) then
      return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
    end if;
    if screening_v2.whatsapp_tap_on() then
      v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'now', 'text', p_at, p_paused, p_chat, p_now);
      -- an answer of the press that has no words yet is never met with silence
      if v_done not in ('tap_stamped', 'tap_soon', 'tap_out_of_hours', 'tap_tomorrow', 'tap_booked', 'tap_closed',
                        'tap_in_call') then
        perform screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
      end if;
      return v_done;
    end if;
    -- a yes to a call, with "Call me now" switched off: it also answers "Are you not interested?" (as a tap does)
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id and pending_confirm = 'no';
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;
  if v_fresh and v_k = 'tomorrow' then
    if v_ans in ('yes', 'ok') then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'tomorrow', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id and pending_confirm = 'tomorrow';
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;

  -- 18. a question something came after: ask it again
  if v_q ->> 'state' = 'stale' and v_k in ('book', 'times', 'call', 'tap_notice', 'tomorrow') then
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- 19. no question open: the call is planned
  if v_ans = 'no' then
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;
  if v_ans = 'want' then
    return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
  end if;
  v_done := screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  if v_done = 'nat_quiet' and v_ans = 'yes' and screening_v2.whatsapp_natural_ack_code(v_thr.id, v_xpp, p_now) is not null then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  return v_done;
end;
$$;

create or replace function screening_v2.whatsapp_natural_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_res   jsonb;
  v_items jsonb := '[]'::jsonb;
  v_ids   uuid[];
  v_item  jsonb;
  v_id    uuid;
  v_call  text;
  v_q     jsonb;
begin
  if p_now is null or not isfinite(p_now) or not screening_v2.whatsapp_natural_on() then
    return screening_v2.whatsapp_chat_claim(p_now, p_limit, p_daily_turns);
  end if;
  -- the rows today's claim is about to take (same order, same limit), locked here first
  select array_agg(x.id) into v_ids from (
    select w.id from screening_v2.whatsapp_threads w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit greatest(1, least(coalesce(p_limit, 5), 20))
     for update skip locked) x;
  -- they tapped Not interested while their message waited: no answer after it, the team sees it
  update screening_v2.whatsapp_threads
     set chat_pending_at = null, chat_lease_until = null, needs_team = true
   where id = any (v_ids) and closed_reason = 'whatsapp_not_interested' and closed_at >= chat_pending_at;
  -- N40: a queued message with no lease was not marked by us: marks still standing there were answered on another path
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_threads t
   where t.id = any (v_ids) and t.chat_lease_until is null and cm.thread_id = t.id and cm.awaiting and cm.wish is null;
  v_res := screening_v2.whatsapp_chat_claim(p_now, p_limit, p_daily_turns);
  for v_item in select * from jsonb_array_elements(coalesce(v_res -> 'items', '[]'::jsonb)) loop
    v_id := (v_item ->> 'thread_id')::uuid;
    update screening_v2.whatsapp_threads t
       set chat_claimed_at = p_now,
           chat_claim_seq = (select max(cm.seq) from screening_v2.whatsapp_chat_messages cm
                              where cm.thread_id = t.id and cm.awaiting)
     where t.id = v_id;
    select screening_v2.whatsapp_natural_call_state(t.application_link_id) into v_call
      from screening_v2.whatsapp_threads t where t.id = v_id;
    -- while a question of ours holds the call, the model may not promise one (N25, N26)
    if v_call = 'live' and (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
                              join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                             where t.id = v_id
                             and not (e.inbound_only and e.terminal_at is null)
                             order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) is not null then
      v_call := 'held';
    end if;
    -- N63: their "Call me now" still stands, so a call is planned, also on a cycle no notice was sent for (they rang in,
    -- 0257): the model is told so, not "No call is planned"
    if v_call = 'live' and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes')
       and (select screening_v2.whatsapp_tap_honoured(t.tap_engagement_id, p_now) from screening_v2.whatsapp_threads t where t.id = v_id) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▼ 0261 times claim planned
    -- N98: the ten minutes of the press are over, but the cycle it opened still has a call to come (a halt, a long queue,
    -- the night): the model is told so
    if v_call = 'live' and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes') and exists (
         select 1 from screening_v2.whatsapp_threads t
           join screening_v2.phone_engagements e on e.id = t.tap_engagement_id and e.application_link_id = t.application_link_id
          where t.id = v_id and t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow')
            and t.closed_reason is null and t.answer is distinct from 'no'
            and not e.inbound_only and e.terminal_at is null
            and not exists (select 1 from screening_v2.phone_engagements n
                             where n.application_link_id = e.application_link_id and n.cycle_number > e.cycle_number)) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▲ 0261 times claim planned
    -- "Shall I call you on <day> at <time>?" is still open: an answer that settles nothing asks it again (N44)
    v_q := screening_v2.whatsapp_natural_open_ask(v_id, p_now, null, p_now);
    -- ▼ 0261 times claim
    -- the chat may read everyday times; and the one true line about the hold they asked for (N16)
    if screening_v2.whatsapp_natural_times_on() then
      v_item := v_item || jsonb_build_object('times', true, 'not_before', (
        select to_char(t.deferred_until at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI')
          from screening_v2.whatsapp_threads t
         where t.id = v_id and v_call = 'live' and t.deferred_until > p_now and t.times_hold_until = t.deferred_until
           and t.deferral_cycle = (select e.cycle_number from screening_v2.phone_engagements e
                                    where e.application_link_id = t.application_link_id
                                    and not (e.inbound_only and e.terminal_at is null)
                                    order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)));
    end if;
    -- ▲ 0261 times claim
    v_items := v_items || jsonb_build_array(v_item || jsonb_build_object(
      'natural', true,
      -- ▼ 0261 times hinglish claim
      'hinglish', screening_v2.whatsapp_natural_hinglish_on(),
      -- ▲ 0261 times hinglish claim
      'call', v_call,
      -- ▼ 0261 times team call
      -- N80: our team set the time of the live call: the chat cannot change it, so she does not offer to
      'team_call', screening_v2.whatsapp_natural_team_call(v_id),
      -- ▲ 0261 times team call
      'time_open', v_call = 'live' and v_q ->> 'kind' = 'book' and not (v_q ->> 'old')::boolean and screening_v2.whatsapp_book_on(),
      'chat', screening_v2.whatsapp_natural_history(v_id, p_now),
      'mid_sha', (select r.provider_sha256 from screening_v2.whatsapp_inbound_receipts r
                   where r.thread_id = v_id and r.kind <> 'reaction' order by r.received_at desc, r.provider_sha256 limit 1)));
  end loop;
  -- taken but not answered (staff quiet, opted out, over the limit): nothing waits any more
  update screening_v2.whatsapp_threads
     set chat_first_at = null, chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0
   where id = any (v_ids) and chat_pending_at is null;
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_threads t
   where t.id = any (v_ids) and t.chat_pending_at is null and cm.thread_id = t.id and cm.awaiting;
  return v_res || jsonb_build_object('items', v_items);
end;
$$;

create or replace function screening_v2.whatsapp_natural_lexy_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_res   jsonb;
  v_items jsonb := '[]'::jsonb;
  v_thrs  uuid[];
  v_ids   uuid[];
  v_item  jsonb;
  v_id    uuid;
begin
  if p_now is null or not isfinite(p_now) or not screening_v2.whatsapp_natural_on() then
    return screening_v2.whatsapp_lexy_chat_claim(p_now, p_limit, p_daily_turns);
  end if;
  select array_agg(x.thread_id), array_agg(x.id) into v_thrs, v_ids from (
    select w.id, w.thread_id from screening_v2.whatsapp_lexy_invites w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit greatest(1, least(coalesce(p_limit, 5), 20))) x;
  -- thread first, then invite (today's claim flags the thread after it took the invite)
  perform 1 from screening_v2.whatsapp_threads t where t.id = any (v_thrs) order by t.id for update;
  update screening_v2.whatsapp_lexy_invites i
     set chat_pending_at = null, chat_lease_until = null
   where i.id = any (v_ids) and i.chat_pending_at is not null
     and (i.closed_reason = 'not_interested' and i.closed_at >= i.chat_pending_at);
  -- N40: a queued message with no lease was not marked by us: marks still standing there were answered on another path
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_lexy_invites t
   where t.id = any (v_ids) and t.chat_lease_until is null and cm.thread_id = t.thread_id and cm.awaiting and cm.wish is null;
  v_res := screening_v2.whatsapp_lexy_chat_claim(p_now, p_limit, p_daily_turns);
  -- N37: her daily limit keeps its old words: another way of saying it gets no answer today
  update screening_v2.whatsapp_messages m set voice = null
    from screening_v2.whatsapp_lexy_invites i
   where i.id = any (v_ids) and i.chat_limited_day = screening_v2.phone_ist_date(p_now) and i.chat_pending_at is null
     and m.thread_id = i.thread_id and m.reply_code = 'lexy_fallback' and m.created_at = p_now and m.voice is not null;
  for v_item in select * from jsonb_array_elements(coalesce(v_res -> 'items', '[]'::jsonb)) loop
    v_id := (v_item ->> 'thread_id')::uuid;
    update screening_v2.whatsapp_lexy_invites i
       set chat_claimed_at = p_now,
           chat_claim_seq = (select max(cm.seq) from screening_v2.whatsapp_chat_messages cm
                              where cm.thread_id = i.thread_id and cm.awaiting)
     where i.thread_id = v_id;
    v_items := v_items || jsonb_build_array(v_item || jsonb_build_object(
      'natural', true,
      -- ▼ 0261 times hinglish claim
      'hinglish', screening_v2.whatsapp_natural_hinglish_on(),
      -- ▲ 0261 times hinglish claim
      'chat', screening_v2.whatsapp_natural_history(v_id, p_now),
      'mid_sha', (select r.provider_sha256 from screening_v2.whatsapp_inbound_receipts r
                   where r.thread_id = v_id and r.kind <> 'reaction' order by r.received_at desc, r.provider_sha256 limit 1)));
  end loop;
  update screening_v2.whatsapp_lexy_invites
     set chat_first_at = null, chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0
   where id = any (v_ids) and chat_pending_at is null;
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_lexy_invites i
   where i.id = any (v_ids) and i.chat_pending_at is null and cm.thread_id = i.thread_id and cm.awaiting;
  return v_res || jsonb_build_object('items', v_items);
end;
$$;

create or replace function screening_v2.whatsapp_natural_settle(
  p_thread_id uuid, p_claimed_at timestamptz, p_fn text, p_args jsonb, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  a         jsonb := coalesce(p_args, '{}'::jsonb);
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_inv     screening_v2.whatsapp_lexy_invites%rowtype;
  v_on      boolean := screening_v2.whatsapp_natural_on();
  v_lexy    boolean;
  v_claimed timestamptz;
  v_seq     bigint;
  v_first   timestamptz;
  v_pend    timestamptz;
  v_lease   timestamptz;
  v_disc    integer;
  v_newer   boolean;
  v_end     text;
  v_code    text;
  v_res     jsonb;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now)
     or p_fn is null or p_fn not in ('chat', 'tap', 'book', 'lexy', 'again', 'finish') or jsonb_typeof(a) <> 'object' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_lexy := v_thr.lane = 'lexy';
  if v_lexy <> (p_fn = 'lexy') and p_fn <> 'finish' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_claimed := v_thr.chat_claimed_at; v_seq := v_thr.chat_claim_seq; v_first := v_thr.chat_first_at;
  v_pend := v_thr.chat_pending_at; v_lease := v_thr.chat_lease_until; v_disc := v_thr.chat_discards;
  if v_lexy then
    select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = p_thread_id for update;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;
    v_claimed := v_inv.chat_claimed_at; v_seq := v_inv.chat_claim_seq; v_first := v_inv.chat_first_at;
    v_pend := v_inv.chat_pending_at; v_lease := v_inv.chat_lease_until; v_disc := v_inv.chat_discards;
  end if;

  if v_on then
    -- whose turn is it? (a claim made just before the switch went on carries no mark, only its lease)
    if v_claimed is distinct from p_claimed_at
       and not (v_claimed is null and v_lease is not distinct from p_claimed_at + interval '2 minutes') then
      return jsonb_build_object('status', 'superseded');
    end if;
    v_newer := exists (select 1 from screening_v2.whatsapp_chat_messages cm
                        where cm.thread_id = p_thread_id and cm.awaiting and cm.seq > coalesce(v_seq, 0)
                          and cm.created_at > p_now - interval '24 hours');
    if v_thr.opted_out_at is not null then
      v_end := 'none';
    elsif (v_thr.closed_reason = 'whatsapp_not_interested' and v_thr.closed_at > p_claimed_at)
          or (v_lexy and v_inv.closed_reason = 'not_interested' and v_inv.closed_at > p_claimed_at)
          or (v_thr.pending_confirm = 'stop' and v_thr.pending_confirm_at > p_claimed_at) then
      v_end := 'team';
    elsif v_disc = 0 and p_fn <> 'finish'
          and (v_newer or v_thr.answer_at >= date_trunc('second', p_claimed_at))
          and not coalesce(case when v_lexy then v_inv.chat_limited_day else v_thr.chat_limited_day end
                           = screening_v2.phone_ist_date(p_now), false) then
      v_pend := coalesce(v_pend, p_now);
      v_lease := greatest(p_now, least(v_pend + interval '4 seconds', coalesce(v_first, v_pend) + interval '10 seconds'));
      if v_lexy then
        update screening_v2.whatsapp_lexy_invites
           set chat_discards = 1, chat_claimed_at = null, chat_claim_seq = null, chat_pending_at = v_pend,
               chat_lease_until = v_lease, chat_turns_day = greatest(0, chat_turns_day - 1),
               chat_turns_total = greatest(0, chat_turns_total - 1)
         where id = v_inv.id;
      else
        update screening_v2.whatsapp_threads
           set chat_discards = 1, chat_claimed_at = null, chat_claim_seq = null, chat_pending_at = v_pend,
               chat_lease_until = v_lease, chat_turns_day = greatest(0, chat_turns_day - 1),
               chat_turns_cycle = greatest(0, chat_turns_cycle - 1)
         where id = v_thr.id;
      end if;
      return jsonb_build_object('status', 'superseded', 'again', true);
    end if;
  end if;

  if v_end is not null or p_fn = 'finish' then
    v_res := jsonb_build_object('status', 'ok', 'sent', 'none', 'action', 'none');
    if v_end = 'team' then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    -- the turn is over: today's release
    if v_lexy then
      update screening_v2.whatsapp_lexy_invites
         set chat_lease_until = null,
             chat_pending_at = case when v_end is not null or chat_pending_at <= p_claimed_at then null else chat_pending_at end
       where id = v_inv.id;
    else
      update screening_v2.whatsapp_threads
         set chat_lease_until = null,
             chat_pending_at = case when v_end is not null or chat_pending_at <= p_claimed_at then null else chat_pending_at end
       where id = v_thr.id;
    end if;
  elsif p_fn = 'chat' then
    v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', p_now);
  elsif p_fn = 'again' and not v_on then   -- switched off while she wrote: the turn ends as one she could not answer
    v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, 'handoff', null, null, p_now);
  elsif p_fn = 'again' or (v_on and p_fn = 'book' and screening_v2.whatsapp_natural_rang_in(p_thread_id)) then   -- N27
    update screening_v2.whatsapp_threads
       set chat_lease_until = null,
           chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end
     where id = v_thr.id;
    -- ▼ 0261 times settle
    -- a turn about a time ("after 6" in a longer talk): the offer; nothing in it to act on: the list, as before
    -- pressed "Call me now" while she wrote: the press is the newer word (N103)
    if jsonb_typeof(a -> 'when') = 'object' and not coalesce(v_thr.tap_at > p_claimed_at, false) then
      if screening_v2.whatsapp_natural_times_on() and screening_v2.whatsapp_book_on() then
        v_end := screening_v2.whatsapp_natural_when_time(p_thread_id, a -> 'when', coalesce((a ->> 'xpp')::boolean, false), p_now);
      end if;
      if v_end is null then
        v_end := screening_v2.whatsapp_chat_settle_book(p_thread_id, p_claimed_at, 'none', null, coalesce((a ->> 'xpp')::boolean, false), p_now) ->> 'action';
      end if;
    end if;
    if v_end is null then
    -- ▲ 0261 times settle
    v_end := screening_v2.whatsapp_natural_again(
      p_thread_id, screening_v2.whatsapp_natural_open_ask(p_thread_id, p_now, null, p_now),
      coalesce((a ->> 'xpp')::boolean, false), p_now);
    -- ▼ 0261 times settle end
    end if;
    -- ▲ 0261 times settle end
    if v_end = 'nat_quiet' then
      -- said within 6 hours: once more, their message is never left without an answer (only a ringing phone is)
      v_code := screening_v2.whatsapp_natural_ack_code(p_thread_id, coalesce((a ->> 'xpp')::boolean, false), p_now);
      v_end := case when v_code is null then 'none' else screening_v2.whatsapp_natural_say(p_thread_id, v_code, p_now) end;
    end if;
    if a ->> 'team' = 'true' then   -- N54: they asked for a person, or she could not answer: the team sees it
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    v_res := jsonb_build_object('status', 'ok', 'sent', v_end, 'action', v_end);
    v_end := null;
  elsif v_on and p_fn = 'tap' and (screening_v2.whatsapp_natural_rang_in(p_thread_id)   -- N27: no button for it
         or screening_v2.whatsapp_natural_ack_code(p_thread_id, false, p_now) is not distinct from 'tap_tomorrow') then   -- N85
    v_res := jsonb_build_object('status', 'no_offer', 'reason', 'off', 'tap', false);
  elsif p_fn = 'tap' then
    v_res := screening_v2.whatsapp_chat_settle_tap(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', p_now);
  elsif p_fn = 'book' then
    v_res := screening_v2.whatsapp_chat_settle_book(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'arg',
                                                    coalesce((a ->> 'xpp')::boolean, false), p_now);
  else
    v_res := screening_v2.whatsapp_lexy_chat_settle(
      p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', a ->> 'topic', p_now,
      coalesce((a ->> 'fixed')::boolean, true), coalesce(a ->> 'fixed_code', 'lexy_unknown'),
      coalesce((a ->> 'new_link')::boolean, false));
  end if;
  if not v_on then
    return v_res;
  end if;

  if v_res ->> 'status' = 'calling' then
    -- the phone is ringing: the caller settles once more (its words, or finish); until then nothing is cleared
    update screening_v2.whatsapp_threads set chat_pending_at = v_pend, chat_lease_until = v_lease where id = v_thr.id;
    return v_res;
  end if;
  if v_res ->> 'status' is distinct from 'ok' then
    return v_res;
  end if;
  update screening_v2.whatsapp_chat_messages set awaiting = false
   where thread_id = p_thread_id and awaiting and (v_end is not null or seq <= coalesce(v_seq, 0));
  v_newer := exists (select 1 from screening_v2.whatsapp_chat_messages cm
                      where cm.thread_id = p_thread_id and cm.awaiting and cm.created_at > p_now - interval '24 hours');
  if v_lexy then
    update screening_v2.whatsapp_lexy_invites
       set chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0,
           chat_first_at = case when v_newer then p_now end,
           chat_pending_at = case when v_newer then p_now else chat_pending_at end,
           chat_lease_until = case when v_newer then p_now + interval '4 seconds' end
     where id = v_inv.id;
  else
    update screening_v2.whatsapp_threads
       set chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0,
           chat_first_at = case when v_newer then p_now end,
           chat_pending_at = case when v_newer then p_now else chat_pending_at end,
           chat_lease_until = case when v_newer then p_now + interval '4 seconds' end
     where id = v_thr.id;
  end if;
  -- `again`: they wrote while it was written; the caller wakes the chat after the quiet wait
  return case when v_newer then v_res || jsonb_build_object('again', true) else v_res end;
end;
$$;

create or replace function screening_v2.whatsapp_natural_ack_code(p_thread_id uuid, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_ap    screening_v2.phone_appointments%rowtype;
  v_hold  jsonb;
  v_today date := screening_v2.phone_ist_date(p_now);
  v_n     integer;
  v_other integer;
  v_ring  text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not (e.inbound_only and e.terminal_at is null)
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_eng.id is null or v_eng.terminal_at is not null or v_thr.closed_reason is not null
     or v_thr.opted_out_at is not null or v_thr.answer is not distinct from 'no' then
    return 'nat_none';
  end if;
  v_hold := screening_v2.whatsapp_natural_hold(v_eng.id, p_now);
  if v_hold is not null then
    return case when v_hold ->> 'ask' = 'no' then 'confirm_no'
                when v_hold ->> 'lane' = 'lexy' then 'lexy_confirm_stop' else 'confirm_stop' end;
  end if;
  if v_thr.lane = 'cold' and v_thr.answer is null then
    return 'nat_call';
  end if;
  v_ring := screening_v2.whatsapp_natural_ringing(v_eng.id, p_now);
  if v_ring in ('talking', 'calling') then
    return null;
  end if;
  select ap.* into v_ap from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') limit 1;
  if v_ap.id is not null then
    return case when v_ap.source = 'candidate_whatsapp'
                then 'bkhave_' || to_char(v_ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI')
                else 'tap_booked' end;
  end if;
  -- the booking ladder's `closed`: number changed, do-not-call, dial or no-answer budget used, routed away
  if screening_v2.whatsapp_book_check(p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, time '11:00'),
                                      coalesce(p_xpp, false), p_now) = 'closed'
     or not exists (select 1 from screening_v2.ashby_application_links l
                      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
                     where l.id = v_thr.application_link_id and m.status = 'enabled') then
    return 'nat_none';
  end if;
  if (v_thr.deferral_cycle = v_eng.cycle_number and screening_v2.phone_ist_date(v_thr.deferred_until) > v_today)
     or coalesce(screening_v2.whatsapp_book_gate(
          v_eng.id, 'initial', greatest(p_now, screening_v2.whatsapp_ist_at(p_now, 0, time '20:59'))) = 'wa_deferred',
          false) then
    -- ▼ 0261 times ack
    -- a hold of several days: "I'll call you tomorrow" would not be true (N103)
    if v_thr.deferral_cycle = v_eng.cycle_number and screening_v2.phone_ist_date(v_thr.deferred_until) > v_today + 1 then
      return 'nat_when';
    end if;
    -- ▲ 0261 times ack
    return 'tomorrow';
  end if;
  -- the person's and the line's counted dials today (admission's predicate)
  select count(*), count(*) filter (where a.engagement_id <> v_eng.id) into v_n, v_other
    from screening_v2.phone_call_attempts a
   where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                              where e2.candidate_id = v_eng.candidate_id
                             union
                             select e2.id from screening_v2.candidates c1
                               join screening_v2.candidates c2 on c2.phone_e164 = c1.phone_e164
                               join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                              where c1.id = v_eng.candidate_id)
     and a.ist_date = v_today
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  -- N85: one dial today on another application of the number is enough. A dropped call is taken up again whatever the count
  if v_eng.state not in ('in_call', 'reconnecting')
     and (v_n >= 2 or v_other >= 1 or (v_n >= 1 and screening_v2.phone_ist_date(v_eng.next_eligible_at) = v_today + 1)) then
    return 'tap_tomorrow';
  end if;
  if not screening_v2.phone_ist_window_open(p_now) then
    return 'tap_out_of_hours';
  end if;
  -- they pressed "Call me now" and it cannot go out now (N63)
  return case when v_ring = 'waiting' then 'tap_soon' else 'nat_ack' end;
end;
$$;

create or replace function screening_v2.whatsapp_book_ask(
  p_thread_id uuid, p_slot timestamptz, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_xpp  boolean := coalesce(p_exclude_phone_parsing, false);
  v_code text := screening_v2.whatsapp_book_check(p_thread_id, p_slot, v_xpp, p_now);
begin
  -- ▼ 0261 times ask
  -- "Shall I call you at 6 PM?": a due call does not ring before the time they named (N103)
  if v_code = 'ok' and screening_v2.whatsapp_natural_times_on() then
    perform screening_v2.whatsapp_natural_hold_until(p_thread_id, p_slot, false, p_now);
  end if;
  -- ▲ 0261 times ask
  perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, p_slot, 'ask', v_xpp, p_now);
  return 'book_ask_' || v_code;
end;
$$;

create or replace function screening_v2.phone_whatsapp_gate(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl  screening_v2.whatsapp_control%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_msg  screening_v2.whatsapp_messages%rowtype;
  -- ▼ 0230 tap declare
  v_tap  text;
  -- ▲ 0230 tap declare
  -- ▼ 0246 book declare
  v_book text;
  -- ▲ 0246 book declare
begin
  -- A reconnect has a person who already consented on the line: never gated.
  if p_kind = 'reconnect' then
    return 'ok';
  end if;
  if coalesce(current_setting('hiku.whatsapp_gate', true), '') = 'bypass' then
    return 'ok';
  end if;
  -- NEVER ON: one primary-key read, then today's behaviour. ever_on_at is set the first time any
  -- lane or the test mode is switched on and is never cleared (the cold_rule reset clears only the
  -- cold and test marks, so threads keep their promise after it).
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if not found or v_ctl.ever_on_at is null then
    return 'ok';
  end if;
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id;
  if not found then
    return 'ok';            -- admission's own checks answer for a missing row
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if not found then
    return 'ok';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where application_link_id = v_link.id;

  -- A STOP phrase inside a longer message holds the application until the candidate taps one of
  -- the two confirmation buttons, at most 48 hours (then the reconcile closes it, W11).
  if v_thr.id is not null and v_thr.pending_confirm = 'stop'
     and v_thr.pending_confirm_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
    return 'wa_confirm';
  end if;
  -- ▼ 0246 book gate
  -- A WhatsApp booking at DIAL time (0246, whatsapp_book_gate): a booked dial is not placed once the person or the
  -- line has two counted call attempts that IST day across their applications, nor after its slot ended; an
  -- ordinary call waits like "Call me tomorrow" after a WhatsApp booking ended undialled. Null (no WhatsApp
  -- booking on the cycle): the rules below, exactly as before.
  v_book := screening_v2.whatsapp_book_gate(v_eng.id, p_kind, p_now);
  if v_book is not null then
    return v_book;
  end if;
  -- ▲ 0246 book gate
  -- The candidate's own deferral wins on both lanes, over a Yes and over Call now (W13, F1), for every
  -- kind but reconnect. Once it has passed: a warm cycle is dialled with no new notice (W12); a cold
  -- one goes back to its rule (a Yes calls). A slot the candidate booked on a call is their later word
  -- (a booked cycle refuses "tomorrow"), so it is kept; a slot booked by staff waits like Call now.
  if v_thr.id is not null and v_thr.deferred_until is not null and v_thr.deferral_cycle = v_eng.cycle_number then
    if v_thr.deferred_until > p_now
       -- ▼ 0261 times gate
       -- a call the team booked during a hold of ours is the later word: a hold is never set while a call is booked (N103)
       and not (p_kind = 'scheduled' and coalesce(v_thr.times_hold_until = v_thr.deferred_until, false) and exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.source = 'hr_manual'
                and ap.status in ('scheduled', 'confirmed')))
       -- ▲ 0261 times gate
       and not (p_kind = 'scheduled' and exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.source = 'candidate_voice'
                and ap.status in ('scheduled', 'confirmed'))) then
      return 'wa_deferred';
    end if;
    if v_link.call_lane is distinct from 'cold' then
      return 'ok';
    end if;
  end if;

  if v_link.call_lane = 'cold' then
    -- THE COLD RULE (W1): every kind but reconnect.
    if v_thr.id is null or screening_v2.whatsapp_never_asked(v_thr.id) then
      if not screening_v2.whatsapp_cold_in_force(v_link.id, p_now) then
        return 'ok';        -- cold WhatsApp not in force for this link: today's cold calling
      end if;
      if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
        return 'ok';        -- a call already happened in this cycle (m12)
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.opted_out_at is not null or v_thr.closed_reason = 'whatsapp_opt_out' or v_thr.answer = 'no' then
      return 'wa_declined';
    end if;
    if v_thr.answer = 'yes' then
      return 'ok';
    end if;
    if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
      return 'ok';
    end if;
    if v_thr.closed_reason = 'whatsapp_undeliverable' then
      return 'wa_undeliverable';
    end if;
    if v_thr.closed_reason = 'whatsapp_no_reply' then
      return 'wa_no_reply';
    end if;
    if v_thr.question_sent_at is null then
      if exists (select 1 from screening_v2.whatsapp_messages m
                  where m.thread_id = v_thr.id and m.purpose = 'cold_question'
                    and m.status in ('queued', 'sending')) then
        return 'wa_sending';
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.needs_team
       or v_thr.question_sent_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
      return 'wa_awaiting_yes';
    end if;
    return 'wa_no_reply';
  end if;

  -- THE WARM RULE (W2): only the first dial of a cycle is announced; booked callbacks never wait.
  if p_kind not in ('initial', 'no_answer_retry') then
    return 'ok';
  end if;
  if not screening_v2.whatsapp_warm_in_force(v_link.id, p_now) then
    return 'ok';
  end if;
  -- One notice per cycle: once the cycle was dialled, or its notice went out on an earlier day, the
  -- next dials (retries, another day) go without a new one.
  if screening_v2.whatsapp_cycle_announced(v_eng.id, p_now) then
    return 'ok';
  end if;
  if screening_v2.whatsapp_call_now_honoured(v_eng.id, p_now) then
    return 'ok';            -- Call now skips the 10-minute wait
  end if;
  -- ▼ 0230 tap warm
  -- "Call me now" (0230): an honoured tap skips the wait; a notice sent with the tap template waits
  -- until its automatic call (whatsapp_tap_auto_at), whatever the switch. Null: the rule below decides.
  v_tap := screening_v2.whatsapp_tap_gate(v_eng.id, p_now);
  if v_tap is not null then
    return v_tap;
  end if;
  -- ▲ 0230 tap warm
  v_msg := screening_v2.whatsapp_governing_notice(v_eng.id, p_now);
  if v_msg.id is not null then
    if v_msg.status in ('sent', 'delivered', 'read') then
      if v_msg.sent_at <= p_now - make_interval(mins => screening_v2.whatsapp_wait_minutes()) then
        return 'ok';
      end if;
      return 'wa_wait';
    end if;
    if v_msg.status in ('failed', 'skipped', 'unknown') then
      return 'ok';
    end if;
    -- queued or sending: held only while the sender is alive.
    if screening_v2.whatsapp_sender_healthy(p_now) then
      return 'wa_sending';
    end if;
    return 'ok';
  end if;
  -- wa_unsent only when the planner could plan this row now (F5): the sender runs, the dialler can
  -- call (not halted, no test gate armed, calling hours open, fleet cap not reached) and it is not
  -- past the notice cut-off.
  if screening_v2.whatsapp_sender_healthy(p_now)
     and p_now <= screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at()) - interval '30 minutes'
     and not screening_v2.whatsapp_warm_hold(p_now) then
    return 'wa_unsent';
  end if;
  return 'ok';              -- no notice can be planned now: call without a message
end;
$$;

create or replace function screening_v2.whatsapp_natural_history(p_thread_id uuid, p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with thr as (
    select t.id, t.lane, case when t.lane = 'lexy' then 'lexy' else 'christy' end as who
      from screening_v2.whatsapp_threads t where t.id = p_thread_id
  ), rows as (
    select case when s.id is not null then jsonb_build_object('from', 'team', 'kind', 'text', 'text', left(cm.body, 1000))
                else jsonb_build_object('from', case when cm.direction = 'in' then 'candidate' else thr.who end,
                                        'kind', cm.kind, 'text', left(cm.body, 1000)) end as item,
           cm.awaiting and cm.created_at > p_now - interval '24 hours' as waits,
           cm.created_at as at, case when cm.direction = 'in' then 1 else 0 end as ord, coalesce(cm.seq, 0) as seq
      from thr join screening_v2.whatsapp_chat_messages cm on cm.thread_id = thr.id
      left join screening_v2.whatsapp_messages s
        on s.thread_id = cm.thread_id and s.chat_message_id = cm.id and s.reply_code = 'staff'
     where (s.id is null or s.status not in ('failed', 'skipped'))
       and coalesce(cm.wish ->> 'kind', '') <> 'role'   -- the answer to "which one?" is no message to answer
    union all
    select jsonb_strip_nulls(jsonb_build_object(
             'from', thr.who, 'kind', case when wm.purpose = 'reply' then 'reply' else 'template' end,
             'variant', case when thr.lane <> 'lexy' then wm.variant end,
             'code', case when wm.purpose = 'reply' then wm.reply_code
                          when thr.lane = 'lexy' then wm.purpose else thr.lane end,
             'voice', wm.voice)),
           false, coalesce(wm.sent_at, wm.created_at), 0, 0
      from thr join screening_v2.whatsapp_messages wm on wm.thread_id = thr.id
     -- ▼ 0261 times ai line
     where wm.status in ('sent', 'delivered', 'read', 'unknown') and (wm.chat_message_id is null or wm.led)
     -- ▲ 0261 times ai line
  ), last as (
    select * from rows order by waits desc, case when waits then seq end desc, at desc, ord desc, seq desc limit 10
  )
  select coalesce(jsonb_agg(case when l.waits then l.item || jsonb_build_object('awaiting', true) else l.item end
                            order by l.waits, case when l.waits then l.seq end, l.at, l.ord, l.seq), '[]'::jsonb)
    from last l;
$$;

create or replace function screening_v2.whatsapp_chat_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_cap   integer := greatest(0, least(coalesce(p_daily_turns, 300), 100000));
  v_today date;
  v_used  integer;
  v_cycle integer;
  v_items jsonb := '[]'::jsonb;
  v_hist  jsonb;
  v_title text;
  v_jd    text;
  v_limited integer := 0;
  -- ▼ 0235 sim limit declare
  v_limit boolean;
  -- ▲ 0235 sim limit declare
  t       screening_v2.whatsapp_threads%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  insert into screening_v2.whatsapp_chat_usage (ist_date, turns) values (v_today, 0)
  on conflict (ist_date) do nothing;
  for t in
    select * from screening_v2.whatsapp_threads w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit v_lim
     for update skip locked
  loop
    if t.opted_out_at is not null then
      update screening_v2.whatsapp_threads set chat_pending_at = null, chat_lease_until = null where id = t.id;
      continue;
    end if;
    -- ▼ 0231 staff quiet
    if t.staff_quiet_until is not null and t.staff_quiet_until > p_now then
      update screening_v2.whatsapp_threads
         set chat_pending_at = null, chat_lease_until = null, needs_team = true where id = t.id;
      continue;
    end if;
    -- ▲ 0231 staff quiet
    select e.cycle_number into v_cycle from screening_v2.phone_engagements e
     where e.application_link_id = t.application_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
    if t.chat_day is distinct from v_today then
      t.chat_turns_day := 0;
    end if;
    if t.chat_cycle is distinct from v_cycle then
      t.chat_turns_cycle := 0;
    end if;
    select u.turns into v_used from screening_v2.whatsapp_chat_usage u where u.ist_date = v_today for update;
    -- ▼ 0235 sim limit
    -- was:     if t.chat_turns_day >= 6 or t.chat_turns_cycle >= 20 or v_used >= v_cap then
    -- was:       if t.chat_limited_day is distinct from v_today then
    -- was:         perform screening_v2.whatsapp_queue_reply(
    -- was:           t.id, case when t.lane = 'cold' and t.answer is null and t.closed_reason is null
    -- was:                      then 'fallback_buttons' else 'fallback' end, p_now);
    -- was:       end if;
    -- was:       update screening_v2.whatsapp_threads
    -- was:          set chat_pending_at = null, chat_lease_until = null, needs_team = true, chat_limited_day = v_today,
    -- was:              chat_day = v_today, chat_turns_day = t.chat_turns_day, chat_cycle = v_cycle,
    -- was:              chat_turns_cycle = t.chat_turns_cycle
    -- was:        where id = t.id;
    -- was:       v_limited := v_limited + 1;
    -- was:       continue;
    -- was:     end if;
    -- was:     update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
    -- was:     update screening_v2.whatsapp_threads
    -- was:        set chat_lease_until = p_now + interval '2 minutes',
    -- was:            chat_day = v_today, chat_turns_day = t.chat_turns_day + 1,
    -- was:            chat_cycle = v_cycle, chat_turns_cycle = t.chat_turns_cycle + 1
    -- was:      where id = t.id;
    -- Simulation 2026-12-22 (problem 1): 20 typed turns a day (was 6, Lexy's value) and 60 a cycle (was 20,
    -- Lexy's total per invite). At the limit, never the fixed "I can only read the buttons" line (untrue: she
    -- just read the messages): the FIRST time today the thread goes to the API as an item marked `limit`, with
    -- no turn counted and no model call, and the API sends one honest line in the candidate's language through
    -- whatsapp_chat_settle; after that, nothing more that day (apply action answers `quiet`, below).
    v_limit := t.chat_turns_day >= 20 or t.chat_turns_cycle >= 60 or v_used >= v_cap;
    if v_limit and t.chat_limited_day is not distinct from v_today then
      update screening_v2.whatsapp_threads
         set chat_pending_at = null, chat_lease_until = null, needs_team = true
       where id = t.id;
      v_limited := v_limited + 1;
      continue;
    end if;
    if v_limit then
      update screening_v2.whatsapp_threads
         set chat_lease_until = p_now + interval '2 minutes', needs_team = true, chat_limited_day = v_today,
             chat_day = v_today, chat_turns_day = t.chat_turns_day, chat_cycle = v_cycle,
             chat_turns_cycle = t.chat_turns_cycle
       where id = t.id;
      v_limited := v_limited + 1;
    else
      update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
      update screening_v2.whatsapp_threads
         set chat_lease_until = p_now + interval '2 minutes',
             chat_day = v_today, chat_turns_day = t.chat_turns_day + 1,
             chat_cycle = v_cycle, chat_turns_cycle = t.chat_turns_cycle + 1
       where id = t.id;
    end if;
    -- ▲ 0235 sim limit
    select coalesce(nullif(btrim(m.label), ''), ro.title), left(coalesce(ro.jd, ''), 4000)
      into v_title, v_jd
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
      left join screening_v2.roles ro on ro.id = m.role_id
     where l.id = t.application_link_id;
    -- The last 10 messages, oldest first: the candidate's words and buttons, our chat replies (text),
    -- our first messages and fixed replies (codes; the API renders them, the name left out, m9).
    select coalesce(jsonb_agg(h.item order by h.at, h.ord), '[]'::jsonb) into v_hist
      from (
        select x.item, x.at, x.ord from (
          select jsonb_build_object('from', case when cm.direction = 'in' then 'candidate' else 'christy' end,
                                    'kind', cm.kind, 'text', left(cm.body, 1000)) as item,
                 cm.created_at as at, 1 as ord
            from screening_v2.whatsapp_chat_messages cm where cm.thread_id = t.id
          -- ▼ 0231 staff team filter
            and not exists (select 1 from screening_v2.whatsapp_messages s
                             where s.thread_id = cm.thread_id and s.chat_message_id = cm.id
                               and s.reply_code = 'staff')
          -- ▲ 0231 staff team filter
          -- ▼ 0231 staff team rows
          union all
          select jsonb_build_object('from', 'team', 'kind', 'text', 'text', left(cm.body, 1000)),
                 cm.created_at, 1
            from screening_v2.whatsapp_chat_messages cm
            join screening_v2.whatsapp_messages s
              on s.thread_id = cm.thread_id and s.chat_message_id = cm.id and s.reply_code = 'staff'
           where cm.thread_id = t.id and s.status not in ('failed', 'skipped')
          -- ▲ 0231 staff team rows
          union all
          select jsonb_build_object('from', 'christy',
                                    'kind', case when wm.purpose = 'reply' then 'reply' else 'template' end,
          -- ▼ 0235 sim variant
          -- Problem 5: a warm notice sent with the Call me now template (0230 whatsapp_tap_choose marks it
          -- variant 'tap') is shown to the model as the candidate read it, not as the plain notice.
                                    'variant', wm.variant,
          -- ▲ 0235 sim variant
                                    'code', case when wm.purpose = 'reply' then wm.reply_code else t.lane end),
                 coalesce(wm.sent_at, wm.created_at), 0
            from screening_v2.whatsapp_messages wm
           where wm.thread_id = t.id and wm.status in ('sent', 'delivered', 'read', 'unknown')
             -- ▼ 0261 times ai line
             and (wm.chat_message_id is null or wm.led)
             -- ▲ 0261 times ai line
          order by 2 desc, 3 desc
          limit 10) x) h;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'thread_id', t.id,
      'lane', t.lane,
      'state', coalesce(screening_v2.whatsapp_thread_state(t.id), 'none'),
      'claimed_at', p_now,
      'job_title', v_title,
      'job_description', v_jd,
      'deferrals_left', case when t.deferral_cycle = v_cycle then greatest(0, 2 - t.deferrals) else 2 end,
      -- ▼ 0235 sim limit item
      'limit', coalesce(v_limit, false),
      -- ▲ 0235 sim limit item
      'chat', v_hist));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'limited', v_limited);
end;
$$;

create or replace function screening_v2.whatsapp_lexy_chat_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim     integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_cap     integer := greatest(0, least(coalesce(p_daily_turns, 300), 100000));
  v_today   date;
  v_used    integer;
  v_turns   integer;
  v_items   jsonb := '[]'::jsonb;
  v_hist    jsonb;
  v_answers jsonb;
  v_jd      text;
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_limited integer := 0;
  i         screening_v2.whatsapp_lexy_invites%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  insert into screening_v2.whatsapp_chat_usage (ist_date, turns) values (v_today, 0)
  on conflict (ist_date) do nothing;
  for i in
    select * from screening_v2.whatsapp_lexy_invites w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit v_lim
     for update skip locked
  loop
    select * into v_thr from screening_v2.whatsapp_threads where id = i.thread_id;
    if v_thr.id is null or v_thr.opted_out_at is not null then
      update screening_v2.whatsapp_lexy_invites set chat_pending_at = null, chat_lease_until = null where id = i.id;
      continue;
    end if;
    -- ▼ 0231 staff quiet
    if v_thr.staff_quiet_until is not null and v_thr.staff_quiet_until > p_now then
      update screening_v2.whatsapp_lexy_invites set chat_pending_at = null, chat_lease_until = null where id = i.id;
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      continue;
    end if;
    -- ▲ 0231 staff quiet
    v_turns := case when i.chat_day is distinct from v_today then 0 else i.chat_turns_day end;
    select u.turns into v_used from screening_v2.whatsapp_chat_usage u where u.ist_date = v_today for update;
    if v_turns >= 20 or i.chat_turns_total >= 60 or v_used >= v_cap then
      if i.chat_limited_day is distinct from v_today then
        perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);
      end if;
      update screening_v2.whatsapp_lexy_invites
         set chat_pending_at = null, chat_lease_until = null, chat_limited_day = v_today,
             chat_day = v_today, chat_turns_day = v_turns
       where id = i.id;
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      v_limited := v_limited + 1;
      continue;
    end if;
    update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
    update screening_v2.whatsapp_lexy_invites
       set chat_lease_until = p_now + interval '2 minutes', chat_day = v_today, chat_turns_day = v_turns + 1,
           chat_turns_total = chat_turns_total + 1
     where id = i.id;
    select left(coalesce(ro.jd, ''), 4000) into v_jd
      from screening_v2.ashby_job_mappings m
      left join screening_v2.roles ro on ro.id = m.role_id
     where m.id = i.job_mapping_id;
    -- Approved answers for Lexy and this job (or every job), newest first: at most 40 and 8,000 characters.
    select coalesce(jsonb_agg(jsonb_build_object('question', a.question, 'answer', a.answer) order by a.updated_at desc, a.id),
                    '[]'::jsonb)
      into v_answers
      from (select x.*, sum(char_length(x.question) + char_length(x.answer))
                          over (order by x.updated_at desc, x.id) as run
              from screening_v2.whatsapp_answers x
             where x.status = 'active' and x.bot in ('lexy', 'both')
               and (x.job_mapping_id is null or x.job_mapping_id = i.job_mapping_id)
             order by x.updated_at desc, x.id
             limit 40) a
     where a.run <= 8000;
    -- The last 10 messages, oldest first: the candidate's words and buttons, Lexy's chat words, Lexy's
    -- templates and fixed replies as codes (no name, m9).
    select coalesce(jsonb_agg(h.item order by h.at, h.ord), '[]'::jsonb) into v_hist
      from (
        select x.item, x.at, x.ord from (
          select jsonb_build_object('from', case when cm.direction = 'in' then 'candidate' else 'lexy' end,
                                    'kind', cm.kind, 'text', left(cm.body, 1000)) as item,
                 cm.created_at as at, 1 as ord
            from screening_v2.whatsapp_chat_messages cm where cm.thread_id = v_thr.id
          -- ▼ 0231 staff team filter
            and not exists (select 1 from screening_v2.whatsapp_messages s
                             where s.thread_id = cm.thread_id and s.chat_message_id = cm.id
                               and s.reply_code = 'staff')
          -- ▲ 0231 staff team filter
          -- ▼ 0231 staff team rows
          union all
          select jsonb_build_object('from', 'team', 'kind', 'text', 'text', left(cm.body, 1000)),
                 cm.created_at, 1
            from screening_v2.whatsapp_chat_messages cm
            join screening_v2.whatsapp_messages s
              on s.thread_id = cm.thread_id and s.chat_message_id = cm.id and s.reply_code = 'staff'
           where cm.thread_id = v_thr.id and s.status not in ('failed', 'skipped')
          -- ▲ 0231 staff team rows
          union all
          select jsonb_build_object('from', 'lexy',
                                    'kind', case when wm.purpose = 'reply' then 'reply' else 'template' end,
                                    'code', case when wm.purpose = 'reply' then wm.reply_code else wm.purpose end),
                 coalesce(wm.sent_at, wm.created_at), 0
            from screening_v2.whatsapp_messages wm
           where wm.thread_id = v_thr.id and wm.status in ('sent', 'delivered', 'read', 'unknown')
             -- ▼ 0261 times ai line
             and (wm.chat_message_id is null or wm.led)
             -- ▲ 0261 times ai line
          order by 2 desc, 3 desc
          limit 10) x) h;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'thread_id', v_thr.id,
      'invite_id', i.id,
      'claimed_at', p_now,
      'job_title', i.job_title,
      'job_description', coalesce(v_jd, ''),
      'invite_status', screening_v2.whatsapp_lexy_invite_status(i.id, p_now),
      'approved_answers', v_answers,
      'chat', v_hist));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'limited', v_limited);
end;
$$;

create or replace function screening_v2.whatsapp_book_gate(p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ap    screening_v2.phone_appointments%rowtype;
  v_cand  uuid;
  v_phone text;
  v_n     integer;
  v_end   timestamptz;
begin
  if p_engagement_id is null or p_kind is null or p_now is null or not isfinite(p_now) then
    return null;
  end if;
  -- ▼ 0260 natural hold
  -- N25, N26, N45: while a question of ours is open, no call of any kind to this application, or for a STOP question
  -- to any application of the number. With the switch off: null for every row but a warm one held when it went off.
  if p_kind in ('initial', 'no_answer_retry', 'scheduled')
     and screening_v2.whatsapp_natural_hold(p_engagement_id, p_now) is not null then
    return 'wa_confirm';
  end if;
  -- N57, N65: "no" to the STOP question today: a call nobody booked waits for the next calling day.
  if p_kind in ('initial', 'no_answer_retry') and screening_v2.whatsapp_natural_not_today(p_engagement_id, p_now) then
    return 'wa_deferred';
  end if;
  -- ▲ 0260 natural hold
  -- ▼ 0261 times said no
  -- N81: they said "not interested" after this call was planned or booked, whoever booked it: it does not go out.
  if p_kind in ('initial', 'no_answer_retry', 'scheduled') and screening_v2.whatsapp_said_no(p_engagement_id) then
    return 'wa_declined';
  end if;
  -- ▲ 0261 times said no
  if p_kind = 'scheduled' then
    select ap.* into v_ap from screening_v2.phone_appointments ap
     where ap.engagement_id = p_engagement_id and ap.status in ('scheduled', 'confirmed')
       and ap.source = 'candidate_whatsapp'
     limit 1;
    if v_ap.id is null then
      return null;
    end if;
    if v_ap.ends_at <= p_now then
      return 'wa_book_passed';
    end if;
    if exists (select 1 from screening_v2.phone_engagements e
                 join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                where e.id = p_engagement_id and t.pending_confirm = 'no' and t.lane = 'warm') then
      return 'wa_confirm';
    end if;
    select e.candidate_id, c.phone_e164 into v_cand, v_phone
      from screening_v2.phone_engagements e
      left join screening_v2.candidates c on c.id = e.candidate_id
     where e.id = p_engagement_id;
    select count(*) into v_n
      from screening_v2.phone_call_attempts a
     where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                                where e2.candidate_id = v_cand
                               union
                               select e2.id from screening_v2.candidates c2
                                 join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                                where c2.phone_e164 = v_phone)
       and a.ist_date = screening_v2.phone_ist_date(p_now)
       and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
    if v_n >= 2 then
      return 'wa_book_day_full';
    end if;
    return null;
  end if;
  if p_kind in ('initial', 'no_answer_retry') then
    select ap.* into v_ap from screening_v2.phone_appointments ap
     where ap.engagement_id = p_engagement_id and ap.status <> 'superseded'
     order by ap.created_at desc, ap.id desc
     limit 1;
    if v_ap.id is not null and v_ap.source = 'candidate_whatsapp' and v_ap.status in ('missed', 'cancelled') then
      v_end := least(v_ap.ends_at, v_ap.updated_at);
      if p_now < screening_v2.whatsapp_ist_at(v_end, 1, screening_v2.phone_ist_window_open_at())
                 + make_interval(mins => screening_v2.whatsapp_wait_minutes())
         and not exists (
               select 1 from screening_v2.phone_engagements e
                 join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                where e.id = p_engagement_id
                  and ((t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow') and t.tap_outcome_at > v_end)
                       or (t.tap_asked_engagement_id = p_engagement_id and t.tap_asked_at > v_end))) then
        return 'wa_deferred';
      end if;
    end if;
  end if;
  return null;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Comments and privileges.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
comment on function screening_v2.whatsapp_natural_times_on() is
  '0261 "Everyday times": on only while natural_on and natural_times_on both are.';
comment on function screening_v2.set_whatsapp_natural_part(text, boolean, integer, uuid, timestamptz) is
  '0261: the switch of one part of natural chat (times); version checked, audited as ''natural_<part>''.';
comment on function screening_v2.whatsapp_natural_time_of(jsonb) is
  '0261 "Everyday times": the wish about when in one inbound item, or null when it may not be used. Read only.';
comment on function screening_v2.whatsapp_natural_asked_time(uuid, timestamptz, text, timestamptz) is
  '0261 "Everyday times": true when our newest message asked for a time. Read only.';
comment on function screening_v2.whatsapp_natural_callable(uuid, timestamptz) is
  '0261 (N88): a call could still go out for this application; else it is left out of "which application?". Read only.';
comment on function screening_v2.whatsapp_natural_now_said(uuid, text, uuid, timestamptz) is
  '0261 (N97): the fixed answer to a typed "call me now" is on their phone already, or went three times today. Read only.';
comment on function screening_v2.whatsapp_natural_hold_until(uuid, timestamptz, boolean, timestamptz) is
  '0261 "Everyday times" (N16): due, unbooked calls to this number wait until then (deferred_until, not counted). It never '
  'places a call, cancels a booking or closes anything.';
comment on function screening_v2.whatsapp_natural_slot_code(timestamptz, timestamptz) is
  '0261 "Everyday times": a slot as <days from today><HHMM> in a reply code.';
comment on function screening_v2.whatsapp_natural_offer(uuid, timestamptz, timestamptz, timestamptz, boolean, timestamptz) is
  '0261 "Everyday times": up to three free times of a window as one reply code (bkopt_, bkopth_ with the hold, bkoptm_ '
  'while a call is booked). Only a tap books.';
comment on function screening_v2.whatsapp_natural_when_time(uuid, jsonb, boolean, timestamptz) is
  '0261 "Everyday times": hold and answer for one read wish. Codes only.';
comment on function screening_v2.whatsapp_natural_when_hold(uuid, jsonb, timestamptz) is
  '0261 "Everyday times": only the hold of a read wish.';
comment on function screening_v2.whatsapp_natural_time_route(uuid, jsonb, jsonb, text, text, timestamptz, boolean, boolean, timestamptz) is
  '0261 "Everyday times": an inbound message with a wish about when. Null: as release A.';
comment on function screening_v2.whatsapp_natural_soft(uuid, boolean, timestamptz) is
  '0261 "Everyday times": a soft no gets one line, once in 7 days. It never books, holds or closes.';

comment on function screening_v2.whatsapp_natural_hinglish_on() is '0261 "Hinglish replies": both switches are on.';
comment on function screening_v2.set_whatsapp_natural_hinglish_switch(boolean, integer, uuid, timestamptz) is
  '0261 "Hinglish replies": the owner''s switch, compare-and-set on version, one audit row.';
comment on function screening_v2.whatsapp_natural_text_voice(text) is
  '0261 "Hinglish replies": what language one typed message is in: hi, en, or null when it does not say.';
comment on function screening_v2.whatsapp_natural_team_call(uuid) is
  '0261 (N80): the live call of this application has a time that the candidate did not book on WhatsApp.';
comment on function screening_v2.whatsapp_natural_voice_for(uuid) is
  '0261 "Hinglish replies": the language of a chat, from the candidate''s newest typed message that says one.';
comment on function screening_v2.whatsapp_natural_settle_led(uuid, timestamptz, text, jsonb, text, timestamptz) is
  '0261 (N70): whatsapp_natural_settle, with the approved AI line in front of the fixed text it sends.';
comment on function screening_v2.whatsapp_natural_freed(uuid) is
  '0261 (N128): they said no, and a later press or booking freed the call.';
comment on function screening_v2.whatsapp_natural_no_kept(uuid, timestamptz, timestamptz) is
  '0261 (N112, N128): "not interested" once more: the time of the newest no, the question answered, the team told while a call or cycle is open.';
comment on function screening_v2.whatsapp_said_no(uuid) is
  '0261 (N81, N112): they tapped "Not interested", or we told them so again, after this cycle''s call was planned or booked, and nothing later asks for a '
  'call. The gate refuses every call of the cycle; the candidate page says it.';
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_natural\_%' or p.proname like 'set\_whatsapp\_natural\_%'
            or p.proname in ('whatsapp_chat_claim', 'whatsapp_lexy_chat_claim', 'whatsapp_said_no', 'whatsapp_book_gate',
                              'whatsapp_book_ask', 'phone_whatsapp_gate'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
