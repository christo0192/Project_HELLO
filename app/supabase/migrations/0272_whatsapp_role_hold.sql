-- 0272_whatsapp_role_hold.sql: no call while nobody has understood what they said about one of two applications.
--
-- Seen in practice: "not the content job, the counsellor one is fine", "Which one is this about?", their tap on the content
-- job, and then no answer from the model: "I didn't get that", and both calls came all the same.
--
-- The chat worker calls this just before that fixed text goes. When the last thing we asked this number was "which one is
-- this about?" (the choice may be made or not), every due call of the number waits until the next calling day, and the team
-- sees it. What they write next is handled as always. A booked call is a time they chose: it stays.
--
-- And "withdraw my application, never call me again" (whatsapp_natural_leave): both wishes count. The withdrawal is done and
-- the one message that goes out is the question about all calls; every call of the number waits for its answer.
--
-- Two new functions, one re-declared (whatsapp_natural_pick, 0271's body and one hunk). No switch of its own: all of it acts
-- only while whatsapp_natural_on(), and the second part only on `nat.leave`, which an older API never sends. It places no
-- call and books none.

create or replace function screening_v2.whatsapp_natural_role_hold(p_thread_id uuid, p_claimed_at timestamptz, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_asked timestamptz;
  v_code  text;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- the lock order of the inbound path: every thread of the number, by id
  perform 1 from screening_v2.whatsapp_threads t
   where t.recipient_sha256 = (select x.recipient_sha256 from screening_v2.whatsapp_threads x where x.id = p_thread_id)
   order by t.id for update;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  -- only for the turn that is being written now
  if v_thr.id is null or v_thr.lane = 'lexy' or not screening_v2.whatsapp_natural_on()
     or v_thr.chat_claimed_at is distinct from p_claimed_at then
    return jsonb_build_object('status', 'ok', 'held', false);
  end if;
  -- "I didn't get that" answers nothing: the question before it is still the last one
  select m.reply_code, m.created_at into v_code, v_asked
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
   where t.recipient_sha256 = v_thr.recipient_sha256 and m.status not in ('failed', 'skipped')
     and coalesce(m.reply_code, '') not in ('fallback', 'fallback_buttons')
   order by m.created_at desc, m.id desc limit 1;
  if v_code is distinct from 'nat_role' or v_asked <= p_now - interval '24 hours'
     -- "Call me now" pressed after it: the press is their word
     or exists (select 1 from screening_v2.whatsapp_threads t
                 where t.recipient_sha256 = v_thr.recipient_sha256 and t.tap_at > v_asked) then
    return jsonb_build_object('status', 'ok', 'held', false);
  end if;
  update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  return jsonb_build_object('status', 'ok', 'held', screening_v2.whatsapp_natural_hold_until(
    p_thread_id,
    screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
      + make_interval(mins => screening_v2.whatsapp_wait_minutes()),
    true, p_now));
end;
$$;

-- A withdrawal and a refusal of all calls for good in one message (`nat.leave`, the shape of `nat.undo`: out or maybe).
--   1. every booked call of the number is cancelled;
--   2. sure which application (the rules of whatsapp_natural_undo_pick): it is closed as by whatsapp_natural_undo, without its
--      text. Not sure: nothing is closed;
--   3. "Do you want us to stop all calls and messages to this number?" goes, once. Every application of the number that is
--      still open waits for the answer, not only the one it is asked on; with none after 48 hours whatsapp_reconcile closes
--      them, as it closes the one with that question today. No call comes in between or after;
--   4. the team sees it at once.
-- "Stop all calls" is do-not-call as ever. "Call me later", or a typed no: a closed application stays closed and rings
-- nobody, an open one may ring from the next calling day, and the team sees it.
-- {done} as whatsapp_natural_pick answers; null: the message goes its usual way. The caller holds every thread of the number.
create or replace function screening_v2.whatsapp_natural_leave(
  p_from text, p_thread_id uuid, p_item jsonb, p_mid text, p_at timestamptz, p_paused boolean, p_chat boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_leave jsonb := p_item -> 'nat' -> 'leave';
  v_kind  text := p_item ->> 'kind';
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_pick  jsonb;
  v_named jsonb;
  v_sure  boolean;
  v_open  uuid[];
  v_seen  uuid[];
  v_mine  uuid[];
  v_id    uuid;
  v_link  uuid;
  v_ap    uuid;
  v_ask   jsonb;
  v_done  text;
begin
  if not screening_v2.whatsapp_natural_on() or exists (
       select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.opted_out_at is not null) then
    return null;
  end if;

  if jsonb_typeof(v_leave) is distinct from 'object' then
    -- the answer "not all calls" to a question of 3.
    if not coalesce((v_kind = 'button' and p_item ->> 'choice' = 'later') or (v_kind = 'text' and p_item -> 'nat' ->> 'ans' = 'no'), false) then
      return null;
    end if;
    select t.* into v_thr from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.pending_confirm = 'stop'
       and exists (select 1 from screening_v2.whatsapp_chat_messages cm where cm.thread_id = t.id and cm.wish ->> 'kind' = 'leave')
     order by t.pending_confirm_at desc, t.id limit 1;
    if v_thr.id is null then
      return null;
    end if;
    if v_kind = 'text' then
      v_ask := screening_v2.whatsapp_natural_open_ask(v_thr.id, p_at, p_mid, p_now);
      if v_ask ->> 'state' is distinct from 'fresh' or v_ask ->> 'kind' is distinct from 'stop' then
        return null;
      end if;
    end if;
    update screening_v2.whatsapp_chat_messages cm set wish = null
      from screening_v2.whatsapp_threads t
     where t.id = cm.thread_id and t.recipient_sha256 = p_from and cm.wish ->> 'kind' = 'leave';
    update screening_v2.whatsapp_threads
       set pending_confirm = case when id = v_thr.id then pending_confirm end,
           pending_confirm_at = case when id = v_thr.id then pending_confirm_at end, needs_team = true, updated_at = p_now
     where recipient_sha256 = p_from and lane in ('warm', 'cold') and pending_confirm = 'stop';
    if v_thr.closed_reason is null then
      v_done := screening_v2.whatsapp_natural_not_stop(v_thr.id, v_kind, p_at, p_paused, p_chat, p_now);
    else
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, not_stop_at = p_now where id = v_thr.id;
      v_done := screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
    end if;
  else
    if v_kind is distinct from 'text' or coalesce(v_leave ->> 'k', '') not in ('out', 'maybe') then
      return null;
    end if;
    if p_thread_id is null then
      select t.id into p_thread_id from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') order by t.last_outbound_at desc nulls last, t.id limit 1;
    end if;
    if (select count(*) from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from) > 1 then
      v_pick := screening_v2.whatsapp_natural_undo_pick(
        p_from, p_thread_id, jsonb_set(p_item, '{nat,undo}', v_leave), p_mid, p_at, p_now);
    else
      v_pick := jsonb_build_object('thread', p_thread_id, 'action', null);
    end if;
    select coalesce(array_agg(t.id order by t.last_outbound_at desc nulls last, t.id), '{}') into v_open
      from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.closed_reason is null
       and exists (select 1 from screening_v2.phone_engagements e
                    where e.application_link_id = t.application_link_id and e.terminal_at is null);
    select t.* into v_thr from screening_v2.whatsapp_threads t
     where t.id = (v_pick ->> 'thread')::uuid and t.lane in ('warm', 'cold');
    v_sure := v_leave ->> 'k' = 'out' and v_thr.id is not null and v_pick ->> 'action' is null;
    if v_sure and v_leave ->> 'of' is not null then
      v_named := screening_v2.whatsapp_natural_named(p_from, v_leave ->> 'of', p_now);
      v_sure := coalesce((v_named ->> 'full')::boolean and v_named -> 'ids' ? v_thr.id::text, false);
    end if;
    if v_thr.id is null then
      select t.* into v_thr from screening_v2.whatsapp_threads t
       where t.id = coalesce(v_open[1], p_thread_id) and t.lane in ('warm', 'cold');
    end if;
    if v_thr.id is null then
      return null;   -- only an interview: her STOP question, as before
    end if;
    -- 1.
    for v_id, v_link in select t.id, t.application_link_id from screening_v2.whatsapp_threads t
                         where t.id = any (v_open || v_thr.id) order by t.id loop
      continue when not exists (select 1 from screening_v2.phone_appointments ap
                                  join screening_v2.phone_engagements e on e.id = ap.engagement_id
                                 where e.application_link_id = v_link and ap.status in ('scheduled', 'confirmed'));
      perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link::text));
      perform 1 from screening_v2.ashby_application_links where id = v_link for update;
      for v_ap in select ap.id from screening_v2.phone_appointments ap
                    join screening_v2.phone_engagements e on e.id = ap.engagement_id
                   where e.application_link_id = v_link and ap.status in ('scheduled', 'confirmed') order by ap.id loop
        perform screening_v2.cancel_phone_appointment(v_ap, 'candidate_request', null, null, p_now);
      end loop;
    end loop;
    -- 2.
    if v_sure then
      select coalesce(array_agg(m.id), '{}') into v_seen
        from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
       where t.recipient_sha256 = p_from and m.created_at >= p_now;
      perform screening_v2.whatsapp_natural_undo(v_thr.id, v_leave, p_at, coalesce(p_item ->> 'book_xpp', '') = 'true', p_now);
      select coalesce(array_agg(m.id), '{}') into v_mine
        from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
       where t.recipient_sha256 = p_from and m.created_at >= p_now and m.purpose = 'reply' and m.status = 'queued'
         and not m.id = any (v_seen);
      update screening_v2.whatsapp_threads set thumb_message_id = null where thumb_message_id = any (v_mine);
      delete from screening_v2.whatsapp_messages where id = any (v_mine);
    else
      -- the newest word: an older one that waited for "which one?" is over
      update screening_v2.whatsapp_chat_messages cm set wish = null, awaiting = false
        from screening_v2.whatsapp_threads t
       where t.id = cm.thread_id and t.recipient_sha256 = p_from and cm.wish ->> 'kind' = 'undo';
    end if;
    -- 3. and 4.
    v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now);
    update screening_v2.whatsapp_threads
       set pending_confirm = 'stop', pending_confirm_at = p_now where id = any (v_open) and closed_reason is null;
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = any (v_open || v_thr.id);
  end if;

  update screening_v2.whatsapp_inbound_receipts set thread_id = v_thr.id where provider_sha256 = p_mid;
  update screening_v2.whatsapp_threads
     set last_inbound_at = greatest(coalesce(last_inbound_at, p_at), p_at), last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at, wish)
  values (v_thr.id, 'in', v_kind, case when v_kind = 'button' then left(p_item ->> 'label', 64) else left(p_item ->> 'text', 2000) end,
          p_at, case when v_leave is not null then '{"kind": "leave"}'::jsonb end);
  return jsonb_build_object('done', v_done);
