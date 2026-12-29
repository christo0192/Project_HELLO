-- =====================================================================
-- 0270_whatsapp_call_followups.sql: a WhatsApp message after a missed booked call and after a call that got cut off
--
-- Before: only a call asked for with "Call me now" that nobody answered was followed by "Sorry I missed you".
-- Now, with the switch on, at the next run of the sender, each with the Call me now button:
--   * a booked call rang and nobody answered (no answer, busy, voicemail, declined): the same tap_missed, once per call;
--   * somebody hung up in the interview and nobody rings back today (0269 marks that call `next_day`): call_cut_off, once
--     per round, 20 seconds after we know of it, so that a "stop" or "not interested" reported a moment later counts.
-- Only to people who wrote to us in this chat in the last 24 hours, and only for calls that ended in the last 10 minutes:
-- nothing waits for later, and switching it on writes to nobody about older calls.
--
-- SWITCH. whatsapp_control.call_followups_on, off by default. It counts only while tap_on and natural_on are on too.
--   on:   update screening_v2.whatsapp_control set call_followups_on = true,  updated_at = now() where control_key = 'default';
--   off:  update screening_v2.whatsapp_control set call_followups_on = false, updated_at = now() where control_key = 'default';
-- "Cut off" also needs the rule of 0269 (phone_dial_rules.drop_quick_percent is not null): without it we ring back by
-- ourselves. The missed booked call does not need it.
-- The API must know the text of call_cut_off before this is switched on: an older one cannot send that code.
--
-- NOT FOLLOWED UP: a hang-up before the consent (a press right after it is answered "as soon as I can", no call), and a
-- call taken back because its worker went quiet (nobody reported the hang-up, so they may still be on the line).
--
-- TYPED ANSWERS. A plain yes or ok to either message is the press on its button, a no gets the times. And when no message went
-- out (a second cut-off in the round): a yes or an ok gets "Shall I call you now?" or the day of our call, never silence.
--
-- RE-DECLARED. whatsapp_tap_followups (0269), whatsapp_natural_kind and whatsapp_natural_open_ask (0261): the newest body
-- plus the lines between `▼ 0270 call followups` and `▲ 0270 call followups`.
--
-- ROLLBACK. The switch. The columns may stay.
-- =====================================================================

set local lock_timeout = '10s';

-- Both tables at once or none, and no waiting while one is held (as 0269).
do $$
begin
  for i in 1..100 loop
    begin
      lock table screening_v2.whatsapp_control, screening_v2.whatsapp_threads in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      null;
    end;
    perform pg_sleep(0.1);
  end loop;
  raise exception '0270: the tables stayed busy for 10 seconds; nothing was changed, run it again';
end;
$$;

alter table screening_v2.whatsapp_control
  add column if not exists call_followups_on boolean not null default false;
alter table screening_v2.whatsapp_threads
  add column if not exists call_followup_attempt_id uuid null,
  add column if not exists cut_off_engagement_id uuid null;

comment on column screening_v2.whatsapp_control.call_followups_on is
  '0270: a message with Call me now after a missed booked call and after a call that got cut off. Counts only while tap_on '
  'and natural_on are on; "cut off" also needs phone_dial_rules.drop_quick_percent (0269), else we ring back by ourselves.';
comment on column screening_v2.whatsapp_threads.call_followup_attempt_id is
  '0270: the last call this chat was written to about: one message per call. No FK, as tap_engagement_id.';
comment on column screening_v2.whatsapp_threads.cut_off_engagement_id is
  '0270: the round in which "Looks like our call got cut off" was sent: once per round. No FK, as tap_engagement_id.';

