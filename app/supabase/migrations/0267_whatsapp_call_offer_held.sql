-- =====================================================================
-- 0267_whatsapp_call_offer_held.sql: "Tap Call me now and your phone will ring" only while a call can go out
--
-- WHY. The chat's "Call me now" offer looked at the thread and the cycle, never at the dialler. While calls are
-- halted (or a one-person test holds them, the day's dials are used up, or it is after 9 PM) Christy still wrote
-- "Tap Call me now and your phone will ring within a couple of minutes", and the tap was then answered with "I can't
-- call you this minute".
--
-- WHAT.
--   whatsapp_tap_open         new: 0230's whatsapp_tap_offerable, word for word.
--   whatsapp_tap_offerable    that, and no hold on dialling (whatsapp_warm_hold, the read a tap itself is decided by).
--                             The chat turn and the offer ask this one.
--   whatsapp_chat_settle_tap  0230 plus one answer: no_offer with the reason `held` when only the hold is in the way.
--   whatsapp_natural_again    0260, where "call me" is answered: under the hold "I can't call you this minute, but I'll call
--                             you as soon as I can" in place of "Shall I call you now?", and not twice in one minute.
--   whatsapp_yes_reply_code   0216: a Yes under the hold is answered "soon", not "shortly".
--   whatsapp_tap_followups    0230, reading whatsapp_tap_open: a tap that lapsed under a halt or after 9 PM still gets
--                             its true text ("as soon as I can", "after 9 AM").
--
-- UNCHANGED. A tap or a typed "call me now" and what each is answered; every dial and every hold; the texts.
--
-- DEPLOY. Function bodies only; no table is touched. An API from before this file reads `held` as it reads `off`.
-- ROLLBACK. Run the five re-declared functions from 0216, 0230 and 0260 again, then drop whatsapp_tap_open.
-- =====================================================================

set local lock_timeout = '5s';

-- May a message with Call me now go to this thread at all: 0230's whatsapp_tap_offerable (its note there).
create or replace function screening_v2.whatsapp_tap_open(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and coalesce((
    select t.opted_out_at is null
       and t.closed_reason is null
       and t.last_inbound_at > p_now - interval '24 hours'
       and (t.lane = 'warm' or (t.lane = 'cold' and t.answer = 'yes'))
       and coalesce((
             select e.terminal_at is null
                and e.state in ('pending_prereqs', 'eligible', 'awaiting_retry')
                and not exists (select 1 from screening_v2.phone_appointments ap
                                 where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed'))
                and not screening_v2.whatsapp_tap_honoured(e.id, p_now)
                and not exists (select 1 from screening_v2.phone_call_attempts a
                                 where a.engagement_id = e.id
                                   and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                                   and a.lease_expires_at > p_now)
               from screening_v2.phone_engagements e
              where e.application_link_id = t.application_link_id
              order by e.cycle_number desc, e.created_at desc, e.id desc
              limit 1), false)
      from screening_v2.whatsapp_threads t
     where t.id = p_thread_id), false);
$$;

-- May the chat offer a call now: the thread is open for one, and a call can go out at this moment.
create or replace function screening_v2.whatsapp_tap_offerable(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_open(p_thread_id, p_now) and not screening_v2.whatsapp_warm_hold(p_now);
$$;

-- whatsapp_tap_followups: 0230, line 754; only the read before the message changed.
create or replace function screening_v2.whatsapp_tap_followups(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim     integer := greatest(1, least(coalesce(p_limit, 20), 50));
  v_missed  integer := 0;
  v_lapsed  integer := 0;
  v_reached integer := 0;
  v_code    text;
  v_state   text;
  r         screening_v2.whatsapp_threads%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for r in
    select t.* from screening_v2.whatsapp_threads t
     where t.tap_at is not null
       and t.tap_followup_at is null
       and t.tap_outcome = 'stamped'
       and t.tap_at > p_now - interval '6 hours'
       and t.tap_at <= p_now
     order by t.tap_at, t.id
     limit v_lim
     for update skip locked
  loop
    v_code := null;
    continue when exists (select 1 from screening_v2.phone_call_attempts a
                           where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                             and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine'));
    if exists (select 1 from screening_v2.phone_call_attempts a
                where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                  and a.answered_at is not null
                  and a.outcome_class is distinct from 'voicemail'
                  and a.outcome_class is distinct from 'no_answer'
                  and a.outcome_class is distinct from 'busy'
                  and a.outcome_class is distinct from 'declined') then
      v_reached := v_reached + 1;
    elsif exists (select 1 from screening_v2.phone_call_attempts a
                   where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                     and a.state in ('ended', 'abandoned')
                     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
                     -- FX-4: "Sorry I missed you" only when the phone actually rang; an attempt that never
                     -- rang (provider_error, window_closed, cancelled, infra) is treated like lapsed.
                     and a.outcome_class in ('no_answer', 'busy', 'voicemail', 'declined')) then
      v_missed := v_missed + 1;
      v_code := 'tap_missed';
    elsif r.tap_at <= p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes()) then
      v_lapsed := v_lapsed + 1;
      -- FX-5: no "tap again" invitation while no call can be placed: calling hours closed -> the
      -- out-of-hours text; dialling halted or held (test gate, fleet cap) -> the soon text.
      v_code := case when not screening_v2.phone_ist_window_open(p_now) then 'tap_out_of_hours'
                     when screening_v2.whatsapp_warm_hold(p_now) then 'tap_soon'
                     else 'tap_lapsed' end;
    else
      continue;
    end if;
    select e.state into v_state from screening_v2.phone_engagements e where e.id = r.tap_engagement_id;
    if v_code is not null and v_state is distinct from 'opted_out' and v_state is distinct from 'wrong_number'
       and screening_v2.whatsapp_tap_open(r.id, p_now) then
      perform screening_v2.whatsapp_queue_reply(r.id, v_code, p_now);
    end if;
    update screening_v2.whatsapp_threads set tap_followup_at = p_now, updated_at = p_now where id = r.id;
  end loop;
  return jsonb_build_object('status', 'ok', 'missed', v_missed, 'lapsed', v_lapsed, 'reached', v_reached);
end;
$$;


-- whatsapp_chat_settle_tap: 0230, line 838; the reason `held` is new, and the hold is read once: a halt that starts
-- between the two reads would send the offer without its button.
create or replace function screening_v2.whatsapp_chat_settle_tap(
  p_thread_id  uuid,
  p_claimed_at timestamptz,
  p_kind       text,
  p_text       text,
  p_action     text,
  p_now        timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_res jsonb;
  v_msg uuid;
  v_eng screening_v2.phone_engagements%rowtype;
begin
  -- FX-2: the offer text names the button, so it never goes without it. When the button cannot go (the
  -- thread cannot be offered a call, or an offer went within the gap) nothing is settled: the answer is
  -- no_offer (reason off / gap) and the API settles the model's own words or the gap line instead.
  if p_kind = 'reply' and p_text is not null and btrim(p_text) <> ''
     and p_thread_id is not null and p_claimed_at is not null and p_now is not null and isfinite(p_now) then
    perform 1 from screening_v2.whatsapp_threads where id = p_thread_id for update;
    select e.* into v_eng from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
     where t.id = p_thread_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_eng.id is not null and v_eng.terminal_at is null
       and (v_eng.state in ('dialing', 'in_call', 'reconnecting')
            or screening_v2.whatsapp_tap_honoured(v_eng.id, p_now)
            or exists (select 1 from screening_v2.phone_call_attempts a
                        where a.engagement_id = v_eng.id
                          and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                          and a.lease_expires_at > p_now)) then
      update screening_v2.whatsapp_threads
         set chat_lease_until = null,
             chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
             last_activity_at = p_now, updated_at = p_now
       where id = p_thread_id;
      return jsonb_build_object('status', 'calling', 'tap', false);
    end if;
    if not screening_v2.whatsapp_tap_offerable(p_thread_id, p_now) then
      return jsonb_build_object('status', 'no_offer', 'tap', false, 'reason',
        case when screening_v2.whatsapp_tap_open(p_thread_id, p_now) then 'held' else 'off' end);
    end if;
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat_tap'
                  and m.created_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())) then
      return jsonb_build_object('status', 'no_offer', 'reason', 'gap', 'tap', false);
    end if;
  end if;
  v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, p_kind, p_text, p_action, p_now);
  if v_res ->> 'status' = 'ok' and v_res ->> 'sent' = 'chat'
     and screening_v2.whatsapp_tap_open(p_thread_id, p_now)
     and not exists (select 1 from screening_v2.whatsapp_messages m
                      where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat_tap'
                        and m.created_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())) then
    select m.id into v_msg from screening_v2.whatsapp_messages m
     where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat'
       and m.status = 'queued' and m.created_at = p_now
     order by m.id
     limit 1;
    if v_msg is not null then
      update screening_v2.whatsapp_messages set reply_code = 'chat_tap' where id = v_msg;
      return v_res || jsonb_build_object('tap', true);
    end if;
  end if;
  return v_res || jsonb_build_object('tap', false);
end;
$$;


-- whatsapp_natural_again: 0260, line 970; only the last question changed.
create or replace function screening_v2.whatsapp_natural_again(
  p_thread_id uuid, p_ask jsonb, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_k   text := p_ask ->> 'kind';
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.pending_confirm = 'stop' then
    return screening_v2.whatsapp_natural_say(
      p_thread_id, case when v_thr.lane = 'lexy' then 'lexy_confirm_stop' else 'confirm_stop' end, p_now);
  end if;
  if v_k in ('stop', 'not_int', 'lx_stop', 'lx_not_int') then
    return screening_v2.whatsapp_natural_say(
      p_thread_id, case v_k when 'stop' then 'confirm_stop' when 'not_int' then 'confirm_no'
                            when 'lx_stop' then 'lexy_confirm_stop' else 'lexy_confirm_no' end, p_now);
  end if;
  if v_thr.lane = 'lexy' then
    return screening_v2.whatsapp_lexy_apply_action(p_thread_id, 'keep', 'button', p_now, false, false, p_now);
  end if;
  if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
  end if;
  if screening_v2.whatsapp_natural_rang_in(p_thread_id) then   -- N27: no question about a call nobody will make
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_none', p_now);
  end if;
  if v_k in ('book', 'times') and not coalesce((p_ask ->> 'old')::boolean, false) and screening_v2.whatsapp_book_on() then
    if v_k = 'book' then
      return screening_v2.whatsapp_book_ask(
        p_thread_id, screening_v2.whatsapp_book_slot(p_ask ->> 'slot'), coalesce(p_xpp, false), p_now);
    end if;
    return screening_v2.whatsapp_book_list(p_thread_id, '', coalesce(p_xpp, false), p_now);
  end if;
  if v_k = 'tomorrow' and not coalesce((p_ask ->> 'old')::boolean, false) then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'confirm_tomorrow', p_now);
  end if;
  -- N35: "Shall I call you now?" only when a call now can really go out; else what is true
  if screening_v2.whatsapp_natural_ack_code(p_thread_id, p_xpp, p_now) = 'nat_ack'
     and screening_v2.whatsapp_tap_open(p_thread_id, p_now) then
    if not screening_v2.whatsapp_warm_hold(p_now) then
      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_now', p_now);
    end if;
    -- 0267: that answer stands right above, less than a minute old: not the same line twice
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = p_thread_id and m.reply_code = 'tap_soon' and m.status not in ('failed', 'skipped')
                  and m.created_at > p_now - interval '1 minute') then
      return 'nat_said';
    end if;
    return screening_v2.whatsapp_natural_say(p_thread_id, 'tap_soon', p_now);
  end if;
  return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
end;
$$;


-- whatsapp_yes_reply_code: 0216, line 1096; the hold is new.
create or replace function screening_v2.whatsapp_yes_reply_code(p_engagement_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when not screening_v2.phone_ist_window_open(p_now) then 'yes_out_of_hours'
    when p_now > screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at())
                 - interval '30 minutes' then 'yes_soon'
    when p_engagement_id is not null and screening_v2.whatsapp_row_ready(p_engagement_id, p_now, false)
         and not screening_v2.whatsapp_warm_hold(p_now)
      then 'yes_in_hours'
    else 'yes_soon'
  end;
$$;


revoke all on function screening_v2.whatsapp_tap_open(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_open(uuid, timestamptz) to service_role;

notify pgrst, 'reload schema';
