-- 0235_whatsapp_sim_fixes.sql
--
-- WHATSAPP SIMULATION FIXES (2026-12-22): two findings of the 64-conversation simulation of Christy's and
-- Lexy's WhatsApp chats need the database (C:/tmp/wa-sim-2026-12-22/report.md, problems 1 and 5). Every other
-- fix of that report is API code.
--
-- WHAT IT CHANGES: two earlier functions re-declared, each its NEWEST body (0231) byte for byte plus hunks
-- marked `-- ▼ 0235 sim <tag>` / `-- ▲ 0235 sim <tag>` (whatsapp-sim-fixes-migration.test.ts strips them back;
-- a hunk that changes lines keeps each old line as `-- was: <line>`):
--   whatsapp_chat_claim (0231)    limit: Christy's chat limit is 20 typed turns a day (was 6) and 60 a cycle
--                                 (was 20), as Lexy's. At the limit the first time today the thread is handed
--                                 to the API as an item marked `limit` (no model call, no turn counted) and the
--                                 API sends one honest line in the candidate's language; never the fixed
--                                 "I can only read the buttons" line, which went on every later message.
--                                 limit declare / limit item: the flag. variant: the history carries the
--                                 first message's 0230 variant, so a warm notice sent with the Call me now
--                                 template reaches the model as the candidate read it (problem 5).
--   whatsapp_apply_action (0231)  limit quiet: after the limit line, a typed message that would go to the chat
--                                 gets nothing more that day (returns `quiet`, needs_team), as Lexy's already
--                                 does; before it, the fixed fallback went every time.
--
-- WITH EVERY SWITCH OFF: the chat (WHATSAPP_CHAT_ENABLED) is what reaches both hunks of the limit; with it off
-- nothing changes. The variant is only read (null on every warm notice sent while Call me now was off, and
-- on every other message). Nothing here writes a row at apply time.
--
-- OLD API, NEW DATABASE (the deploy window): an API without the `limit` item answers it as a normal chat
-- turn once (one model reply, no turn counted); the next message is quiet. NEW API, OLD DATABASE: no item
-- is marked; the fixed fallback goes as before.
--
-- DEPLOY: no table, column or constraint change; `create or replace` only, security definer with the 0231
-- search_path, service_role only (the 0231 privilege loop, run again).

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Re-declared: the newest body byte for byte plus marked hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- 0231's chat claim.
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
             and wm.chat_message_id is null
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


