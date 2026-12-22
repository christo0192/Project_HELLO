-- 0231_whatsapp_staff_reply.sql
--
-- TAs REPLY TO WHATSAPP CHATS FROM HIKU (M054, owner 2026-12-22): "also in the dashboard i want the TAs
-- to reply to the whatsapp message as well. is it possible? if yes build that also and ship it."
-- Possible inside Meta's 24-hour customer-service window: a TA reply is one more `purpose 'reply'` row
-- in the 0216 outbox, `reply_code 'staff'`, whose words are one whatsapp_chat_messages row (the only
-- text table, W14). Every rule is checked here, under the thread's lock. Ships OFF: staff_reply_on is
-- false, and with it false nothing new can be queued.
--
-- WHAT IT ADDS:
--   §1 columns: whatsapp_control.staff_reply_on / staff_reply_ever_on_at; whatsapp_threads.staff_quiet_until
--      / staff_reply_at; whatsapp_staff_events.message_id / client_key. Constraint widenings (0152
--      pattern): the control-events switch names (0230's list, which already holds 'tap', plus
--      'staff_reply'; 0231 applies AFTER 0230) and the staff-event actions (+ staff_reply, staff_handback).
--   §2 constants: 1000 characters, 24 quiet hours, a 2-minute window margin, the rate limits.
--   §3 helpers: the signature's first name (ONLY the Google identity full_name, F4), the hold check
--      (DSAR / erasure, F11), the text rule (mirrors app/api/src/integrations/whatsapp/staff-reply.ts).
--   §4 whatsapp_staff_reply_check (read), whatsapp_staff_reply (send), whatsapp_staff_handback,
--      set_whatsapp_staff_reply_switch, whatsapp_staff_reply_settings.
--   §5 five earlier functions re-declared, each its NEWEST body byte for byte plus insert-only hunks
--      marked `-- ▼ 0231 staff <tag>` / `-- ▲ 0231 staff <tag>` (whatsapp-staff-reply-migration.test.ts
--      strips them back):
--        whatsapp_chat_claim (0216)       quiet: a thread a TA answered is not given to the model for
--                                         24 hours (or until "Hand back"); team filter / team rows: the
--                                         TA's lines reach the model labelled 'team', not 'christy' (F7);
--        whatsapp_lexy_chat_claim (0222)  the same three hunks for Lexy's invites;
--        whatsapp_thread_messages (0222)  staff filter / staff rows: a TA's message is shown as
--                                         from 'staff', with the sender's first name and failure code;
--        whatsapp_apply_action (0230)     quiet: while quiet, a typed message gets no fixed fallback
--        whatsapp_lexy_apply_action (0222) (chat off or limited today); the team sees it. A message with
--                                         no reply context on a number with several threads (ambiguous)
--                                         gets none while ANY thread of the number is quiet. Buttons, STOP,
--                                         Yes / No, tomorrow and "Call me now" act as before.
--
-- NEVER ON = TODAY. With staff_reply_on false whatsapp_staff_reply answers `off` before any write; the
-- claim and apply-action hunks act only on threads with staff_quiet_until in the future, which only
-- that function writes; the history and view hunks act only on rows with reply_code 'staff', which only that function
-- queues. Nothing here writes a row at apply time.
--
-- DEPLOY: additive. New nullable or constant-default columns, constraint swaps validated in place,
-- partial indexes, function declarations. No custom SET clause (the migration role is not a superuser).
-- Forward only, re-runnable. ROLLBACK: switch off (no new reply; every quiet ends at once). To take it
-- out entirely, a forward migration re-declares the five functions from their earlier files (each is
-- this file's body with its hunks stripped, which the migration test pins) and drops the new objects.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Columns, constraint widenings, indexes.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_control
  add column if not exists staff_reply_on         boolean not null default false,
  add column if not exists staff_reply_ever_on_at timestamptz null;

alter table screening_v2.whatsapp_threads
  add column if not exists staff_quiet_until timestamptz null,
  add column if not exists staff_reply_at    timestamptz null;

alter table screening_v2.whatsapp_staff_events
  add column if not exists message_id uuid null,
  add column if not exists client_key uuid null;

comment on column screening_v2.whatsapp_control.staff_reply_on is
  '0231: TAs may reply to WhatsApp chats from HIKU. Off at release.';
comment on column screening_v2.whatsapp_threads.staff_quiet_until is
  '0231: the model chat does not answer this thread until then (24 hours after a TA reply, or "Hand back").';
comment on column screening_v2.whatsapp_staff_events.message_id is
  '0231: the whatsapp_messages row of a staff reply (no foreign key: the audit outlives retention).';
comment on column screening_v2.whatsapp_staff_events.client_key is
  '0231: the browser''s compose key of a staff reply, so a double click sends once.';

-- 0230 (M053) re-added this constraint with 'tap'; its list is kept whole and 'staff_reply' added.
alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap',
    'staff_reply')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