create or replace function screening_v2.whatsapp_call_followups_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and screening_v2.whatsapp_natural_on()
     and coalesce((select c.call_followups_on and c.paused_at is null
                     from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- What this chat is to be told about its last call at this moment: tap_missed, call_cut_off or nothing (null).
create or replace function screening_v2.whatsapp_call_followup_code(p_thread_id uuid, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_att   screening_v2.phone_call_attempts%rowtype;
  v_code  text;
  v_since timestamptz;
begin
  if not screening_v2.whatsapp_call_followups_on() then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  -- A question of ours that is open, or a "Call me now" pressed during the call (0269), goes first.
  if v_thr.id is null or v_thr.last_inbound_at is null or v_thr.last_inbound_at <= p_now - interval '24 hours'
     or v_thr.answer is not distinct from 'no' or v_thr.pending_confirm is not null or v_thr.tap_in_call_at is not null then
    return null;
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  select a.* into v_att from screening_v2.phone_call_attempts a
   where a.engagement_id = v_eng.id
   order by a.admitted_at desc, a.attempt_seq desc
   limit 1;
  if v_att.id is null or v_att.state <> 'ended' or v_att.ended_at is null
     or v_att.ended_at > p_now or v_att.ended_at <= p_now - interval '10 minutes'
     or v_att.id is not distinct from v_thr.call_followup_attempt_id then
    return null;
  end if;

  if v_att.kind = 'scheduled' and v_att.outcome_class in ('no_answer', 'busy', 'voicemail', 'declined')
     -- not a time we set ourselves because the calling hours were over
     and (select p.source from screening_v2.phone_appointments p
           where p.engagement_id = v_eng.id and p.status = 'fulfilled'
           order by p.updated_at desc, p.id desc limit 1) is distinct from 'system_deferral'
     -- a "Call me now" that is still to be followed up says it itself
     and not coalesce(v_thr.tap_outcome = 'stamped' and v_thr.tap_followup_at is null and v_thr.tap_engagement_id = v_eng.id
                      and v_thr.tap_at <= v_att.created_at and v_thr.tap_at > p_now - interval '6 hours', false)
     and (screening_v2.whatsapp_tap_open(p_thread_id, p_now) or screening_v2.whatsapp_ask_open(p_thread_id, p_now))
     -- no "tap Call me now" while no call can go out: calling hours over, or all calls held
     and not screening_v2.whatsapp_warm_hold(p_now) then
    v_code  := 'tap_missed';
    v_since := v_att.admitted_at;      -- what they wrote while it rang is answered by the chat
  elsif v_att.outcome_class = 'disconnected' and v_att.drop_rule = 'next_day' and v_att.answered_at is not null
     and v_att.ended_at <= p_now - interval '20 seconds'
     and v_eng.id is distinct from v_thr.cut_off_engagement_id
     and screening_v2.phone_drop_wait(v_eng.id, p_now)
     and not coalesce(v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferred_until > p_now, false)
     -- as above: hours and hold
     and screening_v2.whatsapp_tap_offerable(p_thread_id, p_now)
     and screening_v2.phone_ist_window_open(p_now)
     -- said on this call: no, stop, wrong person, or call me later (also when the hang-up was reported first)
     and not exists (select 1 from screening_v2.phone_call_events ev
                      where ev.attempt_id = v_att.id
                        and ev.event_type in ('candidate.not_interested', 'candidate.opt_out', 'candidate.wrong_number',
                                              'callback.deferred_in_call', 'candidate.deferred_pre_disclosure', 'disclosure.refused'))
     and not exists (select 1 from screening_v2.phone_appointments ap where ap.confirmed_from_attempt_id = v_att.id) then
    v_code  := 'call_cut_off';
    -- The hang-up is reported up to a minute late: what they wrote in that minute was written after it.
    v_since := greatest(v_att.answered_at, v_att.ended_at - interval '1 minute');
  else
    return null;
  end if;

  if screening_v2.phone_drop_over(v_eng.id) or screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null
     or not exists (select 1 from screening_v2.ashby_application_links l
                      join screening_v2.candidates c on c.id = v_eng.candidate_id
                     where l.id = v_thr.application_link_id
                       and l.terminal_state is null and l.lifecycle not in ('completed', 'cancelled')
                       and screening_v2.sha256_hex(c.phone_e164) = v_thr.recipient_sha256)
     or exists (select 1 from screening_v2.phone_suppressions s
                 where s.candidate_id = v_eng.candidate_id or s.phone_sha256 = v_thr.recipient_sha256)
     -- the whole number: they asked us to stop, or a colleague writes with them
     or exists (select 1 from screening_v2.whatsapp_threads n
                 where n.recipient_sha256 = v_thr.recipient_sha256
                   and (n.opted_out_at is not null or n.pending_confirm = 'stop' or n.staff_quiet_until > p_now))
     -- they wrote since: the chat answers that
     or exists (select 1 from screening_v2.whatsapp_inbound_receipts x
                 where x.thread_id in (select n.id from screening_v2.whatsapp_threads n where n.recipient_sha256 = v_thr.recipient_sha256)
                   and x.received_at > v_since)
     -- or we wrote here since
     or exists (select 1 from screening_v2.whatsapp_messages m
                 where m.thread_id = p_thread_id and m.created_at >= v_att.ended_at)
     -- another call of ours to this number is on or came later, on any application
     or exists (select 1 from screening_v2.candidates c
                  join screening_v2.phone_engagements e on e.candidate_id = c.id
                  join screening_v2.phone_call_attempts a on a.engagement_id = e.id
                 where (c.id = v_eng.candidate_id
                        or c.phone_e164 = (select o.phone_e164 from screening_v2.candidates o where o.id = v_eng.candidate_id))
                   and a.id <> v_att.id
                   and (a.admitted_at > v_att.admitted_at
                        or a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')))
     -- or they rang us
     or exists (select 1 from screening_v2.phone_inbound_calls i
                 where i.caller_sha256 = v_thr.recipient_sha256 and i.created_at > v_att.admitted_at
                   and i.inbound_attempt_id is distinct from v_att.id) then
    return null;
  end if;
  return v_code;
end;
$$;

-- Queues them; the number of messages. Holds the threads only. The code is read again once the thread is ours, so two
-- senders at the same time write one message.
create or replace function screening_v2.whatsapp_call_followups(p_now timestamptz, p_limit integer)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n    integer := 0;
  v_code text;
  r      record;
begin
  if p_now is null or not isfinite(p_now) or not screening_v2.whatsapp_call_followups_on() then
    return 0;
  end if;
  -- The calls of the last 10 minutes first, on their own: the code is asked for their few chats only, whatever the planner thinks.
  for r in
    with near as materialized (
      select distinct w.id
        from screening_v2.phone_call_attempts a
        join screening_v2.phone_engagements e on e.id = a.engagement_id
        join screening_v2.whatsapp_threads w on w.application_link_id = e.application_link_id
       where a.ended_at > p_now - interval '10 minutes'
         and a.id is distinct from w.call_followup_attempt_id
         and w.last_inbound_at > p_now - interval '24 hours'
    ), due as materialized (
      select n.id from near n where screening_v2.whatsapp_call_followup_code(n.id, p_now) is not null
    )
    select t.id
      from screening_v2.whatsapp_threads t join due d on d.id = t.id
     order by t.id
     limit greatest(1, least(coalesce(p_limit, 20), 50))
     for update of t skip locked
  loop
    begin
      v_code := screening_v2.whatsapp_call_followup_code(r.id, p_now);
      continue when v_code is null;
      update screening_v2.whatsapp_threads t
         set call_followup_attempt_id = a.id,
             cut_off_engagement_id = case when v_code = 'call_cut_off' then a.engagement_id else t.cut_off_engagement_id end,
             updated_at = p_now
        from (select x.id, x.engagement_id
                from screening_v2.phone_call_attempts x
               where x.engagement_id = (select e.id from screening_v2.phone_engagements e
                                          join screening_v2.whatsapp_threads w on w.application_link_id = e.application_link_id
                                         where w.id = r.id
                                         order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)
               order by x.admitted_at desc, x.attempt_seq desc limit 1) a
       where t.id = r.id;
      perform screening_v2.whatsapp_queue_reply(r.id, v_code, p_now);
      v_n := v_n + 1;
    exception when others then
      raise warning 'whatsapp_call_followups: one message failed (%)', sqlstate;      -- the others go on
    end;
  end loop;
  return v_n;
end;
$$;

-- whatsapp_tap_followups: 0269, line 4753.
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
  -- ▼ 0269 drop rule
  -- "Call me now" while we still took them to be on the phone. If the hang-up is reported within two minutes, it is done now, as a
  -- press that comes a moment later: our reply first, then the call. Before the loop, and one a run: only this thread is
  -- held while the press waits for the round. A mark ends here whatever becomes of it, so it causes one call at most.
  select t.* into r
    from screening_v2.whatsapp_threads t
    left join lateral (select e.state from screening_v2.phone_engagements e
                        where e.application_link_id = t.application_link_id
                        order by e.cycle_number desc, e.created_at desc, e.id desc
                        limit 1) c on true
   where t.tap_in_call_at is not null
     and (c.state is distinct from 'in_call' or t.tap_in_call_at < p_now - interval '2 minutes')
   order by t.tap_in_call_at, t.id
   limit 1
   for update of t skip locked;
  if found then
    update screening_v2.whatsapp_threads set tap_in_call_at = null where id = r.id;
    -- What came since goes first: a question of ours that is open, a later press, tomorrow, or any message of theirs but a yes. During
    -- a call "tomorrow" and a time are stored nowhere else, so the receipts are asked, of the whole number: the message may be filed
    -- under another application of theirs. `met` can stand for any words. The chat answers that message.
    if screening_v2.whatsapp_tap_open(r.id, p_now)     -- the round goes on, no time is booked; a cold lead has said yes
       and r.pending_confirm is null
       and (r.tap_outcome_at is null or r.tap_outcome_at < r.tap_in_call_at)
       and not exists (select 1 from screening_v2.whatsapp_inbound_receipts x
                        where x.thread_id in (select n.id from screening_v2.whatsapp_threads n where n.recipient_sha256 = r.recipient_sha256)
                          and x.received_at > r.tap_in_call_at
                          and coalesce(x.class, '') not in ('yes', 'filler'))
       and exists (
             select 1 from screening_v2.phone_engagements e
              cross join lateral (select a.drop_rule, a.ended_at from screening_v2.phone_call_attempts a
                                   where a.engagement_id = e.id
                                   order by a.admitted_at desc, a.attempt_seq desc
                                   limit 1) a
              where e.application_link_id = r.application_link_id and e.terminal_at is null
                and not coalesce(r.deferral_cycle = e.cycle_number and r.deferred_until > p_now, false)
                and a.drop_rule = 'next_day'
                and a.ended_at <= r.tap_in_call_at + interval '2 minutes'
                and a.ended_at > p_now - interval '10 minutes') then
      begin
        perform screening_v2.whatsapp_tap_apply(r.id, 'now', 'text', r.tap_in_call_at, false, true, p_now);
      exception when others then
        -- The other follow-ups go on; the team sees the request.
        raise warning 'whatsapp_tap_followups: a kept "call me now" failed (%)', sqlstate;
        update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = r.id;
      end;
    end if;
  end if;
  -- ▲ 0269 drop rule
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
    -- ▼ 0268 ask clock
    elsif screening_v2.whatsapp_tap_clock(r.id, p_now) <= p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes()) then
    -- ▲ 0268 ask clock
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
       -- ▼ 0268 ask missed
       -- one missed call ends the round: they are told all the same, because a tap opens the next one
       and (screening_v2.whatsapp_tap_open(r.id, p_now)
            or (v_code = 'tap_missed' and screening_v2.whatsapp_ask_open(r.id, p_now))) then
       -- ▲ 0268 ask missed
      perform screening_v2.whatsapp_queue_reply(r.id, v_code, p_now);
    end if;
    update screening_v2.whatsapp_threads set tap_followup_at = p_now, updated_at = p_now where id = r.id;
  end loop;
  -- ▼ 0270 call followups
  -- After the loop, so that a tap's own "Sorry I missed you" is seen. An error here leaves everything above as it is.
  begin
    perform screening_v2.whatsapp_call_followups(p_now, v_lim);
  exception when others then
    raise warning 'whatsapp_tap_followups: the call follow-ups failed (%)', sqlstate;
  end;
  -- ▲ 0270 call followups
  return jsonb_build_object('status', 'ok', 'missed', v_missed, 'lapsed', v_lapsed, 'reached', v_reached);
end;
$$;

-- whatsapp_natural_kind: 0261, line 893. An "ok" to "Looks like our call got cut off ..." is a press on its button.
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
    -- ▼ 0270 call followups
    when p_code = 'call_cut_off' then 'call'
    -- ▲ 0270 call followups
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

-- whatsapp_natural_open_ask: 0261, line 962.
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
    -- ▼ 0270 call followups
    -- "Calling you now", then that call was missed or cut off and no message followed: a yes or an ok now is no closing word to it.
    -- It reads as a question that something came after, so they are asked "Shall I call you now?", or told when. Only for the class
    -- `yes`: a no in any form, a thumbs up, a lone "6" and the rest stay as they were. And only for words of ours from before the
    -- call: what we said while it rang answers what they wrote then.
    if v_said and screening_v2.whatsapp_call_followups_on()
       and coalesce((select x.class from screening_v2.whatsapp_inbound_receipts x where x.provider_sha256 = p_mid), '') = 'yes'
       and coalesce((
             select a.state = 'ended' and a.admitted_at > r.created_at and a.ended_at > p_now - interval '24 hours'
                    and (a.outcome_class in ('no_answer', 'busy', 'voicemail') or (a.outcome_class = 'disconnected' and a.drop_rule = 'next_day'))
                    and not screening_v2.phone_drop_over(a.engagement_id)
               from screening_v2.phone_call_attempts a
              where a.engagement_id = (select e.id from screening_v2.phone_engagements e
                                         join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                                        where t.id = p_thread_id and t.lane in ('warm', 'cold') and t.answer is distinct from 'no'
                                        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)
              order by a.admitted_at desc, a.attempt_seq desc limit 1), false) then
      return jsonb_build_object(
        'voice', r.voice, 'state', 'stale', 'kind', 'call', 'code', r.reply_code, 'id', r.id, 'slot', null,
        'old', r.created_at <= p_now - interval '24 hours', 'else', false,
        'newest_here', true, 'newest_code', v_new.reply_code, 'said', false, 'said_at', v_new.created_at);
    end if;
    -- ▲ 0270 call followups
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

revoke all on function screening_v2.whatsapp_call_followups_on() from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_call_followups_on() to service_role;
revoke all on function screening_v2.whatsapp_call_followup_code(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_call_followup_code(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_call_followups(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_call_followups(timestamptz, integer) to service_role;
revoke all on function screening_v2.whatsapp_tap_followups(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_followups(timestamptz, integer) to service_role;

notify pgrst, 'reload schema';
