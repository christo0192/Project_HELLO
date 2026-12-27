-- 0260: a natural WhatsApp chat (M066 release A), dark until the owner switches it on.
--
-- WHAT IT DOES (only with BOTH arms on: the API's WHATSAPP_NATURAL_ENABLED and whatsapp_control.natural_on):
--   1. a message that lands while the bot is writing is answered, never lost and never met with the "I can only
--      read the buttons" line: unanswered messages are marked (`awaiting`), the draft is written again once;
--   2. a short quiet wait (4 s, at most 10 s) before the bot answers a burst, kept in the existing chat lease;
--   3. a typed yes / ok / no answers our last open question, when that question is fresh: it is the newest message
--      sent to the NUMBER (either bot, any application, staff included), it really went out, and this is the
--      candidate's first message since. Anything else gets the question again, never a call, a booking or a close;
--   4. after the screening call nobody is promised another call;
--   5. two open applications on one number: the bot asks which one, once, and remembers it for 24 hours;
--   6. voice notes, files and other types get one honest line per 60 seconds;
--   7. whatsapp_messages.voice says which words a stored code was sent with (null = the old words, en = the new).
--
--   8. no call goes out while a question of ours holds it: an application asked "Are you not interested in this
--      role?", cold or warm, until it is answered (after 48 hours, or when the switch goes off,
--      whatsapp_natural_settle_held: a cold one ends as a cold "no" only if they had said Yes and wrote nothing since;
--      every other one is never closed, and a warm one stays held); and every application of a number asked "Do you
--      want us to stop all calls and messages?", at most 48 hours. Answered "no": no unbooked call to that number before
--      the next calling day (N65).
--
-- WHAT IT RE-DECLARES: whatsapp_record_inbound and whatsapp_book_gate, their newest bodies (0246) byte for byte plus hunks marked
-- `-- ▼ 0260 natural <tag>` / `-- ▲ 0260 natural <tag>`. Every other rule stays in the functions that own it:
-- typed answers go through whatsapp_apply_action, whatsapp_book_apply and whatsapp_tap_apply, so calling hours,
-- the daily and cycle limits, STOP, consent, routing, the stale guards, the halt and admission are untouched.
--
-- LOCKS: thread, then invite, then chat rows. Several threads of one number: always in id order. Christy's claim
-- skips locked threads as before; Lexy's takes the threads (in id order) before the invites, never after one.
--
-- DEPLOY: additive. Nullable or constant-default columns, NOT VALID then validated checks, new functions; a
-- short lock on whatsapp_messages and whatsapp_chat_messages, so lock_timeout is set first. No custom SET clause.
-- Forward only, re-runnable. With natural_on false the trigger writes nothing and every hunk is skipped, except for a
-- call that was held or moved while it was on: the hold and the next calling day are kept (`hold`), and a typed yes
-- does not free that call (`held`, N76).
-- ROLLBACK: natural_on off (at once), then unset the env arm. To take it out: a forward migration re-declares
-- both functions from 0246 (these bodies with their hunks stripped) and drops the trigger. Switching off
-- settles the holds of item 8 in the same call: nobody who typed "no" is dialled because of it. The warm ones
-- held at that moment stay held (one read of the thread per gate call, nothing for any other row).

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Schema.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_control
  add column if not exists natural_on boolean not null default false;

create sequence if not exists screening_v2.whatsapp_chat_messages_seq as bigint;
grant usage, select on sequence screening_v2.whatsapp_chat_messages_seq to service_role;
alter table screening_v2.whatsapp_chat_messages
  add column if not exists seq      bigint null,
  add column if not exists awaiting boolean not null default false,
  add column if not exists wish     jsonb null;
-- The default comes after the column, so the table is not rewritten (older rows keep null).
alter table screening_v2.whatsapp_chat_messages
  alter column seq set default nextval('screening_v2.whatsapp_chat_messages_seq'::regclass);
create index if not exists idx_whatsapp_chat_awaiting
  on screening_v2.whatsapp_chat_messages (thread_id) where awaiting;

alter table screening_v2.whatsapp_threads
  add column if not exists chat_first_at   timestamptz null,
  add column if not exists chat_claimed_at timestamptz null,
  add column if not exists chat_claim_seq  bigint null,
  add column if not exists chat_discards   integer not null default 0,
  add column if not exists role_slot       integer null,
  add column if not exists role_until      timestamptz null,
  add column if not exists confirm_team_at timestamptz null,
  add column if not exists thumb_message_id uuid null,
  add column if not exists not_stop_at      timestamptz null;
alter table screening_v2.whatsapp_threads drop constraint if exists chk_whatsapp_threads_natural;
alter table screening_v2.whatsapp_threads
  add constraint chk_whatsapp_threads_natural check (
    chat_discards between 0 and 1 and (role_slot is null or role_slot between 1 and 3)) not valid;
alter table screening_v2.whatsapp_threads validate constraint chk_whatsapp_threads_natural;
-- few rows ever: read by the end of the unanswered questions at every reconcile tick
create index if not exists idx_whatsapp_threads_confirm
  on screening_v2.whatsapp_threads (pending_confirm, pending_confirm_at) where pending_confirm is not null;
create index if not exists idx_whatsapp_threads_not_stop
  on screening_v2.whatsapp_threads (recipient_sha256, not_stop_at) where not_stop_at is not null;

-- Lexy's marks live next to her lease (never on the thread: the claim would lock it after the invite).
alter table screening_v2.whatsapp_lexy_invites
  add column if not exists chat_first_at   timestamptz null,
  add column if not exists chat_claimed_at timestamptz null,
  add column if not exists chat_claim_seq  bigint null,
  add column if not exists chat_discards   integer not null default 0;

alter table screening_v2.whatsapp_messages
  add column if not exists voice text null;
alter table screening_v2.whatsapp_messages drop constraint if exists chk_whatsapp_messages_voice;
alter table screening_v2.whatsapp_messages
  add constraint chk_whatsapp_messages_voice check (voice is null or voice in ('en', 'hi')) not valid;
alter table screening_v2.whatsapp_messages validate constraint chk_whatsapp_messages_voice;

-- Every switch name the audit had after 0246, plus 'natural'.
alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap',
    'staff_reply', 'book', 'natural')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

comment on column screening_v2.whatsapp_control.natural_on is
  '"Natural chat": the owner''s runtime switch (the API needs WHATSAPP_NATURAL_ENABLED too). Off = as before.';
comment on column screening_v2.whatsapp_chat_messages.seq is
  'The order the messages were stored in (Meta''s times are whole seconds). Null on rows older than the column.';
comment on column screening_v2.whatsapp_chat_messages.awaiting is
  'A candidate''s message no chat reply has answered yet. Written only while natural_on; ignored after 24 hours.';
comment on column screening_v2.whatsapp_chat_messages.wish is
  'Set while a message waits for the answer to "Which one is this about?": {} an ordinary message, else the time they '
  'named (the API''s book object) or {"kind":"tomorrow"}, which is asked or done for the application they choose. '
  '{"kind":"role"}: this message was that answer itself (kept for the team, not sent to the model).';
comment on column screening_v2.whatsapp_messages.voice is
  'Which words a stored reply_code was sent with: null the words of its day, en the natural-chat English words, '
  'hi Hinglish (later). Set when the row is created; reply_code is never rewritten.';
comment on column screening_v2.whatsapp_threads.confirm_team_at is
  'The pending_confirm_at of the unanswered "Are you not interested?" the team was already flagged for (once per question).';
comment on column screening_v2.whatsapp_threads.thumb_message_id is
  'The question of ours that already is the repeat of a thumbs up: a second thumbs up does not repeat it again.';
comment on column screening_v2.whatsapp_threads.not_stop_at is
  'When "Do you want us to stop all calls and messages?", asked on this thread, was answered with "no": no unbooked '
  'call to the number goes out before the next calling day (whatsapp_natural_not_today).';
comment on column screening_v2.whatsapp_threads.role_until is
  'The candidate chose this application when several were open; messages with no context come here until then.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. The switch and the voice of a row.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_natural_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.natural_on from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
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
  return jsonb_build_object('status', 'ok', 'natural_on', coalesce(v_ctl.natural_on, false), 'version', v_ctl.version);
end;
$$;