alter table screening_v2.whatsapp_staff_events drop constraint if exists chk_whatsapp_staff_events_action;
alter table screening_v2.whatsapp_staff_events
  add constraint chk_whatsapp_staff_events_action check (action in (
    'invite', 'invite_bulk', 'invite_again', 'invite_stop', 'answer_add', 'answer_edit', 'answer_archive',
    'question_dismiss', 'question_answered', 'test_number_add', 'test_number_clear', 'conversation_done',
    'staff_reply', 'staff_handback')) not valid;
alter table screening_v2.whatsapp_staff_events validate constraint chk_whatsapp_staff_events_action;

create unique index if not exists uq_whatsapp_staff_events_reply_key
  on screening_v2.whatsapp_staff_events (actor_id, client_key) where action = 'staff_reply';
create index if not exists idx_whatsapp_staff_events_reply_actor
  on screening_v2.whatsapp_staff_events (actor_id, at) where action = 'staff_reply';
create index if not exists idx_whatsapp_staff_events_reply_thread
  on screening_v2.whatsapp_staff_events (thread_id, at) where action = 'staff_reply';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Constants (W17 style: in SQL, not settings).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_staff_reply_max_chars()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 1000 $$;
create or replace function screening_v2.whatsapp_staff_quiet_hours()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 24 $$;
-- A reply may be typed until 24 hours after the candidate's last message minus this margin, so a
-- reply typed at the edge is not refused by the sender's own exact 24-hour check.
create or replace function screening_v2.whatsapp_staff_window_margin_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 2 $$;
-- Per thread 6 in 10 minutes and 30 per IST day; per TA 40 in 10 minutes (D7).
create or replace function screening_v2.whatsapp_staff_reply_limits()
returns jsonb language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select '{"thread_10min": 6, "thread_day": 30, "actor_10min": 40}'::jsonb
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Helpers.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The first name a TA signs with: ONLY the Google identity's full_name (newest sign-in), its first
-- word, letters (and ' or -) only, at most 30, capitalised. Anything else is null and the signature
-- names no one (F4: never the email local part, never 'Someone').
create or replace function screening_v2.whatsapp_staff_first_name(p_actor uuid)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_full text;
  v_first text;
begin
  if p_actor is null then
    return null;
  end if;
  select i.identity_data ->> 'full_name' into v_full
    from auth.identities i
   where i.user_id = p_actor and i.provider = 'google'
   order by i.last_sign_in_at desc nulls last
   limit 1;
  v_first := split_part(btrim(regexp_replace(coalesce(v_full, ''), '[[:space:]]+', ' ', 'g')), ' ', 1);
  if v_first !~ '^[A-Za-z][A-Za-z''-]{0,29}$' or lower(v_first) = 'someone' then
    return null;
  end if;
  return initcap(v_first);
end;
$$;

-- The characters JavaScript's String.prototype.trim removes (the API trims the same way).
create or replace function screening_v2.whatsapp_staff_spaces()
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760)
         || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199)
         || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287)
         || chr(12288) || chr(65279)
$$;

-- What is wrong with a TA's text, or null: empty | too_long | bad_characters | contact_in_text |
-- link_not_allowed. Mirrors staffReplyProblem (staff-reply.ts) rule for rule. The text is folded
-- (NFKC, lower case, zero-width marks removed) before the checks, so full-width digits or a link split
-- by a zero-width space are still seen; the exact public booking URL, when given, is removed first.
-- An accident guard for signed-in, audited staff, not a security boundary.
create or replace function screening_v2.whatsapp_staff_text_problem(p_text text, p_allowed_url text)
returns text
language plpgsql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v text := btrim(coalesce(p_text, ''), screening_v2.whatsapp_staff_spaces());
  n text;
