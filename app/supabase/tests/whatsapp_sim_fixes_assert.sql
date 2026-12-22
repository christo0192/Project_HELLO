-- =====================================================================
-- 0235 WhatsApp simulation fixes (2026-12-22): behaviour on real rows.
--
-- Run on a database with every migration applied (0235 twice), after whatsapp_assert.sql,
-- whatsapp_lexy_assert.sql, whatsapp_tap_assert.sql and whatsapp_staff_reply_assert.sql have passed on
-- the same chain (scripts/test-whatsapp-sim-fixes.sh; locally the PGlite harness: node run.mjs <repo>
-- app/supabase/tests/whatsapp_sim_fixes_assert.sql). ONE transaction, rolled back at the end. A failed
-- check raises 'wx FAIL <scenario>/<check>'. On success the last statement raises a NOTICE 'REPORT >>'.
--
-- S1 Christy's chat limit: 20 a day (was 6), the limit item once (no model turn, no turn counted, no
-- fixed fallback), then quiet that day; the next IST day chats again. S2 a message already pending when
-- the line went: silence. S3 the cycle limit 60 and the daily total. S4 the chat switched off: today's
-- fallback, unchanged. S5 the history carries a first message's variant (tap notice). S6 the Yes and Call me
-- tomorrow buttons still act after the limit line.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wx;
create table _wx.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wx.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wx FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wx.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 10:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _wx.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T04:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _wx.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-81' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;
insert into auth.users (id, email) values (_wx.uid(90, 1), 'wx-owner@example.test') on conflict (id) do nothing;

create table _wx.k (k text primary key, id uuid not null);
create function _wx.k(p text) returns uuid language sql stable as $$ select id from _wx.k where k = p; $$;
with r as (
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('Business Development Associate', 'Work from the Bengaluru office, 11 AM to 8 PM.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'xq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id)
insert into _wx.k select 'role', r.id from r;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('wx-job', _wx.k('role'), _wx.uid(90, 1), 'wx-hc', 'wx-ta', 'enabled', 'manual', '2026-10-01T00:00:00Z',
          'Business Development Associate')
  returning id)
insert into _wx.k select 'map', m.id from m;

-- A warm Christy thread for person n (no engagement: the claim's cycle is null).
create function _wx.christy(p_n integer) returns uuid language plpgsql as $$
declare c uuid; l uuid; t uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid, owner_id)
  values (_wx.k('role'), 'Ravi Test' || p_n, 'ravi' || p_n || '@example.test',
          '+9197653' || lpad(p_n::text, 5, '0'), true, _wx.uid(90, 1))
  returning id into c;
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values (_wx.uid(11, p_n)::text, _wx.uid(31, p_n)::text, 'wx-job', _wx.k('map'), repeat('x', 64), c,
          '2026-10-30T00:00:00Z')
  returning id into l;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (l, c, 'warm', screening_v2.sha256_hex('+9197653' || lpad(p_n::text, 5, '0')), _wx.at(0, -10),
          _wx.at(0, -60), _wx.at(0, -60), _wx.at(0, -60), _wx.at(0, -60))
  returning id into t;
  return t;
end;
$$;
create function _wx.thr(p_thread uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select * from screening_v2.whatsapp_threads where id = p_thread;
$$;
create function _wx.typed(p_thread uuid, p_text text, p_at timestamptz, p_chat boolean default true)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-' || gen_random_uuid()::text),
    'from_sha', (select recipient_sha256 from screening_v2.whatsapp_threads where id = p_thread),
    'kind', 'text', 'class', 'other', 'text', p_text,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), p_chat, p_at);
$$;
create function _wx.replies(p_thread uuid, p_codes text[]) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages
   where thread_id = p_thread and purpose = 'reply' and reply_code = any (p_codes);
$$;
-- The claim's item for one thread, or null.
create function _wx.item(p_claim jsonb, p_thread uuid) returns jsonb language sql immutable as $$
  select i from jsonb_array_elements(coalesce(p_claim -> 'items', '[]'::jsonb)) i where i ->> 'thread_id' = p_thread::text;
