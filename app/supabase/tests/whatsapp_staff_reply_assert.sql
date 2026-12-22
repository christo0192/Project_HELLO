-- =====================================================================
-- 0231 TAs reply to WhatsApp chats from HIKU (M054): behaviour on real rows.
--
-- Run on a database with every migration applied (0231 twice), after whatsapp_assert.sql and
-- whatsapp_lexy_assert.sql have passed on the same chain (scripts/test-whatsapp-staff-reply.sh; locally
-- the PGlite harness: node run.mjs <repo> app/supabase/tests/whatsapp_staff_reply_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'ws FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- S1  never on, posture, constraints; S2 every box rule; S3 owner scope; S4 the bot's lease (Christy)
-- and the Lexy invite lock (NOWAIT); S5 double click; S6 rate limits; S7 the text rule; S8 the write
-- and the signature; S9 stale view; S10 the bots stay quiet (STOP and buttons still act); S11 hand back,
-- expiry, switch off; S12 the outbox path (claim, window, settle); S13 the panel view; S14 no fixed
-- fallback while quiet (chat off or limited, or no reply context on a number with a quiet thread), hand
-- back drops a pending turn.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _ws;
create table _ws.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _ws.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'ws FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _ws.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 10:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _ws.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T04:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _ws.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-80' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;
-- TAs: 1 Google "  priya  sharma " (owner of every fixture), 2 no Google identity (email only),
-- 3 Google full name "Someone", 4 Google name with an @, 5 a second TA "Arjun Rao".
create function _ws.ta(p_n integer) returns uuid language sql immutable as $$ select _ws.uid(90, p_n); $$;
insert into auth.users (id, email) values
  (_ws.ta(1), 'priya.sharma@example.test'), (_ws.ta(2), 'priya@example.test'), (_ws.ta(3), 'someone@example.test'),
  (_ws.ta(4), 'odd@example.test'), (_ws.ta(5), 'arjun@example.test')
on conflict (id) do nothing;
insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at) values
  (_ws.ta(1), 'google', 'g-ws-1', '{"full_name": "  priya  sharma "}', '2026-11-01T00:00:00Z'),
  (_ws.ta(1), 'google', 'g-ws-1-old', '{"full_name": "Old Name"}', '2026-10-01T00:00:00Z'),
  (_ws.ta(3), 'google', 'g-ws-3', '{"full_name": "Someone"}', '2026-11-01T00:00:00Z'),
  (_ws.ta(4), 'google', 'g-ws-4', '{"full_name": "priya@example.test"}', '2026-11-01T00:00:00Z'),
  (_ws.ta(5), 'google', 'g-ws-5', '{"full_name": "Arjun Rao"}', '2026-11-01T00:00:00Z');

-- ── Fixtures ────────────────────────────────────────────────────────────
create table _ws.k (k text primary key, id uuid not null);
create function _ws.k(p text) returns uuid language sql stable as $$ select id from _ws.k where k = p; $$;

with r as (
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('Inside Sales Associate', 'Work from the Pune office.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'sq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id)
insert into _ws.k select 'role', r.id from r;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('ws-job', _ws.k('role'), _ws.ta(1), 'ws-hc', 'ws-ta', 'enabled', 'manual', '2026-10-01T00:00:00Z',
          'Inside Sales Associate')
  returning id)
insert into _ws.k select 'map', m.id from m;

-- A candidate owned by TA 1 and one application; returns the link.
create function _ws.person(p_n integer) returns uuid language plpgsql as $$
declare c uuid; l uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid, owner_id)
  values (_ws.k('role'), 'Meera Test' || p_n, 'meera' || p_n || '@example.test',
          '+9197654' || lpad(p_n::text, 5, '0'), true, _ws.ta(1))
  returning id into c;
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values (_ws.uid(11, p_n)::text, _ws.uid(31, p_n)::text, 'ws-job', _ws.k('map'), repeat('w', 64), c,
          '2026-10-30T00:00:00Z')
  returning id into l;
  return l;