begin
  if v = '' then
    return 'empty';
  end if;
  if length(v) > screening_v2.whatsapp_staff_reply_max_chars() then
    return 'too_long';
  end if;
  if v ~ '[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]' then
    return 'bad_characters';
  end if;
  n := regexp_replace(lower(normalize(v, NFKC)), '[\u00ad\u061c\u200b-\u200f\u2060\ufeff]', '', 'g');
  if p_allowed_url is not null then
    -- Only the exact URL: not when a path, query or domain continues it ("/booking", "/book?x",
    -- "/book.evil.com"); a full stop that ends the sentence is fine.
    n := regexp_replace(n, regexp_replace(lower(p_allowed_url), '([^a-z0-9])', '\\\1', 'g')
                           || '(?![a-z0-9/_~%?#&=+-]|\.[a-z0-9])', ' ', 'g');
  end if;
  -- Dates (23.12.2026, 23/12/26, 2026-12-23) and clock times (10.30, 4:30) are taken out before the
  -- phone check, so "23.12.2026 10.30" is not ten digits; a real number next to them still is.
  if n ~ '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
     or regexp_replace(regexp_replace(n,
          '(?<![0-9])(?:(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)?[0-9]{2}|(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01]))(?![0-9])', ' ', 'g'),
          '(?<![0-9])(?:[01]?[0-9]|2[0-3])[.:][0-5][0-9](?![0-9])', ' ', 'g') ~ '[0-9]([ .()-]{0,2}[0-9]){9}' then
    return 'contact_in_text';
  end if;
  if n ~ '(https?://|www\.)'
     or n ~ '(^|[^a-z0-9_])[a-z0-9-]{3,}\.(com|in|org|net|io|co|ai|ly|me|app|link)($|[^a-z0-9_])' then
    return 'link_not_allowed';
  end if;
  return null;
end;
$$;