$$;
create function _wx.used(p_at timestamptz) returns integer language sql stable as $$
  select coalesce((select turns from screening_v2.whatsapp_chat_usage where ist_date = screening_v2.phone_ist_date(p_at)), 0);
$$;
-- Only this thread waits for the chat (earlier rows of the chain are not this file's).
create function _wx.only(p_thread uuid) returns void language sql as $$
  update screening_v2.whatsapp_threads set chat_pending_at = null where id <> p_thread and chat_pending_at is not null;
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = null where chat_pending_at is not null;
$$;

-- ── S1 the limit ──────────────────────────────────────────────────────
do $$
declare s constant text := 'S1_limit'; t uuid; v jsonb; c jsonb; i jsonb; u integer;
begin
  t := _wx.christy(1);
  update screening_v2.whatsapp_threads
     set chat_day = screening_v2.phone_ist_date(_wx.at(1)), chat_turns_day = 19 where id = t;
  v := _wx.typed(t, 'What is the shift?', _wx.at(1, 1));
  perform _wx.ok(s, 'to_chat', v -> 'actions' ->> 'chat' = '1', v::text);
  perform _wx.only(t);
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 2), 5, 300);
  i := _wx.item(c, t);
  perform _wx.ok(s, 'turn_19_answered', i is not null and (i ->> 'limit')::boolean = false
                 and (_wx.thr(t)).chat_turns_day = 20 and (_wx.thr(t)).chat_limited_day is null, c::text);
  perform _wx.ok(s, 'settle', screening_v2.whatsapp_chat_settle(t, _wx.at(1, 2), 'reply', 'The shift is 11 AM to 8 PM.', null, _wx.at(1, 2)) ->> 'status' = 'ok');
  -- The 21st typed message of the day: the limit item, once.
  v := _wx.typed(t, 'And the salary?', _wx.at(1, 3));
  perform _wx.ok(s, 'still_to_chat', v -> 'actions' ->> 'chat' = '1', v::text);
  u := _wx.used(_wx.at(1));
  perform _wx.only(t);
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 4), 5, 300);
  i := _wx.item(c, t);
  perform _wx.ok(s, 'limit_item', i is not null and (i ->> 'limit')::boolean and (c ->> 'limited')::int = 1, c::text);
  perform _wx.ok(s, 'limit_no_turn', (_wx.thr(t)).chat_turns_day = 20 and _wx.used(_wx.at(1)) = u);
  perform _wx.ok(s, 'limit_marked', (_wx.thr(t)).chat_limited_day = screening_v2.phone_ist_date(_wx.at(1))
                 and (_wx.thr(t)).needs_team and (_wx.thr(t)).chat_lease_until > _wx.at(1, 4));
  perform _wx.ok(s, 'limit_no_fallback', _wx.replies(t, array['fallback', 'fallback_buttons']) = 0);
  perform _wx.ok(s, 'limit_history', jsonb_array_length(i -> 'chat') >= 1, i::text);
  -- The API settles the one line as a reply.
  v := screening_v2.whatsapp_chat_settle(t, _wx.at(1, 4), 'reply', 'I''ve answered all I can in this chat for today.', null, _wx.at(1, 4));
  perform _wx.ok(s, 'line_queued', v ->> 'sent' = 'chat' and (_wx.thr(t)).chat_pending_at is null, v::text);
  -- Then silence for the day: no fallback, no chat turn, the team sees it.
  update screening_v2.whatsapp_threads set needs_team = false where id = t;
  v := _wx.typed(t, 'Hello? Are you there?', _wx.at(1, 5));
  perform _wx.ok(s, 'quiet', v -> 'actions' ->> 'quiet' = '1' and (v -> 'actions' ->> 'fallback') is null, v::text);
  perform _wx.ok(s, 'quiet_nothing', (_wx.thr(t)).chat_pending_at is null and (_wx.thr(t)).needs_team
                 and _wx.replies(t, array['fallback', 'fallback_buttons']) = 0 and _wx.replies(t, array['chat']) = 2);
  v := _wx.typed(t, 'hello', _wx.at(1, 6));
  perform _wx.ok(s, 'quiet_again', v -> 'actions' ->> 'quiet' = '1' and _wx.replies(t, array['fallback']) = 0, v::text);
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 7), 5, 300);
  perform _wx.ok(s, 'nothing_claimed', _wx.item(c, t) is null, c::text);
  -- A button, a STOP still act while quiet: STOP below in S4's twin; here the next IST day chats again.
  v := _wx.typed(t, 'Good morning, one question', _wx.at(2, 1));
  perform _wx.ok(s, 'next_day_chat', v -> 'actions' ->> 'chat' = '1', v::text);
  perform _wx.only(t);
  c := screening_v2.whatsapp_chat_claim(_wx.at(2, 2), 5, 300);
  i := _wx.item(c, t);
  perform _wx.ok(s, 'next_day_turn', i is not null and (i ->> 'limit')::boolean = false and (_wx.thr(t)).chat_turns_day = 1, c::text);
