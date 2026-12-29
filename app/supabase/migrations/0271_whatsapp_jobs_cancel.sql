-- 0271_whatsapp_jobs_cancel.sql: Christy with two applications of one number, withdrawals, and "cancel the call".
--
-- Seen with candidates: "Cancel the call at 5" was answered "Your call is booked for ..." and the call rang; a withdrawal of
-- one of two applications was thanked for and stored nowhere; "no calls for the sales job" became "stop everything?"; after a
-- call about one job she went on about the other one.
--
-- The API reads the closed shapes of such words (`nat.undo`, natural-undo.ts) and names them; here is what is done:
--   call        a booked call is cancelled as its button does (whatsapp_book_cancel). Another time named than the booked one:
--               the booking with its buttons. Nothing booked and a call due today: as "Call me tomorrow". None due: nat_when
--   out         that application closes as "Not interested" closes it, and the team sees it; the others stay
--   maybe       "Are you not interested in this role?" with its buttons; that call waits (pending_confirm), the team sees it
--   only        the answer to the STOP question that names one job: that one closes, the number is not stopped
--   done        "is that done now?" right after it: the same text again, never a word about a call to come
-- Which application: the one they name, else the one with the booking or the due call, else "which one is this about?".
-- And whatsapp_natural_pick keeps a question with the job of their last call until they name the other one.
--
-- NO SWITCH OF ITS OWN: it acts on items that carry `nat`, which the API adds only while natural chat is on, and only while
-- whatsapp_natural_on(). Off: every function does what it did.
-- Calling hours, do not call, STOP, two calls a day, consent: untouched. Nothing here places a call or books one.
--
-- NEW: whatsapp_natural_named, whatsapp_natural_undo, whatsapp_natural_undo_pick, whatsapp_natural_undo_ask,
-- whatsapp_natural_undo_chat, whatsapp_natural_last_job.
-- RE-DECLARED, each body as it was plus blocks marked 0271 that only add lines: whatsapp_natural_pick (0261),
-- whatsapp_natural_when_time (0261), whatsapp_natural_wish, whatsapp_natural_route, whatsapp_natural_claim (0268).