-- True when the thread's candidate may not be messaged: an erasure on its application link, a DSAR
-- correct / restrict / delete request on the candidate, or the /book person gate's dsar_hold (0154)
-- anywhere on the person.
create or replace function screening_v2.whatsapp_staff_hold(p_thread_id uuid, p_now timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_link uuid;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null then
    return false;
  end if;
  if v_thr.lane = 'lexy' then
    select i.application_link_id into v_link from screening_v2.whatsapp_lexy_invites i where i.thread_id = v_thr.id;
  else
    v_link := v_thr.application_link_id;
  end if;
  if exists (select 1 from screening_v2.ashby_application_links l
              where l.id = v_link
                and (l.terminal_reason = 'subject_erasure'
                     or exists (select 1 from screening_v2.ashby_erased_application_links e
                                 where e.application_link_id = l.id)))
     or exists (select 1 from screening_v2.data_subject_requests d
                 where d.candidate_id = v_thr.candidate_id
                   and d.request_type in ('correct', 'restrict', 'delete')
                   and d.request_status in ('pending', 'in_progress', 'fulfilled')) then
    return true;
  end if;
  return screening_v2.whatsapp_lexy_person_code(v_thr.candidate_id, p_now) = 'dsar_hold';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The staff reply: check, send, hand back, switch, settings.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Whether a reply can be sent now: {status:'ok', can_reply, code, on, window_open_until,
-- last_inbound_at, quiet_until, bot} or {status:'not_found'} (no thread, or p_owner_id given and not the
-- candidate's owner). code, first that applies: off | paused | dsar_hold | opted_out | number_changed |
-- window_closed | bot_replying. (not_connected is the API's.) Read-only; the send calls it under the
-- thread's lock and the Lexy invite's lock.
create or replace function screening_v2.whatsapp_staff_reply_check(p_thread_id uuid, p_owner_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_on    boolean;
  v_pause timestamptz;
  v_own   uuid;
  v_phone text;
  v_lease timestamptz;
  v_until timestamptz;
  v_code  text;
begin
  if p_thread_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  select k.owner_id, k.phone_e164 into v_own, v_phone from screening_v2.candidates k where k.id = v_thr.candidate_id;
  if p_owner_id is not null and v_own is distinct from p_owner_id then
    return jsonb_build_object('status', 'not_found');
  end if;
  select c.staff_reply_on, c.paused_at into v_on, v_pause
    from screening_v2.whatsapp_control c where c.control_key = 'default';
  select i.chat_lease_until into v_lease from screening_v2.whatsapp_lexy_invites i where i.thread_id = v_thr.id;
  v_until := v_thr.last_inbound_at + interval '24 hours'
             - make_interval(mins => screening_v2.whatsapp_staff_window_margin_minutes());
  -- In order; CASE stops at the first, so the person gate is read only while the switch is on.
  v_code := case
    when not coalesce(v_on, false) then 'off'
    when v_pause is not null then 'paused'
    when screening_v2.whatsapp_staff_hold(v_thr.id, p_now) then 'dsar_hold'
    when v_thr.opted_out_at is not null then 'opted_out'
    when v_phone is null or screening_v2.sha256_hex(v_phone) <> v_thr.recipient_sha256 then 'number_changed'
    when v_thr.last_inbound_at is null or v_until <= p_now then 'window_closed'
    when v_thr.chat_lease_until > p_now or v_lease > p_now then 'bot_replying'
  end;
  return jsonb_build_object(
    'status', 'ok',
    'can_reply', v_code is null,
    'code', v_code,
    'on', coalesce(v_on, false),
    'window_open_until', v_until,
    'last_inbound_at', v_thr.last_inbound_at,
    'quiet_until', case when v_thr.staff_quiet_until > p_now then v_thr.staff_quiet_until end,
    'bot', case when v_thr.lane = 'lexy' then 'lexy' else 'christy' end);
end;
$$;

-- Send a TA's reply. p_owner_id: the interviewer scope (null for an admin). p_allowed_url: the public
-- booking URL while /book is open, else null. p_client_key: the browser's compose key (a double click
-- sends once). p_seen_until: the time of the newest message the TA's panel showed (F6: anything newer
-- answers stale_view). Answers {status:'ok', message_id, duplicate, quiet_until} or {status: <code>}:
-- invalid_request | not_found | bot_replying | off | paused | dsar_hold | opted_out | number_changed |
-- window_closed | stale_view | empty | too_long | bad_characters | contact_in_text | link_not_allowed |
-- rate_limited_thread | rate_limited_you.
create or replace function screening_v2.whatsapp_staff_reply(
  p_thread_id   uuid,
  p_actor       uuid,
  p_owner_id    uuid,
  p_text        text,
  p_allowed_url text,
  p_client_key  uuid,
  p_seen_until  timestamptz,
  p_now         timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_own     uuid;
  v_prev    screening_v2.whatsapp_staff_events%rowtype;
  v_chk     jsonb;
  v_problem text;
  v_text    text;
  v_lim     jsonb := screening_v2.whatsapp_staff_reply_limits();
  v_n       integer;
  v_day     integer;
  v_ev      uuid;
  v_name    text;
  v_chat    uuid;
  v_msg     uuid;
  v_quiet   timestamptz;
begin
  -- 1. Inputs.
  if p_thread_id is null or p_actor is null or p_text is null or p_client_key is null
     or p_seen_until is null or not isfinite(p_seen_until) or p_now is null or not isfinite(p_now)
     or (p_allowed_url is not null and p_allowed_url !~ '^https://[^[:space:]]{1,200}/book$') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- 2. The thread, locked; the owner rule of the conversation read.
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_owner_id is not null then
    select k.owner_id into v_own from screening_v2.candidates k where k.id = v_thr.candidate_id;
    if v_own is distinct from p_owner_id then
      return jsonb_build_object('status', 'not_found');
    end if;
  end if;
  -- 3. The Lexy invite, locked without waiting (F3): Lexy's chat claim holds it while it takes a turn.
  begin
    perform 1 from screening_v2.whatsapp_lexy_invites i where i.thread_id = v_thr.id for update nowait;
  exception when lock_not_available then
    return jsonb_build_object('status', 'bot_replying');
  end;
  -- 4. A double click: the same compose key from the same TA answers the first send.
  select * into v_prev from screening_v2.whatsapp_staff_events e
   where e.action = 'staff_reply' and e.actor_id = p_actor and e.client_key = p_client_key;
  if v_prev.id is not null then
    return jsonb_build_object('status', 'ok', 'duplicate', true, 'message_id', v_prev.message_id,
                              'quiet_until', v_thr.staff_quiet_until);
  end if;
  -- 5. Every rule of the box, under the locks.
  v_chk := screening_v2.whatsapp_staff_reply_check(v_thr.id, p_owner_id, p_now);
  if v_chk ->> 'status' <> 'ok' then
    return jsonb_build_object('status', v_chk ->> 'status');
  end if;
  if not (v_chk ->> 'can_reply')::boolean then
    return jsonb_build_object('status', v_chk ->> 'code');
  end if;
  -- 6. Something happened in the chat after what the TA read (a bot answer, a second TA, the candidate).
  if exists (select 1 from screening_v2.whatsapp_messages m
              where m.thread_id = v_thr.id and m.status <> 'skipped' and m.created_at > p_seen_until)
     or exists (select 1 from screening_v2.whatsapp_chat_messages c
                 where c.thread_id = v_thr.id and c.direction = 'in' and c.created_at > p_seen_until) then
    return jsonb_build_object('status', 'stale_view');
  end if;
  -- 7. The text.
  v_problem := screening_v2.whatsapp_staff_text_problem(p_text, p_allowed_url);
  if v_problem is not null then
    return jsonb_build_object('status', v_problem);
  end if;
  v_text := btrim(p_text, screening_v2.whatsapp_staff_spaces());
  -- 8. Rate limits.
  select count(*) filter (where e.at > p_now - interval '10 minutes'),
         count(*) filter (where e.at >= screening_v2.whatsapp_ist_at(p_now, 0, time '00:00'))
    into v_n, v_day
    from screening_v2.whatsapp_staff_events e
   where e.action = 'staff_reply' and e.thread_id = v_thr.id
     and e.at >= least(p_now - interval '10 minutes', screening_v2.whatsapp_ist_at(p_now, 0, time '00:00'));
  if v_n >= (v_lim ->> 'thread_10min')::integer or v_day >= (v_lim ->> 'thread_day')::integer then
    return jsonb_build_object('status', 'rate_limited_thread');
  end if;
  select count(*) into v_n from screening_v2.whatsapp_staff_events e
   where e.action = 'staff_reply' and e.actor_id = p_actor and e.at > p_now - interval '10 minutes';
  if v_n >= (v_lim ->> 'actor_10min')::integer then
    return jsonb_build_object('status', 'rate_limited_you');
  end if;
  -- 9. Write: the audit row first (its unique key is the backstop for a race on the compose key), the
  -- words with the signature, the outbox row, then the thread goes quiet for the bots.
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, thread_id, client_key, count)
  values (p_now, p_actor, 'staff_reply', v_thr.id, p_client_key, 1)
  on conflict (actor_id, client_key) where action = 'staff_reply' do nothing
  returning id into v_ev;
  if v_ev is null then
    select * into v_prev from screening_v2.whatsapp_staff_events e
     where e.action = 'staff_reply' and e.actor_id = p_actor and e.client_key = p_client_key;
    return jsonb_build_object('status', 'ok', 'duplicate', true, 'message_id', v_prev.message_id,
                              'quiet_until', v_thr.staff_quiet_until);
  end if;
  v_name := screening_v2.whatsapp_staff_first_name(p_actor);
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (v_thr.id, 'out', 'text',
          v_text || E'\n\n— ' || case when v_name is not null then v_name || ', ' else '' end
                 || 'Interview Kickstart hiring team',
          p_now)
  returning id into v_chat;
  v_msg := screening_v2.whatsapp_queue_reply(v_thr.id, 'staff', p_now, v_chat);
  update screening_v2.whatsapp_staff_events set message_id = v_msg where id = v_ev;
  v_quiet := p_now + make_interval(hours => screening_v2.whatsapp_staff_quiet_hours());
  update screening_v2.whatsapp_threads
     set staff_quiet_until = v_quiet, staff_reply_at = p_now, chat_pending_at = null, needs_team = false,
         last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  update screening_v2.whatsapp_lexy_invites
     set chat_pending_at = null, updated_at = p_now
   where thread_id = v_thr.id and chat_pending_at is not null;
  return jsonb_build_object('status', 'ok', 'duplicate', false, 'message_id', v_msg, 'quiet_until', v_quiet);
end;
$$;

-- "Hand back to the bot": the quiet ends now; the bot answers the candidate's NEXT message. Allowed
-- with the switch off. {status:'ok', changed} or not_found / invalid_request.
create or replace function screening_v2.whatsapp_staff_handback(
  p_thread_id uuid, p_actor uuid, p_owner_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_own uuid;
begin
  if p_thread_id is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_owner_id is not null then
    select k.owner_id into v_own from screening_v2.candidates k where k.id = v_thr.candidate_id;
    if v_own is distinct from p_owner_id then
      return jsonb_build_object('status', 'not_found');
    end if;
  end if;
  if v_thr.staff_quiet_until is null or v_thr.staff_quiet_until <= p_now then
    return jsonb_build_object('status', 'ok', 'changed', false);
  end if;
  -- A message that came in while quiet was the TA's to answer: a turn still pending for it is dropped
  -- with the quiet, so the bot answers only the NEXT message, as the panel says.
  update screening_v2.whatsapp_threads
     set staff_quiet_until = null, chat_pending_at = null, updated_at = p_now
   where id = v_thr.id;
  update screening_v2.whatsapp_lexy_invites
     set chat_pending_at = null, updated_at = p_now
   where thread_id = v_thr.id and chat_pending_at is not null;
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, thread_id, count)
  values (p_now, p_actor, 'staff_handback', v_thr.id, 1);
  return jsonb_build_object('status', 'ok', 'changed', true);
end;
$$;

-- The switch: compare-and-set on whatsapp_control.version, one audit row. Turning it off ends every
-- quiet at once (D12: off means "as before M054"); rows already queued still go.
create or replace function screening_v2.set_whatsapp_staff_reply_switch(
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
     set staff_reply_on = p_on,
         staff_reply_ever_on_at = case when p_on then coalesce(staff_reply_ever_on_at, p_now) else staff_reply_ever_on_at end,
         version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  if not p_on then
    update screening_v2.whatsapp_threads set staff_quiet_until = null, updated_at = p_now
     where staff_quiet_until is not null;
  end if;
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'staff_reply', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

create or replace function screening_v2.whatsapp_staff_reply_settings()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select jsonb_build_object('status', 'ok', 'on', c.staff_reply_on, 'version', c.version)
                     from screening_v2.whatsapp_control c where c.control_key = 'default'),
                  jsonb_build_object('status', 'control_missing'));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. Re-declared: the newest body byte for byte plus insert-only hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- 0216's chat claim: quiet + the TA's lines labelled 'team' in the model's history.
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
    if t.chat_turns_day >= 6 or t.chat_turns_cycle >= 20 or v_used >= v_cap then
      if t.chat_limited_day is distinct from v_today then
        perform screening_v2.whatsapp_queue_reply(
          t.id, case when t.lane = 'cold' and t.answer is null and t.closed_reason is null
                     then 'fallback_buttons' else 'fallback' end, p_now);
      end if;
      update screening_v2.whatsapp_threads
         set chat_pending_at = null, chat_lease_until = null, needs_team = true, chat_limited_day = v_today,
             chat_day = v_today, chat_turns_day = t.chat_turns_day, chat_cycle = v_cycle,
             chat_turns_cycle = t.chat_turns_cycle
       where id = t.id;
      v_limited := v_limited + 1;
      continue;
    end if;
    update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
    update screening_v2.whatsapp_threads
       set chat_lease_until = p_now + interval '2 minutes',
           chat_day = v_today, chat_turns_day = t.chat_turns_day + 1,
           chat_cycle = v_cycle, chat_turns_cycle = t.chat_turns_cycle + 1
     where id = t.id;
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
      'chat', v_hist));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'limited', v_limited);