-- Compare-and-set on version, one audit row 'natural'. It starts no call and no message, so ever_on_at stays.
create or replace function screening_v2.set_whatsapp_natural_switch(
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
  -- N34: going off, the held applications are settled first, while their questions still count. No mark outlives the
  -- switch (N40): the chat of before answers what waits in its queue, and nothing is answered twice when it is back.
  if v_ctl.natural_on and not p_on then
    perform screening_v2.whatsapp_natural_settle_held(p_now, true);
    update screening_v2.whatsapp_chat_messages set awaiting = false where awaiting;
  end if;
  update screening_v2.whatsapp_control
     set natural_on = p_on, version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'natural', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

create or replace function screening_v2.whatsapp_natural_voice_set()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.purpose = 'reply' and new.voice is null and screening_v2.whatsapp_natural_on() then
    new.voice := 'en';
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
drop trigger if exists trg_whatsapp_messages_voice on screening_v2.whatsapp_messages;
create trigger trg_whatsapp_messages_voice
  before insert on screening_v2.whatsapp_messages
  for each row execute function screening_v2.whatsapp_natural_voice_set();

-- {message id: voice} for the rows that have one (the sender and the staff panel; codes only).
create or replace function screening_v2.whatsapp_natural_voices(p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(jsonb_object_agg(m.id, m.voice), '{}'::jsonb)
    from screening_v2.whatsapp_messages m
   where m.id = any (coalesce(p_ids[1:1000], '{}'::uuid[])) and m.voice is not null;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Reads.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- What one message of ours asks. Questions: cold_first, tap_notice, book, times, call_cold, call, tomorrow,
-- not_int, stop, role, chat_q, lx_first, lx_not_int, lx_stop. `notice` (the plain warm notice) and `said` (one
-- of our own confirmations) end whatever was asked before them; null is a side answer.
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
    when p_code in ('confirm_yes', 'nat_call', 'nat_fb_b') then 'call_cold'
    when p_code = 'fallback_buttons' and p_voice is not null then 'call_cold'
    when p_code in ('chat_tap', 'tap_missed', 'tap_lapsed', 'nat_now') then 'call'
    when p_code = 'confirm_tomorrow' then 'tomorrow'
    when p_code = 'confirm_no' then 'not_int'
    when p_code = 'confirm_stop' then 'stop'
    when p_code = 'nat_role' then 'role'
    when p_code = 'lexy_confirm_no' then 'lx_not_int'
    when p_code = 'lexy_confirm_stop' then 'lx_stop'
    when p_code = 'chat' then case when p_body ~ '\?[^[:alnum:]]*$' then 'chat_q' end
    when p_code like 'bkok\_%' or p_code like 'bkmoved\_%' or p_code like 'bkhave\_%' or p_code like 'bktaken\_%'
      or p_code in ('bkcancelled', 'bknone', 'stop', 'not_interested', 'tomorrow', 'no_more_deferrals', 'late_yes',
                    'yes_in_hours', 'yes_soon', 'yes_out_of_hours', 'tap_calling', 'tap_soon', 'tap_out_of_hours',
                    'tap_tomorrow', 'tap_booked', 'tap_closed', 'nat_ack', 'nat_when', 'nat_when_call', 'nat_bye',
                    'nat_still', 'nat_done', 'nat_none', 'lexy_booked', 'lexy_booked_info', 'lexy_cancel_how',
                    'lexy_not_interested', 'lexy_link') then 'said'
  end;
$$;

-- Is the last question of a chat reply an "anything else?" form (the only one a "no" simply ends)?
create or replace function screening_v2.whatsapp_natural_else_form(p_body text)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((regexp_match(p_body, '([^.!?' || chr(10) || ']*)\?[^[:alnum:]]*$'))[1]
    ~* '(anything|something) else|any (other|more|further)|any questions?|other questions?|aur kuch|kuch aur|koi (aur )?sawaa?l',
    false);
$$;

-- N27 (0256): a cycle opened because a closed-out person rang in is no planned call while it carries the mark
-- inbound_only: nobody dials it. While it is open, every read below that looks for "the newest cycle" passes over it,
-- so the end of the cycle before it counts. Finished, it counts as any other. The mark can go at any moment (they
-- agree on their own call, a tap or a booking of theirs is honoured), so it is read when we answer, never kept.
create or replace function screening_v2.whatsapp_natural_rang_in(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select e.inbound_only and e.terminal_at is null
                     from screening_v2.whatsapp_threads t
                     join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
                    where t.id = p_thread_id and t.lane in ('warm', 'cold')
                    order by e.cycle_number desc, e.created_at desc, e.id desc
                    limit 1), false);
$$;

-- live / done (a scored screening exists) / ended (any other end) / none: the application's newest cycle (N27).
create or replace function screening_v2.whatsapp_natural_call_state(p_link_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select case when e.state = 'completed' then 'done'
                               when e.terminal_at is not null then 'ended'
                               else 'live' end
                     from screening_v2.phone_engagements e
                    where e.application_link_id = p_link_id
                    and not (e.inbound_only and e.terminal_at is null)
                    order by e.cycle_number desc, e.created_at desc, e.id desc
                    limit 1), 'none');
$$;

-- The open threads of a number written to in the last 7 days, the newest written first.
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
     and screening_v2.whatsapp_thread_open(t.id, p_now)
     and (t.lane = 'lexy' or t.pending_confirm = 'stop'
          or screening_v2.whatsapp_natural_call_state(t.application_link_id) <> 'done');
$$;