end;
$$;

-- ── S2 a message already waiting when the line went ───────────────────
do $$
declare s constant text := 'S2_pending'; t uuid; c jsonb;
begin
  t := _wx.christy(2);
  perform _wx.only(t);
  update screening_v2.whatsapp_threads
     set chat_day = screening_v2.phone_ist_date(_wx.at(1)), chat_turns_day = 20,
         chat_limited_day = screening_v2.phone_ist_date(_wx.at(1)), chat_pending_at = _wx.at(1, 9), needs_team = false
   where id = t;
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 10), 5, 300);
  perform _wx.ok(s, 'silent', _wx.item(c, t) is null and (c ->> 'limited')::int = 1, c::text);
  perform _wx.ok(s, 'cleared', (_wx.thr(t)).chat_pending_at is null and (_wx.thr(t)).chat_lease_until is null
                 and (_wx.thr(t)).needs_team and _wx.replies(t, array['fallback', 'fallback_buttons', 'chat']) = 0);
end;
$$;

-- ── S3 the cycle limit and the daily total ────────────────────────────
do $$
declare s constant text := 'S3_cycle_total'; t uuid; w uuid; c jsonb; u integer;
begin
  t := _wx.christy(3);
  perform _wx.only(t);
  update screening_v2.whatsapp_threads
     set chat_turns_cycle = 59, chat_turns_day = 2, chat_day = screening_v2.phone_ist_date(_wx.at(1)), chat_pending_at = _wx.at(1, 20)
   where id = t;
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 21), 5, 300);
  perform _wx.ok(s, 'cycle_59_answered', (_wx.item(c, t) ->> 'limit')::boolean = false and (_wx.thr(t)).chat_turns_cycle = 60, c::text);
  perform screening_v2.whatsapp_chat_settle(t, _wx.at(1, 21), 'reply', 'Answered.', null, _wx.at(1, 21));
  update screening_v2.whatsapp_threads set chat_pending_at = _wx.at(1, 22) where id = t;
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 23), 5, 300);
  perform _wx.ok(s, 'cycle_60_limit', (_wx.item(c, t) ->> 'limit')::boolean, c::text);
  -- The daily total for every thread (p_daily_turns): reached, the limit item too.
  w := _wx.christy(4);
  perform _wx.only(w);
  u := _wx.used(_wx.at(1));
  update screening_v2.whatsapp_threads set chat_pending_at = _wx.at(1, 24) where id = w;
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 25), 5, u);
  perform _wx.ok(s, 'total_limit', (_wx.item(c, w) ->> 'limit')::boolean and _wx.used(_wx.at(1)) = u, c::text);
end;
$$;

-- ── S4 the chat switched off: today's answers ─────────────────────────
do $$
declare s constant text := 'S4_chat_off'; t uuid; v jsonb;
begin
  t := _wx.christy(5);
  update screening_v2.whatsapp_threads set chat_limited_day = screening_v2.phone_ist_date(_wx.at(1)) where id = t;
  v := _wx.typed(t, 'Any update?', _wx.at(1, 30), false);
  perform _wx.ok(s, 'off_fallback', v -> 'actions' ->> 'fallback' = '1' and _wx.replies(t, array['fallback']) = 1, v::text);
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-stop-wx5'), 'from_sha', (_wx.thr(t)).recipient_sha256,
    'kind', 'text', 'class', 'stop', 'text', 'STOP',
    'at', to_char(_wx.at(1, 32) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), true, _wx.at(1, 32));
  perform _wx.ok(s, 'stop_acts_after_limit', (_wx.thr(t)).opted_out_at is not null and _wx.replies(t, array['stop']) = 1, v::text);