end;
$$;

-- 0222's Lexy chat claim: the same three hunks.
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
             and wm.chat_message_id is null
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

-- 0222's thread messages: a TA's message is from 'staff', with the sender's first name ('by') and the
-- failure code; no actor id leaves the database.
create or replace function screening_v2.whatsapp_thread_messages(p_thread_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select jsonb_agg(x.item order by x.at, x.ord) from (
      select jsonb_build_object('id', wm.id, 'at', coalesce(wm.sent_at, wm.created_at),
                                'from', case when t.lane = 'lexy' then 'lexy' else 'christy' end,
                                'kind', case when wm.purpose = 'reply' then 'text' else 'template' end,
                                'code', case when wm.purpose = 'reply' then wm.reply_code
                                             when t.lane = 'lexy' then wm.purpose else t.lane end,
                                'text', (select cm.body from screening_v2.whatsapp_chat_messages cm
                                          where cm.id = wm.chat_message_id),
                                'status', wm.status) as item,
             coalesce(wm.sent_at, wm.created_at) as at, 0 as ord
        from screening_v2.whatsapp_messages wm
        join screening_v2.whatsapp_threads t on t.id = wm.thread_id
       where wm.thread_id = p_thread_id and wm.status <> 'skipped'
      -- ▼ 0231 staff staff filter
         and wm.reply_code is distinct from 'staff'
      -- ▲ 0231 staff staff filter
      -- ▼ 0231 staff staff rows
      union all
      select jsonb_build_object('id', wm.id, 'at', coalesce(wm.sent_at, wm.created_at), 'from', 'staff',
                                'kind', 'text', 'code', 'staff', 'text', cm.body, 'status', wm.status,
                                'failure_code', wm.failure_code,
                                'by', screening_v2.whatsapp_staff_first_name(e.actor_id)),
             coalesce(wm.sent_at, wm.created_at), 0
        from screening_v2.whatsapp_messages wm
        left join screening_v2.whatsapp_chat_messages cm on cm.id = wm.chat_message_id
        left join screening_v2.whatsapp_staff_events e on e.message_id = wm.id and e.action = 'staff_reply'
       where wm.thread_id = p_thread_id and wm.reply_code = 'staff' and wm.status <> 'skipped'
      -- ▲ 0231 staff staff rows
      union all
      select jsonb_build_object('id', cm.id, 'at', cm.created_at, 'from', 'candidate',
                                'kind', cm.kind, 'code', null, 'text', cm.body, 'status', null),
             cm.created_at, 1
        from screening_v2.whatsapp_chat_messages cm
       where cm.thread_id = p_thread_id and cm.direction = 'in') x), '[]'::jsonb);