-- Which application the words name: the title that shares the most words with them. Several titles as good as each other,
-- or none: `ids` is empty. `full`: every word they used stands in that title ("sales" in Sales Advisor; not "data sales").
create or replace function screening_v2.whatsapp_natural_named(p_from text, p_words text, p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with said as (
    select distinct w from regexp_split_to_table(lower(coalesce(p_words, '')), '[^[:alnum:]]+') as w
     where length(w) >= 2
       and w not in ('the', 'an', 'my', 'your', 'our', 'this', 'that', 'for', 'and', 'role', 'job', 'position', 'post', 'opening',
                     'about', 'of', 'in', 'at', 'to', 'as', 'is', 'me', 'call', 'one', 'other', 'please', 'wali', 'wala', 'ke', 'ki', 'ka')
  ), titled as (
    select t.id, lower(screening_v2.whatsapp_natural_title(t.id)) as title, t.closed_reason is not null as closed, t.last_outbound_at
      from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.opted_out_at is null
  ), hit as (
    select d.title, count(*) filter (where exists (
             select 1 from regexp_split_to_table(d.title, '[^[:alnum:]]+') as x(w)
              where x.w = s.w or (length(s.w) >= 4 and length(x.w) >= 4 and (starts_with(x.w, s.w) or starts_with(s.w, x.w))))) as n
      from (select distinct title from titled where title <> '') d cross join said s group by d.title
  ), best as (
    select h.title, h.n from hit h where h.n > 0 and h.n = (select max(n) from hit)
  )
  select jsonb_build_object(
    'ids', case when (select count(*) from best) = 1 then
             (select jsonb_agg(t.id order by t.closed, t.last_outbound_at desc, t.id) from titled t join best b on b.title = t.title)
             else '[]'::jsonb end,
    'full', (select count(*) from best) = 1 and (select max(n) from best) = (select count(*) from said));
$$;

-- The application of their last screening call, while nothing newer was said to them about another one: ordinary words
-- after a call are about that job.
create or replace function screening_v2.whatsapp_natural_last_job(p_from text, p_now timestamptz)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select c.id from (
    select t.id, t.closed_reason, e.terminal_at
      from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.opted_out_at is null
       and e.state = 'completed' and e.terminal_at > p_now - interval '7 days'
     order by e.terminal_at desc, t.id limit 1) c
   where c.closed_reason is null
     and not exists (select 1 from screening_v2.whatsapp_threads o join screening_v2.whatsapp_messages m on m.thread_id = o.id
                      where o.recipient_sha256 = p_from and o.id <> c.id and m.created_at > c.terminal_at
                        and m.status not in ('failed', 'skipped'));
$$;

-- Not sure: "Are you not interested in this role?", which holds the call, and the team sees it. While a colleague holds the
-- chat no question goes out: today's call moves to the next calling day and the team sees it.
create or replace function screening_v2.whatsapp_natural_undo_ask(
  p_thread_id uuid, p_quiet boolean, p_at timestamptz, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_done text := 'kept';
  v_own  record;
begin
  -- not settled yet: no due call of this person comes before the next calling day. The one we ask about waits for the answer.
  if not p_quiet then
    select t.deferred_until, t.times_hold_until, t.deferral_cycle, t.deferrals, t.tap_outcome into v_own
      from screening_v2.whatsapp_threads t where t.id = p_thread_id;
    if screening_v2.whatsapp_natural_hold_until(
         p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                      + make_interval(mins => screening_v2.whatsapp_wait_minutes()), true, p_now) then
      update screening_v2.whatsapp_threads
         set deferred_until = v_own.deferred_until, times_hold_until = v_own.times_hold_until,
             deferral_cycle = v_own.deferral_cycle, deferrals = v_own.deferrals, tap_outcome = v_own.tap_outcome
       where id = p_thread_id;
    end if;
  end if;
  if p_quiet then
    perform screening_v2.whatsapp_natural_hold_until(
      p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                   + make_interval(mins => screening_v2.whatsapp_wait_minutes()), true, p_now);
  else
    v_done := screening_v2.whatsapp_natural_ask_no(p_thread_id, p_at, p_now);
  end if;
  update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  return v_done;
end;
$$;

-- What the words take back, done on one application. Null: nothing to do here, the message goes its usual way.
create or replace function screening_v2.whatsapp_natural_undo(
  p_thread_id uuid, p_undo jsonb, p_at timestamptz, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_k     text := p_undo ->> 'k';
  v_named jsonb;
  v_here  boolean;   -- they named this application, and only this one, in full
  v_stop  boolean;
  v_other boolean;
  v_open  uuid[];
  v_id    uuid;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_ap    screening_v2.phone_appointments%rowtype;
  v_ist   timestamp;
  v_code  text;
  v_done  text;
  v_quiet boolean;   -- a colleague holds a chat of this number, or the chat is paused: no question of ours
begin
  if v_k is null or v_k not in ('call', 'out', 'maybe', 'only', 'done') or not screening_v2.whatsapp_natural_on() then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null or v_thr.lane not in ('warm', 'cold') then
    return null;
  end if;
  v_named := screening_v2.whatsapp_natural_named(v_thr.recipient_sha256, p_undo ->> 'of', p_now);
  v_here := (v_named ->> 'full')::boolean and v_named -> 'ids' ? v_thr.id::text;
  v_open := screening_v2.whatsapp_natural_open_threads(v_thr.recipient_sha256, p_now);
  v_stop := exists (select 1 from screening_v2.whatsapp_threads t
                     where t.recipient_sha256 = v_thr.recipient_sha256 and t.pending_confirm = 'stop');
  v_other := exists (select 1 from unnest(v_open) as x(id)
                      where not v_named -> 'ids' ? x.id::text and x.id <> v_thr.id);

  v_quiet := exists (select 1 from screening_v2.whatsapp_threads t
                      where t.recipient_sha256 = v_thr.recipient_sha256 and t.staff_quiet_until > p_now)
             or exists (select 1 from screening_v2.whatsapp_control c where c.control_key = 'default' and c.paused_at is not null);

  if v_k = 'done' then
    if v_thr.answer = 'no' and v_thr.closed_reason is not null and (
         select m.thread_id = v_thr.id and m.reply_code = 'not_interested' and m.created_at > p_now - interval '24 hours'
           from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
          where t.recipient_sha256 = v_thr.recipient_sha256 and m.status not in ('failed', 'skipped')
          order by m.created_at desc, m.id desc limit 1) then
      perform screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
      return 'no';
    end if;
    return null;
  end if;

  if v_k = 'only' then
    if not (v_stop and v_here) then
      return null;
    end if;
    v_k := 'out';
  elsif v_k = 'out' and p_undo ->> 'stop' = 'true' and not (v_here and v_other) then
    return null;   -- "don't call me for ..." with no other application: the STOP question, as before
  end if;

  -- this word is the newest: an older one that waited for "which one?" is over, and so is the wait of a booked call for it
  update screening_v2.whatsapp_chat_messages cm set wish = null, awaiting = false
    from screening_v2.whatsapp_threads t
   where t.id = cm.thread_id and t.recipient_sha256 = v_thr.recipient_sha256 and cm.wish ->> 'kind' = 'undo';
  update screening_v2.whatsapp_threads t set pending_confirm = null, pending_confirm_at = null
   where t.recipient_sha256 = v_thr.recipient_sha256 and t.lane = 'warm' and t.pending_confirm = 'no'
     and not exists (select 1 from screening_v2.whatsapp_messages m
                      where m.thread_id = t.id and m.reply_code = 'confirm_no' and m.created_at >= t.pending_confirm_at);

  if v_k in ('out', 'maybe') then
    if v_thr.answer = 'no' and v_thr.closed_reason is not null then
      perform screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      return 'no';
    end if;
    -- the job they name is not this one, or not surely: one question more, never the wrong application (N6)
    if v_k = 'maybe' or (p_undo ->> 'of' is not null and not v_here) then
      return screening_v2.whatsapp_natural_undo_ask(v_thr.id, v_quiet, p_at, p_now);
    end if;
    -- the STOP question is answered: only this one
    if v_stop and v_here then
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, not_stop_at = p_now, updated_at = p_now
       where recipient_sha256 = v_thr.recipient_sha256 and pending_confirm = 'stop' and pending_confirm_at <= p_at;
    end if;
    foreach v_id in array case when p_undo ->> 'all' = 'true' then
        (select array_agg(distinct x.id) from unnest(v_open || v_thr.id) as x(id)
           join screening_v2.whatsapp_threads t on t.id = x.id and t.lane in ('warm', 'cold')) else array[v_thr.id] end loop
      v_code := screening_v2.whatsapp_apply_action(v_id, 'no', 'button', p_at, false, false, p_now);
      update screening_v2.whatsapp_threads
         set needs_team = true, answer_source = case when v_code = 'no' then 'text' else answer_source end where id = v_id;
      v_done := case when v_id = v_thr.id then v_code else v_done end;
    end loop;
    return v_done;
  end if;

  -- the call
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
  select ap.* into v_ap from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') limit 1;
  if v_ap.id is null and p_undo ->> 'bare' = 'true' then
    return null;
  end if;
  if v_stop then
    return screening_v2.whatsapp_natural_ack(v_thr.id, p_xpp, p_now);
  end if;
  if v_ap.id is not null then
    v_ist := v_ap.starts_at at time zone 'Asia/Kolkata';
    if v_ap.source = 'candidate_whatsapp'
       and ((jsonb_typeof(p_undo -> 'at') = 'array' and not p_undo -> 'at' ? to_char(v_ist, 'HH24MI'))
            or p_undo ->> 'day' <> to_char(v_ist, 'YYYYMMDD')) then
      perform screening_v2.whatsapp_book_say(v_thr.id, 'bkhave_' || to_char(v_ist, 'YYYYMMDDHH24MI'), p_now);
      return 'book_have';
    end if;
    -- the button keeps a booking after two put-offs; typed words must not leave a call that rings: the question holds it
    if v_ap.source = 'candidate_whatsapp' and v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2 then
      return screening_v2.whatsapp_natural_undo_ask(v_thr.id, false, p_at, p_now);
    end if;
    v_done := screening_v2.whatsapp_book_apply(v_thr.id, 'book_unbook', null, 'text', p_at, coalesce(p_xpp, false), p_now);
    return case when v_done in ('book_cancel_none', 'book_cancel_in_call') then null else v_done end;
  end if;
  if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
  end if;
  if v_thr.answer = 'no' and v_thr.closed_reason is not null then
    perform screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
    return 'no';
  end if;
  v_code := screening_v2.whatsapp_natural_ack_code(v_thr.id, p_xpp, p_now);
  if v_code is null then
    if v_eng.state not in ('pending_prereqs', 'eligible', 'awaiting_retry') or exists (
         select 1 from screening_v2.phone_call_attempts a
          where a.engagement_id = v_eng.id and a.state not in ('ended', 'abandoned') and a.lease_expires_at > p_now) then
      return null;   -- it rings, or they are talking
    end if;
    v_code := 'tap_soon';   -- "Call me now" was pressed and nobody dials yet
  end if;
  if v_code in ('nat_ack', 'tap_soon', 'tap_out_of_hours') then
    -- "tomorrow" may be said twice for one cycle; after that it would let today's call come
    if v_eng.state in ('pending_prereqs', 'eligible', 'awaiting_retry')
       and not coalesce(v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2, false)
       and coalesce(p_undo ->> 'day', to_char(p_now at time zone 'Asia/Kolkata', 'YYYYMMDD'))
           = to_char(p_now at time zone 'Asia/Kolkata', 'YYYYMMDD') then
      -- the press is over: no "I'll call you soon" and no "I couldn't call you" for it (as whatsapp_natural_hold_until)
      update screening_v2.whatsapp_threads set tap_outcome = 'soon' where id = v_thr.id and tap_outcome = 'stamped';
      return screening_v2.whatsapp_apply_action(v_thr.id, 'tomorrow', 'text', p_at, false, false, p_now);
    end if;
    v_code := 'nat_call';
  end if;
  if v_code in ('tomorrow', 'tap_tomorrow') and p_undo ->> 'day' = to_char(p_now at time zone 'Asia/Kolkata', 'YYYYMMDD') then
    return screening_v2.whatsapp_natural_say(v_thr.id, v_code, p_now);
  end if;
  if v_code in ('nat_now', 'nat_when') and screening_v2.whatsapp_round_waiting(v_eng.id) then
    return screening_v2.whatsapp_natural_say(v_thr.id, case when screening_v2.whatsapp_book_on() then 'nat_when' else 'nat_none' end, p_now);
  end if;
  if v_code = 'nat_none' then
    return screening_v2.whatsapp_natural_say(v_thr.id, v_code, p_now);
  end if;
  if v_code like 'confirm%' or v_code = 'lexy_confirm_stop' then
    return screening_v2.whatsapp_natural_ack(v_thr.id, p_xpp, p_now);
  end if;
  -- a call on a later day, or one that "tomorrow" cannot move: the question, and the call waits for its answer
  return screening_v2.whatsapp_natural_undo_ask(v_thr.id, v_quiet, p_at, p_now);
end;
$$;

-- With several applications: which one those words take back. {thread, action} as whatsapp_natural_pick answers (`nat_role`:
-- ask which one; `nat_undo_ask`: ask whether they are not interested in that one); null: the words go their usual way.
create or replace function screening_v2.whatsapp_natural_undo_pick(
  p_from text, p_thread_id uuid, p_item jsonb, p_mid text, p_at timestamptz, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_undo  jsonb := p_item -> 'nat' -> 'undo';
  v_k     text := p_item -> 'nat' -> 'undo' ->> 'k';
  v_named jsonb;
  v_open  uuid[];
  v_booked uuid[] := '{}';
  v_due   uuid[];
  v_to    uuid;
  v_new   record;
  v_ask   jsonb;
  v_seen  jsonb;
  v_done  text;
begin
  if exists (select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.opted_out_at is not null) then
    return null;
  end if;
  -- They chose an application after "which one?" (p_thread_id is the chosen one). A withdrawal or a cancel that led to that
  -- question acts on it, whatever else waits or is being written; their other lines still get an answer from the chat.
  if jsonb_typeof(v_undo) is distinct from 'object' then
    if not exists (select 1 from screening_v2.whatsapp_threads t
                    where t.id = p_thread_id and t.recipient_sha256 = p_from and t.lane in ('warm', 'cold')) then
      return null;
    end if;
    select cm.id, cm.seq, cm.wish, cm.awaiting, (
        select max(x.created_at) from screening_v2.whatsapp_threads t2 join screening_v2.whatsapp_messages x on x.thread_id = t2.id
         where t2.recipient_sha256 = p_from and x.reply_code = 'nat_role' and x.status not in ('failed', 'skipped')
       ) > (cm.wish ->> 'q')::timestamptz as later into v_new
      from screening_v2.whatsapp_threads t join screening_v2.whatsapp_chat_messages cm on cm.thread_id = t.id
     where t.recipient_sha256 = p_from and cm.direction = 'in' and cm.wish ->> 'kind' = 'undo' and cm.created_at > p_now - interval '7 days'
     order by cm.seq desc nulls last limit 1;
    if v_new.id is null then
      return null;
    end if;
    v_undo := v_new.wish;
    if v_undo ->> 'called' = 'true' or (v_new.later and v_undo ->> 'k' = 'call') then
      -- they asked for a call since, or it is of an older question: the choice does what they said last, and the wait of
      -- the chosen one is over
      update screening_v2.whatsapp_chat_messages set wish = null, awaiting = false where id = v_new.id;
      update screening_v2.whatsapp_threads t
         set deferred_until = (h.v ->> 'd')::timestamptz, times_hold_until = (h.v ->> 't')::timestamptz
        from jsonb_each(coalesce(v_undo -> 'held', '{}'::jsonb)) as h(k, v)
       where t.id::text = h.k and t.id = p_thread_id and t.times_hold_until = (v_undo ->> 'until')::timestamptz
         and t.deferred_until = t.times_hold_until;
      update screening_v2.whatsapp_threads t set pending_confirm = null, pending_confirm_at = null
       where t.id = p_thread_id and t.lane = 'warm' and t.pending_confirm = 'no'
         and not exists (select 1 from screening_v2.whatsapp_messages m
                          where m.thread_id = t.id and m.reply_code = 'confirm_no' and m.created_at >= t.pending_confirm_at);
      return null;
    end if;
    -- the chat answered it, they wrote on, or the question went once more: not sure enough to close, so they are asked
    if v_undo ->> 'k' <> 'call' and (not v_new.awaiting or v_new.later or exists (
         select 1 from screening_v2.whatsapp_threads t join screening_v2.whatsapp_chat_messages cm on cm.thread_id = t.id
          where t.recipient_sha256 = p_from and cm.direction = 'in' and cm.kind = 'text' and cm.seq > v_new.seq)) then
      v_undo := v_undo || '{"k":"maybe"}'::jsonb;
    end if;
    v_seen := screening_v2.whatsapp_natural_seen(p_from, p_now);
    update screening_v2.whatsapp_inbound_receipts set thread_id = p_thread_id where provider_sha256 = p_mid;
    update screening_v2.whatsapp_threads set role_until = null
     where recipient_sha256 = p_from and id <> p_thread_id and role_until is not null;
    -- the wait for the choice is over for the chosen one, and for the others once the choice is carried out
    update screening_v2.whatsapp_threads t
       set role_until = p_now + interval '24 hours', last_inbound_at = greatest(coalesce(last_inbound_at, p_at), p_at),
           last_activity_at = p_now, updated_at = p_now
     where t.id = p_thread_id;
    update screening_v2.whatsapp_threads t
       set deferred_until = (h.v ->> 'd')::timestamptz, times_hold_until = (h.v ->> 't')::timestamptz
      from jsonb_each(coalesce(v_undo -> 'held', '{}'::jsonb)) as h(k, v)
     where t.id::text = h.k and t.id = p_thread_id and t.times_hold_until = (v_undo ->> 'until')::timestamptz
       and t.deferred_until = t.times_hold_until;
    v_done := screening_v2.whatsapp_natural_undo(
      p_thread_id, v_undo - 'kind' - 'of' - 'all' - 'stop' - 'q' - 'held' - 'until', p_at,
      coalesce(p_item ->> 'book_xpp', '') = 'true', p_now);
    if v_done is null and v_undo ->> 'k' <> 'call' then
      v_done := screening_v2.whatsapp_natural_undo_ask(p_thread_id, exists (
        select 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from and t.staff_quiet_until > p_now), p_at, p_now);
    end if;
    update screening_v2.whatsapp_chat_messages set wish = null, awaiting = false where id = v_new.id;
    if v_done is null then
      return null;
    end if;
    if not exists (select 1 from screening_v2.whatsapp_threads t where t.id = p_thread_id and t.pending_confirm = 'no') then
      update screening_v2.whatsapp_threads t
         set deferred_until = (h.v ->> 'd')::timestamptz, times_hold_until = (h.v ->> 't')::timestamptz
        from jsonb_each(coalesce(v_undo -> 'held', '{}'::jsonb)) as h(k, v)
       where t.id::text = h.k and t.id <> p_thread_id and t.times_hold_until = (v_undo ->> 'until')::timestamptz
         and t.deferred_until = t.times_hold_until;
    end if;
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at, wish)
    values (p_thread_id, 'in', case when p_item ->> 'kind' = 'button' then 'button' else 'text' end,
            case when p_item ->> 'kind' = 'button' then left(p_item ->> 'label', 64) else left(p_item ->> 'text', 2000) end, p_at,
            '{"kind": "role"}');
    perform screening_v2.whatsapp_natural_tap(p_thread_id, v_seen, p_item, 'role', v_done, p_at, p_now);
    -- what else they wrote goes to the chat of an application that is still open
    select x.id into v_to from unnest(screening_v2.whatsapp_natural_open_threads(p_from, p_now)) with ordinality as x(id, n)
      join screening_v2.whatsapp_threads t on t.id = x.id and t.lane in ('warm', 'cold')
     order by (x.id = p_thread_id) desc, x.n limit 1;
    v_to := coalesce(v_to, p_thread_id);
    update screening_v2.whatsapp_threads t set chat_pending_at = null, chat_lease_until = null, chat_first_at = null
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.chat_pending_at is not null and t.chat_claimed_at is null
       and t.id <> v_to;
    update screening_v2.whatsapp_chat_messages cm set thread_id = v_to
      from screening_v2.whatsapp_threads t
     where t.id = cm.thread_id and t.recipient_sha256 = p_from and t.lane in ('warm', 'cold') and t.id <> v_to
       and t.chat_pending_at is null and cm.awaiting and cm.created_at > p_now - interval '24 hours';
    if exists (select 1 from screening_v2.whatsapp_chat_messages cm join screening_v2.whatsapp_threads t on t.id = cm.thread_id
                where t.id = v_to and t.chat_pending_at is null and cm.awaiting and cm.created_at > p_now - interval '24 hours') then
      perform screening_v2.whatsapp_natural_chat(v_to, p_at, exists (
        select 1 from screening_v2.whatsapp_control c where c.control_key = 'default' and c.paused_at is not null), true, p_now);
    end if;
    return jsonb_build_object('done', v_done);
  end if;
  v_named := screening_v2.whatsapp_natural_named(p_from, v_undo ->> 'of', p_now);
  v_to := (v_named -> 'ids' ->> 0)::uuid;
  select coalesce(array_agg(x.id order by x.n), '{}') into v_open
    from unnest(screening_v2.whatsapp_natural_open_threads(p_from, p_now)) with ordinality as x(id, n)
    join screening_v2.whatsapp_threads t on t.id = x.id and t.lane in ('warm', 'cold');
  if v_to is not null and (v_k <> 'call' or (v_named ->> 'full')::boolean) then
    -- "don't call me for the sales job" is one job only while there is another (else the STOP question)
    if v_undo ->> 'stop' = 'true' and not ((v_named ->> 'full')::boolean and exists (
         select 1 from unnest(screening_v2.whatsapp_natural_open_threads(p_from, p_now)) as x(id) where not v_named -> 'ids' ? x.id::text)) then
      return null;
    end if;
    if v_k <> 'only' or exists (select 1 from screening_v2.whatsapp_threads t
                                 where t.recipient_sha256 = p_from and t.pending_confirm = 'stop') then
      return jsonb_build_object('thread', v_to, 'action', null);
    end if;
    return null;
  end if;
  if v_k = 'only' or v_undo ->> 'stop' = 'true' then
    return null;
  end if;
  if v_k = 'done' then
    select t.id into v_to from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
     where t.recipient_sha256 = p_from and m.status not in ('failed', 'skipped')
     order by m.created_at desc, m.id desc limit 1;
    return (select jsonb_build_object('thread', t.id, 'action', null) from screening_v2.whatsapp_threads t
             where t.id = v_to and t.answer = 'no' and t.closed_reason is not null);
  end if;
  -- a message they quote is about its own application
  if v_undo ->> 'of' is null and coalesce(p_item ->> 'context_sha', '') <> '' and exists (
       select 1 from screening_v2.whatsapp_messages m where m.provider_sha256 = p_item ->> 'context_sha' and m.thread_id = p_thread_id) then
    return jsonb_build_object('thread', p_thread_id, 'action', null);
  end if;
  if v_k = 'call' then
    select coalesce(array_agg(t.id order by ap.starts_at), '{}') into v_booked
      from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id and e.terminal_at is null
      join screening_v2.phone_appointments ap on ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed')
     where t.recipient_sha256 = p_from and t.lane in ('warm', 'cold');
    if cardinality(v_booked) = 0 and v_undo ->> 'bare' = 'true' then
      return null;
    end if;
    if cardinality(v_booked) > 1 then
      select array_agg(b.id) into v_due from unnest(v_booked) as b(id)
        join screening_v2.whatsapp_threads t on t.id = b.id
        join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id and e.terminal_at is null
        join screening_v2.phone_appointments ap on ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed')
       where (jsonb_typeof(v_undo -> 'at') is distinct from 'array'
              or v_undo -> 'at' ? to_char(ap.starts_at at time zone 'Asia/Kolkata', 'HH24MI'))
         and coalesce(v_undo ->> 'day', '') in ('', to_char(ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDD'));
      v_booked := case when cardinality(v_due) = 1 then v_due else v_booked end;
    end if;
    if cardinality(v_booked) = 1 then
      return jsonb_build_object('thread', v_booked[1], 'action', null);
    end if;
    if cardinality(v_booked) > 1 then
      v_open := v_booked;
    end if;
  end if;
  -- "both" beside three open ones does not say which two
  if v_undo ->> 'all' = 'true' and cardinality(v_open) > 0
     and not (cardinality(v_open) > 2 and lower(coalesce(p_item ->> 'text', '')) ~ '(^|[^a-z])(both|dono|donon)([^a-z]|$)') then
    return jsonb_build_object('thread', v_open[1], 'action', null);
  end if;
  if v_k = 'call' and cardinality(v_booked) = 0 then
    select coalesce(array_agg(x.id), '{}') into v_due from unnest(v_open) as x(id)
     where screening_v2.whatsapp_natural_ack_code(x.id, false, p_now) in ('nat_ack', 'tap_soon', 'tap_out_of_hours')
        or screening_v2.whatsapp_natural_ack_code(x.id, false, p_now) is null;
    v_open := case when cardinality(v_due) > 0 then v_due else v_open end;   -- a call that is due today first
    if cardinality(v_due) = 1 then
      return jsonb_build_object('thread', v_due[1], 'action', null);
    end if;
  end if;
  if v_undo ->> 'of' is null then
    select m.thread_id, t.lane into v_new from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
     where t.recipient_sha256 = p_from and m.status not in ('failed', 'skipped')
     order by m.created_at desc, m.id desc limit 1;
    -- 1. the application our newest message asks about; a first message is no such question (two may have come)
    v_ask := screening_v2.whatsapp_natural_open_ask(v_new.thread_id, p_at, p_mid, p_now);
    if v_ask ->> 'state' = 'fresh' and v_ask ->> 'kind' not in ('tap_notice', 'notice', 'cold_first', 'role') then
      return jsonb_build_object('thread', v_new.thread_id, 'action', null);
    end if;
    if v_new.lane = 'lexy' and v_k <> 'call' then
      return jsonb_build_object('thread', v_new.thread_id, 'action', null);   -- her words are about her interview
    end if;
    -- 2. the job they chose or named, until we write first about another one
    select t.id into v_to from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_from and t.role_until > p_now and t.lane in ('warm', 'cold') and t.closed_reason is null
       and (v_k <> 'call' or t.id = any (v_open))
       and not exists (select 1 from screening_v2.whatsapp_threads o join screening_v2.whatsapp_messages m on m.thread_id = o.id
                        where o.recipient_sha256 = p_from and o.id <> t.id and m.purpose <> 'reply'
                          and m.created_at > t.role_until - interval '24 hours' and m.status not in ('failed', 'skipped'))
     order by t.role_until desc limit 1;
    -- 3. the job of their last call
    if v_to is null and v_k <> 'call' then
      v_to := screening_v2.whatsapp_natural_last_job(p_from, p_now);
    end if;
  end if;
  if v_to is not null then
    return jsonb_build_object('thread', v_to, 'action', null);
  end if;
  if v_open[1] is null then
    return null;
  end if;
  -- 4. the only one there is. With another one that is not closed (its call is over, or it is an interview): the question,
  -- which closes nothing
  if (select count(distinct lower(screening_v2.whatsapp_natural_title(x.id))) from unnest(v_open) as x(id)) < 2 then
    return jsonb_build_object('thread', v_open[1], 'action', case when v_k <> 'call' and exists (
      select 1 from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = p_from and not t.id = any (v_open) and t.closed_reason is null) then 'nat_undo_ask' end);
  end if;
  return jsonb_build_object('thread', v_open[1], 'action', 'nat_role');
end;
$$;

-- The chat read a cancel in words the closed shapes do not know. It may stand in the chat of another job than the one with
-- the booking or the due call: that one is acted on. Its row may be locked by a message that comes in: never a wait (this
-- turn holds a lock already), the team sees it and nothing is said to be changed.
create or replace function screening_v2.whatsapp_natural_undo_chat(p_thread_id uuid, p_undo jsonb, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_from text;
  v_id   uuid;
  v_to   uuid := p_thread_id;
  v_done text;
begin
  select t.recipient_sha256 into v_from from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  select x.id into v_id from (
    select t.id, exists (select 1 from screening_v2.phone_engagements e join screening_v2.phone_appointments ap on ap.engagement_id = e.id
                          where e.application_link_id = t.application_link_id and e.terminal_at is null
                            and ap.status in ('scheduled', 'confirmed')) as booked,
           coalesce(screening_v2.whatsapp_natural_ack_code(t.id, p_xpp, p_now), 'nat_ack') in ('nat_ack', 'tap_soon', 'tap_out_of_hours') as due
      from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = v_from and t.lane in ('warm', 'cold') and t.opted_out_at is null and t.closed_reason is null) x
   where x.booked or x.due
   order by x.booked desc, (x.id = p_thread_id) desc, x.id limit 1;
  if v_id is not null and v_id <> p_thread_id and p_undo ->> 'k' = 'call' then
    select t.id into v_to from screening_v2.whatsapp_threads t where t.id = v_id for update skip locked;
  end if;
  if v_to is not null then
    v_done := screening_v2.whatsapp_natural_undo(v_to, p_undo, p_now, p_xpp, p_now);
  end if;
  if v_done is null then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  end if;
  return coalesce(v_done, 'kept');
end;
$$;

-- whatsapp_natural_pick: 0261's body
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

-- whatsapp_natural_when_time: 0261's body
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
  -- ▼ 0271 jobs when
  -- the chat read a cancel or a withdrawal the closed shapes do not know
  if v_k = 'undo' then
    return screening_v2.whatsapp_natural_undo_chat(p_thread_id, p_when -> 'undo', p_xpp, p_now);
  end if;
  -- ▲ 0271 jobs when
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
  -- ▼ 0271 jobs when hold
  -- the chat read a time while a withdrawal is not settled: the calls still wait as long as that question said
  perform screening_v2.whatsapp_natural_hold_until(p_thread_id, u.until, true, p_now) from (
    select (cm.wish ->> 'until')::timestamptz as until
      from screening_v2.whatsapp_threads t join screening_v2.whatsapp_threads o on o.recipient_sha256 = t.recipient_sha256
      join screening_v2.whatsapp_chat_messages cm on cm.thread_id = o.id
     where t.id = p_thread_id and cm.wish ->> 'kind' = 'undo' and cm.wish ->> 'called' is null
       and cm.created_at > p_now - interval '7 days'
     order by cm.seq desc nulls last limit 1) u;
  -- ▲ 0271 jobs when hold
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

-- whatsapp_natural_wish: 0268's body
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
  -- ▼ 0271 jobs wish
  -- they said which application the withdrawal or the cancel is about
  if v_kind = 'undo' then
    return screening_v2.whatsapp_natural_undo(p_thread_id, p_wish - 'kind' - 'of' - 'all' - 'stop', p_at, p_xpp, p_now);
  end if;
  -- ▲ 0271 jobs wish
  -- ▼ 0268 ask round
  -- A time or "tomorrow" kept until they said which application: that one's calls may be over.
  if v_kind is not null and v_thr.lane is distinct from 'lexy' and v_thr.pending_confirm is distinct from 'stop'
     and screening_v2.whatsapp_ask_round(p_thread_id, p_now) then
    select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  end if;
  -- ▲ 0268 ask round
  -- ▼ 0261 times wish
  if v_kind = 'when' and v_thr.lane is distinct from 'lexy' and screening_v2.whatsapp_natural_times_on()
     and screening_v2.whatsapp_book_on() then
    if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
    end if;
    if (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
         where e.application_link_id = v_thr.application_link_id
         and not screening_v2.whatsapp_round_hidden(e.id)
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
       and not screening_v2.whatsapp_round_hidden(e.id)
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

-- whatsapp_natural_route: 0268's body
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
  -- ▼ 0268 ask route declare
  v_wait   boolean;
  -- ▲ 0268 ask route declare
begin
  -- ▼ 0271 jobs route
  if p_kind = 'text' and p_action is distinct from 'stop' and jsonb_typeof(v_nat -> 'undo') = 'object' then
    if p_action = 'nat_role' and v_nat -> 'undo' ->> 'k' in ('call', 'out', 'maybe') then
      -- no call of this person comes before the answer: a due one waits for the next calling day, a booked one for the
      -- answer, and the team sees it. What was planned before is kept with the question.
      declare
        v_until timestamptz := screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                               + make_interval(mins => screening_v2.whatsapp_wait_minutes());
        v_from  text := (select t.recipient_sha256 from screening_v2.whatsapp_threads t where t.id = p_thread_id);
        v_held  jsonb;
      begin
        select cm.wish -> 'held' into v_held   -- asked before and not settled: what was planned then, not our own wait
          from screening_v2.whatsapp_threads t join screening_v2.whatsapp_chat_messages cm on cm.thread_id = t.id
         where t.recipient_sha256 = v_from and cm.wish ->> 'kind' = 'undo' and (cm.wish ->> 'until')::timestamptz = v_until
         order by cm.seq desc nulls last limit 1;
        v_held := coalesce(v_held, (select jsonb_object_agg(t.id, jsonb_build_object('d', t.deferred_until, 't', t.times_hold_until))
                                      from screening_v2.whatsapp_threads t where t.recipient_sha256 = v_from));
        perform screening_v2.whatsapp_natural_hold_until(p_thread_id, v_until, true, p_now);
        update screening_v2.whatsapp_threads t set pending_confirm = 'no', pending_confirm_at = p_now
         where t.recipient_sha256 = v_from and t.lane = 'warm' and t.pending_confirm is null and t.closed_reason is null and exists (
             select 1 from screening_v2.phone_engagements e join screening_v2.phone_appointments ap on ap.engagement_id = e.id
              where e.application_link_id = t.application_link_id and e.terminal_at is null and ap.status in ('scheduled', 'confirmed'));
        if coalesce(p_paused, false) or exists (
             select 1 from screening_v2.whatsapp_threads o where o.recipient_sha256 = v_from and o.staff_quiet_until > p_now) then
          return screening_v2.whatsapp_natural_undo_ask(p_thread_id, true, p_at, p_now);
        end if;
        -- q: the wish belongs to this question and to no later one
        return screening_v2.whatsapp_natural_ask_role(
          p_thread_id, true, '{"kind":"undo"}'::jsonb || (v_nat -> 'undo') || jsonb_build_object('until', v_until, 'held', v_held, 'q', p_now), p_now);
      end;
    end if;
    if p_action not in ('nat_role', 'nat_role_act', 'nat_chat', 'ambiguous') then
      v_done := screening_v2.whatsapp_natural_undo(
        p_thread_id, (v_nat -> 'undo') || case when p_action = 'nat_undo_ask' then '{"k":"maybe"}'::jsonb else '{}'::jsonb end, p_at, v_xpp, p_now);
      if v_done is not null then
        return v_done;
      end if;
    end if;
  end if;
  -- "at work till 6 pm" while a withdrawal is not settled: the calls wait for the answer, not only until 6. A time typed as
  -- the answer to our own question for one is still theirs to choose
  if v_when is not null and v_when ->> 'bare' is distinct from 'true' and exists (
       select 1 from screening_v2.whatsapp_threads t join screening_v2.whatsapp_threads o on o.recipient_sha256 = t.recipient_sha256
         join screening_v2.whatsapp_chat_messages cm on cm.thread_id = o.id
        where t.id = p_thread_id and cm.wish ->> 'kind' = 'undo' and cm.wish ->> 'called' is null
          and cm.created_at > p_now - interval '7 days') then
    v_when := null;
  end if;
  -- ▲ 0271 jobs route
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
  -- ▼ 0268 ask route
  v_wait := not v_lexy and screening_v2.whatsapp_thread_waiting(v_thr.id);
  -- ▲ 0268 ask route
  v_held := not v_lexy and (v_call = 'live' or v_rang) and v_thr.pending_confirm is distinct from 'stop' and coalesce((
    select h ->> 'ask' = 'stop' from (
      select screening_v2.whatsapp_natural_hold(e.id, p_now) as h from screening_v2.phone_engagements e
       where e.application_link_id = v_thr.application_link_id
       and not screening_v2.whatsapp_round_hidden(e.id)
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
  -- ▼ 0268 ask said
  -- nor from somebody whose last round is over: a yes now is an answer to us, not a closing word to that call
  if v_said and v_ans = 'yes' and (v_call = 'done' or v_rang or v_wait) and (v_q ->> 'said_at')::timestamptz < (
       select e.terminal_at from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not screening_v2.whatsapp_round_hidden(e.id) and (e.terminal_at is not null or not v_wait)
  -- ▲ 0268 ask said
        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) then
    v_said := false;
  end if;

  -- N53: a booking or a cycle made since is the later word: no answer typed now belongs to that old question. N66: but
  -- while that question is still the newest message on their phone, "yes", "haan" and "ok" are about it, never about the
  -- call: it is asked again (a new time, so it holds). A thumbs up repeats it, as every fresh question.
  if v_k = 'not_int' and not (v_fresh and v_ans = 'thumb') and v_thr.pending_confirm = 'no' and v_call = 'live' and (
       select screening_v2.whatsapp_natural_later_word(e.id, v_thr.pending_confirm_at) from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not screening_v2.whatsapp_round_hidden(e.id)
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

  -- ▼ 0271 jobs cut off
  -- "no" to "Looks like our call got cut off" (0270): whoever hung up may not want the job. The question, never the times
  if v_fresh and v_q ->> 'code' = 'call_cut_off' and v_ans = 'no' and v_call = 'live' and not v_lexy then
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;
  -- ▲ 0271 jobs cut off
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
    -- "I am interested" to the notice, with no word for a call (the API marks those `call_ask`): we ask (N38)
    -- ▼ 0268 ask notice: a plain "ok" to "Would a quick call now work for you?" is a yes to that call
    if v_k = 'tap_notice' and v_ans = 'want' and coalesce(p_item ->> 'call_ask', '') <> 'true' then
    -- ▲ 0268 ask notice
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
  -- ▼ 0268 ask want
  -- "can you call me" when no call can go out this minute (night, a halt, both calls of the day used): it is their request,
  -- so they are told when we call, and that call is planned
  if v_wait and v_ans = 'want' and coalesce(p_item ->> 'call_ask', '') = 'true' and screening_v2.whatsapp_tap_on()
     and screening_v2.whatsapp_natural_ack_code(v_thr.id, v_xpp, p_now) is not distinct from 'nat_when' then
    return screening_v2.whatsapp_apply_action(v_thr.id, 'now', 'text', p_at, p_paused, p_chat, p_now);
  end if;
  -- ▲ 0268 ask want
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

-- whatsapp_natural_claim: 0268's body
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
  -- ▼ 0268 ask claim declare
  v_new   uuid;
  v_ask   boolean;
  v_first boolean;
  -- ▲ 0268 ask claim declare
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
                             and not screening_v2.whatsapp_round_hidden(e.id)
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
    -- ▼ 0268 ask claim
    -- a waiting round: no call is planned, but they can have one if they ask. Once they asked, it is planned
    select e.id into v_new from screening_v2.phone_engagements e
      join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
     where t.id = v_id order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
    -- (a cold application that never said Yes: its first question is still the one to answer, as on any open round)
    v_first := exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_id and t.lane = 'cold' and t.answer is null);
    v_ask := v_call = 'live' and not v_first and screening_v2.whatsapp_round_waiting(v_new);
    if v_call = 'live' and not v_ask and not v_first and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes')
       and screening_v2.whatsapp_own_round(v_new) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▲ 0268 ask claim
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
                                    and not screening_v2.whatsapp_round_hidden(e.id)
                                    order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)));
    end if;
    -- ▲ 0261 times claim
    v_items := v_items || jsonb_build_array(v_item || jsonb_build_object(
      'natural', true,
      -- ▼ 0261 times hinglish claim
      'hinglish', screening_v2.whatsapp_natural_hinglish_on(),
      -- ▲ 0261 times hinglish claim
      -- ▼ 0268 ask call
      -- an API of before 0268 reads `ended` alone: she offers nothing, as then
      'call', case when v_ask then 'ended' else v_call end, 'ask', v_ask,
      -- ▲ 0268 ask call
      -- ▼ 0261 times team call
      -- N80: our team set the time of the live call: the chat cannot change it, so she does not offer to
      'team_call', screening_v2.whatsapp_natural_team_call(v_id),
      -- ▲ 0261 times team call
      -- ▼ 0271 jobs claim
      -- their other applications that are not closed, by title only: she never says there is just one
      'other_jobs', (select coalesce(jsonb_agg(distinct x.title), '[]'::jsonb) from (
        select screening_v2.whatsapp_natural_title(o.id) as title
          from screening_v2.whatsapp_threads t join screening_v2.whatsapp_threads o on o.recipient_sha256 = t.recipient_sha256
         where t.id = v_id and o.id <> t.id and o.closed_reason is null and o.opted_out_at is null
           and o.last_outbound_at > p_now - interval '30 days') x
        where x.title <> '' and lower(x.title) <> lower(screening_v2.whatsapp_natural_title(v_id))),
      -- ▲ 0271 jobs claim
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

do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and p.proname in ('whatsapp_natural_named', 'whatsapp_natural_last_job', 'whatsapp_natural_undo', 'whatsapp_natural_undo_pick',
                         'whatsapp_natural_undo_ask', 'whatsapp_natural_undo_chat',
                         'whatsapp_natural_pick', 'whatsapp_natural_when_time', 'whatsapp_natural_wish', 'whatsapp_natural_route',
                         'whatsapp_natural_claim')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