end;
$$;

-- ── S5 the first message's variant reaches the history ────────────────
do $$
declare s constant text := 'S5_variant'; t uuid; w uuid; c jsonb; h jsonb;
begin
  t := _wx.christy(6);
  w := _wx.christy(7);
  insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256,
    ist_date, created_at, sent_at, status_at, variant)
  values (t, gen_random_uuid(), 1, 'warm_notice', 'delivered', (_wx.thr(t)).recipient_sha256,
          screening_v2.phone_ist_date(_wx.at(1)), _wx.at(1, 40), _wx.at(1, 40), _wx.at(1, 40), 'tap'),
         (w, gen_random_uuid(), 1, 'warm_notice', 'delivered', (_wx.thr(w)).recipient_sha256,
          screening_v2.phone_ist_date(_wx.at(1)), _wx.at(1, 40), _wx.at(1, 40), _wx.at(1, 40), null);
  perform _wx.only(t);
  update screening_v2.whatsapp_threads set chat_pending_at = _wx.at(1, 41) where id in (t, w);
  c := screening_v2.whatsapp_chat_claim(_wx.at(1, 42), 5, 300);
  select x into h from jsonb_array_elements(_wx.item(c, t) -> 'chat') x where x ->> 'kind' = 'template';
  perform _wx.ok(s, 'tap_variant', h ->> 'variant' = 'tap' and h ->> 'code' = 'warm', coalesce(h::text, c::text));
  select x into h from jsonb_array_elements(_wx.item(c, w) -> 'chat') x where x ->> 'kind' = 'template';
  perform _wx.ok(s, 'plain_variant', h is not null and h -> 'variant' = 'null'::jsonb and h ->> 'code' = 'warm', coalesce(h::text, c::text));
end;
$$;

-- ── S6 buttons still act after the limit line (review of #680) ──────────
do $$
declare s constant text := 'S6_buttons_after_limit'; t uuid; v jsonb;
begin
  t := _wx.christy(8);
  update screening_v2.whatsapp_threads set chat_limited_day = screening_v2.phone_ist_date(_wx.at(1)) where id = t;
  -- A typed message gets nothing more today (the line went) ...
  v := _wx.typed(t, 'Hello?', _wx.at(1, 50));
  perform _wx.ok(s, 'typed_quiet', v -> 'actions' ->> 'quiet' = '1', v::text);
  -- ... but the Yes button still acts (a warm Yes is acknowledged), never quiet.
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-yes-wx8'), 'from_sha', (_wx.thr(t)).recipient_sha256,
    'kind', 'button', 'choice', 'yes', 'label', 'Yes, call me',
    'at', to_char(_wx.at(1, 51) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), true, _wx.at(1, 51));
  perform _wx.ok(s, 'yes_button_acts', v -> 'actions' ->> 'ack' = '1' and (v -> 'actions' ->> 'quiet') is null, v::text);
  -- The Call me tomorrow button reaches its own branch (no cycle in this fixture: refused, the team flagged).
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-tomorrow-wx8'), 'from_sha', (_wx.thr(t)).recipient_sha256,
    'kind', 'button', 'choice', 'tomorrow', 'label', 'Call me tomorrow',
    'at', to_char(_wx.at(1, 52) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), true, _wx.at(1, 52));
  perform _wx.ok(s, 'tomorrow_button_acts', v -> 'actions' ->> 'tomorrow_refused' = '1' and (v -> 'actions' ->> 'quiet') is null, v::text);
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wx.result;
  raise notice 'REPORT >> whatsapp_sim_fixes_assert: % checks passed', n;
end;
$$;

rollback;