$$;

-- 0230's apply action (it already holds the 0222 lexy dispatch and the 0230 tap dispatch, kept as they
-- are): while a TA's quiet runs, a typed message gets no fixed fallback (SF-2).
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
  perform screening_v2.whatsapp_queue_reply(
    v_thr.id, case when v_open and v_action <> 'ambiguous' then 'fallback_buttons' else 'fallback' end, p_now);
  return 'fallback';
end;
$$;

-- 0222's Lexy apply action: the same, before lexy_fallback.
create or replace function screening_v2.whatsapp_lexy_apply_action(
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
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_inv    screening_v2.whatsapp_lexy_invites%rowtype;
  v_ctl    screening_v2.whatsapp_control%rowtype;
  v_today  date := screening_v2.phone_ist_date(p_now);
  v_status text;
  v_action text := p_action;
  v_chat   boolean;
  v_booked_now boolean := false;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = p_thread_id for update;
  if v_thr.id is null or v_inv.id is null then
    return 'no_thread';
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
  -- Wave 2: booked before writing anything (the window was closed, so no booked message): the first
  -- message after it gets the booked message once, first; then the message is answered as usual.
  if v_inv.closed_reason = 'booked'
     and not exists (select 1 from screening_v2.whatsapp_messages m
                      where m.thread_id = v_thr.id and m.purpose = 'reply' and m.reply_code = 'lexy_booked') then
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_booked', p_now - interval '1 millisecond');
    v_booked_now := true;
  end if;
  v_chat := coalesce(p_chat_enabled, false)
            and (v_ctl.lexy_manual_on or v_ctl.lexy_auto_on
                 or v_thr.recipient_sha256 = any (coalesce(v_ctl.lexy_test_digests, '{}'::text[])));
  if v_action in ('later', 'tomorrow') then
    v_action := case when v_action = 'later' then 'keep' else 'other' end;
  end if;

  if v_action = 'stop_maybe' then
    if screening_v2.whatsapp_lexy_confirm_open(v_thr.id, 'stop', p_now) then
      return 'confirm_open';   -- one STOP confirmation at a time (S5)
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = p_now where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_confirm_stop', p_now);
    return 'stop_maybe';
  end if;

  -- An older message never overrides a newer decision (F10).
  if v_action in ('no', 'yes') and p_at is not null and v_inv.declined_at is not null and p_at < v_inv.declined_at then
    return 'stale';
  end if;

  if v_action in ('no', 'yes', 'keep') then
    -- Booked or interviewed: the live /book person gate, or what reconcile already recorded.
    v_status := screening_v2.whatsapp_lexy_invite_status(v_inv.id, p_now);
    if v_status = 'interviewed' or v_inv.closed_reason = 'interviewed' then
      v_status := 'interviewed';
    elsif v_status = 'booked' or v_inv.closed_reason = 'booked' then
      v_status := 'booked';
    end if;
    if v_status in ('booked', 'interviewed') then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    end if;
    if v_status = 'interviewed' then
      -- Never "already booked" after the interview: the chat answers, else the approved line.
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      if coalesce(p_paused, false) then
        return 'kept';
      end if;
      if v_chat and v_inv.chat_limited_day is distinct from v_today then
        update screening_v2.whatsapp_lexy_invites set chat_pending_at = p_now, updated_at = p_now where id = v_inv.id;
        return 'interviewed_chat';
      end if;
      if v_chat then
        return 'quiet';
      end if;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_unknown', p_now);
      return 'interviewed_unknown';
    end if;
    if v_status = 'booked' and v_action = 'no' then
      -- Booked and not interested: how to move, cancel or withdraw; nothing changes here.
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_cancel_how', p_now);
      return 'cancel_how';
    end if;
  end if;

  if v_action = 'no' then
    if p_source is distinct from 'button' then
      -- A typed "no" asks first (F6): nothing changes until the tap. One confirmation at a time (S5).
      if screening_v2.whatsapp_lexy_confirm_open(v_thr.id, 'no', p_now) then
        return 'confirm_open';
      end if;
      update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = p_now where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_confirm_no', p_now);
      return 'confirm_no';
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    update screening_v2.whatsapp_lexy_invites
       set declined_at = coalesce(p_at, p_now), closed_reason = 'not_interested', closed_at = p_now,
           refused_code = null, chat_pending_at = null, version = version + 1, updated_at = p_now
     where id = v_inv.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_not_interested', p_now);
    return 'no';
  end if;

  if v_action in ('yes', 'keep') then
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    if v_status = 'booked' then
      if not v_booked_now then
        perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_booked_info', p_now);
      end if;
      return 'booked_info';
    end if;
    if p_source is distinct from 'button'
       and (v_inv.link_sent_at > p_now - interval '6 hours' or screening_v2.whatsapp_lexy_link_recent(v_thr.id, p_now)) then
      -- "ok", "theek hai" after the link: not a request for it again; the chat answers (F8).
      v_action := 'other';
    else
      update screening_v2.whatsapp_lexy_invites set link_sent_at = p_now, updated_at = p_now where id = v_inv.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_link', p_now);
      return 'link';
    end if;
  end if;

  -- Anything else.
  if v_action = 'ambiguous' then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  end if;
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
  if v_action = 'other' and v_chat then
    if v_inv.chat_limited_day is not distinct from v_today then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      return 'quiet';
    end if;
    update screening_v2.whatsapp_lexy_invites set chat_pending_at = p_now, updated_at = p_now where id = v_inv.id;
    return 'chat';
  end if;
  -- ▼ 0231 staff quiet
  -- A TA answered this thread from HIKU: while it is quiet, a typed message gets no fixed fallback either
  -- (Lexy's chat off); the team sees it. Buttons, STOP, Yes / No and the link acted above, as before.
  -- `ambiguous` (no reply context, several threads on this number): no fixed fallback while ANY thread of
  -- the number is quiet, and every quiet one is flagged for the team too.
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
  perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);
  return 'fallback';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges (F5): every WhatsApp function is service_role only (0222's loop, run again for the new
-- ones, naming the setter that does not start with whatsapp_).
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