-- 0231's apply action (it holds the 0222 lexy dispatch, the 0230 tap dispatch and the 0231 quiet hunk).
create or replace function screening_v2.whatsapp_apply_action(
  p_thread_id    uuid,
  p_action       text,
  p_source       text,
  p_at           timestamptz,
  p_paused       boolean,
  p_chat_enabled boolean,
  p_now          timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_cand    uuid;
  v_link    uuid;
  v_today   date := screening_v2.phone_ist_date(p_now);
  v_open    boolean;
  v_action  text := p_action;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  -- An opted-out number gets nothing more from us (do-not-call is lifted only by an operator).
  if v_thr.opted_out_at is not null then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'opted_out';
  end if;
  -- ▼ 0222 lexy dispatch
  -- A Lexy thread: every action but a STOP is Lexy's (a STOP runs the line-wide code below).
  if v_thr.lane = 'lexy' and v_action <> 'stop' then
    return screening_v2.whatsapp_lexy_apply_action(p_thread_id, v_action, p_source, p_at, p_paused,
                                                   p_chat_enabled, p_now);
  end if;
  -- ▲ 0222 lexy dispatch
  -- ▼ 0230 tap dispatch
  -- "Call me now" (0230): with the switch on, a tap on a Christy thread (the `now` action, or the cold
  -- Yes button on an open question) is tap code's. Opted-out and Lexy threads never get here.
  if screening_v2.whatsapp_tap_takes(p_thread_id, v_action, p_source, p_now) then
    return screening_v2.whatsapp_tap_apply(p_thread_id, v_action, p_source, p_at, p_paused, p_chat_enabled, p_now);
  end if;
  -- FX-7: the warm "Call me now" button after the switch went off: today's warm Yes (clears a
  -- confirmation) plus today's Yes acknowledgement text (yes_out_of_hours, else yes_soon: the notice
  -- keeps its wait, so never "shortly"), at most once per whatsapp_tap_offer_gap_minutes().
  -- FX-16: the text only when it is true: a thread deferred to tomorrow on this cycle, or a cycle with a
  -- booked call (scheduled, or a live appointment), gets nothing, as today's warm Yes.
  if v_action = 'tap_off' then
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
     where id = v_thr.id and pending_confirm in ('yes', 'no', 'tomorrow');
    if v_eng.id is not null and v_eng.terminal_at is null
       and not coalesce(v_thr.deferred_until > p_now and v_thr.deferral_cycle = v_eng.cycle_number, false)
       and v_eng.state <> 'scheduled'
       and not exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'))
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = v_thr.id and m.purpose = 'reply'
                          and m.reply_code in ('yes_soon', 'yes_out_of_hours')
                          and m.created_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())) then
      perform screening_v2.whatsapp_queue_reply(
        v_thr.id, case when screening_v2.phone_ist_window_open(p_now) then 'yes_soon' else 'yes_out_of_hours' end, p_now);
    end if;
    return 'ack';
  end if;
  -- ▲ 0230 tap dispatch
  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null;

  -- "Call me" on a confirmation: on an unanswered cold question that is a Yes (a tap); else it only
  -- clears the confirmation.
  if v_action = 'keep' then
    v_action := case when v_open then 'yes' else 'keep' end;
  end if;
  -- "Call me later" on the STOP confirmation: keep the application, call another day.
  if v_action = 'later' then
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id;
    v_thr.pending_confirm := null;
    v_action := case when v_open then 'buttons' else 'tomorrow' end;
  end if;

  if v_action = 'stop' then
    -- THE WHOLE LINE (0094 do-not-call), every application on it, then the waiting cycles closed.
    for v_cand in select distinct t.candidate_id from screening_v2.whatsapp_threads t
                   where t.recipient_sha256 = v_thr.recipient_sha256 loop
      perform screening_v2.suppress_candidate_phone(v_cand, 'candidate_opt_out', 'candidate', null, p_now);
    end loop;
    update screening_v2.whatsapp_threads
       set opted_out_at = coalesce(opted_out_at, p_now), pending_confirm = null, pending_confirm_at = null,
           chat_pending_at = null, last_activity_at = p_now, updated_at = p_now
     where recipient_sha256 = v_thr.recipient_sha256;
    for v_link in select t.application_link_id from screening_v2.whatsapp_threads t
                   where t.recipient_sha256 = v_thr.recipient_sha256 loop
      perform screening_v2.whatsapp_close_cycle(v_link, 'whatsapp_opt_out', p_now);
    end loop;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'stop', p_now);
    return 'stop';
  end if;

  if v_action = 'stop_maybe' then
    update screening_v2.whatsapp_threads
       set pending_confirm = 'stop', pending_confirm_at = p_now, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_stop', p_now);
    return 'stop_maybe';
  end if;

  -- An older message never overrides a newer answer (F10): by the message's own time.
  if v_action in ('yes', 'no', 'tomorrow') and v_thr.answer_at is not null and p_at is not null
     and p_at < v_thr.answer_at then
    return 'stale';
  end if;

  if v_action = 'yes' then
    if v_thr.lane <> 'cold' then
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
       where id = v_thr.id and pending_confirm in ('yes', 'no', 'tomorrow');
      return 'ack';         -- a warm "yes" needs nothing: the call is coming
    end if;
    if v_thr.answer = 'yes' then
      return 'yes_again';
    end if;
    if v_thr.closed_reason is not null or v_thr.answer = 'no' or v_eng.id is null or v_eng.terminal_at is not null then
      -- A LATE YES: no automatic call (the closed cycle stays closed). The team sees it; the answer
      -- is now yes, so an HR re-screen (a new cycle) calls without asking again.
      update screening_v2.whatsapp_threads
         set late_yes_at = coalesce(late_yes_at, p_now), needs_team = true,
             answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_source,
             last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'late_yes', p_now);
      return 'late_yes';
    end if;
    update screening_v2.whatsapp_threads
       set answer = 'yes', answer_at = p_at, answer_source = p_source,
           pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, screening_v2.whatsapp_yes_reply_code(v_eng.id, p_now), p_now);
    return 'yes';
  end if;

  if v_action = 'no' then
    if v_thr.answer = 'no' then
      return 'no_again';
    end if;
    -- A typed "no" on a warm notice may not mean "do not call me" (F6): the two confirmation buttons,
    -- and nothing changes until the tap. The tapped button acts at once.
    if v_thr.lane <> 'cold' and p_source is distinct from 'button' then
      update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);   -- replies go out while paused too
      return 'confirm_no';
    end if;
    update screening_v2.whatsapp_threads
       set answer = 'no', answer_at = p_at, answer_source = p_source,
           closed_reason = coalesce(closed_reason, 'whatsapp_not_interested'),
           closed_at = coalesce(closed_at, p_now),
           pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    if screening_v2.whatsapp_close_cycle(v_thr.application_link_id, 'whatsapp_not_interested', p_now) = 'busy' then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'not_interested', p_now);
    return 'no';
  end if;

  if v_action = 'tomorrow' then
    if v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes' then
      v_action := 'buttons';   -- a cold lead must still say Yes
    elsif v_eng.id is null or v_eng.terminal_at is not null
          or v_eng.state not in ('pending_prereqs', 'eligible', 'awaiting_retry') then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'fallback', p_now);
      return 'tomorrow_refused';
    elsif v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2 then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'no_more_deferrals', p_now);
      return 'tomorrow_refused';
    else
      update screening_v2.whatsapp_threads
         set deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                              + make_interval(mins => screening_v2.whatsapp_wait_minutes()),
             deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals + 1 else 1 end,
             deferral_cycle = v_eng.cycle_number,
             pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'tomorrow', p_now);
      return 'tomorrow';
    end if;
  end if;

  if v_action = 'keep' then
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
     where id = v_thr.id;
    return 'keep';
  end if;

  -- Anything else: kept for the hiring team. A cold thread with any reply is never closed as "no
  -- reply" (W10).
  if v_thr.lane = 'cold' or v_action in ('ambiguous', 'buttons') or not coalesce(p_chat_enabled, false) then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  end if;
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
  if coalesce(p_paused, false) then
    return 'kept';
  end if;
  if v_action = 'media' then
    if v_thr.media_reply_day is distinct from v_today then
      update screening_v2.whatsapp_threads set media_reply_day = v_today where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'media', p_now);
    end if;
    return 'media';
  end if;
  if v_action = 'other' and coalesce(p_chat_enabled, false)
     and v_thr.chat_limited_day is distinct from v_today then
    update screening_v2.whatsapp_threads set chat_pending_at = p_now where id = v_thr.id;
    return 'chat';
  end if;
  -- ▼ 0231 staff quiet
  -- A TA answered this thread from HIKU: while it is quiet, a typed message gets no fixed fallback either
  -- (chat off, or the chat limit reached today); the team sees it. Buttons, STOP, Yes / No, tomorrow and
  -- "Call me now" acted above, as before. `ambiguous` (no reply context, several threads written to this
  -- number in 7 days; the inbound picked the newest one): no fixed fallback while ANY thread of the
  -- number is quiet, and every quiet one is flagged for the team too.
  if (v_action = 'other' and v_thr.staff_quiet_until is not null and v_thr.staff_quiet_until > p_now)
     or (v_action = 'ambiguous' and exists (select 1 from screening_v2.whatsapp_threads o
                                             where o.recipient_sha256 = v_thr.recipient_sha256
                                               and o.staff_quiet_until is not null and o.staff_quiet_until > p_now)) then
    update screening_v2.whatsapp_threads set needs_team = true
     where id = v_thr.id
        or (v_action = 'ambiguous' and recipient_sha256 = v_thr.recipient_sha256
            and staff_quiet_until is not null and staff_quiet_until > p_now);
    return 'kept';
  end if;
  -- ▲ 0231 staff quiet
  -- ▼ 0235 sim limit quiet
  -- Simulation 2026-12-22 (problem 1): the chat limit was reached today and its one line went (the claim
  -- above): a typed message gets nothing more today, never the fixed fallback again and again; the team sees
  -- the thread. Buttons, STOP, Yes / No, tomorrow and "Call me now" acted above, as before.
  if v_action = 'other' and coalesce(p_chat_enabled, false) and v_thr.chat_limited_day = v_today then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    return 'quiet';
  end if;
  -- ▲ 0235 sim limit quiet
  perform screening_v2.whatsapp_queue_reply(
    v_thr.id, case when v_open and v_action <> 'ambiguous' then 'fallback_buttons' else 'fallback' end, p_now);
  return 'fallback';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: every WhatsApp function stays service_role only (0231's loop, run again).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch',
                                                          'set_whatsapp_lexy_switch',
                                                          'set_whatsapp_staff_reply_switch'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