create or replace function screening_v2.whatsapp_natural_title(p_thread_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select left(btrim(regexp_replace(coalesce(
           case when t.lane = 'lexy' then (select i.job_title from screening_v2.whatsapp_lexy_invites i
                                            where i.thread_id = t.id) end,
           screening_v2.whatsapp_lexy_link_title(t.application_link_id), ''), '\s+', ' ', 'g')), 120)
    from screening_v2.whatsapp_threads t where t.id = p_thread_id;
$$;

-- The last open question on a thread, read from the outbox (never stored twice).
--   state fresh: it is the newest message sent to the NUMBER (either bot, every application, staff included),
--                Meta took it, it went out no later than this message was typed, it is under 24 hours old and no
--                other message of the number came after it. Only a fresh question is answered by a typed word.
--   state stale: a question was asked but something came after it (or it is still going out, or its fate is
--                unknown): the question goes again.
--   state none.
-- newest_here: the number's newest message is on this thread; said: that message is one of our confirmations.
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

-- N53: what came after "Are you not interested in this role?" was asked at p_asked: 'cycle' (a new cycle of the
-- application), 'booking' (a live appointment made since: voice, team or WhatsApp), or null.
create or replace function screening_v2.whatsapp_natural_later_word(p_engagement_id uuid, p_asked timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case when e.created_at > p_asked then 'cycle'
              when exists (select 1 from screening_v2.phone_appointments ap
                            where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed')
                              and ap.created_at > p_asked) then 'booking' end
    from screening_v2.phone_engagements e where e.id = p_engagement_id;
$$;

-- The unanswered question that holds every call of this cycle (N25, N26): {ask, thread, lane}; null: none.
--   no    a cold or warm application, asked "Are you not interested in this role?" (N25, N45)
--   stop  any thread of the number this cycle would dial, asked "Do you want us to stop all calls and messages?"
-- Only while the switch is on. The STOP question holds at most whatsapp_question_hours(): the reconcile then closes the
-- application that was asked. The other one holds until it is answered or whatsapp_natural_expire has ended the
-- application, however late that runs: an application that typed "no" is never called because time went by. Only
-- a question asked with the switch on (its row has a voice) holds; an older one holds nothing, as before 0260.
-- With the switch off one thing is left (N34, N45): a warm application held when the switch went off. The cold rule of
-- before has a place for a "no" that is not a closing (no answer yet), the warm rule has none, so its hold stays until
-- they answer. confirm_team_at marks that they were held; the same question asked again later, with the switch off,
-- keeps the hold (N52).
-- A booking or a cycle made after the "no" question is the later word: that question holds nothing then (N53). Never so
-- for the STOP question.
create or replace function screening_v2.whatsapp_natural_hold(p_engagement_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link  uuid;
  v_phone text;
  v_since timestamptz;
  v_res   jsonb;
begin
  if p_engagement_id is null or p_now is null then
    return null;
  end if;
  if not screening_v2.whatsapp_natural_on() then
    return (select jsonb_build_object('ask', 'no', 'thread', t.id, 'lane', t.lane)
              from screening_v2.phone_engagements e
              join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
             where e.id = p_engagement_id and t.lane = 'warm' and t.pending_confirm = 'no'
               and t.confirm_team_at <= t.pending_confirm_at
               and screening_v2.whatsapp_natural_later_word(e.id, t.pending_confirm_at) is null);
  end if;
  select e.application_link_id, c.phone_e164 into v_link, v_phone
    from screening_v2.phone_engagements e
    left join screening_v2.candidates c on c.id = e.candidate_id
   where e.id = p_engagement_id;
  v_since := p_now - make_interval(hours => screening_v2.whatsapp_question_hours());
  if v_phone is not null then
    select jsonb_build_object('ask', 'stop', 'thread', t.id, 'lane', t.lane) into v_res
      from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = screening_v2.sha256_hex(v_phone)
       and t.pending_confirm = 'stop' and t.pending_confirm_at > v_since and t.opted_out_at is null
     order by (t.application_link_id = v_link) desc, t.pending_confirm_at desc, t.id
     limit 1;
  end if;
  if v_res is null then
    select jsonb_build_object('ask', 'no', 'thread', t.id, 'lane', t.lane) into v_res
      from screening_v2.whatsapp_threads t
     where t.application_link_id = v_link and t.lane in ('cold', 'warm')
       and t.pending_confirm = 'no'
       and screening_v2.whatsapp_natural_later_word(p_engagement_id, t.pending_confirm_at) is null
       and exists (select 1 from screening_v2.whatsapp_messages m
                    where m.thread_id = t.id and m.reply_code = 'confirm_no' and m.voice is not null
                      and m.created_at >= t.pending_confirm_at);
  end if;
  return v_res;
end;
$$;

-- N63: is a call to this cycle on its way? `talking`: they are on the phone with us; `calling`: the phone rings, is
-- being dialled, or their own "Call me now" of the last minutes can really go out; `waiting`: that press stands, but
-- nothing can be dialled now (moved to tomorrow since, a question of ours, the halt, the daily limit, after hours).
-- Null: none of these. After a press on a call that never reached the bot the dialler may wait two minutes (0257).
create or replace function screening_v2.whatsapp_natural_ringing(p_engagement_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id
              and ((a.state in ('answered_unclassified', 'human') and a.lease_expires_at > p_now)
                   or (e.state in ('in_call', 'reconnecting')
                       and (a.lease_expires_at > p_now or a.ended_at > p_now - interval '5 minutes')))) then 'talking'
    when e.state = 'dialing' or exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id and a.state in ('admitted', 'ringing') and a.lease_expires_at > p_now) then 'calling'
    when e.state in ('in_call', 'reconnecting') then 'waiting'   -- N84: dropped, and nobody called back yet (a halt)
    when screening_v2.whatsapp_tap_honoured(e.id, p_now) then
      case when not screening_v2.whatsapp_warm_hold(p_now)
                and screening_v2.phone_due_row_dialable(
                      e.id, greatest(p_now, least(coalesce(e.next_eligible_at, p_now), p_now + interval '2 minutes')))
           then 'calling' else 'waiting' end
    end
    from screening_v2.phone_engagements e where e.id = p_engagement_id;
$$;

-- Is the person of this thread on the phone with us right now, for any application, also when they rang in (0256)?
create or replace function screening_v2.whatsapp_natural_talking(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.candidate_id in (
             select t.candidate_id
             union
             select c2.id from screening_v2.candidates c1 join screening_v2.candidates c2 on c2.phone_e164 = c1.phone_e164
              where c1.id = t.candidate_id)
     where t.id = p_thread_id and e.terminal_at is null
       and screening_v2.whatsapp_natural_ringing(e.id, p_now) = 'talking');
$$;

-- N57, N65: "no" to "Do you want us to stop all calls and messages?", asked by either bot, moves every unbooked call to
-- the NUMBER to the next calling day: also of an application with no WhatsApp thread, or never asked. So it is read from
-- the number, not written on each application. Free again: what they asked for after that "no" (a press of "Call me now",
-- a yes to the first question). A booked call has its own time: whatsapp_book_gate asks this only for the other kinds.
create or replace function screening_v2.whatsapp_natural_not_today(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_engagements e
      join screening_v2.candidates c on c.id = e.candidate_id
      join screening_v2.whatsapp_threads n on n.recipient_sha256 = screening_v2.sha256_hex(c.phone_e164)
     where e.id = p_engagement_id and n.not_stop_at <= p_now
       and p_now < screening_v2.whatsapp_ist_at(n.not_stop_at, 1, screening_v2.phone_ist_window_open_at())
                   + make_interval(mins => screening_v2.whatsapp_wait_minutes())
       and not exists (
         select 1 from screening_v2.whatsapp_threads t
          where t.application_link_id = e.application_link_id
            and ((t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow') and t.tap_outcome_at > n.not_stop_at)
                 or (t.lane = 'cold' and t.answer = 'yes' and t.answer_at > n.not_stop_at))));
$$;

-- What is true about the call right now, as a reply code; null while it rings or is on (nothing to add). While a
-- question of ours holds the call, the truth is that question (N25, N26).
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. Small writers (every caller holds the thread's lock).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_natural_say(p_thread_id uuid, p_code text, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  perform screening_v2.whatsapp_queue_reply(p_thread_id, p_code, p_now);
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = p_thread_id;
  return case when p_code ~ '^nat_[a-z_]+$' then p_code else 'nat_' || (regexp_match(p_code, '^[a-z]+'))[1] end;
end;
$$;

-- The true state of the call in one line; the general line at most once in 6 hours.
create or replace function screening_v2.whatsapp_natural_ack(p_thread_id uuid, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_code text := screening_v2.whatsapp_natural_ack_code(p_thread_id, p_xpp, p_now);
  v_ask  uuid;
begin
  -- A STOP question open on another application of the number: that one goes again, on its own thread, so its
  -- buttons and a typed answer reach it. Never a wait for that thread's lock (two threads are locked in id order
  -- only): if it is busy, the same question goes from here.
  if v_code in ('confirm_stop', 'lexy_confirm_stop') then
    select (screening_v2.whatsapp_natural_hold(e.id, p_now) ->> 'thread')::uuid into v_ask
      from screening_v2.phone_engagements e
      join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
     where t.id = p_thread_id
     and not (e.inbound_only and e.terminal_at is null)
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    select x.id into v_ask from screening_v2.whatsapp_threads x where x.id = v_ask for update skip locked;
    return screening_v2.whatsapp_natural_say(
      coalesce(v_ask, p_thread_id), case when v_ask is null then 'confirm_stop' else v_code end, p_now);
  end if;
  if v_code is null or (v_code = 'nat_ack' and exists (
       select 1 from screening_v2.whatsapp_messages m
        where m.thread_id = p_thread_id and m.reply_code = 'nat_ack' and m.status not in ('failed', 'skipped')
          and m.created_at > p_now - interval '6 hours')) then
    return 'nat_quiet';
  end if;
  return screening_v2.whatsapp_natural_say(p_thread_id, v_code, p_now);
end;
$$;

-- What the number was sent before one incoming message is handled, for the two rules below: when the newest message
-- was made, and the messages made in this same call.
create or replace function screening_v2.whatsapp_natural_seen(p_from text, p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with m as (
    select x.id, x.created_at from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages x on x.thread_id = t.id
     where t.recipient_sha256 = p_from and x.status not in ('failed', 'skipped')
  ), top as (select max(created_at) as at from m)
  select jsonb_build_object('at', (select at from top), 'ids', coalesce(jsonb_agg(m.id), '[]'::jsonb))
    from m where m.created_at = (select at from top) or m.created_at >= p_now - interval '1 millisecond';
$$;

-- N60: the reply just queued is word for word the newest message on their phone, sent less than 60 seconds ago, and
-- nothing was carried out: it does not go. That message is answered by the one they have. Never for the STOP question.
-- True when it was taken back. A yes, an ok or a thumbs up met like this leaves the question open.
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

-- N61, N62: a tap on a button of ours is never met with silence. When what the tap did sent nothing, it gets what is
-- true now: the state of the call, the question still open, or that this role is over. Only the same tap twice within
-- 60 seconds, with nothing written between, has one answer. After a STOP nothing is written any more.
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
begin
  -- N86: a time typed while the call rings or is on: no words now, but the team sees it
  if p_item ->> 'kind' = 'text' and p_item -> 'book' ->> 'kind' in ('at', 'refused')
     and (p_done like '%\_in\_call' or (p_done = 'nat_quiet' and screening_v2.whatsapp_natural_talking(p_thread_id, p_now))) then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  end if;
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
  perform screening_v2.whatsapp_natural_say(v_thr.id, v_code, p_now);
end;
$$;

-- "No" to a time or to a call now: the pick list when a time can be booked, else "send me a time" (with the
-- sentence about our own call only when one is due).
create or replace function screening_v2.whatsapp_natural_when(
  p_thread_id uuid, p_list boolean, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_code text := screening_v2.whatsapp_natural_ack_code(p_thread_id, p_xpp, p_now);
begin
  if v_code = 'nat_none' then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_none', p_now);
  end if;
  if coalesce(p_list, false) and screening_v2.whatsapp_book_on() then
    return screening_v2.whatsapp_book_list(p_thread_id, '', coalesce(p_xpp, false), p_now);
  end if;
  return screening_v2.whatsapp_natural_say(
    p_thread_id, case when v_code = 'nat_ack' then 'nat_when_call' else 'nat_when' end, p_now);
end;
$$;

-- "Are you not interested in this role?" with its two buttons. On a warm or Lexy thread today's action does it (it
-- knows a booked interview, and a "no" older than their booking); a warm one is then held like a cold one (N45). On a
-- cold one a typed "no" would close at once, so the question goes here.
create or replace function screening_v2.whatsapp_natural_ask_no(p_thread_id uuid, p_at timestamptz, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_done text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.lane <> 'cold' and v_thr.answer is distinct from 'no' then
    v_done := screening_v2.whatsapp_apply_action(p_thread_id, 'no', 'text', p_at, false, false, p_now);
    if v_done = 'confirm_no' and v_thr.lane = 'warm'
       and (v_thr.book_tap_at is null or p_at is null or p_at >= v_thr.book_tap_at) then
      update screening_v2.whatsapp_threads
         set pending_confirm = 'no', pending_confirm_at = p_now
       where id = p_thread_id and pending_confirm is distinct from 'stop';
    end if;
    return v_done;
  end if;
  update screening_v2.whatsapp_threads
     set pending_confirm = 'no', pending_confirm_at = p_now
   where id = p_thread_id and pending_confirm is distinct from 'stop';
  return screening_v2.whatsapp_natural_say(p_thread_id, 'confirm_no', p_now);
end;
$$;

-- N36: "no" to "Do you want us to stop all calls and messages?" (typed, or its Call me later button). The question is
-- closed, the application goes on, and no call is freed on the same day: a booked call keeps its time; a cold question
-- not answered yet stays open; every other call of the NUMBER (the question held them all, N57) moves to the next
-- calling day, as "Call me tomorrow" moves it, but not counted: they did not ask for it.
create or replace function screening_v2.whatsapp_natural_not_stop(
  p_thread_id uuid, p_source text, p_at timestamptz, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_eng    screening_v2.phone_engagements%rowtype;
  v_booked boolean;
  v_simple boolean;
  v_cold   boolean;
  v_used   boolean;
  v_day    timestamptz := screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                          + make_interval(mins => screening_v2.whatsapp_wait_minutes());
  v_done   text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  -- N57, N65: every other call to the number waits for the next calling day too (whatsapp_natural_not_today)
  update screening_v2.whatsapp_threads set not_stop_at = p_now where id = p_thread_id;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not (e.inbound_only and e.terminal_at is null)
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  v_booked := exists (select 1 from screening_v2.phone_appointments ap
                       where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'));
  -- a call that is still to come and that "tomorrow" can move
  v_simple := not v_booked and v_eng.id is not null and v_eng.terminal_at is null
              and v_eng.state in ('pending_prereqs', 'eligible', 'awaiting_retry');
  v_cold := v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes';
  v_used := coalesce(v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2, false);
  if v_simple and not v_cold and not v_used then
    v_done := screening_v2.whatsapp_apply_action(p_thread_id, 'later', p_source, p_at, p_paused, p_chat, p_now);
    update screening_v2.whatsapp_threads
       set deferrals = case when v_thr.deferral_cycle = v_eng.cycle_number then v_thr.deferrals else 0 end
     where id = p_thread_id and deferral_cycle = v_eng.cycle_number;
    return v_done;
  end if;
  update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
   where id = p_thread_id and pending_confirm = 'stop';
  if v_simple and (not v_cold or screening_v2.phone_engagement_reached_dials(v_eng.id) > 0) then
    update screening_v2.whatsapp_threads
       set deferred_until = case when deferral_cycle = v_eng.cycle_number then greatest(deferred_until, v_day) else v_day end,
           deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals else 0 end,
           deferral_cycle = v_eng.cycle_number
     where id = p_thread_id;
  end if;
  return screening_v2.whatsapp_natural_say(p_thread_id, case when v_simple and not v_cold then 'tomorrow' else 'nat_still' end, p_now);
end;
$$;

-- The same question again, checked again (a time that is gone answers with the list). Never the old time of an
-- ask older than 24 hours. With no question to repeat: what this application needs next.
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
     and screening_v2.whatsapp_tap_offerable(p_thread_id, p_now) then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_now', p_now);
  end if;
  return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
end;
$$;

-- After an answer for the chat was queued up: mark the message, and wait a little for the rest of the burst.
-- The wait is the existing lease (a claim skips it), never longer than 10 s from the first unanswered message,
-- and never set while a turn is being written.
create or replace function screening_v2.whatsapp_natural_after(p_thread_id uuid, p_done text, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lane  text;
  v_row   screening_v2.whatsapp_chat_messages%rowtype;
  v_first timestamptz;
  v_claim timestamptz;
  v_lease timestamptz;
begin
  if p_done is null or p_done not in ('chat', 'interviewed_chat') then
    return;
  end if;
  select t.lane, t.chat_first_at, t.chat_claimed_at, t.chat_lease_until into v_lane, v_first, v_claim, v_lease
    from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  if v_lane = 'lexy' then
    select i.chat_first_at, i.chat_claimed_at, i.chat_lease_until into v_first, v_claim, v_lease
      from screening_v2.whatsapp_lexy_invites i where i.thread_id = p_thread_id for update;
  end if;
  select cm.* into v_row from screening_v2.whatsapp_chat_messages cm
   where cm.thread_id = p_thread_id and cm.direction = 'in'
   order by cm.seq desc nulls last, cm.created_at desc
   limit 1;
  if v_row.id is null or v_row.kind <> 'text' or coalesce(btrim(v_row.body), '') = '' then
    return;
  end if;
  -- N40: no lease means no turn of ours is waiting or being written: whatever is still marked was answered on another
  -- path (the chat of before, a colleague). Only the ones that wait for the choice of an application stay.
  if v_lease is null then
    update screening_v2.whatsapp_chat_messages set awaiting = false
     where thread_id = p_thread_id and awaiting and wish is null;
    v_first := null;
  end if;
  update screening_v2.whatsapp_chat_messages set awaiting = true where id = v_row.id and not awaiting;
  if v_first is null or v_first < p_now - interval '10 minutes' then
    v_first := p_now;
  end if;
  -- being written: a claim of ours, or one made just before the switch went on
  if v_lease >= p_now and (v_claim is not null or v_lease > p_now + interval '10 seconds') then
    null;
  else
    v_lease := least(p_now + interval '4 seconds', v_first + interval '10 seconds');
    v_claim := null;
  end if;
  if v_lane = 'lexy' then
    update screening_v2.whatsapp_lexy_invites
       set chat_first_at = v_first, chat_claimed_at = v_claim, chat_lease_until = v_lease where thread_id = p_thread_id;
  else
    update screening_v2.whatsapp_threads
       set chat_first_at = v_first, chat_claimed_at = v_claim, chat_lease_until = v_lease where id = p_thread_id;
  end if;
end;
$$;

-- Put this message into the chat (today's "anything else" action), marked.
create or replace function screening_v2.whatsapp_natural_chat(
  p_thread_id uuid, p_at timestamptz, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_done text := screening_v2.whatsapp_apply_action(p_thread_id, 'other', 'text', p_at, p_paused, p_chat, p_now);
begin
  perform screening_v2.whatsapp_natural_after(p_thread_id, v_done, p_now);
  return v_done;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. Two applications on one number.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- "Which one is this about?" with the newest three open applications (one per title), numbered. The finished
-- text is stored as a chat row, as the call offer is, so the sender, the panel and the history show one text.
-- p_waiting: the message that raised it is an ordinary one, or names a time (p_wish, N39); it waits (marked, not in
-- the chat queue) and goes to the application they choose, or to the next answer of the chat. An earlier choice is
-- over: they are asked again.
create or replace function screening_v2.whatsapp_natural_ask_role(
  p_thread_id uuid, p_waiting boolean, p_wish jsonb, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_from  text;
  v_body  text := 'You have more than one application with us. Which one is this about?';
  v_id    uuid;
  v_msg   uuid;
  v_title text;
  v_seen  text[] := '{}';
  v_n     integer := 0;
begin
  select t.recipient_sha256 into v_from from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  update screening_v2.whatsapp_threads set role_slot = null, role_until = null
   where recipient_sha256 = v_from and (role_slot is not null or role_until is not null);
  foreach v_id in array screening_v2.whatsapp_natural_open_threads(v_from, p_now) loop
    v_title := screening_v2.whatsapp_natural_title(v_id);
    continue when v_title = '' or lower(v_title) = any (v_seen);
    exit when v_n = 3;
    v_n := v_n + 1;
    v_seen := v_seen || lower(v_title);
    v_body := v_body || chr(10) || v_n::text || '. ' || v_title;
    update screening_v2.whatsapp_threads set role_slot = v_n where id = v_id;
  end loop;
  if coalesce(p_waiting, false) then
    update screening_v2.whatsapp_chat_messages set awaiting = true, wish = coalesce(p_wish, '{}'::jsonb)
     where id = (select cm.id from screening_v2.whatsapp_chat_messages cm
                  where cm.thread_id = p_thread_id and cm.direction = 'in'
                  order by cm.seq desc nulls last, cm.created_at desc limit 1)
       and kind = 'text';
  end if;
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (p_thread_id, 'out', 'text', v_body, p_now)
  returning id into v_msg;
  perform screening_v2.whatsapp_queue_reply(p_thread_id, 'nat_role', p_now, v_msg);
  update screening_v2.whatsapp_threads
     set needs_team = true, last_activity_at = p_now, updated_at = p_now where id = p_thread_id;
  return 'nat_role';
end;
$$;

-- What a waiting message wished for (N39), now that the application is known: exactly what the inbound does with the
-- same words on one application. A time is asked ("Shall I call you on ...?") or answered with the list; "tomorrow"
-- moves the call. Null: nothing code can do with it here, the chat reads it.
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

-- They chose application p_thread_id: it takes this number's messages with no context for 24 hours, the waiting
-- messages move there and are answered; with none waiting, that application's own open question goes again.
create or replace function screening_v2.whatsapp_natural_choose(
  p_thread_id uuid, p_mid text, p_at timestamptz, p_xpp boolean, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_n    integer;
  v_id   uuid;
  v_wish jsonb;
  v_done text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  update screening_v2.whatsapp_inbound_receipts set thread_id = p_thread_id where provider_sha256 = p_mid;
  update screening_v2.whatsapp_threads set role_until = null
   where recipient_sha256 = v_thr.recipient_sha256 and id <> p_thread_id and role_until is not null;
  update screening_v2.whatsapp_threads
     set role_until = p_now + interval '24 hours',
         last_inbound_at = greatest(coalesce(last_inbound_at, p_at), p_at), last_activity_at = p_now, updated_at = p_now
   where id = p_thread_id;
  if v_thr.opted_out_at is not null then
    update screening_v2.whatsapp_threads set needs_team = true where id = p_thread_id;
    return 'opted_out';
  end if;
  -- N58: a chat turn that waits and that nobody has begun to write is about the choice too: it goes with its messages
  for v_id in
    select t.id from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = v_thr.recipient_sha256 and t.chat_pending_at is not null and t.chat_claimed_at is null
       and exists (select 1 from screening_v2.whatsapp_chat_messages cm
                    where cm.thread_id = t.id and cm.awaiting and cm.wish is not null and cm.created_at > p_now - interval '24 hours')
     order by t.id
  loop
    update screening_v2.whatsapp_chat_messages set wish = coalesce(wish, '{}'::jsonb)
     where thread_id = v_id and awaiting and created_at > p_now - interval '24 hours';
    update screening_v2.whatsapp_threads
       set chat_pending_at = null, chat_lease_until = null, chat_first_at = null where id = v_id;
  end loop;
  -- the waiting ones only: a thread whose chat turn is being written keeps its messages, and one that a chat
  -- answer or a colleague already answered there is not answered again (N40)
  update screening_v2.whatsapp_chat_messages cm
     set thread_id = p_thread_id
    from screening_v2.whatsapp_threads t
   where t.id = cm.thread_id and t.recipient_sha256 = v_thr.recipient_sha256 and cm.awaiting and cm.wish is not null
     and cm.created_at > p_now - interval '24 hours'
     and t.chat_pending_at is null
     and not exists (select 1 from screening_v2.whatsapp_messages x
                      where x.thread_id = cm.thread_id and x.created_at > cm.created_at
                        and x.reply_code in ('chat', 'chat_tap', 'handoff', 'staff') and x.status not in ('failed', 'skipped'))
     and not exists (select 1 from screening_v2.whatsapp_lexy_invites i
                      where i.thread_id = t.id and i.chat_pending_at is not null);
  get diagnostics v_n = row_count;
  if v_n > 0 then
    -- N39: only a time or "tomorrow" waits: that is what they want for this application. With an ordinary message
    -- waiting too, one chat answer takes them all.
    select cm.wish into v_wish from screening_v2.whatsapp_chat_messages cm
     where cm.thread_id = p_thread_id and cm.awaiting and cm.wish ->> 'kind' is not null
     order by cm.seq desc nulls last limit 1;
    if v_wish is not null and (not coalesce(p_chat, false) or not exists (
         select 1 from screening_v2.whatsapp_chat_messages cm
          where cm.thread_id = p_thread_id and cm.awaiting and cm.wish ->> 'kind' is null)) then
      v_done := screening_v2.whatsapp_natural_wish(p_thread_id, v_wish, p_at, p_xpp, p_paused, p_chat, p_now);
      if v_done is not null then
        update screening_v2.whatsapp_chat_messages set awaiting = false where thread_id = p_thread_id and awaiting;
        return v_done;
      end if;
    end if;
    v_done := screening_v2.whatsapp_natural_chat(p_thread_id, p_at, p_paused, p_chat, p_now);
    if v_done not in ('chat', 'interviewed_chat') then
      update screening_v2.whatsapp_chat_messages set awaiting = false where thread_id = p_thread_id and awaiting;
    end if;
    return v_done;
  end if;
  return screening_v2.whatsapp_natural_again(
    p_thread_id, screening_v2.whatsapp_natural_open_ask(p_thread_id, p_at, p_mid, p_now), p_xpp, p_now);
end;
$$;

-- The choice itself stays in the chat of that application (after the choosing, so it is never taken for the waiting one).
create or replace function screening_v2.whatsapp_natural_chosen(
  p_thread_id uuid, p_item jsonb, p_mid text, p_at timestamptz, p_xpp boolean, p_paused boolean, p_chat boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_seen jsonb := screening_v2.whatsapp_natural_seen(
                    (select t.recipient_sha256 from screening_v2.whatsapp_threads t where t.id = p_thread_id), p_now);
  v_done text := screening_v2.whatsapp_natural_choose(p_thread_id, p_mid, p_at, p_xpp, p_paused, p_chat, p_now);
begin
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at, wish)
  values (p_thread_id, 'in', case when p_item ->> 'kind' = 'button' then 'button' else 'text' end,
          case when p_item ->> 'kind' = 'button' then left(p_item ->> 'label', 64) else left(p_item ->> 'text', 2000) end, p_at,
          '{"kind": "role"}');
  perform screening_v2.whatsapp_natural_tap(p_thread_id, v_seen, p_item, 'role', v_done, p_at, p_now);
  return jsonb_build_object('done', v_done);
end;
$$;

-- Which thread a message goes to when the number has several, before anything is written. Answers
-- {thread, action} (action null: read from the message as before) or {done: code} when it is finished here.
-- Every thread of the number is locked first, in id order (a STOP writes them all).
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. What a typed word means.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A thumbs up (typed, or a reaction to our newest question) on a fresh question: the same question once more.
-- It never books, dials, stops or closes. Once per question (N42): the repeat may carry another code, so the repeat
-- itself is remembered. Null when there is nothing to repeat.
create or replace function screening_v2.whatsapp_natural_thumb(
  p_thread_id uuid, p_ask jsonb, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_done text;
begin
  if p_ask ->> 'state' is distinct from 'fresh' or p_ask ->> 'kind' in ('chat_q', 'role', 'lx_first') then
    return null;
  end if;
  if exists (select 1 from screening_v2.whatsapp_threads t
              where t.id = p_thread_id and t.thumb_message_id = (p_ask ->> 'id')::uuid) or exists (select 1 from screening_v2.whatsapp_messages m
              where m.thread_id = p_thread_id and m.id <> (p_ask ->> 'id')::uuid
                and m.reply_code = p_ask ->> 'code' and m.status not in ('failed', 'skipped')
                and m.created_at > p_now - interval '24 hours') then
    return null;
  end if;
  v_done := screening_v2.whatsapp_natural_again(p_thread_id, p_ask, p_xpp, p_now);
  -- (a STOP question goes again on its own thread)
  update screening_v2.whatsapp_threads w set thumb_message_id = x.id
    from (select m.id, m.thread_id from screening_v2.whatsapp_threads t
            join screening_v2.whatsapp_messages m on m.thread_id = t.id
           where t.recipient_sha256 = (select t0.recipient_sha256 from screening_v2.whatsapp_threads t0 where t0.id = p_thread_id)
             and m.created_at = p_now
           order by m.id desc limit 1) x
   where w.id = x.thread_id;
  return v_done;
end;
$$;

create or replace function screening_v2.whatsapp_natural_react(
  p_from text, p_item jsonb, p_mid text, p_at timestamptz, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_id  uuid;
  v_msg uuid;
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_q   jsonb;
begin
  if p_item -> 'nat' ->> 'ans' is distinct from 'thumb' or coalesce(p_item -> 'nat' ->> 'on_sha', '') = '' then
    return null;
  end if;
  select t.id, m.id into v_id, v_msg
    from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where m.provider_sha256 = p_item -> 'nat' ->> 'on_sha' and t.recipient_sha256 = p_from;
  if v_id is null then
    return null;
  end if;
  perform 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = p_from order by t.id for update;
  select * into v_thr from screening_v2.whatsapp_threads where id = v_id;
  if v_thr.opted_out_at is not null then
    return null;
  end if;
  v_q := screening_v2.whatsapp_natural_open_ask(v_id, p_at, p_mid, p_now);
  if v_q ->> 'state' <> 'fresh' or v_q ->> 'id' is distinct from v_msg::text then
    return null;
  end if;
  update screening_v2.whatsapp_inbound_receipts set thread_id = v_id where provider_sha256 = p_mid;
  update screening_v2.whatsapp_threads
     set last_inbound_at = greatest(coalesce(last_inbound_at, p_at), p_at), needs_team = true where id = v_id;
  return screening_v2.whatsapp_natural_thumb(v_id, v_q, false, p_now);
end;
$$;

-- Is the newest message on their phone about another application than this one (with several roles open)?
create or replace function screening_v2.whatsapp_natural_elsewhere(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with me as (
    select t.recipient_sha256 as digest from screening_v2.whatsapp_threads t where t.id = p_thread_id
  )
  select coalesce((select m.thread_id <> p_thread_id
                     from screening_v2.whatsapp_threads t join screening_v2.whatsapp_messages m on m.thread_id = t.id
                    where t.recipient_sha256 = (select digest from me) and m.status not in ('failed', 'skipped')
                    order by m.created_at desc, m.id desc limit 1), true)
     and (select count(distinct lower(screening_v2.whatsapp_natural_title(x.id)))
            from unnest(screening_v2.whatsapp_natural_open_threads((select digest from me), p_now)) as x(id)) > 1;
$$;

-- N27: they ask for a call, or a time for one, while the only open cycle is one they opened by ringing in. A press
-- and the tap on a time can turn it into a normal cycle, where the phone side honours them: they are tried, and
-- the mark is read again. Still marked: nothing of the try stays, and the answer is that there is no call (a cold lead
-- who had not said yes: today's late yes, which the team sees). Every other wish for a call never lifts the mark.
create or replace function screening_v2.whatsapp_natural_rang(
  p_thread_id uuid, p_item jsonb, p_kind text, p_action text, p_at timestamptz,
  p_xpp boolean, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_want boolean := p_action in ('now', 'yes', 'tap_off');
  v_done text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.answer_at > p_at then
    return 'stale';
  end if;
  if screening_v2.whatsapp_natural_talking(p_thread_id, p_now) then
    return 'nat_quiet';   -- N63: they are on that very call
  end if;
  if p_action = 'now' or (p_kind = 'button' and p_item ->> 'choice' = 'at' and screening_v2.whatsapp_book_on()) then
    begin
      if p_action = 'now' then
        v_done := screening_v2.whatsapp_apply_action(p_thread_id, 'now', p_kind, p_at, p_paused, p_chat, p_now);
      else
        v_done := screening_v2.whatsapp_book_apply(p_thread_id, 'book_take', p_item ->> 'book_slot', p_kind, p_at, p_xpp, p_now);
      end if;
      if screening_v2.whatsapp_natural_rang_in(p_thread_id) then
        raise exception using errcode = 'PWN27', message = 'natural: no call is planned';
      end if;
      return v_done;
    exception when sqlstate 'PWN27' then
      v_done := null;
    end;
  end if;
  update screening_v2.whatsapp_threads
     set pending_confirm = null, pending_confirm_at = null
   where id = p_thread_id and pending_confirm_at <= p_at and (p_kind = 'button' or v_want);
  update screening_v2.whatsapp_threads
     set needs_team = true, last_activity_at = p_now, updated_at = p_now where id = p_thread_id;
  if p_kind = 'text' and (coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now) then
    return 'kept';
  end if;
  if v_want and v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes' then
    update screening_v2.whatsapp_threads
       set late_yes_at = coalesce(late_yes_at, p_now), answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_kind
     where id = p_thread_id;
    perform screening_v2.whatsapp_natural_say(p_thread_id, 'late_yes', p_now);
    return 'late_yes';
  end if;
  return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_none', p_now);
end;
$$;

-- One message that code answers. Null: go on exactly as before (the maps below it, then today's action).
-- The words come from the API's reader (nat.ans: yes, ok, want, no, not_int, thumb; nat.plain: an unmistakable
-- English yes); what they MEAN is decided here, by the question they answer.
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
begin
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
    if v_fresh and (v_ans = 'not_int' or (v_ans = 'yes' and v_plain)) then
      v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'button', p_at, p_paused, p_chat, p_now);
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. The chat turn: claim and settle around today's functions (both bots).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The conversation as the model reads it: the last 10 messages, the unanswered ones last (in the order they were
-- stored) and never dropped for older ones. The same shapes as the claims build, plus `voice` on a code and
-- `awaiting` on an unanswered message.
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
     where wm.status in ('sent', 'delivered', 'read', 'unknown') and wm.chat_message_id is null
  ), last as (
    select * from rows order by waits desc, case when waits then seq end desc, at desc, ord desc, seq desc limit 10
  )
  select coalesce(jsonb_agg(case when l.waits then l.item || jsonb_build_object('awaiting', true) else l.item end
                            order by l.waits, case when l.waits then l.seq end, l.at, l.ord, l.seq), '[]'::jsonb)
    from last l;
$$;

-- "Are you not interested in this role?", never answered (N25, N32, N34, N45). One rule, two callers:
-- whatsapp_natural_expire (p_off false: questions of whatsapp_question_hours() less five minutes, 50 at a time) and the
-- switch going off (p_off true: every one of them, now).
--   warm                                never closed. The hold stays, off or on, and the team is flagged, once per
--                                       question. Off, only an answer frees it (whatsapp_natural_hold)
--   cold: had said Yes, wrote nothing   ends exactly as a cold "no" ends it today (whatsapp_apply_action: the booking,
--                                       the cycle, the marks, the words; those go out only inside Meta's 24 hours)
--   cold: wrote something since (on any never closed. The hold stays and the team is flagged, once per question. Going
--   application of the number)          off there is no hold: their Yes is taken back, so the cold rule of today waits
--                                       for a new one; nobody who typed "no" is dialled because the switch went off
--   cold: never said Yes                only the question is cleared: the cold rule of today does not call them. After a
--                                       call that reached them it would, so then it is the case above
--   no live cycle                       only the question is cleared, so it can never end a later cycle
-- Only a question asked with the switch on (its row has a voice): an older one held nothing. A row that cannot be ended
-- (an error) stays not dialled, flagged, and never stops the others.
create or replace function screening_v2.whatsapp_natural_settle_held(p_now timestamptz, p_off boolean)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  r         record;
  v_n       integer := 0;
  v_reached boolean;
  v_wrote   boolean;
  v_keep    boolean;
  v_later   text;
begin
  if p_off then
    -- going off, a busy row is waited for, never skipped (in id order, as everywhere)
    perform 1 from screening_v2.whatsapp_threads t
     where t.lane in ('cold', 'warm') and t.pending_confirm = 'no' order by t.id for update;
  end if;
  for r in
    select t.id, t.lane, t.application_link_id, t.recipient_sha256, t.answer, t.pending_confirm_at from screening_v2.whatsapp_threads t
     where t.lane in ('cold', 'warm') and t.pending_confirm = 'no'
       and (p_off or (t.pending_confirm_at <= p_now - make_interval(hours => screening_v2.whatsapp_question_hours(), mins => -5)
                      and t.confirm_team_at is distinct from t.pending_confirm_at))
       and exists (select 1 from screening_v2.whatsapp_messages m
                    where m.thread_id = t.id and m.reply_code = 'confirm_no' and m.voice is not null
                      and m.created_at >= t.pending_confirm_at)
     order by t.id
     limit case when p_off then null else 50 end
     for update skip locked
  loop
    v_n := v_n + 1;
    v_keep := false;
    begin
      if screening_v2.whatsapp_natural_call_state(r.application_link_id) = 'live' then
        v_reached := coalesce((select screening_v2.phone_engagement_reached_dials(e.id) > 0 from screening_v2.phone_engagements e
                                where e.application_link_id = r.application_link_id
                                and not (e.inbound_only and e.terminal_at is null)
                                order by e.cycle_number desc, e.created_at desc, e.id desc limit 1), false);
        v_wrote := exists (select 1 from screening_v2.whatsapp_threads o
                            where o.recipient_sha256 = r.recipient_sha256 and o.last_inbound_at > r.pending_confirm_at);
        v_later := (select screening_v2.whatsapp_natural_later_word(e.id, r.pending_confirm_at) from screening_v2.phone_engagements e
                     where e.application_link_id = r.application_link_id
                     and not (e.inbound_only and e.terminal_at is null)
                     order by e.cycle_number desc, e.created_at desc, e.id desc limit 1);
        if v_later is not null then
          -- N53: overtaken, never a closing. With a booking the question stays (cancelled, it counts again), except for
          -- a cold one when the switch goes off: the rule of before knows no such question
          v_keep := v_later = 'booking' and (r.lane = 'warm' or not p_off);
        elsif r.lane = 'warm' then
          v_keep := true;
        elsif r.answer is not distinct from 'yes' and not v_wrote then
          perform screening_v2.whatsapp_apply_action(r.id, 'no', 'button', p_now, false, false, p_now);
          update screening_v2.whatsapp_threads set answer_source = 'text' where id = r.id and answer = 'no';
        else
          v_keep := r.answer is not distinct from 'yes' or v_reached;
        end if;
      end if;
      if not v_keep then
        update screening_v2.whatsapp_threads
           set pending_confirm = null, pending_confirm_at = null,
               needs_team = needs_team or (p_off and closed_reason is null)
         where id = r.id and pending_confirm = 'no';
      end if;
    exception when others then
      v_keep := true;
      v_reached := true;
    end;
    if v_keep and (r.lane = 'warm' or not p_off) then
      update screening_v2.whatsapp_threads
         set needs_team = needs_team or confirm_team_at is distinct from pending_confirm_at, confirm_team_at = pending_confirm_at
       where id = r.id;
    elsif v_keep then
      -- not callable by the rule of today and not closed: no answer; after a call that reached them only a stored "no"
      -- keeps the dialler away (their word was "no"; a later Yes is taken as today's late Yes)
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, needs_team = true,
             answer = case when v_reached then 'no' end, answer_at = case when v_reached then p_now end,
             answer_source = case when v_reached then 'text' end
       where id = r.id;
    end if;
  end loop;
  return v_n;
end;
$$;

-- Run by the reconcile tick, which always runs, whatever the server setting says (N33). 0 at once while the switch is off.
create or replace function screening_v2.whatsapp_natural_expire(p_now timestamptz)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_now is null or not isfinite(p_now) or not screening_v2.whatsapp_natural_on() then
    return 0;
  end if;
  return screening_v2.whatsapp_natural_settle_held(p_now, false);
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
    -- "Shall I call you on <day> at <time>?" is still open: an answer that settles nothing asks it again (N44)
    v_q := screening_v2.whatsapp_natural_open_ask(v_id, p_now, null, p_now);
    v_items := v_items || jsonb_build_array(v_item || jsonb_build_object(
      'natural', true,
      'call', v_call,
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

-- Lexy's: her marks are on the invite row, next to her lease.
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

-- One end of a chat turn, whichever of today's settle functions it needs. p_fn: chat, tap, book, lexy (p_args are
-- that function's own arguments, thread, claim and time left out), again (N44: the model's words must not go alone; the
-- open question goes again, or what is true about the call) or finish (nothing to send, the turn is over).
-- Answers `superseded` when this draft must not go: another worker holds the turn, or the candidate wrote again
-- while it was being written (once per turn: the draft is written again with the new message in it), or tapped Yes.
-- A STOP or a Not interested during the writing ends the turn with nothing sent.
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
    v_end := screening_v2.whatsapp_natural_again(
      p_thread_id, screening_v2.whatsapp_natural_open_ask(p_thread_id, p_now, null, p_now),
      coalesce((a ->> 'xpp')::boolean, false), p_now);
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

-- N76: natural chat is off (either arm) and "Are you not interested in this role?" still holds a warm call. A typed "yes",
-- "haan" or "ok" may be the answer to that question, so it frees nothing: the call stays held and the team sees it. Free
-- it "Call me" (a button, or the words: the API marks them `call_ask` or `tap`), a time or "tomorrow", as before. True:
-- held, nothing else to do. With our own arm on and only the API's off, a question of the booking code (0246, a live
-- WhatsApp booking) is left to that code.
create or replace function screening_v2.whatsapp_natural_yes_held(p_thread_id uuid, p_item jsonb, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_item ->> 'call_ask' = 'true' or p_item ->> 'tap' = 'true' or not exists (
       select 1 from screening_v2.whatsapp_threads t
         join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
        where t.id = p_thread_id and t.lane = 'warm' and t.pending_confirm = 'no' and e.terminal_at is null
          and screening_v2.whatsapp_natural_hold(e.id, p_now) ->> 'ask' = 'no'
          and (not screening_v2.whatsapp_natural_on() or not exists (
                 select 1 from screening_v2.phone_appointments ap
                  where ap.engagement_id = e.id and ap.source = 'candidate_whatsapp' and ap.status in ('scheduled', 'confirmed')))) then
    return false;
  end if;
  update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  return true;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8. Re-declared: the inbound record, 0246 byte for byte plus the 0260 hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_record_inbound(
  p_items        jsonb,
  p_chat_enabled boolean,
  p_now          timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_item     jsonb;
  v_mid      text;
  v_from     text;
  v_ctx      text;
  v_kind     text;
  v_choice   text;
  v_class    text;
  v_text     text;
  v_hint     uuid;
  v_at       timestamptz;
  v_thr      uuid;
  v_n        integer;
  v_ins      integer;
  v_action   text;
  v_paused   boolean;
  v_received integer := 0;
  v_dupes    integer := 0;
  v_matched  integer := 0;
  v_actions  jsonb := '{}'::jsonb;
  v_done     text;
  v_stop     boolean;
  v_cand     uuid;
  -- ▼ 0222 lexy route declare
  v_pick     uuid;
  -- ▲ 0222 lexy route declare
  -- ▼ 0246 book declare
  v_bk       text;
  -- ▲ 0246 book declare
  -- ▼ 0260 natural declare
  v_nat      boolean;
  v_to       jsonb;
  v_seen     jsonb;
  -- ▲ 0260 natural declare
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 100
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select c.paused_at is not null into v_paused from screening_v2.whatsapp_control c where c.control_key = 'default';
  v_paused := coalesce(v_paused, false);
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_mid := v_item ->> 'mid_sha';
    v_from := v_item ->> 'from_sha';
    continue when coalesce(v_mid, '') !~ '^[0-9a-f]{64}$' or coalesce(v_from, '') !~ '^[0-9a-f]{64}$';
    v_ctx := case when coalesce(v_item ->> 'context_sha', '') ~ '^[0-9a-f]{64}$' then v_item ->> 'context_sha' end;
    v_kind := case when v_item ->> 'kind' in ('button', 'text', 'media', 'reaction', 'other')
                   then v_item ->> 'kind' else 'other' end;
    v_choice := case when v_item ->> 'choice' in ('yes', 'no', 'tomorrow', 'stop', 'later', 'keep')
                     then v_item ->> 'choice' end;
    v_class := case when v_item ->> 'class' in ('stop', 'stop_maybe', 'yes', 'no', 'tomorrow', 'other')
                    then v_item ->> 'class' end;
    v_text := left(v_item ->> 'text', 2000);
    v_hint := case when coalesce(v_item ->> 'thread_hint', '')
                        ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then (v_item ->> 'thread_hint')::uuid end;
    v_at := null;
    if coalesce(v_item ->> 'at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$' then
      v_at := (v_item ->> 'at')::timestamptz;
    end if;
    insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, kind, class, received_at)
    values (v_mid, v_kind, case when v_kind = 'button' then v_choice else v_class end, p_now)
    on conflict (provider_sha256) do nothing;
    get diagnostics v_ins = row_count;
    if v_ins = 0 then
      v_dupes := v_dupes + 1;
      continue;
    end if;
    v_received := v_received + 1;
    v_stop := (v_kind = 'button' and v_choice = 'stop') or (v_kind = 'text' and v_class = 'stop');
    if v_stop then
      v_at := least(coalesce(v_at, p_now), p_now);   -- a STOP always acts, whatever its age (F4)
    elsif v_at is null or v_at < p_now - interval '7 days' or v_at > p_now + interval '5 minutes' then
      update screening_v2.whatsapp_inbound_receipts set class = 'stale' where provider_sha256 = v_mid;
      continue;
    end if;
    -- ▼ 0260 natural react
    -- The API adds `nat` (what the words can mean) only while its own arm is on; both arms, or nothing below runs.
    -- A thumbs up on our newest open question: the question once more; no other reaction does anything.
    v_nat := coalesce(jsonb_typeof(v_item -> 'nat') = 'object', false) and screening_v2.whatsapp_natural_on();
    if v_nat then
      -- N68: the number first, in id order, so that two messages at the same moment see each other's reply
      perform 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = v_from order by t.id for update;
      v_seen := screening_v2.whatsapp_natural_seen(v_from, p_now);
    end if;
    if v_nat and v_kind = 'reaction' then
      v_done := screening_v2.whatsapp_natural_react(v_from, v_item, v_mid, v_at, p_now);
      perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
      if v_done is not null then
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
      end if;
    end if;
    -- ▲ 0260 natural react
    continue when v_kind = 'reaction';

    v_thr := null;
    v_action := null;
    if v_ctx is not null then
      select t.id into v_thr
        from screening_v2.whatsapp_messages m
        join screening_v2.whatsapp_threads t on t.id = m.thread_id
       where m.provider_sha256 = v_ctx and t.recipient_sha256 = v_from;
    end if;
    if v_thr is null and v_hint is not null then
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.id = v_hint and t.recipient_sha256 = v_from;
    end if;
    if v_thr is null and v_stop then
      -- A STOP matches every thread of the number, whatever its age (F4); it acts for the whole line.
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from
       order by t.last_activity_at desc, t.id
       limit 1;
      if v_thr is null then
        -- No thread left (the 90-day clean-up): still never call the people with this number again.
        v_n := 0;
        for v_cand in select k.id from screening_v2.candidates k
                       where k.phone_e164 like '+91%' and screening_v2.sha256_hex(k.phone_e164) = v_from loop
          perform screening_v2.suppress_candidate_phone(v_cand, 'candidate_opt_out', 'candidate', null, p_now);
          v_n := v_n + 1;
        end loop;
        if v_n > 0 then
          v_actions := v_actions || jsonb_build_object('stop_no_thread',
                         coalesce((v_actions ->> 'stop_no_thread')::integer, 0) + 1);
        end if;
        continue;
      end if;
      v_action := 'stop';
    end if;
    if v_thr is null then
      select count(*) into v_n from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from and t.last_outbound_at > p_now - interval '7 days';
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from and t.last_outbound_at > p_now - interval '7 days'
       order by t.last_outbound_at desc, t.id
       limit 1;
      if v_n > 1 then
        v_action := case when v_choice = 'stop' or v_class = 'stop' then 'stop' else 'ambiguous' end;
      end if;
      -- ▼ 0222 lexy route
      -- Several threads and one of them Lexy's: the one open thread takes it (design 1.4 step 5).
      if v_n > 1 and v_action = 'ambiguous' then
        v_pick := screening_v2.whatsapp_route_open_thread(v_from, p_now);
        if v_pick is not null then
          v_thr := v_pick;
          v_action := null;
        end if;
      end if;
      -- ▲ 0222 lexy route
    end if;
    -- ▼ 0260 natural pick
    -- Several applications on one number: which one this is about (or the question which one).
    if v_nat then
      v_to := screening_v2.whatsapp_natural_pick(v_from, v_thr, v_action, v_item, v_mid, v_at, v_paused,
                                                 p_chat_enabled, p_now);
      if v_to ? 'done' then
        v_done := v_to ->> 'done';
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        v_matched := v_matched + 1;
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
        continue;
      end if;
      v_thr := (v_to ->> 'thread')::uuid;
      v_action := v_to ->> 'action';
    end if;
    -- ▲ 0260 natural pick
    continue when v_thr is null;    -- a number we did not write to: receipt only
    v_matched := v_matched + 1;
    update screening_v2.whatsapp_inbound_receipts set thread_id = v_thr where provider_sha256 = v_mid;
    update screening_v2.whatsapp_threads
       set last_inbound_at = greatest(coalesce(last_inbound_at, v_at), v_at), last_activity_at = p_now,
           updated_at = p_now
     where id = v_thr;
    if v_kind = 'text' and v_text is not null and btrim(v_text) <> '' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'text', v_text, v_at);
    elsif v_kind = 'button' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'button', left(v_item ->> 'label', 64), v_at);
    elsif v_kind = 'media' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'media', null, v_at);
    end if;
    v_action := coalesce(v_action, case
      when v_kind = 'button' then coalesce(v_choice, 'other')
      when v_kind = 'text' then coalesce(v_class, 'other')
      when v_kind = 'media' then 'media'
      else 'other' end);
    -- ▼ 0222 lexy call ask
    -- "call me" is a Yes for Christy (the class is decided before the thread is known, so the API marks
    -- it `call_ask`); on a Lexy thread it is a question the chat answers. Only a Lexy thread reads the flag.
    if v_action = 'yes' and v_kind = 'text'
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane = 'lexy') then
      if v_item ->> 'call_ask' = 'true' then
        v_action := 'other';
      end if;
    end if;
    -- ▲ 0222 lexy call ask
    -- ▼ 0230 tap map
    -- "Call me now" (0230): the button arrives as choice yes + tap, a typed phrase keeps its class + tap.
    -- With the switch on it is the action `now` on a Christy thread; off, today's choice / class stands.
    if v_item ->> 'tap' = 'true' and v_action in ('yes', 'other')
       and screening_v2.whatsapp_tap_on()
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane in ('warm', 'cold')) then
      v_action := 'now';
    end if;
    -- FX-7: a "Call me now" button tapped on a warm thread after the switch went off (the button was
    -- sent while it was on) is acknowledged as a Yes is answered on a cold question, never silence.
    if v_item ->> 'tap' = 'true' and v_kind = 'button' and v_action = 'yes'
       and not screening_v2.whatsapp_tap_on()
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane = 'warm') then
      v_action := 'tap_off';
    end if;
    -- ▲ 0230 tap map
    -- ▼ 0260 natural route
    -- What the words answer: our last open question, when it is fresh. Null: everything below as before.
    if v_nat then
      v_done := screening_v2.whatsapp_natural_route(v_thr, v_item, v_kind, v_action, v_mid, v_at, v_paused,
                                                    p_chat_enabled, p_now);
      if v_done is not null then
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
        continue;
      end if;
    end if;
    -- ▲ 0260 natural route
    -- ▼ 0260 natural held
    if not v_nat and v_kind = 'text' and v_action = 'yes'
       and screening_v2.whatsapp_natural_yes_held(v_thr, v_item, p_now) then   -- N76
      v_actions := v_actions || jsonb_build_object('nat_held', coalesce((v_actions ->> 'nat_held')::integer, 0) + 1);
      continue;
    end if;
    -- ▲ 0260 natural held
    -- ▼ 0246 book map
    -- M063: a booking button (a list row, Yes call then, Other times / Change time, Cancel this time), or a
    -- typed whole-message time the API read (item `book`), is booking code's on a Christy thread. Switch off:
    -- a booking button never writes a Yes and never calls (X2); a typed time takes today's path.
    -- review2 M2: a whole-message "no" (class no) whose thread's newest message from us, within 24 hours, is the
    -- booking ask ("Shall I call you on <day> at <time>?", a bkask_ reply) declines that time, not the role:
    -- booking code answers it (book_decline), never the No confirmation. Switch off: today's path.
    v_bk := null;
    if exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane in ('warm', 'cold')) then
      if v_kind = 'button' and v_action = 'other' and v_item ->> 'choice' = 'unbook' then
        v_bk := 'book_unbook';
      elsif v_kind = 'button' and v_action = 'other' and v_item ->> 'choice' in ('pick', 'at', 'times') then
        v_bk := case when not screening_v2.whatsapp_book_on() then 'book_off'
                     when v_item ->> 'choice' = 'pick' then 'book_pick'
                     when v_item ->> 'choice' = 'at' then 'book_take'
                     else 'book_times' end;
      elsif v_kind = 'text' and v_action in ('other', 'yes') and coalesce(v_item ->> 'tap', '') <> 'true'
            and screening_v2.whatsapp_book_on() and v_item -> 'book' ->> 'kind' in ('at', 'refused') then
        v_bk := case when v_item -> 'book' ->> 'kind' = 'at' then 'book_ask' else 'book_refused' end;
      elsif v_kind = 'text' and v_action = 'no' and screening_v2.whatsapp_book_on()
            and coalesce((select left(m.reply_code, 6) = 'bkask_' from screening_v2.whatsapp_messages m
                           where m.thread_id = v_thr and m.created_at > p_now - interval '24 hours'
                           order by m.created_at desc, m.id desc
                           limit 1), false) then
        v_bk := 'book_decline';
      end if;
    end if;
    if v_bk is not null then
      v_done := screening_v2.whatsapp_book_apply(
        v_thr, v_bk,
        case when v_bk = 'book_refused' then v_item -> 'book' ->> 'why'
             when v_bk = 'book_ask' then v_item -> 'book' ->> 'slot'
             else v_item ->> 'book_slot' end,
        case when v_kind = 'button' then 'button' else 'text' end,
        v_at, coalesce(v_item ->> 'book_xpp', '') = 'true', p_now);
      -- ▼ 0260 natural book
      if v_nat then
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
      end if;
      -- ▲ 0260 natural book
      v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
      continue;
    end if;
    -- ▲ 0246 book map
    v_done := screening_v2.whatsapp_apply_action(
      v_thr, v_action, case when v_kind = 'button' then 'button' else 'text' end,
      v_at, v_paused, p_chat_enabled, p_now);
    -- ▼ 0260 natural after
    if v_nat then
      perform screening_v2.whatsapp_natural_after(v_thr, v_done, p_now);   -- marked, and a short wait for the rest
      perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
      perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
    end if;
    -- ▲ 0260 natural after
    v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
  end loop;
  return jsonb_build_object('status', 'ok', 'received', v_received, 'duplicates', v_dupes,
                            'matched', v_matched, 'actions', v_actions);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §9. Re-declared: the booking rules at dial time, 0246 byte for byte plus one 0260 hunk (N25, N26). Its callers
-- (phone_whatsapp_gate, so admission and the due reads; whatsapp_plan) stay as they are.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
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
-- Comments.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
comment on function screening_v2.whatsapp_natural_on() is
  '0260 "Natural chat": the runtime switch.';
comment on function screening_v2.whatsapp_natural_switch_state() is
  '0260 "Natural chat": the switch and the control version.';
comment on function screening_v2.set_whatsapp_natural_switch(boolean, integer, uuid, timestamptz) is
  '0260 "Natural chat": the owner''s switch; version checked, audited as ''natural''. The API env flag '
  'WHATSAPP_NATURAL_ENABLED is the deploy arm.';
comment on function screening_v2.whatsapp_natural_voice_set() is
  '0260 "Natural chat": before insert, a reply row gets voice en while the switch is on; nothing otherwise. A question that holds calls also settles an earlier tap follow-up.';
comment on function screening_v2.whatsapp_natural_voices(uuid[]) is
  '0260 "Natural chat": the voice of up to 1000 message rows, by id. Codes only.';
comment on function screening_v2.whatsapp_natural_kind(text, text, text, text, text) is
  '0260 "Natural chat": what one message of ours asks (a kind), said for a confirmation, null for a side answer.';
comment on function screening_v2.whatsapp_natural_else_form(text) is
  '0260 "Natural chat": true when the last question of a chat reply is an "anything else?" form.';
comment on function screening_v2.whatsapp_natural_call_state(uuid) is
  '0260 "Natural chat": live, done, ended or none for the newest cycle of an application.';
comment on function screening_v2.whatsapp_natural_yes_held(uuid, jsonb, timestamptz) is
  '0260 "Natural chat": while it is off, a typed yes never frees a warm call held by "are you not interested?" (N76).';
comment on function screening_v2.whatsapp_natural_ringing(uuid, timestamptz) is
  '0260 "Natural chat": talking, calling, waiting (a press that cannot go out now) or null (N63).';
comment on function screening_v2.whatsapp_natural_talking(uuid, timestamptz) is
  '0260 "Natural chat": is this person on the phone with us right now, for any application?';
comment on function screening_v2.whatsapp_natural_not_today(uuid, timestamptz) is
  '0260 "Natural chat": "no" to the STOP question today: unbooked calls to the number wait for the next calling day (N65).';
comment on function screening_v2.whatsapp_natural_rang_in(uuid) is
  '0260 "Natural chat": is the newest cycle one that the person opened by ringing in and that nobody dials (0256)?';
comment on function screening_v2.whatsapp_natural_rang(uuid, jsonb, text, text, timestamptz, boolean, boolean, boolean, timestamptz) is
  '0260 "Natural chat": a wish for a call on such a cycle: honoured by the phone side, or answered that there is no call.';
comment on function screening_v2.whatsapp_natural_open_threads(text, timestamptz) is
  '0260 "Natural chat": the open threads of a number written to in 7 days, newest first.';
comment on function screening_v2.whatsapp_natural_title(uuid) is
  '0260 "Natural chat": the job title of a thread as the which-role question shows it.';
comment on function screening_v2.whatsapp_natural_open_ask(uuid, timestamptz, text, timestamptz) is
  '0260 "Natural chat": the last open question on a thread and whether a typed word may answer it (fresh only when '
  'it is the newest message sent to the number and this is the first message since). Read only; codes only.';
comment on function screening_v2.whatsapp_natural_later_word(uuid, timestamptz) is
  '0260 natural chat (N53): cycle or booking made after the "not interested?" question, or null. Read only.';
comment on function screening_v2.whatsapp_natural_seen(text, timestamptz) is
  '0260 natural chat (N60, N62): what a number was sent before one incoming message is handled. Read only.';
comment on function screening_v2.whatsapp_natural_once(text, jsonb, jsonb, text, text, timestamptz, timestamptz) is
  '0260 natural chat (N60): takes back a reply that is word for word the newest message, to words written before they could read that one.';
comment on function screening_v2.whatsapp_natural_tap(uuid, jsonb, jsonb, text, text, timestamptz, timestamptz) is
  '0260 natural chat (N61, N62): answers a tap that got no answer with what is true now.';
comment on function screening_v2.whatsapp_natural_hold(uuid, timestamptz) is
  '0260 "Natural chat": the unanswered question that holds every call of a cycle (no: this application, until it is '
  'answered or ended; stop: any application of its number, at most whatsapp_question_hours()). With the switch off '
  'only a warm application held when it went off. Read only.';
comment on function screening_v2.whatsapp_natural_settle_held(timestamptz, boolean) is
  '0260 "Natural chat": how an unanswered "Are you not interested?" ends: a cold application as a cold "no" only '
  'after a Yes and with nothing written since; else, and always when warm, never closed and never freed. True: the switch is going off.';
comment on function screening_v2.whatsapp_natural_expire(timestamptz) is
  '0260 "Natural chat": whatsapp_natural_settle_held for the questions of 48 hours. Run by the reconcile tick; 0 while '
  'the switch is off.';
comment on function screening_v2.whatsapp_natural_not_stop(uuid, text, timestamptz, boolean, boolean, timestamptz) is
  '0260 "Natural chat": a no to "stop all calls?": the question closes, no call is freed on the same day.';
comment on function screening_v2.whatsapp_natural_chosen(uuid, jsonb, text, timestamptz, boolean, boolean, boolean, timestamptz) is
  '0260 "Natural chat": whatsapp_natural_choose, with the choice kept in the chat.';
comment on function screening_v2.whatsapp_natural_elsewhere(uuid, timestamptz) is
  '0260 "Natural chat": true when the newest message to the number is about another of its open applications.';
comment on function screening_v2.whatsapp_natural_ack_code(uuid, boolean, timestamptz) is
  '0260 "Natural chat": the reply code that states what is true about the call now; null while it rings. Read only.';
comment on function screening_v2.whatsapp_natural_say(uuid, text, timestamptz) is
  '0260 "Natural chat": one reply code into the outbox; answers the key counted in actions.';
comment on function screening_v2.whatsapp_natural_ack(uuid, boolean, timestamptz) is
  '0260 "Natural chat": the true state of the call in one line, the general line at most once in 6 hours.';
comment on function screening_v2.whatsapp_natural_when(uuid, boolean, boolean, timestamptz) is
  '0260 "Natural chat": a no to a time: the pick list, or the invitation to send a time.';
comment on function screening_v2.whatsapp_natural_ask_no(uuid, timestamptz, timestamptz) is
  '0260 "Natural chat": asks "Are you not interested?" with its buttons; never closes anything.';
comment on function screening_v2.whatsapp_natural_again(uuid, jsonb, boolean, timestamptz) is
  '0260 "Natural chat": the open question once more, checked again; never books, dials or closes.';
comment on function screening_v2.whatsapp_natural_after(uuid, text, timestamptz) is
  '0260 "Natural chat": marks a message that waits for the chat and sets the short wait in the chat lease.';
comment on function screening_v2.whatsapp_natural_chat(uuid, timestamptz, boolean, boolean, timestamptz) is
  '0260 "Natural chat": hands a message to the chat (the action `other`), marked.';
comment on function screening_v2.whatsapp_natural_ask_role(uuid, boolean, jsonb, timestamptz) is
  '0260 "Natural chat": asks which application a message is about (at most three, numbered).';
comment on function screening_v2.whatsapp_natural_wish(uuid, jsonb, timestamptz, boolean, boolean, boolean, timestamptz) is
  '0260 "Natural chat": a time or "tomorrow" that waited for the choice of an application, done for the one they chose.';
comment on function screening_v2.whatsapp_natural_choose(uuid, text, timestamptz, boolean, boolean, boolean, timestamptz) is
  '0260 "Natural chat": the chosen application takes the number''s messages for 24 hours and the waiting ones.';
comment on function screening_v2.whatsapp_natural_pick(text, uuid, text, jsonb, text, timestamptz, boolean, boolean, timestamptz) is
  '0260 "Natural chat": the thread a message belongs to when the number has several, all locked in id order.';
comment on function screening_v2.whatsapp_natural_thumb(uuid, jsonb, boolean, timestamptz) is
  '0260 "Natural chat": a thumbs up repeats a fresh question once; it never acts.';
comment on function screening_v2.whatsapp_natural_react(text, jsonb, text, timestamptz, timestamptz) is
  '0260 "Natural chat": a thumbs-up reaction on our newest open question.';
comment on function screening_v2.whatsapp_natural_route(uuid, jsonb, text, text, text, timestamptz, boolean, boolean, timestamptz) is
  '0260 "Natural chat": what a typed word means, by the question it answers. Every call, booking, STOP and close '
  'goes through whatsapp_apply_action or whatsapp_book_apply. Null: as before. Codes only.';
comment on function screening_v2.whatsapp_natural_history(uuid, timestamptz) is
  '0260 "Natural chat": the last 10 messages for the model, the unanswered ones last.';
comment on function screening_v2.whatsapp_natural_claim(timestamptz, integer, integer) is
  '0260 "Natural chat": whatsapp_chat_claim with the marks of the turn; exactly that function while the switch is off.';
comment on function screening_v2.whatsapp_natural_lexy_claim(timestamptz, integer, integer) is
  '0260 "Natural chat": whatsapp_lexy_chat_claim with the marks on the invite; exactly that function while off.';
comment on function screening_v2.whatsapp_natural_settle(uuid, timestamptz, text, jsonb, timestamptz) is
  '0260 "Natural chat": one end of a chat turn; superseded when the draft must not go. Exactly the inner settle '
  'function while the switch is off.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: 0246's loop plus set_whatsapp_natural_switch: every WhatsApp function (the new ones included) is
-- revoked from public, anon and authenticated and executable by service_role only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch',
                                                          'set_whatsapp_lexy_switch', 'set_whatsapp_tap_switch',
                                                          'set_whatsapp_staff_reply_switch',
                                                          'set_whatsapp_book_switch', 'list_phone_wa_tap_due',
                                                          'list_phone_wa_book_due', 'set_whatsapp_natural_switch'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