end;
$$;

-- whatsapp_natural_pick: 0271's body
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
  -- ▼ 0271 jobs pick declare
  v_named  jsonb;
  -- ▲ 0271 jobs pick declare
begin
  for v_id in select t.id from screening_v2.whatsapp_threads t
               where t.recipient_sha256 = p_from order by t.id for update loop
    v_titles := coalesce(v_titles, 0) + 1;
  end loop;
  -- ▼ 0272 leave pick
  -- a withdrawal and "never call me again" in one message, and the answer to the question about all calls after it
  if p_action is distinct from 'stop' and v_class is distinct from 'stop' and p_item ->> 'choice' is distinct from 'stop' then
    v_named := screening_v2.whatsapp_natural_leave(p_from, p_thread_id, p_item, p_mid, p_at, p_paused, p_chat, p_now);
    if v_named is not null then
      return v_named;
    end if;
  end if;
  -- ▲ 0272 leave pick
  -- ▼ 0271 jobs pick undo
  -- a withdrawal is not lost because we last wrote to them more than a week ago
  if p_thread_id is null and v_nat -> 'undo' ->> 'k' in ('out', 'maybe') and v_nat -> 'undo' ->> 'stop' is null then
    select t.id into p_thread_id from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') order by t.last_outbound_at desc nulls last, t.id limit 1;
    v_same := jsonb_build_object('thread', p_thread_id, 'action', null);
  end if;
  -- after "which one?" for a withdrawal they ask for a call after all, typed or with a button: the choice is about that. A
  -- time alone does not ask for one ("in a meeting, will reply after 5"), and "not interested" takes it back
  if v_titles > 1 and jsonb_typeof(v_nat -> 'undo') is distinct from 'object'
     and (v_nat ->> 'ans' in ('want', 'not_int') or p_item ->> 'tap' = 'true' or p_action in ('now', 'tap_off', 'tomorrow')
          or v_class = 'tomorrow' or (v_kind = 'button' and p_action = 'yes')) then
    update screening_v2.whatsapp_chat_messages cm
       set wish = case when v_nat ->> 'ans' = 'not_int' then cm.wish - 'called' else cm.wish || '{"called": true}'::jsonb end
      from screening_v2.whatsapp_threads t
     where t.id = cm.thread_id and t.recipient_sha256 = p_from and cm.wish ->> 'kind' = 'undo';
  end if;
  if v_titles > 1 and v_kind = 'text' and p_action is distinct from 'stop' and v_class is distinct from 'stop'
     and jsonb_typeof(v_nat -> 'undo') = 'object' then
    v_named := screening_v2.whatsapp_natural_undo_pick(p_from, p_thread_id, p_item, p_mid, p_at, p_now);
    if v_named is not null then
      return v_named;
    end if;
  end if;
  -- ▲ 0271 jobs pick undo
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
      -- ▼ 0271 jobs pick tap
      v_named := screening_v2.whatsapp_natural_undo_pick(p_from, v_to, p_item - 'nat', p_mid, p_at, p_now);
      if v_named is not null then
        return v_named;
      end if;
      -- ▲ 0271 jobs pick tap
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
  -- ▼ 0271 jobs pick
  -- ordinary words: the job they name; else the one they chose or named last, also when its call is over; else the job of
  -- their last call. Words that act go on below, as before.
  if v_kind = 'text' and not v_acting and coalesce(p_action, '') <> 'stop' and not exists (
       select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.staff_quiet_until > p_now) then
    v_named := screening_v2.whatsapp_natural_named(p_from, v_nat ->> 'about', p_now);
    v_to := (v_named -> 'ids' ->> 0)::uuid;
    if v_to is null and v_text ~ '\?' then   -- "and Account Manager?": the whole title in a question
      select (array_agg(t.id))[1] into v_to from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.closed_reason is null
         and length(screening_v2.whatsapp_natural_title(t.id)) >= 4
         and position(lower(screening_v2.whatsapp_natural_title(t.id)) in v_text) > 0
      having count(*) = 1;
    end if;
    if v_to is null and not v_asked then
      select t.id into v_to from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from and t.role_until > p_now and t.lane in ('warm', 'cold') and t.closed_reason is null
         -- one whose call is over, only until we write first about another one
         and (t.id = any (v_open) or not exists (
              select 1 from screening_v2.whatsapp_threads o join screening_v2.whatsapp_messages m on m.thread_id = o.id
               where o.recipient_sha256 = p_from and o.id <> t.id and m.purpose <> 'reply'
                 and m.created_at > t.role_until - interval '24 hours' and m.status not in ('failed', 'skipped')))
       order by t.role_until desc limit 1;
      if v_to is null then
        v_to := screening_v2.whatsapp_natural_last_job(p_from, p_now);
        if v_to is not null then
          return jsonb_build_object('thread', v_to, 'action', null);
        end if;
      end if;
    end if;
    if v_to is not null then
      update screening_v2.whatsapp_threads set role_until = case when id = v_to then p_now + interval '24 hours' end
       where recipient_sha256 = p_from and (id = v_to or role_until is not null);
      return jsonb_build_object('thread', v_to, 'action', null);
    end if;
  end if;
  -- ▲ 0271 jobs pick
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
      -- ▼ 0271 jobs pick typed
      v_named := screening_v2.whatsapp_natural_undo_pick(p_from, v_hits[1], p_item - 'nat', p_mid, p_at, p_now);
      if v_named is not null then
        return v_named;
      end if;
      -- ▲ 0271 jobs pick typed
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

revoke all on function screening_v2.whatsapp_natural_role_hold(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_role_hold(uuid, timestamptz, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_leave(text, uuid, jsonb, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_leave(text, uuid, jsonb, text, timestamptz, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_pick(text, uuid, text, jsonb, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_pick(text, uuid, text, jsonb, text, timestamptz, boolean, boolean, timestamptz) to service_role;

notify pgrst, 'reload schema';