end;
$$;
create function _ws.cand(p_link uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.ashby_application_links where id = p_link;
$$;
create function _ws.digest(p_link uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.ashby_application_links l
    join screening_v2.candidates k on k.id = l.candidate_id where l.id = p_link;
$$;
-- A Christy thread (warm) for person n whose candidate last wrote at p_inbound (null: never).
create function _ws.christy(p_n integer, p_inbound timestamptz) returns uuid language plpgsql as $$
declare l uuid := _ws.person(p_n); t uuid;
begin
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (l, _ws.cand(l), 'warm', _ws.digest(l), p_inbound, _ws.at(0, -60), _ws.at(0, -60), _ws.at(0, -60), _ws.at(0, -60))
  returning id into t;
  return t;
end;
$$;
-- A Lexy thread for person n (an invite whose thread's application_link_id is the invite id).
create function _ws.lexy(p_n integer, p_inbound timestamptz) returns uuid language plpgsql as $$
declare l uuid := _ws.person(p_n); i uuid; t uuid;
begin
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
    requested_at, job_title, job_mapping_id, invite_sent_at, created_at, updated_at)
  values (_ws.uid(11, p_n)::text, l, _ws.cand(l), 'manual', _ws.at(0, -90), 'Inside Sales Associate', _ws.k('map'),
          _ws.at(0, -60), _ws.at(0, -90), _ws.at(0, -90))
  returning id into i;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (i, _ws.cand(l), 'lexy', _ws.digest(l), p_inbound, _ws.at(0, -60), _ws.at(0, -60), _ws.at(0, -60), _ws.at(0, -60))
  returning id into t;
  update screening_v2.whatsapp_lexy_invites set thread_id = t where id = i;
  return t;
end;
$$;
create function _ws.link(p_thread uuid) returns uuid language sql stable as $$
  select coalesce(i.application_link_id, t.application_link_id)
    from screening_v2.whatsapp_threads t left join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id
   where t.id = p_thread;
$$;
create function _ws.thr(p_thread uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select * from screening_v2.whatsapp_threads where id = p_thread;
$$;
create function _ws.ver() returns integer language sql stable as $$
  select version from screening_v2.whatsapp_control where control_key = 'default';
$$;
create function _ws.switch(p_on boolean, p_now timestamptz) returns text language sql as $$
  select screening_v2.set_whatsapp_staff_reply_switch(p_on, _ws.ver(), _ws.ta(1), p_now) ->> 'status';
$$;
-- A send by TA p_ta (owner scope p_owner) with a fresh key; seen_until defaults to p_now.
create function _ws.send(p_thread uuid, p_text text, p_now timestamptz, p_ta integer default 1,
                         p_key uuid default null, p_owner uuid default null, p_url text default null,
                         p_seen timestamptz default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_staff_reply(p_thread, _ws.ta(p_ta), p_owner, p_text, p_url,
                                           coalesce(p_key, gen_random_uuid()), coalesce(p_seen, p_now), p_now);
$$;
create function _ws.code(p_thread uuid, p_text text, p_now timestamptz, p_ta integer default 1) returns text
language sql as $$ select _ws.send(p_thread, p_text, p_now, p_ta) ->> 'status'; $$;
-- One inbound typed message from the thread's number (the real 0216/0222 inbound path).
create function _ws.inbound(p_thread uuid, p_kind text, p_class text, p_text text, p_at timestamptz,
                            p_choice text default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-' || gen_random_uuid()::text), 'from_sha', _ws.digest(_ws.link(p_thread)),
    'kind', p_kind, 'class', p_class, 'text', p_text, 'choice', p_choice, 'label', p_choice,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), true, p_at);
$$;
create function _ws.staff_rows(p_thread uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages where thread_id = p_thread and reply_code = 'staff';
$$;
-- The outbox claim takes the oldest rows first: earlier scenarios' rows are set aside before a claim.
create function _ws.drain_except(p_thread uuid) returns void language sql as $$
  update screening_v2.whatsapp_messages set status = 'failed', failure_code = 'ws_set_aside'
   where status in ('queued', 'sending') and thread_id <> p_thread;
$$;
create function _ws.reset() returns void language sql as $$
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S1 never on, posture, constraints.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S1_never_on'; t uuid; v jsonb; r record; n integer := 0;
begin
  perform _ws.ok(s, 'default_off', not (select staff_reply_on from screening_v2.whatsapp_control where control_key = 'default'));
  v := screening_v2.whatsapp_staff_reply_settings();
  perform _ws.ok(s, 'settings_off', v ->> 'status' = 'ok' and not (v ->> 'on')::boolean, v::text);
  t := _ws.christy(1, _ws.at(0, -10));
  perform _ws.ok(s, 'check_off', screening_v2.whatsapp_staff_reply_check(t, null, _ws.at(0)) ->> 'code' = 'off');
  perform _ws.ok(s, 'send_off', _ws.code(t, 'Hello there', _ws.at(0)) = 'off');
  perform _ws.ok(s, 'nothing_stored', not exists (select 1 from screening_v2.whatsapp_chat_messages where thread_id = t)
                 and _ws.staff_rows(t) = 0
                 and not exists (select 1 from screening_v2.whatsapp_staff_events where action = 'staff_reply'));
  perform _ws.ok(s, 'thread_untouched', (_ws.thr(t)).staff_quiet_until is null and (_ws.thr(t)).staff_reply_at is null);
  -- The switch: compare-and-set, audited.
  perform _ws.ok(s, 'version_conflict', screening_v2.set_whatsapp_staff_reply_switch(true, _ws.ver() - 1, null, _ws.at(0)) ->> 'status' = 'version_conflict');
  perform _ws.ok(s, 'invalid', screening_v2.set_whatsapp_staff_reply_switch(null, _ws.ver(), null, _ws.at(0)) ->> 'status' = 'invalid_request');
  perform _ws.ok(s, 'switch_on', _ws.switch(true, _ws.at(0)) = 'ok');
  perform _ws.ok(s, 'switch_audited', exists (select 1 from screening_v2.whatsapp_control_events
                                               where switch_name = 'staff_reply' and turned_on));
  perform _ws.ok(s, 'ever_on', (select staff_reply_ever_on_at from screening_v2.whatsapp_control) = _ws.at(0));
  -- F1: the switch-name check keeps 0230's 'tap' and accepts 'staff_reply'.
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version) values (_ws.at(0), null, 'tap', false, 1);
  perform _ws.ok(s, 'tap_kept', true);
  begin
    insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version) values (_ws.at(0), null, 'nope', false, 1);
    perform _ws.ok(s, 'unknown_switch_refused', false);
  exception when check_violation then
    perform _ws.ok(s, 'unknown_switch_refused', true);
  end;
  -- F5: every new function is security definer, pinned search_path, service_role only.
  for r in select p.oid::regprocedure as f, p.prosecdef, p.proconfig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2' and p.proname in (
              'whatsapp_staff_reply', 'whatsapp_staff_reply_check', 'whatsapp_staff_handback',
              'set_whatsapp_staff_reply_switch', 'whatsapp_staff_reply_settings', 'whatsapp_staff_first_name',
              'whatsapp_staff_text_problem', 'whatsapp_staff_hold', 'whatsapp_staff_spaces',
              'whatsapp_staff_reply_max_chars', 'whatsapp_staff_quiet_hours', 'whatsapp_staff_window_margin_minutes',
              'whatsapp_staff_reply_limits', 'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim', 'whatsapp_thread_messages') loop
    perform _ws.ok(s, 'definer ' || r.f, r.prosecdef);
    perform _ws.ok(s, 'search_path ' || r.f, 'search_path=pg_catalog, screening_v2' = any (r.proconfig), r.proconfig::text);
    perform _ws.ok(s, 'service_only ' || r.f, has_function_privilege('service_role', r.f, 'execute')
      and not has_function_privilege('anon', r.f, 'execute') and not has_function_privilege('authenticated', r.f, 'execute')
      and not has_function_privilege('public', r.f, 'execute'));
    n := n + 1;
  end loop;
  perform _ws.ok(s, 'sixteen_functions', n = 16, n::text);
  perform _ws.ok(s, 'constants', screening_v2.whatsapp_staff_reply_max_chars() = 1000 and screening_v2.whatsapp_staff_quiet_hours() = 24);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S2 every rule of the box (switch on from S1).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S2_box'; t uuid; v jsonb;
begin
  -- The window: 25 h ago closed; 23 h 59 min ago closed by the 2-minute margin; 23 h 57 min open; never.
  t := _ws.christy(10, _ws.at(0, -25 * 60));
  perform _ws.ok(s, 'window_25h', _ws.code(t, 'Hello', _ws.at(0)) = 'window_closed');
  t := _ws.christy(11, _ws.at(0, -(23 * 60 + 59)));
  perform _ws.ok(s, 'window_margin', _ws.code(t, 'Hello', _ws.at(0)) = 'window_closed');
  t := _ws.christy(12, _ws.at(0, -(23 * 60 + 57)));
  v := screening_v2.whatsapp_staff_reply_check(t, null, _ws.at(0));
  perform _ws.ok(s, 'window_open', (v ->> 'can_reply')::boolean and v ->> 'code' is null, v::text);
  perform _ws.ok(s, 'window_until', (v ->> 'window_open_until')::timestamptz = _ws.at(0, -(23 * 60 + 57)) + interval '24 hours' - interval '2 minutes', v::text);
  perform _ws.ok(s, 'bot_christy', v ->> 'bot' = 'christy');
  t := _ws.christy(13, null);
  perform _ws.ok(s, 'never_inbound', _ws.code(t, 'Hello', _ws.at(0)) = 'window_closed');
  -- Opted out.
  t := _ws.christy(14, _ws.at(0, -10));
  update screening_v2.whatsapp_threads set opted_out_at = _ws.at(0, -5) where id = t;
  perform _ws.ok(s, 'opted_out', _ws.code(t, 'Hello', _ws.at(0)) = 'opted_out');
  -- Paused (before every other rule but the switch).
  update screening_v2.whatsapp_control set paused_at = _ws.at(0, -1), pause_reason = 'manual' where control_key = 'default';
  perform _ws.ok(s, 'paused', _ws.code(t, 'Hello', _ws.at(0)) = 'paused');
  perform _ws.reset();
  -- Number changed; and no number at all.
  t := _ws.christy(15, _ws.at(0, -10));
  update screening_v2.candidates set phone_e164 = '+919000000015' where id = (_ws.thr(t)).candidate_id;
  perform _ws.ok(s, 'number_changed', _ws.code(t, 'Hello', _ws.at(0)) = 'number_changed');
  update screening_v2.candidates set phone_e164 = null where id = (_ws.thr(t)).candidate_id;
  perform _ws.ok(s, 'number_missing', _ws.code(t, 'Hello', _ws.at(0)) = 'number_changed');
  -- DSAR hold on the candidate; an erasure-stamped link.
  t := _ws.christy(16, _ws.at(0, -10));
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values ((_ws.thr(t)).candidate_id, 'delete', 'pending', _ws.ta(1));
  perform _ws.ok(s, 'dsar_hold', _ws.code(t, 'Hello', _ws.at(0)) = 'dsar_hold');
  t := _ws.lexy(17, _ws.at(0, -10));
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values ((_ws.thr(t)).candidate_id, 'restrict', 'in_progress', _ws.ta(1));
  perform _ws.ok(s, 'dsar_hold_lexy', _ws.code(t, 'Hello', _ws.at(0)) = 'dsar_hold');
  -- An erased link: its thread is gone, so not_found.
  t := _ws.christy(18, _ws.at(0, -10));
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (_ws.link(t));
  perform _ws.ok(s, 'erased_not_found', _ws.code(t, 'Hello', _ws.at(0)) = 'not_found');
  -- No thread; invalid input.
  perform _ws.ok(s, 'no_thread', _ws.code(gen_random_uuid(), 'Hello', _ws.at(0)) = 'not_found');
  perform _ws.ok(s, 'invalid', screening_v2.whatsapp_staff_reply(null, _ws.ta(1), null, 'x', null, gen_random_uuid(), _ws.at(0), _ws.at(0)) ->> 'status' = 'invalid_request');
  perform _ws.ok(s, 'invalid_url', _ws.send(_ws.christy(19, _ws.at(0, -10)), 'x', _ws.at(0), p_url => 'http://evil.test/book') ->> 'status' = 'invalid_request');
  -- D11: a closed (not interested) thread inside the window can still be answered.
  t := _ws.christy(20, _ws.at(0, -10));
  update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_not_interested', closed_at = _ws.at(0, -5) where id = t;
  perform _ws.ok(s, 'closed_thread_ok', _ws.code(t, 'Thanks for letting us know.', _ws.at(0)) = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S3 owner scope: an interviewer only for candidates they own; another owner's thread is not_found.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S3_owner'; t uuid;
begin
  t := _ws.christy(30, _ws.at(0, -10));
  perform _ws.ok(s, 'check_other', screening_v2.whatsapp_staff_reply_check(t, _ws.ta(5), _ws.at(0)) ->> 'status' = 'not_found');
  perform _ws.ok(s, 'send_other', _ws.send(t, 'Hello', _ws.at(0), 5, p_owner => _ws.ta(5)) ->> 'status' = 'not_found');
  perform _ws.ok(s, 'handback_other', screening_v2.whatsapp_staff_handback(t, _ws.ta(5), _ws.ta(5), _ws.at(0)) ->> 'status' = 'not_found');
  perform _ws.ok(s, 'nothing_stored', _ws.staff_rows(t) = 0);
  perform _ws.ok(s, 'own_ok', _ws.send(t, 'Hello', _ws.at(0), 1, p_owner => _ws.ta(1)) ->> 'status' = 'ok');
  t := _ws.christy(31, _ws.at(0, -10));
  perform _ws.ok(s, 'admin_ok', _ws.send(t, 'Hello', _ws.at(0), 5) ->> 'status' = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S4 a bot turn in flight: Christy's lease; Lexy's lease; Lexy's invite held by a claim (NOWAIT).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S4_bot_replying'; t uuid;
begin
  t := _ws.christy(40, _ws.at(0, -10));
  update screening_v2.whatsapp_threads set chat_lease_until = _ws.at(0, 1) where id = t;
  perform _ws.ok(s, 'christy_lease', _ws.code(t, 'Hello', _ws.at(0)) = 'bot_replying');
  perform _ws.ok(s, 'christy_lease_over', _ws.code(t, 'Hello', _ws.at(0, 2)) = 'ok');
  t := _ws.lexy(41, _ws.at(0, -10));
  update screening_v2.whatsapp_lexy_invites set chat_lease_until = _ws.at(0, 1) where thread_id = t;
  perform _ws.ok(s, 'lexy_lease', _ws.code(t, 'Hello', _ws.at(0)) = 'bot_replying');
  perform _ws.ok(s, 'nothing_stored', _ws.staff_rows(t) = 0);
end;
$$;

-- F3: a lock held by ANOTHER session cannot be made inside one transaction (a session never blocks on
-- its own row lock), so here the order of the send is pinned from its text; the two-session case (a
-- Lexy claim holding the invite -> the send answers bot_replying at once, no wait, no deadlock) runs on
-- the real server in scripts/test-whatsapp-staff-reply.sh.
do $$
declare s constant text := 'S4_nowait'; src text;
begin
  select prosrc into src from pg_proc where proname = 'whatsapp_staff_reply';
  perform _ws.ok(s, 'nowait', src like '%from screening_v2.whatsapp_lexy_invites i where i.thread_id = v_thr.id for update nowait;%');
  perform _ws.ok(s, 'mapped', src like '%exception when lock_not_available then%return jsonb_build_object(''status'', ''bot_replying'');%');
  perform _ws.ok(s, 'before_check', position('for update nowait' in src) < position('whatsapp_staff_reply_check(' in src));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S5 double click: the same key sends once; another key sends again.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S5_double'; t uuid; k uuid := gen_random_uuid(); a jsonb; b jsonb; c jsonb;
begin
  t := _ws.christy(50, _ws.at(0, -10));
  a := _ws.send(t, 'Hello once', _ws.at(0), 1, k);
  b := _ws.send(t, 'Hello once', _ws.at(0, 0), 1, k);
  perform _ws.ok(s, 'first_ok', a ->> 'status' = 'ok' and not (a ->> 'duplicate')::boolean, a::text);
  perform _ws.ok(s, 'second_duplicate', b ->> 'status' = 'ok' and (b ->> 'duplicate')::boolean
                 and b ->> 'message_id' = a ->> 'message_id', b::text);
  perform _ws.ok(s, 'one_row', _ws.staff_rows(t) = 1);
  -- A duplicate answers even after the window closed (the first send went).
  b := _ws.send(t, 'Hello once', _ws.at(3), 1, k);
  perform _ws.ok(s, 'duplicate_late', (b ->> 'duplicate')::boolean, b::text);
  c := _ws.send(t, 'Hello twice', _ws.at(0, 1), 1, gen_random_uuid(), p_seen => _ws.at(0, 1));
  perform _ws.ok(s, 'other_key', c ->> 'status' = 'ok' and _ws.staff_rows(t) = 2, c::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S6 rate limits: 6 per thread per 10 minutes, 30 per thread per IST day, 40 per TA per 10 minutes.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S6_rate'; t uuid; i integer; v text;
begin
  t := _ws.christy(60, _ws.at(0, -10));
  for i in 1..6 loop
    v := _ws.code(t, 'Message ' || i, _ws.at(0, i));
    perform _ws.ok(s, 'ten_min_' || i, v = 'ok', v);
  end loop;
  perform _ws.ok(s, 'seventh', _ws.code(t, 'Message 7', _ws.at(0, 7)) = 'rate_limited_thread');
  -- 30 a day: 24 more, spaced out over the IST day (the window stays open: the candidate writes again).
  for i in 1..24 loop
    update screening_v2.whatsapp_threads set last_inbound_at = _ws.at(0, 11 * i) where id = t;
    v := _ws.code(t, 'Later ' || i, _ws.at(0, 11 * i + 1));
    perform _ws.ok(s, 'day_' || i, v = 'ok', i || ':' || v);
  end loop;
  update screening_v2.whatsapp_threads set last_inbound_at = _ws.at(0, 290) where id = t;
  perform _ws.ok(s, 'thirty_first', _ws.code(t, 'One more', _ws.at(0, 291)) = 'rate_limited_thread');
  -- The next IST day starts fresh (10:05 IST + 14 h 30 min = 00:35 IST the next day).
  update screening_v2.whatsapp_threads set last_inbound_at = _ws.at(0, 869) where id = t;
  perform _ws.ok(s, 'next_day', _ws.code(t, 'New day', _ws.at(0, 870)) = 'ok');
  -- One TA, 40 replies across threads in 10 minutes; the 41st is refused.
  for i in 1..40 loop
    t := _ws.christy(100 + i, _ws.at(1, -10));
    v := _ws.code(t, 'Hello', _ws.at(1, i / 5), 5);
    perform _ws.ok(s, 'ta_' || i, v = 'ok', i || ':' || v);
  end loop;
  t := _ws.christy(141, _ws.at(1, -10));
  perform _ws.ok(s, 'ta_41', _ws.code(t, 'Hello', _ws.at(1, 9), 5) = 'rate_limited_you');
  perform _ws.ok(s, 'other_ta_fine', _ws.code(t, 'Hello', _ws.at(1, 9), 1) = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S7 the text rule (the same table as staff-reply.ts; whatsapp-staff-reply.test.ts holds the API half).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S7_text'; t uuid; u constant text := 'https://hiku.example.test/book'; r record;
begin
  for r in select * from (values
    ('empty', '   ', null::text, 'empty'),
    ('nbsp_only', chr(160) || ' ' || chr(8239), null, 'empty'),
    ('max', repeat('a', 1000), null, null),
    ('max_padded', '  ' || repeat('a', 1000) || E'\n', null, null),
    ('too_long', repeat('a', 1001), null, 'too_long'),
    ('emoji_counted_once', repeat('😀', 1000), null, null),
    ('newlines_ok', E'Line one\nLine two\r\n\tindented', null, null),
    ('control', 'Hi' || chr(7), null, 'bad_characters'),
    ('bidi', 'Hi ' || chr(8238) || 'olleh', null, 'bad_characters'),
    ('https', 'See https://x.y', null, 'link_not_allowed'),
    ('www', 'See www.example', null, 'link_not_allowed'),
    ('bare', 'Go to example.com now', null, 'link_not_allowed'),
    ('bare_in', 'Visit careers.in', null, 'link_not_allowed'),
    ('bcom_ok', 'Your B.Com and M.Com degrees are fine', null, null),
    ('email', 'Mail priya@example.test', null, 'contact_in_text'),
    ('phone', 'Call 9876543210', null, 'contact_in_text'),
    ('phone_spaced', 'Call 98765 43210', null, 'contact_in_text'),
    ('phone_double_space', 'Call 98765  43210', null, 'contact_in_text'),
    ('phone_dots', 'Call 98765.43210', null, 'contact_in_text'),
    ('phone_brackets', 'Call (987) 654-3210', null, 'contact_in_text'),
    ('phone_fullwidth', 'Call ９８７６５４３２１０', null, 'contact_in_text'),
    ('link_zero_width', 'See ht' || chr(8203) || 'tps://x.y', null, 'link_not_allowed'),
    ('phone_lrm', 'Call 98765' || chr(8206) || '43210', null, 'contact_in_text'),
    ('phone_rlm', 'Call 98765' || chr(8207) || '43210', null, 'contact_in_text'),
    ('phone_alm', 'Call 98765' || chr(1564) || '43210', null, 'contact_in_text'),
    ('link_fullwidth', 'See ｗｗｗ．example', null, 'link_not_allowed'),
    ('link_dotted_capital_i', 'See w' || chr(304) || 'ki.com', null, 'link_not_allowed'),
    ('link_dotted_capital_i_upper', 'See W' || chr(304) || 'K' || chr(304) || '.COM', null, 'link_not_allowed'),
    ('dotless_i_ok', 'See w' || chr(305) || 'ki.com', null, null),
    ('link_fullwidth_domain', 'See ｗｉｋｉ．ｃｏｍ', null, 'link_not_allowed'),
    ('date_time_ok', 'Your interview is on 23.12.2026 10.30 IST', null, null),
    ('date_slash_ok', 'Slot: 23/12/2026 at 4:30 pm', null, null),
    ('iso_date_ok', 'On 2026-12-23 at 10:30', null, null),
    ('date_then_phone', 'On 23.12.2026 call 98765 43210', null, 'contact_in_text'),
    ('time_then_phone', 'At 10.30 call 9876543210', null, 'contact_in_text'),
    ('phone_pairs', 'Call 98 76 54 32 10', null, 'contact_in_text'),
    ('phone_dash', 'Call 98765-43210', null, 'contact_in_text'),
    ('range_ok', 'The band is 10000 - 20000 a month, 2024-2025 batch', null, null),
    ('book_open', 'Book here: ' || u, u, null),
    ('book_upper_ok', 'Book here: ' || upper(u), u, null),
    ('book_closed', 'Book here: ' || u, null, 'link_not_allowed'),
    ('book_other_path', 'Book here: https://hiku.example.test/booking', u, 'link_not_allowed'),
    ('book_plus_domain', 'Book here: ' || u || '.evil.com', u, 'link_not_allowed'),
    ('book_query', 'Book here: ' || u || '?ref=x', u, 'link_not_allowed'),
    ('book_sentence_end', 'Book here: ' || u || '. Thanks!', u, null),
    ('book_twice', u || ' or ' || u, u, null)
  ) x(name, txt, url, want) loop
    perform _ws.ok(s, r.name, screening_v2.whatsapp_staff_text_problem(r.txt, r.url) is not distinct from r.want,
                   coalesce(screening_v2.whatsapp_staff_text_problem(r.txt, r.url), 'null'));
  end loop;
  -- Through the send: refused, nothing stored.
  t := _ws.christy(70, _ws.at(0, -10));
  perform _ws.ok(s, 'send_link', _ws.code(t, 'See example.com', _ws.at(0)) = 'link_not_allowed');
  perform _ws.ok(s, 'send_long', _ws.code(t, repeat('b', 1001), _ws.at(0)) = 'too_long');
  perform _ws.ok(s, 'nothing_stored', _ws.staff_rows(t) = 0
                 and not exists (select 1 from screening_v2.whatsapp_staff_events where thread_id = t));
  perform _ws.ok(s, 'send_book', _ws.send(t, 'Book here: ' || u, _ws.at(0), p_url => u) ->> 'status' = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S8 the write and the signature (F4: only the Google full name's first word).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S8_write'; t uuid; v jsonb; m screening_v2.whatsapp_messages%rowtype; body text;
        e screening_v2.whatsapp_staff_events%rowtype; th screening_v2.whatsapp_threads%rowtype;
begin
  perform _ws.ok(s, 'name_priya', screening_v2.whatsapp_staff_first_name(_ws.ta(1)) = 'Priya');
  perform _ws.ok(s, 'name_email_only', screening_v2.whatsapp_staff_first_name(_ws.ta(2)) is null);
  perform _ws.ok(s, 'name_someone', screening_v2.whatsapp_staff_first_name(_ws.ta(3)) is null);
  perform _ws.ok(s, 'name_at', screening_v2.whatsapp_staff_first_name(_ws.ta(4)) is null);
  perform _ws.ok(s, 'name_null', screening_v2.whatsapp_staff_first_name(null) is null);
  perform _ws.ok(s, 'name_unknown', screening_v2.whatsapp_staff_first_name(gen_random_uuid()) is null);
  t := _ws.christy(80, _ws.at(0, -10));
  update screening_v2.whatsapp_threads set needs_team = true, chat_pending_at = _ws.at(0, -10) where id = t;
  v := _ws.send(t, '  Hi Meera, the interview is on Friday.  ', _ws.at(0));
  perform _ws.ok(s, 'ok', v ->> 'status' = 'ok' and (v ->> 'quiet_until')::timestamptz = _ws.at(0) + interval '24 hours', v::text);
  select * into m from screening_v2.whatsapp_messages where id = (v ->> 'message_id')::uuid;
  perform _ws.ok(s, 'outbox', m.purpose = 'reply' and m.reply_code = 'staff' and m.status = 'queued'
                 and m.recipient_sha256 = _ws.digest(_ws.link(t)) and m.chat_message_id is not null);
  select cm.body into body from screening_v2.whatsapp_chat_messages cm where cm.id = m.chat_message_id;
  perform _ws.ok(s, 'body', body = E'Hi Meera, the interview is on Friday.\n\n— Priya, Interview Kickstart hiring team', body);
  select * into th from screening_v2.whatsapp_threads where id = t;
  perform _ws.ok(s, 'thread', th.staff_quiet_until = _ws.at(0) + interval '24 hours' and th.staff_reply_at = _ws.at(0)
                 and th.chat_pending_at is null and not th.needs_team and th.last_activity_at = _ws.at(0));
  select * into e from screening_v2.whatsapp_staff_events where thread_id = t and action = 'staff_reply';
  perform _ws.ok(s, 'audit', e.actor_id = _ws.ta(1) and e.message_id = m.id and e.count = 1 and e.client_key is not null);
  perform _ws.ok(s, 'audit_no_text', to_jsonb(e)::text not like '%Meera%' and to_jsonb(e)::text not like '%Priya%');
  -- The generic signature: no Google name, 'Someone', a name with an @.
  t := _ws.christy(81, _ws.at(0, -10));
  v := _ws.send(t, 'Hello', _ws.at(0), 2);
  select cm.body into body from screening_v2.whatsapp_chat_messages cm
    join screening_v2.whatsapp_messages w on w.chat_message_id = cm.id where w.id = (v ->> 'message_id')::uuid;
  perform _ws.ok(s, 'generic_email', body = E'Hello\n\n— Interview Kickstart hiring team', body);
  t := _ws.christy(82, _ws.at(0, -10));
  v := _ws.send(t, 'Hello', _ws.at(0), 3);
  select cm.body into body from screening_v2.whatsapp_chat_messages cm
    join screening_v2.whatsapp_messages w on w.chat_message_id = cm.id where w.id = (v ->> 'message_id')::uuid;
  perform _ws.ok(s, 'generic_someone', body = E'Hello\n\n— Interview Kickstart hiring team', body);
  -- Lexy thread: the invite's pending turn is cleared too.
  t := _ws.lexy(83, _ws.at(0, -10));
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = _ws.at(0, -10) where thread_id = t;
  perform _ws.ok(s, 'lexy_ok', _ws.code(t, 'Hello', _ws.at(0)) = 'ok');
  perform _ws.ok(s, 'lexy_pending_cleared', (select chat_pending_at from screening_v2.whatsapp_lexy_invites where thread_id = t) is null);
  perform _ws.ok(s, 'lexy_bot', screening_v2.whatsapp_staff_reply_check(t, null, _ws.at(0)) ->> 'bot' = 'lexy');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S9 stale view (F6): anything newer than what the TA read answers stale_view.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S9_stale'; t uuid; a jsonb;
begin
  t := _ws.christy(90, _ws.at(2, -10));
  -- A bot answer queued after the panel loaded.
  perform screening_v2.whatsapp_queue_reply(t, 'chat', _ws.at(2, 1));
  perform _ws.ok(s, 'bot_answer', _ws.send(t, 'Hello', _ws.at(2, 2), p_seen => _ws.at(2)) ->> 'status' = 'stale_view');
  a := _ws.send(t, 'Hello', _ws.at(2, 2), p_seen => _ws.at(2, 1));
  perform _ws.ok(s, 'seen_it', a ->> 'status' = 'ok', a::text);
  -- Two TAs on one panel: the second, who read before the first sent, is refused.
  t := _ws.christy(91, _ws.at(2, -10));
  a := _ws.send(t, 'From Priya', _ws.at(2, 1), 1, p_seen => _ws.at(2));
  perform _ws.ok(s, 'first_ta', a ->> 'status' = 'ok');
  perform _ws.ok(s, 'second_ta', _ws.send(t, 'From Arjun', _ws.at(2, 2), 5, p_seen => _ws.at(2)) ->> 'status' = 'stale_view');
  -- The candidate wrote after the panel loaded.
  t := _ws.christy(92, _ws.at(2, -10));
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (t, 'in', 'text', 'one more thing', _ws.at(2, 1));
  perform _ws.ok(s, 'candidate_wrote', _ws.send(t, 'Hello', _ws.at(2, 2), p_seen => _ws.at(2)) ->> 'status' = 'stale_view');
  -- A skipped row is not shown on the panel and does not make it stale.
  t := _ws.christy(93, _ws.at(2, -10));
  a := jsonb_build_object('m', screening_v2.whatsapp_queue_reply(t, 'chat', _ws.at(2, 1)));
  update screening_v2.whatsapp_messages set status = 'skipped' where id = (a ->> 'm')::uuid;
  perform _ws.ok(s, 'skipped_ignored', _ws.send(t, 'Hello', _ws.at(2, 2), p_seen => _ws.at(2)) ->> 'status' = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S10 the bots stay quiet after a TA reply; STOP and buttons still act; the history labels 'team'.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S10_quiet'; t uuid; v jsonb; used integer; th screening_v2.whatsapp_threads%rowtype;
        hist jsonb; inv screening_v2.whatsapp_lexy_invites%rowtype;
begin
  -- Christy.
  t := _ws.christy(200, _ws.at(3, -10));
  perform _ws.ok(s, 'reply', _ws.code(t, 'We will call you at 4 pm.', _ws.at(3)) = 'ok');
  v := _ws.inbound(t, 'text', 'other', 'what is the salary?', _ws.at(3, 5));
  th := _ws.thr(t);
  perform _ws.ok(s, 'inbound_pending', th.chat_pending_at is not null, v::text);
  select coalesce(sum(turns), 0) into used from screening_v2.whatsapp_chat_usage;
  v := screening_v2.whatsapp_chat_claim(_ws.at(3, 6), 20, 300);
  perform _ws.ok(s, 'not_claimed', not exists (select 1 from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t), v::text);
  th := _ws.thr(t);
  perform _ws.ok(s, 'pending_cleared', th.chat_pending_at is null and th.chat_lease_until is null and th.needs_team);
  perform _ws.ok(s, 'no_turn', (select coalesce(sum(turns), 0) from screening_v2.whatsapp_chat_usage) = used and th.chat_turns_day = 0);
  perform _ws.ok(s, 'no_fallback', not exists (select 1 from screening_v2.whatsapp_messages
                                                where thread_id = t and reply_code in ('fallback', 'fallback_buttons')));
  -- A second TA reply inside the quiet clears "Needs the team" again.
  perform _ws.ok(s, 'reply_again', _ws.send(t, 'The band is in the job description.', _ws.at(3, 7)) ->> 'status' = 'ok');
  perform _ws.ok(s, 'needs_team_off', not (_ws.thr(t)).needs_team);
  -- STOP still acts while quiet.
  v := _ws.inbound(t, 'text', 'stop', 'STOP', _ws.at(3, 8));
  perform _ws.ok(s, 'stop_acts', (_ws.thr(t)).opted_out_at is not null
                 and exists (select 1 from screening_v2.whatsapp_messages where thread_id = t and reply_code = 'stop'), v::text);
  perform _ws.ok(s, 'stop_blocks_reply', _ws.send(t, 'Hello', _ws.at(3, 9), p_seen => _ws.at(3, 9)) ->> 'status' = 'opted_out');
  -- A queued staff row is failed opted_out at claim (a STOP after the reply was queued).
  t := _ws.christy(201, _ws.at(3, -10));
  perform _ws.ok(s, 'queued', _ws.code(t, 'Hello', _ws.at(3)) = 'ok');
  update screening_v2.whatsapp_threads set opted_out_at = _ws.at(3, 1) where id = t;
  perform _ws.drain_except(t);
  perform screening_v2.whatsapp_claim(_ws.at(3, 2), 50);
  perform _ws.ok(s, 'claim_opted_out', (select status || ':' || failure_code from screening_v2.whatsapp_messages
                                         where thread_id = t and reply_code = 'staff') = 'failed:opted_out');
  -- A cold "Yes" button still acts while quiet.
  t := _ws.christy(202, _ws.at(3, -10));
  update screening_v2.whatsapp_threads set lane = 'cold', question_sent_at = _ws.at(3, -60) where id = t;
  perform _ws.ok(s, 'cold_reply', _ws.code(t, 'Hello', _ws.at(3)) = 'ok');
  v := _ws.inbound(t, 'button', 'yes', 'Yes, call me', _ws.at(3, 3), 'yes');
  perform _ws.ok(s, 'yes_acts', (_ws.thr(t)).answer = 'yes', v::text || ' ' || coalesce((_ws.thr(t)).answer, 'null'));
  -- Lexy: the same.
  t := _ws.lexy(203, _ws.at(3, -10));
  perform _ws.ok(s, 'lexy_reply', _ws.code(t, 'Hello from the team', _ws.at(3)) = 'ok');
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = _ws.at(3, 5) where thread_id = t;
  v := screening_v2.whatsapp_lexy_chat_claim(_ws.at(3, 6), 20, 300);
  perform _ws.ok(s, 'lexy_not_claimed', not exists (select 1 from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t), v::text);
  select * into inv from screening_v2.whatsapp_lexy_invites where thread_id = t;
  perform _ws.ok(s, 'lexy_cleared', inv.chat_pending_at is null and inv.chat_lease_until is null and inv.chat_turns_total = 0
                 and (_ws.thr(t)).needs_team);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S11 the bot resumes: hand back; the quiet expires; the switch goes off. The history says 'team'.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S11_resume'; t uuid; v jsonb; it jsonb; ver integer;
begin
  -- Hand back.
  t := _ws.christy(210, _ws.at(5, -10));
  perform _ws.ok(s, 'reply', _ws.code(t, 'Your call is at 4 pm.', _ws.at(5)) = 'ok');
  v := screening_v2.whatsapp_staff_handback(t, _ws.ta(1), _ws.ta(1), _ws.at(5, 1));
  perform _ws.ok(s, 'handback', v ->> 'status' = 'ok' and (v ->> 'changed')::boolean, v::text);
  perform _ws.ok(s, 'handback_audited', exists (select 1 from screening_v2.whatsapp_staff_events where thread_id = t and action = 'staff_handback'));
  perform _ws.ok(s, 'handback_again', (screening_v2.whatsapp_staff_handback(t, _ws.ta(1), null, _ws.at(5, 1)) ->> 'changed')::boolean = false);
  perform _ws.ok(s, 'quiet_over', (_ws.thr(t)).staff_quiet_until is null);
  v := _ws.inbound(t, 'text', 'other', 'ok and the address?', _ws.at(5, 2));
  v := screening_v2.whatsapp_chat_claim(_ws.at(5, 3), 20, 300);
  select x into it from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t;
  perform _ws.ok(s, 'claimed', it is not null, v::text);
  -- F7: the TA's words reach the model as 'team', never as Christy's.
  perform _ws.ok(s, 'history_team', exists (select 1 from jsonb_array_elements(it -> 'chat') h
                                             where h ->> 'from' = 'team' and h ->> 'text' like 'Your call is at 4 pm.%— Priya, Interview Kickstart hiring team'),
                 (it -> 'chat')::text);
  perform _ws.ok(s, 'history_not_christy', not exists (select 1 from jsonb_array_elements(it -> 'chat') h
                                                        where h ->> 'from' = 'christy' and h ->> 'text' like 'Your call%'));
  perform _ws.ok(s, 'history_candidate', exists (select 1 from jsonb_array_elements(it -> 'chat') h
                                                  where h ->> 'from' = 'candidate' and h ->> 'text' = 'ok and the address?'));
  -- A failed staff message (the candidate never got it) is not in the model's history.
  t := _ws.christy(211, _ws.at(5, -10));
  perform _ws.ok(s, 'reply_f', _ws.code(t, 'Never delivered', _ws.at(5)) = 'ok');
  update screening_v2.whatsapp_messages set status = 'failed', failure_code = 'meta_131026' where thread_id = t and reply_code = 'staff';
  update screening_v2.whatsapp_threads set staff_quiet_until = null where id = t;
  v := _ws.inbound(t, 'text', 'other', 'hello?', _ws.at(5, 2));
  v := screening_v2.whatsapp_chat_claim(_ws.at(5, 3), 20, 300);
  select x into it from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t;
  perform _ws.ok(s, 'failed_not_in_history', it is not null and (it -> 'chat')::text not like '%Never delivered%', (it -> 'chat')::text);
  -- The quiet expires by itself after 24 hours.
  t := _ws.christy(212, _ws.at(5, -10));
  perform _ws.ok(s, 'reply_e', _ws.code(t, 'Hello', _ws.at(5)) = 'ok');
  v := _ws.inbound(t, 'text', 'other', 'next day question', _ws.at(6, 1));
  v := screening_v2.whatsapp_chat_claim(_ws.at(6, 2), 20, 300);
  perform _ws.ok(s, 'expired_claimed', exists (select 1 from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t), v::text);
  -- Lexy after hand back: the history says 'team'.
  t := _ws.lexy(213, _ws.at(5, -10));
  perform _ws.ok(s, 'lexy_reply', _ws.code(t, 'Team note for you', _ws.at(5)) = 'ok');
  perform screening_v2.whatsapp_staff_handback(t, _ws.ta(1), null, _ws.at(5, 1));
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at) values (t, 'in', 'text', 'thanks', _ws.at(5, 2));
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = _ws.at(5, 2) where thread_id = t;
  v := screening_v2.whatsapp_lexy_chat_claim(_ws.at(5, 3), 20, 300);
  select x into it from jsonb_array_elements(v -> 'items') x where (x ->> 'thread_id')::uuid = t;
  perform _ws.ok(s, 'lexy_claimed', it is not null, v::text);
  perform _ws.ok(s, 'lexy_history_team', exists (select 1 from jsonb_array_elements(it -> 'chat') h
                                                  where h ->> 'from' = 'team' and h ->> 'text' like 'Team note for you%'), (it -> 'chat')::text);
  perform _ws.ok(s, 'lexy_history_not_lexy', not exists (select 1 from jsonb_array_elements(it -> 'chat') h
                                                          where h ->> 'from' = 'lexy' and h ->> 'text' like 'Team note%'));
  -- Switch off: every quiet ends; the reply is refused 'off'; a queued staff row still goes (claimed).
  t := _ws.christy(214, _ws.at(5, -10));
  perform _ws.ok(s, 'reply_s', _ws.code(t, 'Queued before off', _ws.at(5)) = 'ok');
  perform _ws.ok(s, 'off', _ws.switch(false, _ws.at(5, 1)) = 'ok');
  perform _ws.ok(s, 'quiet_cleared', not exists (select 1 from screening_v2.whatsapp_threads where staff_quiet_until is not null));
  perform _ws.ok(s, 'refused_off', _ws.send(t, 'Hello', _ws.at(5, 2), p_seen => _ws.at(5, 2)) ->> 'status' = 'off');
  perform _ws.ok(s, 'handback_while_off', screening_v2.whatsapp_staff_handback(t, _ws.ta(1), null, _ws.at(5, 2)) ->> 'status' = 'ok');
  perform _ws.drain_except(t);
  v := screening_v2.whatsapp_claim(_ws.at(5, 3), 50);
  perform _ws.ok(s, 'queued_still_goes', exists (select 1 from jsonb_array_elements(v -> 'items') x
                                                  where (x ->> 'thread_id')::uuid = t and x ->> 'reply_code' = 'staff'), v::text);
  perform _ws.ok(s, 'on_again', _ws.switch(true, _ws.at(5, 4)) = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S12 the outbox: claim gives the words (with the signature) and no name; window closed at claim;
-- settle re-queues a transient failure; a Meta 131047 fails the row.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S12_outbox'; t uuid; v jsonb; it jsonb; m uuid;
begin
  t := _ws.christy(220, _ws.at(8, -10));
  m := (_ws.send(t, 'Your slot is confirmed.', _ws.at(8)) ->> 'message_id')::uuid;
  perform _ws.drain_except(t);
  v := screening_v2.whatsapp_claim(_ws.at(8, 1), 50);
  select x into it from jsonb_array_elements(v -> 'items') x where (x ->> 'message_id')::uuid = m;
  perform _ws.ok(s, 'claimed', it ->> 'purpose' = 'reply' and it ->> 'reply_code' = 'staff', coalesce(it::text, v::text));
  perform _ws.ok(s, 'text', it ->> 'text' = E'Your slot is confirmed.\n\n— Priya, Interview Kickstart hiring team');
  perform _ws.ok(s, 'no_name', it ->> 'name' is null);
  v := screening_v2.whatsapp_settle(m, 'failed', null, 'meta_unavailable', 'transient', _ws.at(8, 1));
  perform _ws.ok(s, 'transient_requeued', (select status from screening_v2.whatsapp_messages where id = m) = 'queued', v::text);
  perform _ws.drain_except(t);
  v := screening_v2.whatsapp_claim(_ws.at(8, 2), 50);
  v := screening_v2.whatsapp_settle(m, 'failed', null, 'meta_131047', 'recipient', _ws.at(8, 2));
  perform _ws.ok(s, 'meta_131047', (select status || ':' || failure_code from screening_v2.whatsapp_messages where id = m) = 'failed:meta_131047', v::text);
  -- The window closed between queue and claim.
  t := _ws.christy(221, _ws.at(8, -(23 * 60 + 50)));
  m := (_ws.send(t, 'Late reply', _ws.at(8)) ->> 'message_id')::uuid;
  perform _ws.drain_except(t);
  perform screening_v2.whatsapp_claim(_ws.at(8, 15), 50);
  perform _ws.ok(s, 'window_at_claim', (select status || ':' || failure_code from screening_v2.whatsapp_messages where id = m) = 'failed:window_closed');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S13 the panel view: a staff row is from 'staff' with 'by' and failure_code; bot rows unchanged; no
-- actor id leaves the database.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S13_view'; t uuid; v jsonb; x jsonb; m uuid; c uuid;
begin
  t := _ws.christy(230, _ws.at(9, -10));
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (t, 'out', 'text', 'Bot words', _ws.at(9, -5)) returning id into c;
  perform screening_v2.whatsapp_queue_reply(t, 'chat', _ws.at(9, -5), c);
  m := (_ws.send(t, 'Staff words', _ws.at(9)) ->> 'message_id')::uuid;
  update screening_v2.whatsapp_messages set status = 'failed', failure_code = 'meta_131047' where id = m;
  perform _ws.send(t, 'Generic words', _ws.at(9, 1), 2, p_seen => _ws.at(9, 1));
  v := screening_v2.whatsapp_thread_messages(t);
  select e into x from jsonb_array_elements(v) e where e ->> 'id' = m::text;
  perform _ws.ok(s, 'staff_row', x ->> 'from' = 'staff' and x ->> 'code' = 'staff' and x ->> 'kind' = 'text'
                 and x ->> 'by' = 'Priya' and x ->> 'failure_code' = 'meta_131047' and x ->> 'status' = 'failed'
                 and x ->> 'text' like 'Staff words%', coalesce(x::text, v::text));
  perform _ws.ok(s, 'once', (select count(*) from jsonb_array_elements(v) e where e ->> 'id' = m::text) = 1);
  perform _ws.ok(s, 'generic_by_null', exists (select 1 from jsonb_array_elements(v) e
                                               where e ->> 'from' = 'staff' and e ->> 'text' like 'Generic words%' and e -> 'by' = 'null'::jsonb));
  perform _ws.ok(s, 'bot_row', exists (select 1 from jsonb_array_elements(v) e
                                       where e ->> 'from' = 'christy' and e ->> 'code' = 'chat' and e ->> 'text' = 'Bot words'));
  perform _ws.ok(s, 'no_actor', v::text not like '%' || _ws.ta(1)::text || '%' and v::text not like '%' || _ws.ta(2)::text || '%');
  perform _ws.ok(s, 'conversation_view', jsonb_array_length(screening_v2.whatsapp_conversation_view(t, null) -> 'messages') = jsonb_array_length(v));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S14 (fix round SF-2) while quiet a typed message gets no fixed fallback either: the chat off, or the
-- chat limit reached today. STOP, a typed no and "Call me now" act as before; a thread that is not
-- quiet gets today's fallback unchanged (twin threads). Hand back drops a turn pending from the quiet
-- (minor 7). (Minor 5, LRM / RLM / ALM folded out of the text rule: rows phone_lrm / _rlm / _alm of S7.)
-- ═════════════════════════════════════════════════════════════════════
-- One inbound from the thread's number with the chat setting given (the real inbound path).
create function _ws.inbound_chat(p_thread uuid, p_kind text, p_class text, p_text text, p_at timestamptz,
                                 p_chat boolean)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-' || gen_random_uuid()::text), 'from_sha', _ws.digest(_ws.link(p_thread)),
    'kind', p_kind, 'class', p_class, 'text', p_text,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), p_chat, p_at);
$$;
create function _ws.replies(p_thread uuid, p_codes text[]) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages
   where thread_id = p_thread and purpose = 'reply' and reply_code = any (p_codes);
$$;

do $$
declare s constant text := 'S14_quiet_fallback'; q uuid; w uuid; v jsonb; a text; b text; inv screening_v2.whatsapp_lexy_invites%rowtype;
begin
  -- Christy, the chat off: quiet = nothing sent, needs_team; not quiet = today's fallback.
  q := _ws.christy(240, _ws.at(4, -10));
  w := _ws.christy(241, _ws.at(4, -10));
  perform _ws.ok(s, 'reply_off', _ws.code(q, 'The shift is 9 to 6, any other questions?', _ws.at(4)) = 'ok');
  update screening_v2.whatsapp_threads set needs_team = false where id in (q, w);
  v := _ws.inbound_chat(q, 'text', 'other', 'ok and is it WFH?', _ws.at(4, 5), false);
  perform _ws.ok(s, 'off_kept', v -> 'actions' ->> 'kept' = '1', v::text);
  perform _ws.ok(s, 'off_no_fallback', _ws.replies(q, array['fallback', 'fallback_buttons']) = 0);
  perform _ws.ok(s, 'off_needs_team', (_ws.thr(q)).needs_team and (_ws.thr(q)).chat_pending_at is null);
  v := _ws.inbound_chat(w, 'text', 'other', 'ok and is it WFH?', _ws.at(4, 5), false);
  perform _ws.ok(s, 'twin_off_fallback', v -> 'actions' ->> 'fallback' = '1'
                 and _ws.replies(w, array['fallback']) = 1, v::text);
  -- Christy, the chat on but its limit reached today.
  q := _ws.christy(242, _ws.at(4, -10));
  w := _ws.christy(243, _ws.at(4, -10));
  perform _ws.ok(s, 'reply_limit', _ws.code(q, 'Thanks, noted.', _ws.at(4, 1)) = 'ok');
  update screening_v2.whatsapp_threads
     set chat_limited_day = screening_v2.phone_ist_date(_ws.at(4, 6)), needs_team = false
   where id in (q, w);
  v := _ws.inbound_chat(q, 'text', 'other', 'one more question', _ws.at(4, 6), true);
  perform _ws.ok(s, 'limit_kept', v -> 'actions' ->> 'kept' = '1'
                 and _ws.replies(q, array['fallback', 'fallback_buttons']) = 0 and (_ws.thr(q)).needs_team, v::text);
  v := _ws.inbound_chat(w, 'text', 'other', 'one more question', _ws.at(4, 6), true);
  -- 0235: after the day's limit line a typed message gets nothing more that day (was the fixed fallback).
  perform _ws.ok(s, 'twin_limit_quiet', _ws.replies(w, array['fallback']) = 0 and v -> 'actions' ->> 'quiet' = '1', v::text);
  -- Quiet: a typed no still asks to confirm, STOP still stops (the chat off).
  q := _ws.christy(244, _ws.at(4, -10));
  perform _ws.ok(s, 'reply_no', _ws.code(q, 'Hello', _ws.at(4, 2)) = 'ok');
  v := _ws.inbound_chat(q, 'text', 'no', 'not interested', _ws.at(4, 7), false);
  perform _ws.ok(s, 'no_confirms', v -> 'actions' ->> 'confirm_no' = '1' and _ws.replies(q, array['confirm_no']) = 1, v::text);
  v := _ws.inbound_chat(q, 'text', 'stop', 'STOP', _ws.at(4, 8), false);
  perform _ws.ok(s, 'stop_acts', (_ws.thr(q)).opted_out_at is not null and _ws.replies(q, array['stop']) = 1, v::text);
  -- Quiet: "Call me now" reaches the tap code as on a twin that is not quiet.
  q := _ws.christy(246, _ws.at(4, -10));
  w := _ws.christy(247, _ws.at(4, -10));
  perform _ws.ok(s, 'reply_tap', _ws.code(q, 'Hello', _ws.at(4, 3)) = 'ok');
  update screening_v2.whatsapp_control set tap_on = true where control_key = 'default';
  a := screening_v2.whatsapp_apply_action(q, 'now', 'button', _ws.at(4, 9), false, false, _ws.at(4, 9));
  b := screening_v2.whatsapp_apply_action(w, 'now', 'button', _ws.at(4, 9), false, false, _ws.at(4, 9));
  update screening_v2.whatsapp_control set tap_on = false where control_key = 'default';
  perform _ws.ok(s, 'tap_acts', a = b and a not in ('kept', 'fallback'), coalesce(a, 'null') || ' / ' || coalesce(b, 'null'));
  -- Lexy, the chat off: quiet = nothing sent; not quiet = lexy_fallback.
  q := _ws.lexy(248, _ws.at(4, -10));
  w := _ws.lexy(249, _ws.at(4, -10));
  perform _ws.ok(s, 'lexy_reply', _ws.code(q, 'Hello from the team', _ws.at(4, 4)) = 'ok');
  update screening_v2.whatsapp_threads set needs_team = false where id in (q, w);
  v := _ws.inbound_chat(q, 'text', 'other', 'which day works?', _ws.at(4, 10), false);
  perform _ws.ok(s, 'lexy_kept', v -> 'actions' ->> 'kept' = '1' and _ws.replies(q, array['lexy_fallback']) = 0
                 and (_ws.thr(q)).needs_team, v::text);
  v := _ws.inbound_chat(w, 'text', 'other', 'which day works?', _ws.at(4, 10), false);
  perform _ws.ok(s, 'twin_lexy_fallback', v -> 'actions' ->> 'fallback' = '1' and _ws.replies(w, array['lexy_fallback']) = 1, v::text);
  -- Minor 7: hand back drops a turn left pending from the quiet (Christy and Lexy).
  q := _ws.christy(250, _ws.at(4, -10));
  perform _ws.ok(s, 'reply_hb', _ws.code(q, 'Hello', _ws.at(4, 5)) = 'ok');
  update screening_v2.whatsapp_threads set chat_pending_at = _ws.at(4, 11) where id = q;
  perform _ws.ok(s, 'handback', (screening_v2.whatsapp_staff_handback(q, _ws.ta(1), null, _ws.at(4, 12)) ->> 'changed')::boolean);
  perform _ws.ok(s, 'handback_drops_pending', (_ws.thr(q)).chat_pending_at is null);
  v := screening_v2.whatsapp_chat_claim(_ws.at(4, 13), 20, 300);
  perform _ws.ok(s, 'handback_not_claimed', not exists (select 1 from jsonb_array_elements(v -> 'items') x
                                                         where (x ->> 'thread_id')::uuid = q), v::text);
  q := _ws.lexy(251, _ws.at(4, -10));
  perform _ws.ok(s, 'lexy_reply_hb', _ws.code(q, 'Hello', _ws.at(4, 6)) = 'ok');
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = _ws.at(4, 11) where thread_id = q;
  perform screening_v2.whatsapp_staff_handback(q, _ws.ta(1), null, _ws.at(4, 12));
  select * into inv from screening_v2.whatsapp_lexy_invites where thread_id = q;
  perform _ws.ok(s, 'lexy_handback_drops_pending', inv.chat_pending_at is null);
end;
$$;

-- Re-review major 1: no reply context on a number with two or more threads written to in 7 days is
-- `ambiguous` (the inbound picks the newest-written thread). While ANY thread of the number is quiet it
-- gets no fixed fallback and the quiet thread is flagged; with none quiet the fallback is today's.
-- Thread p_thread's candidate gets p_as's number (the same person on two applications or two bots).
create function _ws.same_number(p_thread uuid, p_as uuid, p_out timestamptz) returns void language sql as $$
  update screening_v2.candidates
     set phone_e164 = (select k.phone_e164 from screening_v2.whatsapp_threads t
                         join screening_v2.candidates k on k.id = t.candidate_id where t.id = p_as)
   where id = (select candidate_id from screening_v2.whatsapp_threads where id = p_thread);
  update screening_v2.whatsapp_threads
     set recipient_sha256 = (select recipient_sha256 from screening_v2.whatsapp_threads where id = p_as),
         last_outbound_at = p_out
   where id = p_thread;
$$;
do $$
declare s constant text := 'S14_quiet_ambiguous'; q uuid; w uuid; v jsonb; a text;
begin
  -- The review's input: TA replies on q (the newest written), the candidate types without quoting.
  q := _ws.christy(252, _ws.at(6, -10));
  w := _ws.christy(253, _ws.at(6, -10));
  perform _ws.same_number(q, q, _ws.at(6, -30));
  perform _ws.same_number(w, q, _ws.at(6, -40));
  perform _ws.ok(s, 'reply_newest', _ws.code(q, 'The role is in the Pune office.', _ws.at(6)) = 'ok');
  update screening_v2.whatsapp_threads set needs_team = false where id in (q, w);
  v := _ws.inbound_chat(q, 'text', 'other', 'is it WFH?', _ws.at(6, 5), false);
  perform _ws.ok(s, 'text_kept', v -> 'actions' ->> 'kept' = '1', v::text);
  perform _ws.ok(s, 'text_no_fallback', _ws.replies(q, array['fallback', 'fallback_buttons']) = 0
                 and _ws.replies(w, array['fallback', 'fallback_buttons']) = 0);
  perform _ws.ok(s, 'text_needs_team', (_ws.thr(q)).needs_team);
  v := _ws.inbound_chat(q, 'media', null, null, _ws.at(6, 6), false);
  perform _ws.ok(s, 'media_kept', v -> 'actions' ->> 'kept' = '1'
                 and _ws.replies(q, array['fallback', 'fallback_buttons', 'media']) = 0, v::text);
  -- The quiet thread is the OLDER one: the message lands on the newest, still no fallback, both flagged.
  q := _ws.christy(254, _ws.at(6, -10));
  w := _ws.christy(255, _ws.at(6, -10));
  perform _ws.same_number(q, q, _ws.at(6, -30));
  perform _ws.same_number(w, q, _ws.at(6, -40));
  perform _ws.ok(s, 'reply_older', _ws.code(w, 'Hello from the team', _ws.at(6, 1)) = 'ok');
  update screening_v2.whatsapp_threads set needs_team = false where id in (q, w);
  v := _ws.inbound_chat(q, 'text', 'other', 'is it WFH?', _ws.at(6, 7), false);
  perform _ws.ok(s, 'older_kept', v -> 'actions' ->> 'kept' = '1'
                 and _ws.replies(q, array['fallback', 'fallback_buttons']) = 0
                 and _ws.replies(w, array['fallback', 'fallback_buttons']) = 0, v::text);
  perform _ws.ok(s, 'older_flagged', (_ws.thr(w)).needs_team and (_ws.thr(q)).needs_team);
  -- The twin: two threads on one number, nobody replied: today's fixed fallback, unchanged.
  q := _ws.christy(256, _ws.at(6, -10));
  w := _ws.christy(257, _ws.at(6, -10));
  perform _ws.same_number(q, q, _ws.at(6, -30));
  perform _ws.same_number(w, q, _ws.at(6, -40));
  v := _ws.inbound_chat(q, 'text', 'other', 'is it WFH?', _ws.at(6, 8), false);
  perform _ws.ok(s, 'twin_fallback', v -> 'actions' ->> 'fallback' = '1' and _ws.replies(q, array['fallback']) = 1
                 and _ws.replies(w, array['fallback', 'fallback_buttons']) = 0, v::text);
  -- Lexy: two Lexy invites on one number (the apply action as the inbound calls it with `ambiguous`).
  q := _ws.lexy(258, _ws.at(6, -10));
  w := _ws.lexy(259, _ws.at(6, -10));
  perform _ws.same_number(q, q, _ws.at(6, -30));
  perform _ws.same_number(w, q, _ws.at(6, -40));
  perform _ws.ok(s, 'lexy_reply_older', _ws.code(w, 'Hello from the team', _ws.at(6, 2)) = 'ok');
  update screening_v2.whatsapp_threads set needs_team = false where id in (q, w);
  a := screening_v2.whatsapp_lexy_apply_action(q, 'ambiguous', 'text', _ws.at(6, 9), false, false, _ws.at(6, 9));
  perform _ws.ok(s, 'lexy_kept', a = 'kept' and _ws.replies(q, array['lexy_fallback']) = 0
                 and (_ws.thr(w)).needs_team, coalesce(a, 'null'));
  q := _ws.lexy(260, _ws.at(6, -10));
  w := _ws.lexy(261, _ws.at(6, -10));
  perform _ws.same_number(q, q, _ws.at(6, -30));
  perform _ws.same_number(w, q, _ws.at(6, -40));
  a := screening_v2.whatsapp_lexy_apply_action(q, 'ambiguous', 'text', _ws.at(6, 9), false, false, _ws.at(6, 9));
  perform _ws.ok(s, 'lexy_twin_fallback', a = 'fallback' and _ws.replies(q, array['lexy_fallback']) = 1, coalesce(a, 'null'));
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _ws.result;
  raise notice 'REPORT >> whatsapp_staff_reply_assert: % checks passed', n;
end;
$$;

rollback;
