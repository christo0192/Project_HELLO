-- =====================================================================
-- 0222 Lexy on WhatsApp (M052): behaviour on real rows.
--
-- Run on a database with every migration applied (0222 twice), after whatsapp_assert.sql has passed
-- on the same chain (scripts/test-whatsapp-lexy.sh; locally the PGlite harness:
--   node run-order.mjs <repo> app/supabase/tests/whatsapp_lexy_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wl FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- Nothing is stubbed: "booked", "interviewed", the DSAR hold and the decision block are read through
-- the real 0154 person gate (r1_meet_public_person_state) from invented rows in r1_meet_bookings,
-- interview_rounds, data_subject_requests and candidates.
--
-- L1  never on; L2 every refusal code; L3 caps, reserve, priority, one per number per day, window;
-- L4  claim and settle; L5 routing and STOP; L6 Lexy actions; L7 booked; L8 reminder and expiry;
-- L9  auto (nudge, baseline, burst, worker); L10 erasure and retention; L11 posture and privacy.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wl;
create table _wl.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wl.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wl FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wl.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 10:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _wl.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T04:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _wl.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000ab'::uuid;
$$;
create function _wl.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-80' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────
create table _wl.k (k text primary key, id uuid not null);
create function _wl.k(p text) returns uuid language sql stable as $$ select id from _wl.k where k = p; $$;

with r as (
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('Inside Sales Associate', 'Work from the Pune office. Salary band 4 to 6 LPA.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'lq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id)
insert into _wl.k select 'role', r.id from r;

create function _wl.mapping(p_tag text, p_status text default 'enabled')
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values (p_tag || '-job', _wl.k('role'), _wl.actor(), p_tag || '-hc', p_tag || '-ta', p_status, 'manual',
          '2026-10-01T00:00:00Z', 'Inside Sales Associate')
  returning id into v;
  return v;
end;
$$;
insert into _wl.k values ('map', _wl.mapping('wl'));

-- A candidate and one application. n: a small number that makes the ids and the mobile unique.
-- p_phone: '' = the default mobile for n, null = none.
create function _wl.person(p_n integer, p_phone text default '', p_map uuid default null)
returns uuid language plpgsql as $$
declare c uuid; l uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (_wl.k('role'), 'Rohan Test' || p_n, 'rohan' || p_n || '@example.test',
          case when p_phone = '' then '+9198765' || lpad(p_n::text, 5, '0') else p_phone end, true)
  returning id into c;
  l := _wl.app(p_n, 1, c, p_map);
  return l;
end;
$$;

-- Another application (p_k) of candidate c; Ashby ids are UUID-shaped.
create function _wl.app(p_n integer, p_k integer, p_cand uuid, p_map uuid default null)
returns uuid language plpgsql as $$
declare l uuid;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values (_wl.uid(10 + p_k, p_n)::text, _wl.uid(30, p_n)::text, 'wl-job', coalesce(p_map, _wl.k('map')),
          repeat('w', 64), p_cand, '2026-10-30T00:00:00Z')
  returning id into l;
  return l;
end;
$$;

-- A sales R1 round of a candidate (0117 / 0142 shape), and a live Meet booking on it.
create function _wl.round(p_cand uuid, p_status text, p_expires timestamptz)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.interview_rounds
    (candidate_id, role_id, link_token_digest, expires_at, created_by, status, channel)
  values (p_cand, _wl.k('role'), screening_v2.sha256_hex('wl-round-' || gen_random_uuid()::text), p_expires,
          _wl.actor(), p_status, 'meet')
  returning id into v;
  return v;
end;
$$;
create function _wl.booking(p_cand uuid, p_n integer)
returns uuid language plpgsql as $$
declare v uuid; r uuid;
begin
  r := _wl.round(p_cand, 'invited', _wl.at(60));
  insert into screening_v2.r1_meet_bookings
    (ashby_interview_event_id, ashby_schedule_id, ashby_application_id, ashby_scheduled_by_user_id,
     candidate_id, round_id, objective_profile, status, reason, meet_url, start_at, end_at)
  values (_wl.uid(60, p_n), _wl.uid(61, p_n)::text, _wl.uid(62, p_n)::text, _wl.uid(63, 1)::text,
          p_cand, r, 'r1_dex_sales', 'pending', 'eligible', 'https://meet.google.com/abc-defg-hij',
          _wl.at(18), _wl.at(18, 45))
  returning id into v;
  return v;
end;
$$;

create function _wl.cand(p_link uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.ashby_application_links where id = p_link;
$$;
create function _wl.app_id(p_link uuid) returns text language sql stable as $$
  select external_application_id from screening_v2.ashby_application_links where id = p_link;
$$;
create function _wl.digest(p_link uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.ashby_application_links l
    join screening_v2.candidates k on k.id = l.candidate_id where l.id = p_link;
$$;
create function _wl.inv(p_link uuid) returns screening_v2.whatsapp_lexy_invites language sql stable as $$
  select * from screening_v2.whatsapp_lexy_invites where application_link_id = p_link;
$$;
create function _wl.state(p_link uuid, p_now timestamptz) returns text language sql stable as $$
  select screening_v2.whatsapp_lexy_state((_wl.inv(p_link)).id, p_now);
$$;

-- One manual request for one link: the item's result or 'refused:<code>'.
create function _wl.req(p_link uuid, p_now timestamptz, p_public boolean default true, p_source text default 'manual')
returns text language plpgsql as $$
declare v jsonb;
begin
  v := screening_v2.whatsapp_lexy_request(jsonb_build_array(jsonb_build_object('application_link_id', p_link)),
                                          p_source, _wl.actor(), p_public, p_now);
  if v ->> 'status' <> 'ok' then
    return 'status:' || (v ->> 'status');
  end if;
  return (v -> 'items' -> 0 ->> 'result') || coalesce(':' || (v -> 'items' -> 0 ->> 'code'), '');
end;
$$;

create function _wl.ver() returns integer language sql stable as $$
  select version from screening_v2.whatsapp_control where control_key = 'default';
$$;
create function _wl.switch(p_switch text, p_on boolean, p_now timestamptz) returns text language sql as $$
  select screening_v2.set_whatsapp_lexy_switch(p_switch, p_on, _wl.ver(), _wl.actor(), p_now) ->> 'status';
$$;
create function _wl.plan(p_now timestamptz, p_total integer default 200, p_reserve integer default 100,
                         p_lexy integer default 100, p_reminders boolean default false)
returns jsonb language sql as $$
  select screening_v2.whatsapp_lexy_plan(p_now, p_total, p_reserve, p_lexy, 20, true, p_reminders);
$$;
-- The queued Lexy first messages of a link's thread.
create function _wl.firsts(p_link uuid, p_status text default null) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
   where m.thread_id = (_wl.inv(p_link)).thread_id and m.purpose in ('lexy_invite', 'lexy_reminder')
     and (p_status is null or m.status = p_status);
$$;
create function _wl.replies(p_link uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(m.reply_code order by m.created_at, m.id), '{}') from screening_v2.whatsapp_messages m
   where m.thread_id = (_wl.inv(p_link)).thread_id and m.purpose = 'reply';
$$;
-- Claim everything due and settle every Lexy first message with p_outcome.
create function _wl.send(p_now timestamptz, p_outcome text default 'sent', p_kind text default null,
                         p_code text default null)
returns jsonb language plpgsql as $$
declare v jsonb; it jsonb; n integer := 0;
begin
  v := screening_v2.whatsapp_claim(p_now, 50);
  for it in select * from jsonb_array_elements(v -> 'items') loop
    if it ->> 'purpose' in ('lexy_invite', 'lexy_reminder') then
      perform screening_v2.whatsapp_settle((it ->> 'message_id')::uuid, p_outcome,
        case when p_outcome = 'sent' then screening_v2.sha256_hex('wamid-' || (it ->> 'message_id')) end,
        p_code, p_kind, p_now);
    else
      perform screening_v2.whatsapp_settle((it ->> 'message_id')::uuid, 'sent',
        screening_v2.sha256_hex('wamid-' || (it ->> 'message_id')), null, null, p_now);
    end if;
    n := n + 1;
  end loop;
  return v;
end;
$$;
-- One inbound message from a link's number.
create function _wl.inbound(p_link uuid, p_kind text, p_class text, p_text text, p_at timestamptz,
                            p_choice text default null, p_hint uuid default null, p_ctx text default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in-' || gen_random_uuid()::text), 'from_sha', _wl.digest(p_link),
    'kind', p_kind, 'class', p_class, 'text', p_text, 'choice', p_choice, 'label', p_choice,
    'thread_hint', p_hint, 'context_sha', p_ctx,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), true, p_at);
$$;
create function _wl.reset() returns void language sql as $$
  update screening_v2.whatsapp_control
     set lexy_manual_on = false, lexy_auto_on = false, lexy_auto_on_at = null, lexy_auto_held_at = null,
         lexy_auto_held_reason = null, lexy_test_digests = '{}', paused_at = null, pause_reason = null,
         warm_on = false, cold_on = false, tests_on = false
   where control_key = 'default';
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L1 never on.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L1_never_on'; l uuid; v jsonb; c screening_v2.whatsapp_control%rowtype;
begin
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wl.ok(s, 'defaults_off', not c.lexy_manual_on and not c.lexy_auto_on and c.lexy_auto_on_at is null
                 and cardinality(c.lexy_test_digests) = 0 and c.lexy_ever_on_at is null);
  l := _wl.person(1);
  perform _wl.ok(s, 'manual_refused', _wl.req(l, _wl.at(0)) = 'refused:lexy_off', _wl.req(l, _wl.at(0)));
  perform _wl.ok(s, 'no_invite_row', _wl.inv(l) is null);
  perform _wl.ok(s, 'request_audited', exists (select 1 from screening_v2.whatsapp_staff_events
                                                where action = 'invite' and count = 0));
  v := _wl.plan(_wl.at(0));
  perform _wl.ok(s, 'plan_nothing', (v ->> 'invites_queued')::integer = 0 and (v ->> 'reminders_queued')::integer = 0, v::text);
  perform _wl.ok(s, 'nudge_off', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(l), 'wl-r1', _wl.at(0)) ->> 'result' = 'off');
  perform _wl.ok(s, 'auto_claim_empty', jsonb_array_length(screening_v2.whatsapp_lexy_auto_claim(_wl.at(0), 10) -> 'items') = 0);
  perform _wl.ok(s, 'no_lexy_rows', not exists (select 1 from screening_v2.whatsapp_lexy_invites)
                 and not exists (select 1 from screening_v2.whatsapp_threads where lane = 'lexy'));
  perform _wl.ok(s, 'check_says_off', screening_v2.whatsapp_lexy_check(l, true, _wl.at(0)) = 'lexy_off');
  perform _wl.ok(s, 'invalid_request', screening_v2.whatsapp_lexy_request('[]'::jsonb, 'manual', null, true, _wl.at(0)) ->> 'status' = 'invalid_request');
  perform _wl.ok(s, 'source_closed', screening_v2.whatsapp_lexy_request(jsonb_build_array(jsonb_build_object('application_link_id', l)),
                 'auto_r1', null, true, _wl.at(0)) ->> 'status' = 'invalid_request');
  -- The switch: compare-and-set, audited.
  perform _wl.ok(s, 'version_conflict', screening_v2.set_whatsapp_lexy_switch('lexy_manual', true, _wl.ver() - 1, null, _wl.at(0)) ->> 'status' = 'version_conflict');
  perform _wl.ok(s, 'switch_on', _wl.switch('lexy_manual', true, _wl.at(0)) = 'ok');
  perform _wl.ok(s, 'switch_audited', exists (select 1 from screening_v2.whatsapp_control_events
                                               where switch_name = 'lexy_manual' and turned_on));
  perform _wl.ok(s, 'switch_off', _wl.switch('lexy_manual', false, _wl.at(0)) = 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L2 every refusal code (manual on, public booking on).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L2_refusals'; l uuid; l2 uuid; m uuid; c uuid; v jsonb;
begin
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(0));
  perform _wl.ok(s, 'not_found', _wl.req(gen_random_uuid(), _wl.at(0)) = 'refused:not_found');
  l := _wl.person(2);
  update screening_v2.whatsapp_control set paused_at = _wl.at(0), pause_reason = 'operator' where control_key = 'default';
  perform _wl.ok(s, 'paused', _wl.req(l, _wl.at(0)) = 'refused:paused');
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  perform _wl.ok(s, 'public_booking_off', _wl.req(l, _wl.at(0), false) = 'refused:public_booking_off');
  l := _wl.person(3, null);
  perform _wl.ok(s, 'no_mobile', _wl.req(l, _wl.at(0)) = 'refused:no_mobile');
  l := _wl.person(4, '+919876500004x');
  update screening_v2.candidates set phone_e164 = '+15551234567' where id = _wl.cand(l);
  perform _wl.ok(s, 'not_indian_mobile', _wl.req(l, _wl.at(0)) = 'refused:no_mobile');
  l := _wl.person(5);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, opted_out_at,
                                             last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(l), 'warm', _wl.digest(l), _wl.at(-1), _wl.at(-1), _wl.at(-1), _wl.at(-1));
  perform _wl.ok(s, 'opted_out', _wl.req(l, _wl.at(0)) = 'refused:opted_out');
  l := _wl.person(6);
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_wl.cand(l), _wl.digest(l), 'candidate_opt_out', 'candidate');
  perform _wl.ok(s, 'do_not_call', _wl.req(l, _wl.at(0)) = 'refused:do_not_call');
  l := _wl.person(7);
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_wl.cand(l), 'delete', 'pending', _wl.actor());
  perform _wl.ok(s, 'dsar_hold', _wl.req(l, _wl.at(0)) = 'refused:dsar_hold');
  l := _wl.person(8);
  update screening_v2.candidates set decision_use_blocked_at = _wl.at(-1) where id = _wl.cand(l);
  perform _wl.ok(s, 'candidate_ineligible', _wl.req(l, _wl.at(0)) = 'refused:candidate_ineligible');
  l := _wl.person(9);
  perform _wl.booking(_wl.cand(l), 9);
  perform _wl.ok(s, 'already_booked', _wl.req(l, _wl.at(0)) = 'refused:already_booked');
  l := _wl.person(10);
  perform _wl.round(_wl.cand(l), 'completed', _wl.at(-1));
  perform _wl.ok(s, 'r1_completed', _wl.req(l, _wl.at(0)) = 'refused:r1_completed');
  l := _wl.person(11);
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = l;
  perform _wl.ok(s, 'application_closed', _wl.req(l, _wl.at(0)) = 'refused:application_closed');
  m := _wl.mapping('wl-paused', 'paused');
  l := _wl.person(12, '', m);
  perform _wl.ok(s, 'job_not_mapped', _wl.req(l, _wl.at(0)) = 'refused:job_not_mapped');
  l := _wl.person(13);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (l, _wl.cand(l), _wl.k('role'), 'eligible', 1, _wl.at(-1));
  -- Christy busy: the request is kept and waits (F6; L12b has the rest).
  perform _wl.ok(s, 'christy_in_progress_waits', _wl.req(l, _wl.at(0)) = 'waiting:christy_in_progress');
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wl.at(0) where application_link_id = l;
  -- One invite per application; one open invite per person.
  perform _wl.ok(s, 'same_application_exists', _wl.req(l, _wl.at(0)) = 'exists');
  l2 := _wl.app(13, 2, _wl.cand(l));
  perform _wl.ok(s, 'second_application_invite_exists', _wl.req(l2, _wl.at(0)) = 'refused:invite_exists');
  -- A refused request keeps no row: it can be asked again after the cause is gone.
  l := _wl.person(14);
  perform _wl.switch('lexy_manual', false, _wl.at(0));
  perform _wl.ok(s, 'off_refused', _wl.req(l, _wl.at(0)) = 'refused:lexy_off');
  -- Test mode: with the switch off, a test number alone may be invited.
  perform _wl.ok(s, 'test_number_bad', screening_v2.whatsapp_lexy_test_number('add', '+919876500014', _wl.ver(), null, _wl.at(0)) ->> 'status' = 'invalid_request');
  v := screening_v2.whatsapp_lexy_test_number('add', _wl.digest(l), _wl.ver(), _wl.actor(), _wl.at(0));
  perform _wl.ok(s, 'test_number_add', v ->> 'status' = 'ok' and (v ->> 'count')::integer = 1, v::text);
  perform _wl.ok(s, 'test_number_queued', _wl.req(l, _wl.at(0)) = 'queued');
  perform _wl.ok(s, 'test_number_other_still_off', _wl.req(_wl.person(15), _wl.at(0)) = 'refused:lexy_off');
  -- Bulk answers per item and audits the count.
  perform _wl.switch('lexy_manual', true, _wl.at(0));
  v := screening_v2.whatsapp_lexy_request(jsonb_build_array(
         jsonb_build_object('application_link_id', _wl.person(16)),
         jsonb_build_object('ashby_application_id', _wl.uid(11, 15)::text),
         jsonb_build_object('x', 1)), 'bulk', _wl.actor(), true, _wl.at(0));
  perform _wl.ok(s, 'bulk_items', v -> 'items' -> 0 ->> 'result' = 'queued' and v -> 'items' -> 1 ->> 'result' = 'queued'
                 and v -> 'items' -> 2 ->> 'code' = 'invalid_item', v::text);
  perform _wl.ok(s, 'bulk_audit', (select count(*) from screening_v2.whatsapp_staff_events
                                     where action = 'invite_bulk' and count = 1 and invite_id is not null) = 2);
  perform _wl.ok(s, 'thread_keyed_by_invite', (select t.application_link_id = i.id and t.lane = 'lexy'
                                               from screening_v2.whatsapp_lexy_invites i
                                               join screening_v2.whatsapp_threads t on t.id = i.thread_id
                                              where i.application_link_id = l));
  perform _wl.ok(s, 'title_snapshot', (_wl.inv(l)).job_title = 'Inside Sales Associate');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L3 caps, reserve, priority, one first message per number per day, window.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L3_plan'; a uuid; b uuid; c uuid; v jsonb; m uuid;
begin
  -- Settle everything L2 queued, out of the way: closed invites.
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(0) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(0));
  a := _wl.person(20); b := _wl.person(21); c := _wl.person(22);
  perform _wl.req(a, _wl.at(1)); perform _wl.req(b, _wl.at(1, 1));
  -- Auto invite for c (a resolved one), requested before a and b: manual still goes first.
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
                                                  requested_at, job_title, job_mapping_id, created_at, updated_at)
  values (_wl.app_id(c), c, _wl.cand(c), 'auto_r1', _wl.at(0, 1), 'Inside Sales Associate', _wl.k('map'), _wl.at(0, 1), _wl.at(0, 1));
  perform screening_v2.whatsapp_lexy_open_thread((_wl.inv(c)).id, _wl.at(0, 1));
  -- Window: 20:30 IST plans nothing.
  v := _wl.plan(_wl.at(1, 625));
  perform _wl.ok(s, 'window_closed', (v ->> 'invites_queued')::integer = 0 and v -> 'skipped' ? 'window', v::text);
  -- Public booking off plans nothing.
  v := screening_v2.whatsapp_lexy_plan(_wl.at(1, 10), 200, 100, 100, 20, false, false);
  perform _wl.ok(s, 'public_off', (v ->> 'invites_queued')::integer = 0 and v -> 'skipped' ? 'public_booking_off', v::text);
  -- Lexy cap 1: the manual one goes, auto waits (auto switch off anyway).
  v := _wl.plan(_wl.at(1, 10), 200, 100, 1);
  perform _wl.ok(s, 'lexy_cap_one', (v ->> 'invites_queued')::integer = 1 and _wl.firsts(a, 'queued') = 1 and _wl.firsts(b) = 0, v::text);
  perform _wl.ok(s, 'cap_skip_counted', (v -> 'skipped' ->> 'daily_cap')::integer >= 1, v::text);
  -- Total cap with a Christy lane on: reserve 100 of 102 leaves Lexy 1 more (one Lexy already today).
  update screening_v2.whatsapp_control set warm_on = true where control_key = 'default';
  v := _wl.plan(_wl.at(1, 11), 102, 100, 100);
  perform _wl.ok(s, 'reserve_held', (v ->> 'invites_queued')::integer = 1 and _wl.firsts(b) = 1, v::text);
  v := _wl.plan(_wl.at(1, 12), 102, 100, 100);
  perform _wl.ok(s, 'reserve_full', (v ->> 'invites_queued')::integer = 0, v::text);
  update screening_v2.whatsapp_control set warm_on = false where control_key = 'default';
  -- Auto invite: only with lexy_auto on.
  v := _wl.plan(_wl.at(1, 13));
  -- (Rows whose switch is off are not even scanned: minor 8, L12e.)
  perform _wl.ok(s, 'auto_needs_auto_switch', _wl.firsts(c) = 0 and not (v -> 'skipped' ? 'lexy_off'), v::text);
  update screening_v2.whatsapp_control set lexy_auto_on = true, lexy_auto_on_at = _wl.at(0) where control_key = 'default';
  -- One first message per number per IST day across both bots: a Christy notice today blocks it.
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(c), 'warm', _wl.digest(c), _wl.at(1), _wl.at(1), _wl.at(1)) returning id into m;
  insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256, ist_date, created_at, status_at)
  values (m, gen_random_uuid(), 1, 'warm_notice', 'sent', _wl.digest(c), screening_v2.phone_ist_date(_wl.at(1)), _wl.at(1), _wl.at(1));
  v := _wl.plan(_wl.at(1, 14));
  perform _wl.ok(s, 'person_day_across_bots', _wl.firsts(c) = 0 and v -> 'skipped' ? 'person_day', v::text);
  v := _wl.plan(_wl.at(2, 0));
  perform _wl.ok(s, 'next_day_goes', _wl.firsts(c) = 1, v::text);
  perform _wl.ok(s, 'lexy_first_today', screening_v2.whatsapp_lexy_first_today(_wl.at(2, 0)) = 1);
  -- The database guard: a second live Lexy first message to one number on one IST day is refused.
  begin
    insert into screening_v2.whatsapp_messages (thread_id, purpose, status, recipient_sha256, ist_date, created_at, status_at)
    values ((_wl.inv(c)).thread_id, 'lexy_reminder', 'queued', _wl.digest(c), screening_v2.phone_ist_date(_wl.at(2)), _wl.at(2), _wl.at(2));
    perform _wl.ok(s, 'unique_guard', false);
  exception when unique_violation then
    perform _wl.ok(s, 'unique_guard', true);
  end;
  -- Paused plans nothing.
  update screening_v2.whatsapp_control set paused_at = _wl.at(2), pause_reason = 'operator' where control_key = 'default';
  perform _wl.ok(s, 'paused', (_wl.plan(_wl.at(2, 5)) ->> 'paused')::boolean);
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L4 claim and settle.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L4_send'; a uuid; b uuid; c uuid; d uuid; v jsonb; it jsonb; mid uuid;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(3) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(3));
  a := _wl.person(40); b := _wl.person(41); c := _wl.person(42); d := _wl.person(43);
  perform _wl.req(a, _wl.at(3)); perform _wl.req(b, _wl.at(3)); perform _wl.req(c, _wl.at(3)); perform _wl.req(d, _wl.at(3));
  perform _wl.plan(_wl.at(3, 1));
  -- (Paused: a Lexy first message is failed `paused`, never left queued: L12a.)
  -- d's application closed in the meantime: refused at claim and the invite closed.
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = d;
  v := screening_v2.whatsapp_claim(_wl.at(3, 3), 50);
  perform _wl.ok(s, 'claimed_three', jsonb_array_length(v -> 'items') = 3, v::text);
  select x into it from jsonb_array_elements(v -> 'items') x where x ->> 'invite_id' = (_wl.inv(a)).id::text;
  perform _wl.ok(s, 'item_shape', it ->> 'lane' = 'lexy' and it ->> 'purpose' = 'lexy_invite' and it ->> 'name' = 'Rohan Test40'
                 and it ->> 'job_title' = 'Inside Sales Associate' and it ->> 'ashby_application_id' = _wl.app_id(a)
                 and it ->> 'phone_e164' = '+919876500040' and it ->> 'reply_code' is null, it::text);
  perform _wl.ok(s, 'closed_refused_at_claim', _wl.firsts(d, 'failed') = 1 and (_wl.inv(d)).closed_reason = 'application_closed');
  -- a sent, b unknown, c recipient failure.
  for it in select * from jsonb_array_elements(v -> 'items') loop
    mid := (it ->> 'message_id')::uuid;
    if it ->> 'invite_id' = (_wl.inv(a)).id::text then
      perform _wl.ok(s, 'settle_sent', screening_v2.whatsapp_settle(mid, 'sent', screening_v2.sha256_hex('wamid-a'), null, null, _wl.at(3, 4)) ->> 'state' = 'sent');
    elsif it ->> 'invite_id' = (_wl.inv(b)).id::text then
      perform _wl.ok(s, 'settle_unknown', screening_v2.whatsapp_settle(mid, 'unknown', null, 'timeout', null, _wl.at(3, 4)) ->> 'state' = 'unknown');
    else
      perform _wl.ok(s, 'settle_recipient', screening_v2.whatsapp_settle(mid, 'failed', null, 'meta_131026', 'recipient', _wl.at(3, 4)) ->> 'state' = 'failed');
    end if;
  end loop;
  perform _wl.ok(s, 'invited', _wl.state(a, _wl.at(3, 5)) = 'invited' and (_wl.inv(a)).invite_sent_at = _wl.at(3, 4));
  perform _wl.ok(s, 'unknown_counts_sent', (_wl.inv(b)).invite_sent_at is not null and _wl.firsts(b, 'unknown') = 1);
  perform _wl.ok(s, 'undeliverable', _wl.state(c, _wl.at(3, 5)) = 'undeliverable');
  -- Never again: the planner and the claim send nothing more today or tomorrow.
  perform _wl.plan(_wl.at(3, 6)); perform _wl.plan(_wl.at(4, 6));
  perform _wl.ok(s, 'no_second_invite', _wl.firsts(a) = 1 and _wl.firsts(b) = 1 and _wl.firsts(c) = 1);
  -- Transient: queued again within 10 minutes, then meta_unavailable; the next IST day tries again.
  a := _wl.person(44);
  perform _wl.req(a, _wl.at(5)); perform _wl.plan(_wl.at(5, 1));
  perform _wl.send(_wl.at(5, 2), 'failed', 'transient', 'http_503');
  perform _wl.ok(s, 'transient_requeued', _wl.firsts(a, 'queued') = 1);
  perform _wl.send(_wl.at(5, 4), 'failed', 'transient', 'http_503');
  perform _wl.send(_wl.at(5, 7), 'failed', 'transient', 'http_503');
  perform _wl.ok(s, 'transient_gives_up', _wl.firsts(a, 'failed') = 1, (select string_agg(status || ':' || coalesce(failure_code,''), ',') from screening_v2.whatsapp_messages where thread_id = (_wl.inv(a)).thread_id));
  perform _wl.plan(_wl.at(5, 30));
  perform _wl.ok(s, 'not_again_same_day', _wl.firsts(a) = 1);
  perform _wl.plan(_wl.at(6, 0));
  perform _wl.ok(s, 'again_next_day', _wl.firsts(a, 'queued') = 1);
  -- Account failure pauses everything (0216's rule).
  perform _wl.send(_wl.at(6, 1), 'failed', 'account', 'meta_131031');
  perform _wl.ok(s, 'account_pauses', (select paused_at is not null and pause_reason = 'meta_131031'
                                         from screening_v2.whatsapp_control where control_key = 'default'));
  perform _wl.ok(s, 'account_invite_open', (_wl.inv(a)).closed_at is null);
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  -- The Ashby pre-flight refuses: message failed, invite refused with the code.
  a := _wl.person(45);
  perform _wl.req(a, _wl.at(7)); perform _wl.plan(_wl.at(7, 1));
  v := screening_v2.whatsapp_claim(_wl.at(7, 2), 50);
  select x into it from jsonb_array_elements(v -> 'items') x where x ->> 'invite_id' = (_wl.inv(a)).id::text;
  perform _wl.ok(s, 'preflight_refuse', screening_v2.whatsapp_lexy_preflight_refuse((it ->> 'message_id')::uuid,
                 'not_active', _wl.at(7, 3)) ->> 'status' = 'ok', v::text);
  perform _wl.ok(s, 'preflight_closed', (_wl.inv(a)).closed_reason = 'refused' and (_wl.inv(a)).refused_code = 'not_active'
                 and _wl.firsts(a, 'failed') = 1);
  -- A Lexy invite still sending for 5 minutes: 0216 marks it unknown, Lexy counts it as sent.
  a := _wl.person(46);
  perform _wl.req(a, _wl.at(8)); perform _wl.plan(_wl.at(8, 1));
  perform screening_v2.whatsapp_claim(_wl.at(8, 2), 50);
  perform screening_v2.whatsapp_reconcile(_wl.at(8, 10), 200);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(8, 10), 200);
  perform _wl.ok(s, 'crash_unknown_counts', _wl.firsts(a, 'unknown') = 1 and (_wl.inv(a)).invite_sent_at = _wl.at(8, 2));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L5 routing and STOP.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L5_routing'; l uuid; w uuid; ct uuid; v jsonb; lt uuid; e uuid; n integer;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(9) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(9));
  -- Christy screened this person (a finished warm cycle) on application 1; Lexy invites application 2.
  l := _wl.person(50);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, terminal_at, updated_at)
  values (l, _wl.cand(l), _wl.k('role'), 'completed', 1, _wl.at(8), _wl.at(8)) returning id into e;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at,
                                             last_activity_at, created_at, updated_at)
  values (l, _wl.cand(l), 'warm', _wl.digest(l), _wl.at(8), _wl.at(8), _wl.at(8), _wl.at(8)) returning id into w;
  ct := _wl.app(50, 2, _wl.cand(l));
  perform _wl.ok(s, 'invited', _wl.req(ct, _wl.at(9)) = 'queued');
  perform _wl.plan(_wl.at(9, 1)); perform _wl.send(_wl.at(9, 2));
  lt := (_wl.inv(ct)).thread_id;
  perform _wl.ok(s, 'christy_closed_lexy_open', not screening_v2.whatsapp_thread_open(w, _wl.at(9, 3))
                 and screening_v2.whatsapp_thread_open(lt, _wl.at(9, 3)));
  v := _wl.inbound(ct, 'text', 'other', 'how do I book?', _wl.at(9, 3));
  perform _wl.ok(s, 'to_lexy', (v -> 'actions' ->> 'chat')::integer = 1
                 and exists (select 1 from screening_v2.whatsapp_chat_messages where thread_id = lt and body = 'how do I book?'), v::text);
  perform _wl.ok(s, 'lexy_chat_pending', (_wl.inv(ct)).chat_pending_at is not null);
  perform _wl.ok(s, 'christy_untouched', (select last_inbound_at is null and not needs_team from screening_v2.whatsapp_threads where id = w));
  -- Both open (a Christy confirmation waits): 0216's ambiguous answer stays.
  update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = _wl.at(9) where id = w;
  v := _wl.inbound(ct, 'text', 'other', 'hello?', _wl.at(9, 4));
  perform _wl.ok(s, 'both_open_ambiguous', v -> 'actions' ? 'fallback' and (select needs_team from screening_v2.whatsapp_threads where id = lt), v::text);
  -- A quoted reply and a button go to their own thread exactly.
  v := _wl.inbound(ct, 'text', 'other', 'quoted', _wl.at(9, 5), null, null,
                   (select provider_sha256 from screening_v2.whatsapp_messages where thread_id = lt and purpose = 'lexy_invite'));
  perform _wl.ok(s, 'context_exact', exists (select 1 from screening_v2.whatsapp_chat_messages where thread_id = lt and body = 'quoted'), v::text);
  v := _wl.inbound(ct, 'button', null, null, _wl.at(9, 6), 'keep', lt);
  perform _wl.ok(s, 'button_exact', v -> 'actions' ? 'link', v::text);
  update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = w;
  -- A Christy-only number with several threads keeps 0216's answer (the hunk does nothing).
  perform _wl.ok(s, 'christy_only_untouched', screening_v2.whatsapp_route_open_thread(screening_v2.sha256_hex('+919800000000'), _wl.at(9)) is null);
  -- STOP inside a longer message on Lexy: the Lexy confirmation; 48 hours unanswered: stopped, no do-not-call.
  v := _wl.inbound(ct, 'text', 'stop_maybe', 'please stop sending these', _wl.at(9, 7));
  perform _wl.ok(s, 'stop_maybe_confirm', v -> 'actions' ? 'stop_maybe'
                 and 'lexy_confirm_stop' = any (_wl.replies(ct)), v::text);
  perform screening_v2.whatsapp_reconcile(_wl.at(11, 8), 200);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(11, 8), 200);
  perform _wl.ok(s, 'stop_maybe_expired_stopped', _wl.state(ct, _wl.at(11, 9)) = 'stopped');
  perform _wl.ok(s, 'stop_maybe_no_dnc', not exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = _wl.digest(l)));
  -- A whole-message STOP on another person's Lexy thread: every thread of the number opted out, do-not-call, one reply.
  l := _wl.person(51);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at,
                                             last_activity_at, created_at, updated_at)
  values (l, _wl.cand(l), 'warm', _wl.digest(l), _wl.at(11), _wl.at(11), _wl.at(11), _wl.at(11)) returning id into w;
  ct := _wl.app(51, 2, _wl.cand(l));
  perform _wl.req(ct, _wl.at(12)); perform _wl.plan(_wl.at(12, 1)); perform _wl.send(_wl.at(12, 2));
  v := _wl.inbound(ct, 'text', 'stop', 'STOP', _wl.at(12, 3));
  perform _wl.ok(s, 'stop_line_wide', (select bool_and(opted_out_at is not null) from screening_v2.whatsapp_threads
                                       where recipient_sha256 = _wl.digest(l)), v::text);
  perform _wl.ok(s, 'stop_dnc', exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = _wl.digest(l)));
  select count(*) into n from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.recipient_sha256 = _wl.digest(l) and m.reply_code = 'stop';
  perform _wl.ok(s, 'stop_one_reply', n = 1, n::text);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(12, 4), 200);
  perform _wl.ok(s, 'stop_invite_stopped', (_wl.inv(ct)).closed_reason = 'stopped');
  -- Nothing more after STOP: a typed message gets no reply.
  v := _wl.inbound(ct, 'text', 'other', 'hi again', _wl.at(12, 5));
  perform _wl.ok(s, 'after_stop_silent', v -> 'actions' ? 'opted_out', v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L6 Lexy actions, chat on and off, limits.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L6_actions'; l uuid; t uuid; v jsonb; i integer; x jsonb;
begin
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(13));
  l := _wl.person(60);
  perform _wl.req(l, _wl.at(13)); perform _wl.plan(_wl.at(13, 1)); perform _wl.send(_wl.at(13, 2));
  t := (_wl.inv(l)).thread_id;
  v := _wl.inbound(l, 'text', 'no', 'no', _wl.at(13, 3));
  perform _wl.ok(s, 'typed_no_asks', v -> 'actions' ? 'confirm_no' and (_wl.inv(l)).closed_at is null
                 and _wl.replies(l) = array['lexy_confirm_no'], v::text);
  v := _wl.inbound(l, 'button', null, null, _wl.at(13, 4), 'keep', t);
  perform _wl.ok(s, 'keep_sends_link', v -> 'actions' ? 'link' and (_wl.inv(l)).link_sent_at is not null
                 and (select pending_confirm is null from screening_v2.whatsapp_threads where id = t), v::text);
  -- A typed yes one minute after the link: the chat answers, the link is not sent again (F8; L12c).
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(13, 5));
  perform _wl.ok(s, 'yes_after_link_chat', v -> 'actions' ? 'chat', v::text);
  v := _wl.inbound(l, 'media', null, null, _wl.at(13, 6));
  v := _wl.inbound(l, 'media', null, null, _wl.at(13, 7));
  perform _wl.ok(s, 'media_once_a_day', (select count(*) from unnest(_wl.replies(l)) r where r = 'media') = 1);
  -- Chat off (the API flag): the fixed reply.
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
         'mid_sha', screening_v2.sha256_hex('chat-off'), 'from_sha', _wl.digest(l), 'kind', 'text', 'class', 'other',
         'text', 'what is the salary?', 'at', to_char(_wl.at(13, 8) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))),
         false, _wl.at(13, 8));
  perform _wl.ok(s, 'chat_off_fallback', v -> 'actions' ? 'fallback', v::text);
  -- Chat on: the invite is marked for the chat worker; Christy's chat column is never used.
  v := _wl.inbound(l, 'text', 'other', 'what is the salary?', _wl.at(13, 9));
  perform _wl.ok(s, 'chat_on_pending', v -> 'actions' ? 'chat' and (_wl.inv(l)).chat_pending_at is not null
                 and (select chat_pending_at is null from screening_v2.whatsapp_threads where id = t), v::text);
  perform _wl.ok(s, 'christy_chat_claim_skips', jsonb_array_length(screening_v2.whatsapp_chat_claim(_wl.at(13, 10), 20, 300) -> 'items') = 0);
  insert into screening_v2.whatsapp_answers (bot, job_mapping_id, question, answer, created_at, updated_at)
  values ('lexy', null, 'Where is the office?', 'The office is in Pune.', _wl.at(13), _wl.at(13)),
         ('christy', null, 'Christy only?', 'Not for Lexy.', _wl.at(13), _wl.at(13));
  v := screening_v2.whatsapp_lexy_chat_claim(_wl.at(13, 10), 5, 300);
  x := v -> 'items' -> 0;
  perform _wl.ok(s, 'chat_claim_shape', x ->> 'thread_id' = t::text and x ->> 'invite_status' = 'not_booked'
                 and x ->> 'job_title' = 'Inside Sales Associate' and x ->> 'job_description' like 'Work from the Pune office%'
                 and jsonb_array_length(x -> 'approved_answers') = 1
                 and x -> 'approved_answers' -> 0 ->> 'answer' = 'The office is in Pune.', x::text);
  perform _wl.ok(s, 'chat_history_no_name', jsonb_array_length(x -> 'chat') between 1 and 10
                 and x::text not like '%Rohan%' and x::text not like '%+91%' and x::text not like '%example.test%', x::text);
  perform _wl.ok(s, 'chat_history_template_code', exists (select 1 from jsonb_array_elements(x -> 'chat') h
                                                          where h ->> 'kind' = 'template' and h ->> 'code' = 'lexy_invite'));
  -- The model did not know: the approved line and an open question with the candidate's words.
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'unknown', null, null, 'salary', _wl.at(13, 11));
  perform _wl.ok(s, 'unknown_settled', v ->> 'sent' = 'unknown' and (_wl.replies(l))[array_length(_wl.replies(l), 1)] = 'lexy_unknown'
                 and (_wl.replies(l))[array_length(_wl.replies(l), 1) - 1] <> 'chat', v::text);
  perform _wl.ok(s, 'open_question', exists (select 1 from screening_v2.whatsapp_open_questions q
                                              join screening_v2.whatsapp_chat_messages cm on cm.id = q.chat_message_id
                                             where q.thread_id = t and q.topic = 'salary' and q.bot = 'lexy'
                                               and cm.body = 'what is the salary?'));
  v := screening_v2.whatsapp_open_question_list(null, null, 10);
  perform _wl.ok(s, 'open_question_list', v -> 'items' -> 0 ->> 'text' = 'what is the salary?' and v -> 'items' -> 0 ->> 'bot' = 'lexy', v::text);
  -- unknown with words: the model's filtered words first, then the approved line (1 ms later).
  perform _wl.inbound(l, 'text', 'other', 'where does the invite go?', (_wl.at(13, 11) + interval '30 seconds'));
  x := screening_v2.whatsapp_lexy_chat_claim((_wl.at(13, 11) + interval '30 seconds'), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'unknown',
         'The calendar invite goes to the email address on your application.', null, 'booking', (_wl.at(13, 11) + interval '30 seconds'));
  perform _wl.ok(s, 'unknown_words_first', v ->> 'sent' = 'unknown'
                 and (_wl.replies(l))[array_length(_wl.replies(l), 1) - 1:] = array['chat', 'lexy_unknown'], (_wl.replies(l))::text);
  perform _wl.ok(s, 'unknown_words_stored', exists (select 1 from screening_v2.whatsapp_chat_messages
                  where thread_id = t and direction = 'out' and body = 'The calendar invite goes to the email address on your application.'));
  perform _wl.ok(s, 'unknown_words_ordered', (select bool_and(w.created_at < u.created_at)
                  from screening_v2.whatsapp_messages w, screening_v2.whatsapp_messages u
                 where w.thread_id = t and u.thread_id = t and w.reply_code = 'chat' and u.reply_code = 'lexy_unknown'
                   and w.chat_message_id = (select id from screening_v2.whatsapp_chat_messages where thread_id = t and direction = 'out'
                                              and body like 'The calendar invite%')
                   and u.created_at = (_wl.at(13, 11) + interval '30 seconds') + interval '1 millisecond'));
  perform _wl.ok(s, 'unknown_words_too_long', screening_v2.whatsapp_lexy_chat_settle(t, (_wl.at(13, 11) + interval '30 seconds'), 'unknown', repeat('x', 1001),
                 null, 'other', (_wl.at(13, 11) + interval '30 seconds')) ->> 'status' = 'invalid_request');
  -- send_link: the model's words first, then the code-written link.
  perform _wl.inbound(l, 'text', 'other', 'send me the link', _wl.at(13, 12));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(13, 13), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'send_link', 'Here it is.', null, null, _wl.at(13, 14));
  perform _wl.ok(s, 'send_link_order', (_wl.replies(l))[array_length(_wl.replies(l), 1) - 1:] = array['chat', 'lexy_link'], (_wl.replies(l))::text);
  -- A proposed STOP sends the confirmation only and holds nothing (F2).
  perform _wl.inbound(l, 'text', 'other', 'I do not want this', _wl.at(13, 15));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(13, 16), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'confirm', null, 'stop', null, _wl.at(13, 17));
  perform _wl.ok(s, 'model_stop_buttons_only', v ->> 'sent' = 'confirm_stop'
                 and (select pending_confirm is null from screening_v2.whatsapp_threads where id = t), v::text);
  perform _wl.ok(s, 'bad_kind', screening_v2.whatsapp_lexy_chat_settle(t, _wl.at(13), 'handoff', null, null, null, _wl.at(13, 18)) ->> 'status' = 'invalid_request');
  -- Limits: 20 model turns a day (S8; 4 used here, 18 marked used below), then the fixed reply once, then quiet.
  update screening_v2.whatsapp_lexy_invites set chat_turns_day = 18, chat_turns_total = 18 where thread_id = t;
  for i in 1..2 loop
    perform _wl.inbound(l, 'text', 'other', 'question ' || i, _wl.at(13, 20 + i));
    x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(13, 20 + i), 5, 300) -> 'items' -> 0;
    perform screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'reply', 'Answer ' || i, null, null, _wl.at(13, 20 + i));
  end loop;
  perform _wl.inbound(l, 'text', 'other', 'one more', _wl.at(13, 30));
  v := screening_v2.whatsapp_lexy_chat_claim(_wl.at(13, 30), 5, 300);
  perform _wl.ok(s, 'limit_reached', (v ->> 'limited')::integer = 1 and jsonb_array_length(v -> 'items') = 0, v::text);
  perform _wl.ok(s, 'limit_fallback_once', (_wl.replies(l))[array_length(_wl.replies(l), 1)] = 'lexy_fallback');
  v := _wl.inbound(l, 'text', 'other', 'still there?', _wl.at(13, 31));
  perform _wl.ok(s, 'limit_quiet', v -> 'actions' ? 'quiet', v::text);
  -- Paused: state changes act, anything else is kept quietly.
  update screening_v2.whatsapp_control set paused_at = _wl.at(14), pause_reason = 'operator' where control_key = 'default';
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
         'mid_sha', screening_v2.sha256_hex('paused-1'), 'from_sha', _wl.digest(l), 'kind', 'text', 'class', 'other',
         'text', 'hello', 'at', to_char(_wl.at(14) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), true, _wl.at(14));
  perform _wl.ok(s, 'paused_kept', v -> 'actions' ? 'kept', v::text);
  v := _wl.inbound(l, 'button', null, null, _wl.at(14, 1), 'no', t);
  perform _wl.ok(s, 'paused_not_interested_acts', v -> 'actions' ? 'no' and _wl.state(l, _wl.at(14, 2)) = 'not_interested'
                 and 'lexy_not_interested' = any (_wl.replies(l)), v::text);
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  -- An older message never overrides the newer decision (F10).
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(14, 0));
  perform _wl.ok(s, 'stale_yes', v -> 'actions' ? 'stale', v::text);
  -- After "not interested" a link request still gets the link (the chat stays open).
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(14, 5));
  perform _wl.ok(s, 'link_after_no', v -> 'actions' ? 'link', v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L7 booked.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L7_booked'; a uuid; b uuid; c uuid; d uuid; v jsonb; bk uuid;
begin
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(15));
  a := _wl.person(70); b := _wl.person(71); d := _wl.person(73);
  perform _wl.req(a, _wl.at(15)); perform _wl.req(b, _wl.at(15)); perform _wl.req(d, _wl.at(15));
  perform _wl.plan(_wl.at(15, 1)); perform _wl.send(_wl.at(15, 2));
  -- a books on /book (the same Ashby person), and wrote in the last 24 hours: booked + the booked message.
  perform _wl.inbound(a, 'text', 'yes', 'yes', _wl.at(15, 3));
  perform _wl.booking(_wl.cand(a), 70);
  perform _wl.ok(s, 'gate_says_booked', (screening_v2.r1_meet_public_person_state(array[_wl.uid(30, 70)::text], _wl.at(15, 4))
                 ->> 'code') = 'already_booked');
  v := screening_v2.whatsapp_lexy_reconcile(_wl.at(15, 4), 200);
  perform _wl.ok(s, 'booked', _wl.state(a, _wl.at(15, 5)) = 'booked' and (v ->> 'booked')::integer >= 1, v::text);
  perform _wl.ok(s, 'booked_message', 'lexy_booked' = any (_wl.replies(a)));
  v := _wl.inbound(a, 'text', 'yes', 'yes', _wl.at(15, 6));
  perform _wl.ok(s, 'yes_when_booked', v -> 'actions' ? 'booked_info', v::text);
  -- b: another candidate row with the same mobile (a duplicate) holds the booking.
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (_wl.k('role'), 'Rohan Dup', 'dup@example.test', '+919876500071', true) returning id into c;
  insert into screening_v2.ashby_application_links (external_application_id, external_candidate_id, external_job_id,
      job_mapping_id, external_resume_file_handle, candidate_id, submitted_at)
  values (_wl.uid(19, 71)::text, _wl.uid(31, 71)::text, 'wl-job', _wl.k('map'), repeat('w', 64), c, '2026-10-30T00:00:00Z');
  bk := _wl.booking(c, 71);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(15, 7), 200);
  perform _wl.ok(s, 'booked_by_duplicate', _wl.state(b, _wl.at(15, 8)) = 'booked');
  perform _wl.ok(s, 'no_booked_message_window_closed', not ('lexy_booked' = any (_wl.replies(b))));
  -- The booking is cancelled with nothing live left: the invite reopens.
  update screening_v2.r1_meet_bookings set status = 'cancelled', reason = 'cancelled' where id = bk;
  update screening_v2.interview_rounds set status = 'cancelled'
   where id = (select round_id from screening_v2.r1_meet_bookings where id = bk);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(15, 9), 200);
  perform _wl.ok(s, 'reopened', _wl.state(b, _wl.at(15, 10)) = 'invited');
  -- d: R1 done.
  perform _wl.round(_wl.cand(d), 'completed', _wl.at(14));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(15, 11), 200);
  perform _wl.ok(s, 'interviewed', _wl.state(d, _wl.at(15, 12)) = 'interviewed');
  -- No reminder after booked; a is booked, b reopened gets its reminder at 48 h.
  v := _wl.plan(_wl.at(17, 5), 200, 100, 100, true);
  perform _wl.ok(s, 'reminder_not_to_booked', (select count(*) from screening_v2.whatsapp_messages
                                                where thread_id = (_wl.inv(a)).thread_id and purpose = 'lexy_reminder') = 0, v::text);
  perform _wl.ok(s, 'reminder_to_open', (select count(*) from screening_v2.whatsapp_messages
                                          where thread_id = (_wl.inv(b)).thread_id and purpose = 'lexy_reminder') = 1, v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L8 reminder once, expiry.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L8_timing'; a uuid; b uuid; v jsonb;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(20) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(20));
  a := _wl.person(80);
  perform _wl.req(a, _wl.at(20)); perform _wl.plan(_wl.at(20, 1)); perform _wl.send(_wl.at(20, 2));
  -- Not before 48 hours; never without the reminder template.
  v := _wl.plan(_wl.at(21, 5), 200, 100, 100, true);
  perform _wl.ok(s, 'not_before_48h', _wl.firsts(a) = 1, v::text);
  v := _wl.plan(_wl.at(22, 5), 200, 100, 100, false);
  perform _wl.ok(s, 'no_template_no_reminder', _wl.firsts(a) = 1, v::text);
  -- 48 hours later but 21:00 IST: not in the window.
  v := _wl.plan(_wl.at(22, 655), 200, 100, 100, true);
  perform _wl.ok(s, 'reminder_window', _wl.firsts(a) = 1, v::text);
  v := _wl.plan(_wl.at(22, 5), 200, 100, 100, true);
  perform _wl.ok(s, 'reminder_queued', _wl.firsts(a) = 2, v::text);
  perform _wl.send(_wl.at(22, 6));
  perform _wl.ok(s, 'reminded', _wl.state(a, _wl.at(23, 7)) = 'reminded');
  perform _wl.plan(_wl.at(23, 5), 200, 100, 100, true);
  perform _wl.ok(s, 'reminder_once', _wl.firsts(a) = 2);
  -- 120 hours after the invite: expired.
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(24, 0), 200);
  perform _wl.ok(s, 'not_yet_expired', _wl.state(a, _wl.at(24, 1)) = 'reminded');
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(25, 3), 200);
  perform _wl.ok(s, 'expired_120h', _wl.state(a, _wl.at(25, 4)) = 'expired');
  -- Invite again: once, for an expired invite, audited.
  perform _wl.ok(s, 'again_ok', screening_v2.whatsapp_lexy_invite_again((_wl.inv(a)).id, _wl.actor(), _wl.at(25, 5)) ->> 'status' = 'ok');
  perform _wl.ok(s, 'again_once', screening_v2.whatsapp_lexy_invite_again((_wl.inv(a)).id, _wl.actor(), _wl.at(25, 6)) ->> 'status' = 'already_again');
  perform _wl.plan(_wl.at(25, 7));
  perform _wl.ok(s, 'again_planned', _wl.firsts(a, 'queued') = 1);
  -- A request not sent within 3 IST days expires (here: Lexy cap 0 holds it).
  b := _wl.person(81);
  perform _wl.req(b, _wl.at(26));
  perform _wl.plan(_wl.at(26, 1), 200, 100, 0);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(28, 0), 200);
  perform _wl.ok(s, 'request_alive_day_2', _wl.state(b, _wl.at(28, 1)) = 'requested');
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(29, 0), 200);
  perform _wl.ok(s, 'request_expired_day_3', _wl.state(b, _wl.at(29, 1)) = 'expired');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L9 the automatic trigger.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L9_auto'; a uuid; b uuid; v jsonb; i integer; inv uuid;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(30) where closed_at is null;
  perform _wl.reset();
  insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan, milestone, milestone_source)
  values ('wl-r1', 'R1', 'Active', 3, 'r1', 'default'), ('wl-r2', 'R2', 'Active', 4, 'r2', 'default')
  on conflict (stage_id) do nothing;
  a := _wl.person(90); b := _wl.person(91);
  perform _wl.ok(s, 'off', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(a), 'wl-r1', _wl.at(30)) ->> 'result' = 'off');
  perform _wl.ok(s, 'auto_on', _wl.switch('lexy_auto', true, _wl.at(30, 10)) = 'ok');
  perform _wl.ok(s, 'baseline', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(a), 'wl-r1', _wl.at(30, 9)) ->> 'result' = 'before_baseline');
  perform _wl.ok(s, 'not_r1', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(a), 'wl-r2', _wl.at(30, 11)) ->> 'result' = 'not_r1');
  perform _wl.ok(s, 'invalid', screening_v2.whatsapp_lexy_stage_nudge('not-a-uuid', 'wl-r1', _wl.at(30, 11)) ->> 'result' = 'invalid');
  perform _wl.ok(s, 'queued', screening_v2.whatsapp_lexy_stage_nudge(upper(_wl.app_id(a)), 'wl-r1', _wl.at(30, 12)) ->> 'result' = 'queued');
  perform _wl.ok(s, 'duplicate', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(a), 'wl-r1', _wl.at(30, 13)) ->> 'result' = 'exists');
  -- Manual and auto on one application: one invite.
  perform _wl.switch('lexy_manual', true, _wl.at(30, 13));
  perform _wl.ok(s, 'manual_after_auto_exists', _wl.req(a, _wl.at(30, 14)) = 'exists');
  -- The worker: claim, then linked -> thread opened and planned like any invite.
  v := screening_v2.whatsapp_lexy_auto_claim(_wl.at(30, 15), 10);
  perform _wl.ok(s, 'auto_claim', jsonb_array_length(v -> 'items') = 1 and v -> 'items' -> 0 ->> 'ashby_application_id' = _wl.app_id(a), v::text);
  inv := (v -> 'items' -> 0 ->> 'invite_id')::uuid;
  perform _wl.ok(s, 'leased', jsonb_array_length(screening_v2.whatsapp_lexy_auto_claim(_wl.at(30, 16), 10) -> 'items') = 0);
  perform _wl.ok(s, 'retry', screening_v2.whatsapp_lexy_auto_settle(inv, 'retry', null, null, _wl.at(30, 16)) ->> 'result' = 'retry');
  perform _wl.ok(s, 'backoff', jsonb_array_length(screening_v2.whatsapp_lexy_auto_claim(_wl.at(30, 16), 10) -> 'items') = 0
                 and jsonb_array_length(screening_v2.whatsapp_lexy_auto_claim(_wl.at(30, 18), 10) -> 'items') = 1);
  perform _wl.ok(s, 'wrong_link', screening_v2.whatsapp_lexy_auto_settle(inv, 'linked', b, null, _wl.at(30, 19)) ->> 'status' = 'invalid_request');
  v := screening_v2.whatsapp_lexy_auto_settle(inv, 'linked', a, null, _wl.at(30, 19));
  perform _wl.ok(s, 'linked', v ->> 'result' = 'queued' and (_wl.inv(a)).thread_id is not null, v::text);
  perform _wl.plan(_wl.at(30, 20));
  perform _wl.ok(s, 'auto_planned', _wl.firsts(a, 'queued') = 1);
  -- Ashby says no.
  perform screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(b), 'wl-r1', _wl.at(30, 21));
  v := screening_v2.whatsapp_lexy_auto_claim(_wl.at(30, 22), 10);
  v := screening_v2.whatsapp_lexy_auto_settle((v -> 'items' -> 0 ->> 'invite_id')::uuid, 'refused', null, 'not_active', _wl.at(30, 22));
  perform _wl.ok(s, 'refused', v ->> 'result' = 'refused' and (select closed_reason = 'refused' and refused_code = 'not_active'
                 from screening_v2.whatsapp_lexy_invites where ashby_application_id = _wl.app_id(b)), v::text);
  -- The burst hold: 50 auto requests in 10 minutes (b and 49 more), the 51st holds auto.
  for i in 1..49 loop
    perform screening_v2.whatsapp_lexy_stage_nudge(_wl.uid(70, i)::text, 'wl-r1', _wl.at(30, 25));
  end loop;
  perform _wl.ok(s, 'fifty_queued', (select count(*) from screening_v2.whatsapp_lexy_invites
                                       where source = 'auto_r1' and created_at > _wl.at(30, 15)) = 50);
  perform _wl.ok(s, 'burst_holds', screening_v2.whatsapp_lexy_stage_nudge(_wl.uid(70, 99)::text, 'wl-r1', _wl.at(30, 26)) ->> 'result' = 'held_now');
  perform _wl.ok(s, 'held', screening_v2.whatsapp_lexy_stage_nudge(_wl.uid(70, 98)::text, 'wl-r1', _wl.at(30, 40)) ->> 'result' = 'held');
  perform _wl.ok(s, 'overview_held', (screening_v2.whatsapp_overview_v2(_wl.at(30, 41)) -> 'switches' ->> 'lexy_auto_held')::boolean);
  -- Resume = switch on again: the baseline moves, the hold clears.
  perform _wl.ok(s, 'resume', _wl.switch('lexy_auto', true, _wl.at(30, 45)) = 'ok');
  perform _wl.ok(s, 'resume_clears', (select lexy_auto_held_at is null and lexy_auto_on_at = _wl.at(30, 45)
                                        from screening_v2.whatsapp_control));
  perform _wl.ok(s, 'old_entry_after_resume', screening_v2.whatsapp_lexy_stage_nudge(_wl.uid(70, 97)::text, 'wl-r1', _wl.at(30, 44)) ->> 'result' = 'before_baseline');
  -- Sweep targets: the switch, the jobs, the R1 stages.
  v := screening_v2.whatsapp_lexy_sweep_targets(_wl.at(30, 46));
  perform _wl.ok(s, 'sweep_targets', (v ->> 'on')::boolean and v -> 'r1_stage_ids' ? 'wl-r1' and not (v -> 'r1_stage_ids' ? 'wl-r2')
                 and jsonb_array_length(v -> 'jobs') >= 1, v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L10 erasure and retention.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L10_erasure'; a uuid; b uuid; t uuid;
begin
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(31));
  a := _wl.person(95); b := _wl.person(96);
  perform _wl.req(a, _wl.at(31)); perform _wl.req(b, _wl.at(31));
  perform _wl.plan(_wl.at(31, 1)); perform _wl.send(_wl.at(31, 2));
  perform _wl.inbound(a, 'text', 'other', 'my question', _wl.at(31, 3));
  t := (_wl.inv(a)).thread_id;
  perform screening_v2.whatsapp_open_question_add(t, 'process', _wl.at(31, 4));
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (a);
  perform _wl.ok(s, 'erased', not exists (select 1 from screening_v2.whatsapp_threads where id = t)
                 and not exists (select 1 from screening_v2.whatsapp_lexy_invites where application_link_id = a)
                 and not exists (select 1 from screening_v2.whatsapp_chat_messages where thread_id = t)
                 and not exists (select 1 from screening_v2.whatsapp_open_questions where thread_id = t)
                 and not exists (select 1 from screening_v2.whatsapp_messages where thread_id = t));
  -- Retention: 90 days after the last activity the thread and its invite go (0216 step 6).
  t := (_wl.inv(b)).thread_id;
  update screening_v2.whatsapp_threads set last_activity_at = _wl.at(31) where id = t;
  perform screening_v2.whatsapp_reconcile(_wl.at(31 + 89), 1000);
  perform _wl.ok(s, 'kept_89_days', exists (select 1 from screening_v2.whatsapp_threads where id = t));
  perform screening_v2.whatsapp_reconcile(_wl.at(31 + 91), 1000);
  perform _wl.ok(s, 'gone_91_days', not exists (select 1 from screening_v2.whatsapp_threads where id = t)
                 and not exists (select 1 from screening_v2.whatsapp_lexy_invites where application_link_id = b));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L11 posture, privacy and the staff reads.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'L11_posture'; r record; n integer := 0; v jsonb; l uuid; i integer;
begin
  for r in select c.relname, c.relrowsecurity from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
            where ns.nspname = 'screening_v2' and c.relkind = 'r' and c.relname like 'whatsapp\_%' loop
    perform _wl.ok(s, 'rls_' || r.relname, r.relrowsecurity);
    perform _wl.ok(s, 'no_anon_' || r.relname, not has_table_privilege('anon', 'screening_v2.' || r.relname, 'select')
      and not has_table_privilege('authenticated', 'screening_v2.' || r.relname, 'select'));
    n := n + 1;
  end loop;
  -- 0238 (Bot knowledge) adds four: whatsapp_knowledge_items, _revisions, _settings, _events.
  -- 0259 (Sources) adds five: whatsapp_sources, whatsapp_source_settings, _versions, _sections, _events.
  perform _wl.ok(s, 'twelve_tables', n = 12 + 4 + 5, n::text);
  for r in select p.oid::regprocedure as f, p.prosecdef, p.proconfig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2' and (p.proname like 'whatsapp\_lexy%' or p.proname in (
              'set_whatsapp_lexy_switch', 'whatsapp_route_open_thread', 'whatsapp_thread_open', 'whatsapp_answers_write',
              'whatsapp_answers_list', 'whatsapp_open_question_add', 'whatsapp_open_question_list',
              'whatsapp_open_question_resolve', 'whatsapp_overview_v2', 'whatsapp_conversation_list',
              'whatsapp_conversation_view', 'whatsapp_conversation_done', 'whatsapp_candidate_view_v2',
              'whatsapp_thread_messages', 'whatsapp_thread_header', 'whatsapp_text_has_contact')) loop
    perform _wl.ok(s, 'definer ' || r.f, r.prosecdef);
    perform _wl.ok(s, 'search_path ' || r.f, 'search_path=pg_catalog, screening_v2' = any (r.proconfig), r.proconfig::text);
    perform _wl.ok(s, 'service_only ' || r.f, has_function_privilege('service_role', r.f, 'execute')
      and not has_function_privilege('anon', r.f, 'execute') and not has_function_privilege('authenticated', r.f, 'execute'));
  end loop;
  -- No number, name, email, Meta id or text outside the chat body and the approved answers.
  -- 0238 (Bot knowledge): the staff-written knowledge items and their history hold question and body text
  -- (a table check refuses a link, an email or a phone number; no candidate's words are copied in).
  perform _wl.ok(s, 'no_pii_columns', not exists (
    select 1 from information_schema.columns
     where table_schema = 'screening_v2' and table_name like 'whatsapp\_%'
       and (column_name ~ '(phone|e164|name|wa_id|wamid|text|message_body|email)'
            or (column_name = 'body' and table_name not in ('whatsapp_chat_messages', 'whatsapp_knowledge_items',
                                                            'whatsapp_knowledge_revisions'))
            or (column_name in ('question', 'answer') and table_name not in ('whatsapp_answers', 'whatsapp_threads',
                                                                            'whatsapp_knowledge_items',
                                                                            'whatsapp_knowledge_revisions')))
       and column_name not in ('switch_name')),
    (select string_agg(table_name || '.' || column_name, ', ') from information_schema.columns
      where table_schema = 'screening_v2' and table_name like 'whatsapp\_%'
        and (column_name ~ '(phone|e164|name|wa_id|wamid|text|message_body|email)'
             or (column_name = 'body' and table_name not in ('whatsapp_chat_messages', 'whatsapp_knowledge_items',
                                                             'whatsapp_knowledge_revisions'))
             or (column_name in ('question', 'answer') and table_name not in ('whatsapp_answers', 'whatsapp_threads',
                                                                             'whatsapp_knowledge_items',
                                                                             'whatsapp_knowledge_revisions')))
        and column_name <> 'switch_name'));
  perform _wl.ok(s, 'digests_only', not exists (select 1 from screening_v2.whatsapp_control, unnest(lexy_test_digests) d
                                                 where d !~ '^[0-9a-f]{64}$'));
  -- Approved answers: no link, email or phone number; at most 200 active; compare-and-set.
  perform _wl.ok(s, 'answer_url', screening_v2.whatsapp_answers_write('add', null, 'lexy', null, 'Website?', 'See https://example.test', null, null, _wl.at(32)) ->> 'status' = 'contact_in_text');
  perform _wl.ok(s, 'answer_email', screening_v2.whatsapp_answers_write('add', null, 'lexy', null, 'Mail?', 'Write to hr@example.test', null, null, _wl.at(32)) ->> 'status' = 'contact_in_text');
  perform _wl.ok(s, 'answer_phone', screening_v2.whatsapp_answers_write('add', null, 'lexy', null, 'Call?', 'Call 98765 43210', null, null, _wl.at(32)) ->> 'status' = 'contact_in_text');
  v := screening_v2.whatsapp_answers_write('add', null, 'both', null, 'Salary?', 'The band is 10000 - 20000 a month.', null, _wl.actor(), _wl.at(32));
  perform _wl.ok(s, 'answer_salary_range_ok', v ->> 'status' = 'ok', v::text);
  perform _wl.ok(s, 'answer_conflict', screening_v2.whatsapp_answers_write('edit', (v ->> 'id')::uuid, 'both', null, 'Salary?', 'Changed.', 9, null, _wl.at(32)) ->> 'status' = 'version_conflict');
  perform _wl.ok(s, 'answer_edit', screening_v2.whatsapp_answers_write('edit', (v ->> 'id')::uuid, 'both', null, 'Salary?', 'Changed.', 1, null, _wl.at(32)) ->> 'version' = '2');
  perform _wl.ok(s, 'answer_archive', screening_v2.whatsapp_answers_write('archive', (v ->> 'id')::uuid, null, null, null, null, null, null, _wl.at(32)) ->> 'status' = 'ok');
  perform _wl.ok(s, 'answers_list', jsonb_array_length(screening_v2.whatsapp_answers_list(false) -> 'items') =
                 (select count(*) from screening_v2.whatsapp_answers where status = 'active'));
  perform _wl.ok(s, 'answers_audited', (select count(*) from screening_v2.whatsapp_staff_events
                                         where action in ('answer_add', 'answer_edit', 'answer_archive')) = 3);
  begin
    insert into screening_v2.whatsapp_answers (bot, question, answer, created_at, updated_at)
    values ('lexy', 'Q', 'Mail hr@example.test', _wl.at(32), _wl.at(32));
    perform _wl.ok(s, 'answer_check_constraint', false);
  exception when check_violation then
    perform _wl.ok(s, 'answer_check_constraint', true);
  end;
  -- Reads (the retention check above removed the older threads: six fresh invites).
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(130));
  for i in 1..6 loop
    perform _wl.ok(s, 'fresh_' || i, _wl.req(_wl.person(100 + i), _wl.at(130, i)) = 'queued');
  end loop;
  v := screening_v2.whatsapp_overview_v2(_wl.at(32));
  perform _wl.ok(s, 'overview', v ->> 'status' = 'ok' and v -> 'switches' ? 'lexy_manual' and v -> 'today' -> 'lexy' ? 'invites'
                 and jsonb_typeof(v -> 'jobs_without_r1') = 'array', v::text);
  v := screening_v2.whatsapp_conversation_list(null, '{"bot":"lexy"}'::jsonb, null, 5);
  perform _wl.ok(s, 'list', jsonb_array_length(v -> 'items') = 5 and v ->> 'next_cursor' is not null
                 and v -> 'items' -> 0 ->> 'bot' = 'lexy' and not (v -> 'items' -> 0 ? 'messages'), v::text);
  perform _wl.ok(s, 'list_page_2', jsonb_array_length(screening_v2.whatsapp_conversation_list(null, '{"bot":"lexy"}'::jsonb,
                 v ->> 'next_cursor', 5) -> 'items') >= 1);
  perform _wl.ok(s, 'list_owner_scope', jsonb_array_length(screening_v2.whatsapp_conversation_list(gen_random_uuid(), null, null, 5) -> 'items') = 0);
  perform _wl.ok(s, 'list_bad_cursor', screening_v2.whatsapp_conversation_list(null, null, 'x', 5) ->> 'status' = 'invalid_request');
  v := screening_v2.whatsapp_conversation_view((v -> 'items' -> 0 ->> 'thread_id')::uuid, null);
  perform _wl.ok(s, 'view', v ->> 'status' = 'ok' and v -> 'thread' ->> 'bot' = 'lexy' and v -> 'invite' ? 'state'
                 and jsonb_typeof(v -> 'messages') = 'array', v::text);
  l := _wl.person(99);
  v := screening_v2.whatsapp_candidate_view_v2(_wl.cand(l), true);
  perform _wl.ok(s, 'candidate_view_can_invite', (v -> 'lexy' ->> 'can_invite')::boolean and v -> 'lexy' ->> 'application_link_id' = l::text, v::text);
  perform _wl.ok(s, 'candidate_view_job_title', v -> 'lexy' ->> 'job_title' = 'Inside Sales Associate'
                 and v -> 'lexy' ->> 'job_title' = screening_v2.whatsapp_lexy_link_title(l), v::text);
  v := screening_v2.whatsapp_candidate_view_v2(gen_random_uuid(), true);
  perform _wl.ok(s, 'candidate_view_no_link', v -> 'lexy' ->> 'code' = 'no_application' and v -> 'lexy' -> 'job_title' = 'null'::jsonb, v::text);
  v := screening_v2.whatsapp_lexy_eligible(_wl.k('map'), null, null, true);
  perform _wl.ok(s, 'eligible', jsonb_array_length(v -> 'items') >= 1 and v -> 'items' -> 0 ? 'can_invite', v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L12 the review fixes (M052 fix round, fix-rulings.md).
-- ═════════════════════════════════════════════════════════════════════
-- L12a (M4, F4): first messages queued before a pause never starve the replies: 21 Lexy invites and
-- 21 Christy cold questions are failed `paused` (planned again the next IST day) and the STOP
-- acknowledgement queued after them goes out within a few claims (SENDER_BOUNDS.claimLimit = 20).
do $$
declare s constant text := 'L12a_pause'; x uuid; l1 uuid; i integer; v jsonb; th uuid; got boolean := false;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(150) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(150));
  x := _wl.person(200);
  perform _wl.req(x, _wl.at(150)); perform _wl.plan(_wl.at(150, 1)); perform _wl.send(_wl.at(150, 2));
  for i in 1..21 loop
    perform _wl.req(_wl.person(200 + i), _wl.at(151));
  end loop;
  l1 := (select application_link_id from screening_v2.whatsapp_lexy_invites
          where ashby_application_id = lower(_wl.uid(11, 201)::text));
  perform _wl.plan(_wl.at(151, 1)); perform _wl.plan(_wl.at(151, 2));
  perform _wl.ok(s, 'twenty_one_queued', (select count(*) from screening_v2.whatsapp_messages
                                            where purpose = 'lexy_invite' and status = 'queued') = 21);
  for i in 1..21 loop
    insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
    values (gen_random_uuid(), _wl.cand(x), 'cold', screening_v2.sha256_hex('wl-cold-' || i), _wl.at(151), _wl.at(151), _wl.at(151))
    returning id into th;
    insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256, ist_date, created_at, status_at)
    values (th, gen_random_uuid(), 1, 'cold_question', 'queued', screening_v2.sha256_hex('wl-cold-' || i),
            screening_v2.phone_ist_date(_wl.at(151)), _wl.at(151, 3), _wl.at(151, 3));
  end loop;
  update screening_v2.whatsapp_control set paused_at = _wl.at(151, 4), pause_reason = 'operator' where control_key = 'default';
  v := _wl.inbound(x, 'text', 'stop', 'STOP', _wl.at(151, 5));
  for i in 1..5 loop
    v := screening_v2.whatsapp_claim(_wl.at(151, 5 + i), 20);
    if exists (select 1 from jsonb_array_elements(v -> 'items') it where it ->> 'reply_code' = 'stop') then
      got := true;
      exit;
    end if;
  end loop;
  perform _wl.ok(s, 'stop_ack_goes_while_paused', got, (select string_agg(purpose || ':' || status || ':' || coalesce(failure_code, '-'), ',')
                   from screening_v2.whatsapp_messages where created_at >= _wl.at(151)));
  perform _wl.ok(s, 'lexy_failed_paused', (select count(*) from screening_v2.whatsapp_messages
                   where purpose = 'lexy_invite' and status = 'failed' and failure_code = 'paused') = 21);
  perform _wl.ok(s, 'cold_failed_paused', (select count(*) from screening_v2.whatsapp_messages
                   where purpose = 'cold_question' and status = 'failed' and failure_code = 'paused') = 21);
  perform _wl.ok(s, 'invite_stays_open', (_wl.inv(l1)).closed_at is null and _wl.state(l1, _wl.at(151, 20)) = 'requested');
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  perform _wl.plan(_wl.at(151, 30));
  perform _wl.ok(s, 'not_again_same_day', _wl.firsts(l1, 'queued') = 0);
  -- (Two plans: 20 a plan, and the order among equal request times is by invite id.)
  perform _wl.plan(_wl.at(152, 0)); perform _wl.plan(_wl.at(152, 1));
  perform _wl.ok(s, 'again_next_day', _wl.firsts(l1, 'queued') = 1);
end;
$$;

-- L12b (minor 2, F6): Lexy waits while Christy is busy on the same number, then goes, or expires.
do $$
declare s constant text := 'L12b_christy_wait'; a uuid; a2 uuid; b uuid; c uuid; d uuid; e uuid; f uuid; f2 uuid;
        r text; v jsonb; inv uuid;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(153) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(153));
  -- a: Christy's cycle is open on application 1; Lexy is asked for application 2 of the same person.
  a := _wl.person(230);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (a, _wl.cand(a), _wl.k('role'), 'eligible', 1, _wl.at(152)) returning id into e;
  a2 := _wl.app(230, 2, _wl.cand(a));
  perform _wl.ok(s, 'check_can_invite', screening_v2.whatsapp_lexy_check(a2, true, _wl.at(153)) is null,
                 screening_v2.whatsapp_lexy_check(a2, true, _wl.at(153)));
  r := _wl.req(a2, _wl.at(153));
  perform _wl.ok(s, 'request_waits', r = 'waiting:christy_in_progress', r);
  perform _wl.ok(s, 'waiting_row', (_wl.inv(a2)).closed_at is null and (_wl.inv(a2)).thread_id is not null
                 and (_wl.inv(a2)).christy_wait_at is not null);
  perform _wl.ok(s, 'state_waiting', _wl.state(a2, _wl.at(153, 1)) = 'waiting_christy', _wl.state(a2, _wl.at(153, 1)));
  v := _wl.plan(_wl.at(153, 1));
  perform _wl.ok(s, 'plan_holds', _wl.firsts(a2) = 0 and v -> 'skipped' ? 'christy_in_progress', v::text);
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wl.at(153, 2) where id = e;
  v := _wl.plan(_wl.at(153, 3));
  perform _wl.ok(s, 'goes_when_christy_done', _wl.firsts(a2, 'queued') = 1 and (_wl.inv(a2)).christy_wait_at is null
                 and _wl.state(a2, _wl.at(153, 3)) = 'requested', v::text);
  -- b: another candidate row with the same mobile (another application of the same person) is in a cycle.
  b := _wl.person(231);
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (_wl.k('role'), 'Rohan Dup231', 'dup231@example.test', '+919876500231', true) returning id into d;
  insert into screening_v2.ashby_application_links (external_application_id, external_candidate_id, external_job_id,
      job_mapping_id, external_resume_file_handle, candidate_id, submitted_at)
  values (_wl.uid(19, 231)::text, _wl.uid(31, 231)::text, 'wl-job', _wl.k('map'), repeat('w', 64), d, '2026-10-30T00:00:00Z')
  returning id into c;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (c, d, _wl.k('role'), 'awaiting_retry', 1, _wl.at(152));
  r := _wl.req(b, _wl.at(153, 4));
  perform _wl.ok(s, 'same_number_cycle_waits', r = 'waiting:christy_in_progress', r);
  -- c: an open Christy thread on the number (a confirmation waits), its cycle already over.
  c := _wl.person(232);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, pending_confirm,
      pending_confirm_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(c), 'warm', _wl.digest(c), 'no', _wl.at(153), _wl.at(153), _wl.at(153), _wl.at(153), _wl.at(153));
  r := _wl.req(c, _wl.at(153, 5));
  perform _wl.ok(s, 'open_christy_thread_waits', r = 'waiting:christy_in_progress', r);
  -- Never sent while Christy holds it: expired after 3 IST days (wait, never refused for good).
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(155, 0), 200);
  perform _wl.ok(s, 'still_waiting_day_2', _wl.state(b, _wl.at(155, 1)) = 'waiting_christy', _wl.state(b, _wl.at(155, 1)));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(156, 0), 200);
  -- Re-check N1: never sent because Christy was still busy: its own reason, not "expired".
  perform _wl.ok(s, 'closed_christy_busy_day_3', _wl.state(b, _wl.at(156, 1)) = 'refused'
                 and (_wl.inv(b)).refused_code = 'not_sent_christy_busy', _wl.state(b, _wl.at(156, 1)));
  -- Auto: a linked auto invite Christy holds waits the same way.
  perform _wl.switch('lexy_auto', true, _wl.at(156, 2));
  f := _wl.person(233);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (f, _wl.cand(f), _wl.k('role'), 'eligible', 1, _wl.at(156));
  f2 := _wl.app(233, 2, _wl.cand(f));
  perform _wl.ok(s, 'auto_nudged', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(f2), 'wl-r1', _wl.at(156, 3)) ->> 'result' = 'queued');
  v := screening_v2.whatsapp_lexy_auto_claim(_wl.at(156, 4), 10);
  inv := (v -> 'items' -> 0 ->> 'invite_id')::uuid;
  v := screening_v2.whatsapp_lexy_auto_settle(inv, 'linked', f2, null, _wl.at(156, 4));
  perform _wl.ok(s, 'auto_waits', v ->> 'result' = 'waiting' and v ->> 'code' = 'christy_in_progress'
                 and (_wl.inv(f2)).closed_at is null and (_wl.inv(f2)).thread_id is not null
                 and _wl.state(f2, _wl.at(156, 5)) = 'waiting_christy', v::text);
end;
$$;

-- L12h (re-check N1): only a live cycle, one the dialler will really dial, or a Christy question or
-- confirmation younger than 48 hours holds Lexy. Old confirmations and undialable cycles do not.
do $$
declare s constant text := 'L12h_christy_busy_scope'; a uuid; a2 uuid; b uuid; c uuid; c2 uuid; d uuid; f uuid; m uuid;
        th uuid; r text;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(156) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(156));
  -- a: a Christy confirmation 3 days old, her cycle finished: old, does not hold.
  a := _wl.person(380);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, pending_confirm,
      pending_confirm_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(a), 'warm', _wl.digest(a), 'yes', _wl.at(153), _wl.at(153), _wl.at(153), _wl.at(153), _wl.at(153));
  r := _wl.req(a, _wl.at(156));
  perform _wl.ok(s, 'old_confirmation_does_not_hold', r = 'queued', r);
  -- b: the same confirmation 10 hours old holds.
  b := _wl.person(381);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, pending_confirm,
      pending_confirm_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(b), 'warm', _wl.digest(b), 'no', _wl.at(156, -600), _wl.at(156, -600),
          _wl.at(156, -600), _wl.at(156, -600), _wl.at(156, -600));
  r := _wl.req(b, _wl.at(156));
  perform _wl.ok(s, 'young_confirmation_holds', r = 'waiting:christy_in_progress', r);
  -- c: an old cycle on a job that is paused: the dialler will never dial it, so it does not hold.
  m := _wl.mapping('wl-h-paused', 'paused');
  c := _wl.person(382);
  c2 := _wl.app(382, 2, _wl.cand(c), m);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (c2, _wl.cand(c), _wl.k('role'), 'eligible', 1, _wl.at(140));
  r := _wl.req(c, _wl.at(156));
  perform _wl.ok(s, 'undialable_cycle_does_not_hold', r = 'queued', r);
  -- d: a live call (in_call) holds, whatever the job.
  d := _wl.person(383);
  a2 := _wl.app(383, 2, _wl.cand(d), m);
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (a2, _wl.cand(d), _wl.k('role'), 'in_call', 1, _wl.at(156));
  r := _wl.req(d, _wl.at(156));
  perform _wl.ok(s, 'live_call_holds', r = 'waiting:christy_in_progress', r);
  -- f: a dialable cycle waiting for its retry tomorrow holds (the dialler will dial it).
  f := _wl.person(384);
  a2 := _wl.app(384, 2, _wl.cand(f));
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
      next_eligible_at, updated_at)
  values (a2, _wl.cand(f), _wl.k('role'), 'eligible', 1, _wl.at(157), _wl.at(156));
  r := _wl.req(f, _wl.at(156));
  perform _wl.ok(s, 'dialable_cycle_holds', r = 'waiting:christy_in_progress', r);
  -- A cold question of hers sent 10 hours ago, not answered: holds; 3 days old: does not.
  a2 := _wl.person(385);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, question_sent_at,
      last_outbound_at, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), _wl.cand(a2), 'cold', _wl.digest(a2), _wl.at(156, -600), _wl.at(156, -600),
          _wl.at(156, -600), _wl.at(156, -600), _wl.at(156, -600)) returning id into th;
  perform _wl.ok(s, 'young_question_holds', screening_v2.whatsapp_lexy_christy_busy(_wl.cand(a2), _wl.digest(a2), _wl.at(156)));
  perform _wl.ok(s, 'old_question_does_not_hold', not screening_v2.whatsapp_lexy_christy_busy(_wl.cand(a2), _wl.digest(a2), _wl.at(159)));
end;
$$;

-- L12c (minors 3 and 4, F7, F8): what a yes or a no answers after the link, after booking, after the interview.
do $$
declare s constant text := 'L12c_replies'; l uuid; t uuid; d uuid; td uuid; v jsonb; n integer;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(157) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(157));
  l := _wl.person(240); d := _wl.person(241);
  perform _wl.req(l, _wl.at(157)); perform _wl.req(d, _wl.at(157));
  perform _wl.plan(_wl.at(157, 1)); perform _wl.send(_wl.at(157, 2));
  t := (_wl.inv(l)).thread_id; td := (_wl.inv(d)).thread_id;
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(157, 3));
  perform _wl.ok(s, 'first_yes_link', v -> 'actions' ? 'link', v::text);
  v := _wl.inbound(l, 'text', 'yes', 'ok', _wl.at(157, 4));
  select count(*) into n from unnest(_wl.replies(l)) r where r = 'lexy_link';
  perform _wl.ok(s, 'ok_within_6h_chat', v -> 'actions' ? 'chat' and n = 1, v::text || ' links ' || n);
  v := _wl.inbound(l, 'button', null, null, _wl.at(157, 5), 'keep', t);
  perform _wl.ok(s, 'keep_button_link', v -> 'actions' ? 'link', v::text);
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
         'mid_sha', screening_v2.sha256_hex('l12c-off'), 'from_sha', _wl.digest(l), 'kind', 'text', 'class', 'yes',
         'text', 'yes', 'at', to_char(_wl.at(157, 6) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), false, _wl.at(157, 6));
  perform _wl.ok(s, 'yes_within_6h_chat_off_fallback', v -> 'actions' ? 'fallback', v::text);
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(157, 366));
  perform _wl.ok(s, 'yes_after_6h_link', v -> 'actions' ? 'link', v::text);
  -- Booked: Not interested (tap or typed) answers how to cancel, never "already booked"; still booked.
  perform _wl.booking(_wl.cand(l), 240);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(157, 370), 200);
  perform _wl.ok(s, 'booked', _wl.state(l, _wl.at(157, 370)) = 'booked');
  v := _wl.inbound(l, 'button', null, null, _wl.at(157, 371), 'no', t);
  perform _wl.ok(s, 'booked_no_tap_cancel_how', v -> 'actions' ? 'cancel_how'
                 and (_wl.replies(l))[array_length(_wl.replies(l), 1)] = 'lexy_cancel_how'
                 and _wl.state(l, _wl.at(157, 371)) = 'booked'
                 and (select needs_team from screening_v2.whatsapp_threads where id = t), v::text || (_wl.replies(l))::text);
  v := _wl.inbound(l, 'text', 'no', 'no', _wl.at(157, 372));
  perform _wl.ok(s, 'booked_typed_no_cancel_how', v -> 'actions' ? 'cancel_how' and not ('lexy_confirm_no' = any (_wl.replies(l))), v::text);
  v := _wl.inbound(l, 'text', 'yes', 'yes', _wl.at(157, 373));
  perform _wl.ok(s, 'booked_yes_info', v -> 'actions' ? 'booked_info', v::text);
  -- Interviewed: never "already booked"; the chat answers, or with the chat off the approved no-detail line.
  perform _wl.round(_wl.cand(d), 'completed', _wl.at(157, 300));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(157, 374), 200);
  perform _wl.ok(s, 'interviewed', _wl.state(d, _wl.at(157, 374)) = 'interviewed');
  v := _wl.inbound(d, 'text', 'yes', 'yes', _wl.at(157, 375));
  perform _wl.ok(s, 'interviewed_yes_chat', v -> 'actions' ? 'interviewed_chat' and (_wl.inv(d)).chat_pending_at is not null, v::text);
  v := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
         'mid_sha', screening_v2.sha256_hex('l12c-off-d'), 'from_sha', _wl.digest(d), 'kind', 'text', 'class', 'yes',
         'text', 'ok', 'at', to_char(_wl.at(157, 376) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), false, _wl.at(157, 376));
  perform _wl.ok(s, 'interviewed_chat_off_unknown', v -> 'actions' ? 'interviewed_unknown'
                 and (_wl.replies(d))[array_length(_wl.replies(d), 1)] = 'lexy_unknown', v::text);
  v := _wl.inbound(d, 'button', null, null, _wl.at(157, 377), 'no', td);
  perform _wl.ok(s, 'interviewed_never_booked_info', not ('lexy_booked_info' = any (_wl.replies(d)))
                 and _wl.state(d, _wl.at(157, 377)) = 'interviewed', v::text || (_wl.replies(d))::text);
end;
$$;

-- L12g ("call me", FIXER B's call_ask flag): class yes + call_ask is a question for Lexy's chat, and
-- changes nothing for Christy (her path never reads the flag).
create function _wl.yes_call(p_link uuid, p_text text, p_at timestamptz, p_call_ask boolean)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('callask-' || gen_random_uuid()::text), 'from_sha', _wl.digest(p_link),
    'kind', 'text', 'class', 'yes', 'text', p_text, 'call_ask', case when p_call_ask then true end,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), true, p_at);
$$;
do $$
declare s constant text := 'L12g_call_ask'; l uuid; c1 uuid; c2 uuid; v jsonb; w jsonb; e uuid;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(158) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(158));
  l := _wl.person(245);
  perform _wl.req(l, _wl.at(158)); perform _wl.plan(_wl.at(158, 1)); perform _wl.send(_wl.at(158, 2));
  v := _wl.yes_call(l, 'call me', _wl.at(158, 3), true);
  perform _wl.ok(s, 'lexy_call_me_chat', v -> 'actions' ? 'chat' and not ('lexy_link' = any (_wl.replies(l)))
                 and (_wl.inv(l)).chat_pending_at is not null, v::text);
  v := _wl.yes_call(l, 'yes', _wl.at(158, 4), false);
  perform _wl.ok(s, 'lexy_plain_yes_link', v -> 'actions' ? 'link', v::text);
  -- Christy: two people, each with a warm thread written to today and a cycle waiting; one says
  -- "call me" (flag on), the other "yes" (no flag): the same action, the same reply.
  c1 := _wl.person(246); c2 := _wl.person(247);
  for e in select x from unnest(array[c1, c2]) x loop
    insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
    values (e, _wl.cand(e), _wl.k('role'), 'eligible', 1, _wl.at(158));
    insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at,
                                               last_activity_at, created_at, updated_at)
    values (e, _wl.cand(e), 'warm', _wl.digest(e), _wl.at(158, 1), _wl.at(158, 1), _wl.at(158, 1), _wl.at(158, 1));
  end loop;
  v := _wl.yes_call(c1, 'call me', _wl.at(158, 5), true);
  w := _wl.yes_call(c2, 'yes', _wl.at(158, 5), false);
  perform _wl.ok(s, 'christy_flag_ignored', v -> 'actions' = w -> 'actions' and not (v -> 'actions' ? 'chat')
                 and (select array_agg(m.reply_code order by m.created_at) from screening_v2.whatsapp_messages m
                       join screening_v2.whatsapp_threads t on t.id = m.thread_id where t.application_link_id = c1)
                 is not distinct from
                 (select array_agg(m.reply_code order by m.created_at) from screening_v2.whatsapp_messages m
                       join screening_v2.whatsapp_threads t on t.id = m.thread_id where t.application_link_id = c2),
                 v::text || ' / ' || w::text);
end;
$$;

-- L12i the simulation round (S4-S8, fix-rulings.md "Simulation round").
do $$
declare s constant text := 'L12i_simulation'; l uuid; t uuid; b uuid; tb uuid; c uuid; tc uuid; v jsonb; x jsonb; n integer;
        bk uuid; rp text[];
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(162) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(162));
  l := _wl.person(390); b := _wl.person(391); c := _wl.person(392);
  perform _wl.req(l, _wl.at(162)); perform _wl.req(b, _wl.at(162)); perform _wl.req(c, _wl.at(162));
  perform _wl.plan(_wl.at(162, 1)); perform _wl.send(_wl.at(162, 2));
  t := (_wl.inv(l)).thread_id; tb := (_wl.inv(b)).thread_id; tc := (_wl.inv(c)).thread_id;
  -- S4: the worker decides; words that already say "no detail" go alone, the question is still listed.
  perform _wl.inbound(l, 'text', 'other', 'which language is the interview in?', _wl.at(162, 3));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(162, 3), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'unknown',
         'I don''t have that detail on the interview language.', null, 'interview', _wl.at(162, 4), false, 'lexy_unknown');
  rp := _wl.replies(l);
  perform _wl.ok(s, 'words_alone', v ->> 'sent' = 'unknown' and rp[array_length(rp, 1)] = 'chat'
                 and not ('lexy_unknown' = any (rp)), v::text || rp::text);
  perform _wl.ok(s, 'question_still_listed', exists (select 1 from screening_v2.whatsapp_open_questions
                                                      where thread_id = t and topic = 'interview'));
  perform _wl.ok(s, 'no_fixed_needs_words', screening_v2.whatsapp_lexy_chat_settle(t, _wl.at(162, 4), 'unknown', null, null,
                 'other', _wl.at(162, 4), false, 'lexy_unknown') ->> 'status' = 'invalid_request');
  perform _wl.ok(s, 'bad_fixed_code', screening_v2.whatsapp_lexy_chat_settle(t, _wl.at(162, 4), 'unknown', null, null,
                 'other', _wl.at(162, 4), true, 'lexy_unknown_9') ->> 'status' = 'invalid_request');
  -- S2 key: the variant the worker picked.
  perform _wl.inbound(l, 'text', 'other', 'and the result date?', _wl.at(162, 5));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(162, 5), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'unknown', null, null, 'process',
         _wl.at(162, 6), true, 'lexy_unknown_2');
  rp := _wl.replies(l);
  perform _wl.ok(s, 'variant_two', rp[array_length(rp, 1)] = 'lexy_unknown_2', rp::text);
  -- S7: a tap after the typed message already decided: the late answer sends nothing.
  perform _wl.inbound(l, 'text', 'other', 'hmm what is this about', _wl.at(162, 7));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(162, 7), 5, 300) -> 'items' -> 0;
  perform _wl.inbound(l, 'button', null, null, _wl.at(162, 8), 'keep', t);
  select count(*) into n from screening_v2.whatsapp_messages where thread_id = t and purpose = 'reply';
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'reply', 'It is about the interview.',
         null, null, _wl.at(162, 9));
  perform _wl.ok(s, 'tap_decided_sends_nothing', v ->> 'sent' = 'none'
                 and (select count(*) from screening_v2.whatsapp_messages where thread_id = t and purpose = 'reply') = n, v::text);
  -- S5: one STOP confirmation at a time: the code's and then the model's give ONE message.
  v := _wl.inbound(l, 'text', 'stop_maybe', 'please do not message me about this', _wl.at(162, 10));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(162, 10), 5, 300) -> 'items' -> 0;
  if x is not null then
    perform screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'confirm', null, 'stop', null, _wl.at(162, 11));
  end if;
  v := screening_v2.whatsapp_lexy_chat_settle(t, _wl.at(162, 10), 'confirm', null, 'stop', null, _wl.at(162, 11));
  perform _wl.ok(s, 'model_stop_none', v ->> 'sent' = 'none', v::text);
  v := _wl.inbound(l, 'text', 'stop_maybe', 'stop it', _wl.at(162, 12));
  perform _wl.ok(s, 'second_stop_maybe_open', v -> 'actions' ? 'confirm_open', v::text);
  perform _wl.ok(s, 'one_stop_confirmation', (select count(*) from unnest(_wl.replies(l)) r where r = 'lexy_confirm_stop') = 1,
                 (_wl.replies(l))::text);
  -- ... and one "Not interested" confirmation.
  v := _wl.inbound(c, 'text', 'no', 'no', _wl.at(162, 13));
  v := _wl.inbound(c, 'text', 'no', 'nahi', _wl.at(162, 14));
  perform _wl.ok(s, 'one_no_confirmation', v -> 'actions' ? 'confirm_open'
                 and (select count(*) from unnest(_wl.replies(c)) r where r = 'lexy_confirm_no') = 1, v::text);
  -- After the Keep tap (closed) and 10 minutes, a new confirmation may go.
  perform _wl.inbound(c, 'button', null, null, _wl.at(162, 15), 'keep', tc);
  v := _wl.inbound(c, 'text', 'no', 'no', _wl.at(162, 26));
  perform _wl.ok(s, 'confirmation_again_later', v -> 'actions' ? 'confirm_no', v::text);
  -- S6: "Not interested", then booked anyway: the booking is seen; the booked message in the window.
  perform _wl.inbound(b, 'button', null, null, _wl.at(162, 30), 'no', tb);
  perform _wl.ok(s, 'declined', _wl.state(b, _wl.at(162, 31)) = 'not_interested');
  bk := _wl.booking(_wl.cand(b), 391);
  v := screening_v2.whatsapp_lexy_reconcile(_wl.at(162, 32), 200);
  perform _wl.ok(s, 'declined_then_booked', _wl.state(b, _wl.at(162, 33)) = 'booked'
                 and 'lexy_booked' = any (_wl.replies(b)), v::text || (_wl.replies(b))::text);
  -- The booking goes away: back to not interested (no reminder to someone who declined).
  update screening_v2.r1_meet_bookings set status = 'cancelled', reason = 'cancelled' where id = bk;
  update screening_v2.interview_rounds set status = 'cancelled' where id = (select round_id from screening_v2.r1_meet_bookings where id = bk);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(162, 34), 200);
  perform _wl.ok(s, 'reopened_as_declined', _wl.state(b, _wl.at(162, 35)) = 'not_interested');
  -- After STOP: the booking is recorded (booked_at), the invite stays stopped (STOP wins, and step 3 would
  -- turn it back every minute otherwise), and no booked message.
  perform _wl.inbound(c, 'text', 'stop', 'STOP', _wl.at(162, 40));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(162, 41), 200);
  perform _wl.booking(_wl.cand(c), 392);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(162, 42), 200);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(162, 43), 200);
  perform _wl.ok(s, 'stopped_then_booked_recorded', (_wl.inv(c)).closed_reason = 'stopped' and (_wl.inv(c)).booked_at is not null
                 and _wl.state(c, _wl.at(162, 44)) = 'stopped'
                 and not ('lexy_booked' = any (_wl.replies(c))), (_wl.inv(c)).closed_reason || (_wl.replies(c))::text);
  -- S8: 19 turns today is not the limit; 60 in all is.
  update screening_v2.whatsapp_lexy_invites set chat_day = screening_v2.phone_ist_date(_wl.at(163)), chat_turns_day = 19,
         chat_turns_total = 19, chat_limited_day = null, closed_reason = null, closed_at = null where thread_id = tb;
  update screening_v2.whatsapp_threads set opted_out_at = null where id = tb;
  perform _wl.inbound(b, 'text', 'other', 'one more question', _wl.at(163, 1));
  v := screening_v2.whatsapp_lexy_chat_claim(_wl.at(163, 1), 5, 300);
  perform _wl.ok(s, 'turn_20_allowed', exists (select 1 from jsonb_array_elements(v -> 'items') it where it ->> 'thread_id' = tb::text)
                 and (select chat_limited_day is null from screening_v2.whatsapp_lexy_invites where thread_id = tb), v::text);
  update screening_v2.whatsapp_lexy_invites set chat_turns_total = 60, chat_lease_until = null where thread_id = tb;
  perform _wl.inbound(b, 'text', 'other', 'and another', _wl.at(163, 2));
  v := screening_v2.whatsapp_lexy_chat_claim(_wl.at(163, 2), 5, 300);
  perform _wl.ok(s, 'total_60_limited', (v ->> 'limited')::integer >= 1
                 and (select chat_limited_day is not null from screening_v2.whatsapp_lexy_invites where thread_id = tb), v::text);
end;
$$;

-- L12j simulation wave 2: one link per 10 minutes; booked before writing gets the booked message once.
do $$
declare s constant text := 'L12j_wave2'; l uuid; t uuid; b uuid; tb uuid; v jsonb; x jsonb; n integer;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(164) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(164));
  l := _wl.person(395); b := _wl.person(396);
  perform _wl.req(l, _wl.at(164)); perform _wl.req(b, _wl.at(164));
  perform _wl.plan(_wl.at(164, 1)); perform _wl.send(_wl.at(164, 2));
  t := (_wl.inv(l)).thread_id; tb := (_wl.inv(b)).thread_id;
  -- "link plz": the code sends the link; the model's send_link a moment later sends only its words.
  perform _wl.inbound(l, 'text', 'yes', 'link plz', _wl.at(164, 3));
  perform _wl.inbound(l, 'text', 'other', 'link plz, and how long is it?', _wl.at(164, 3) + interval '20 seconds');
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(164, 4), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'send_link', 'Here is the link again.',
         null, null, _wl.at(164, 4));
  select count(*) into n from unnest(_wl.replies(l)) r where r = 'lexy_link';
  perform _wl.ok(s, 'one_link_in_10_min', n = 1 and v ->> 'sent' = 'link_recent'
                 and (_wl.replies(l))[array_length(_wl.replies(l), 1)] = 'chat', v::text || (_wl.replies(l))::text);
  -- "the link does not open": the worker's flag sends a new one at once.
  perform _wl.inbound(l, 'text', 'other', 'the link does not open', _wl.at(164, 5));
  x := screening_v2.whatsapp_lexy_chat_claim(_wl.at(164, 5), 5, 300) -> 'items' -> 0;
  v := screening_v2.whatsapp_lexy_chat_settle(t, (x ->> 'claimed_at')::timestamptz, 'send_link', 'Here is a fresh one.',
         null, null, _wl.at(164, 6), true, 'lexy_unknown', true);
  select count(*) into n from unnest(_wl.replies(l)) r where r = 'lexy_link';
  perform _wl.ok(s, 'link_broken_new_one', n = 2 and v ->> 'sent' = 'link', v::text);
  -- The Keep button always sends a new one.
  v := _wl.inbound(l, 'button', null, null, _wl.at(164, 7), 'keep', t);
  select count(*) into n from unnest(_wl.replies(l)) r where r = 'lexy_link';
  perform _wl.ok(s, 'keep_new_link', n = 3 and v -> 'actions' ? 'link', v::text);
  -- b books on /book without writing: no booked message (window closed); writes later: booked once, then the answer.
  perform _wl.booking(_wl.cand(b), 396);
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(164, 10), 200);
  perform _wl.ok(s, 'silent_booker_no_message', _wl.state(b, _wl.at(164, 11)) = 'booked' and not ('lexy_booked' = any (_wl.replies(b))));
  v := _wl.inbound(b, 'text', 'other', 'hi, what should I prepare?', _wl.at(164, 30));
  perform _wl.ok(s, 'first_write_gets_booked', (_wl.replies(b))[1] = 'lexy_booked' and v -> 'actions' ? 'chat',
                 v::text || (_wl.replies(b))::text);
  v := _wl.inbound(b, 'text', 'other', 'thanks', _wl.at(164, 31));
  perform _wl.ok(s, 'booked_message_once', (select count(*) from unnest(_wl.replies(b)) r where r = 'lexy_booked') = 1,
                 (_wl.replies(b))::text);
end;
$$;

-- L12d (minors 1, 7, 9, 11): the person lock, "Send again", audit objects, the sweep's known list.
do $$
declare s constant text := 'L12d_staff'; l uuid; l2 uuid; l3 uuid; t uuid; q uuid; v jsonb; inv uuid; n integer;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(160) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(160));
  select count(*) into n from pg_locks where locktype = 'advisory';
  l := _wl.person(250);
  v := screening_v2.whatsapp_lexy_request(jsonb_build_array(jsonb_build_object('application_link_id', l)), 'manual',
                                          _wl.actor(), true, _wl.at(160));
  inv := (v -> 'items' -> 0 ->> 'invite_id')::uuid;
  perform _wl.ok(s, 'person_lock_taken', (select count(*) from pg_locks where locktype = 'advisory') > n, n::text);
  perform _wl.ok(s, 'invite_audit_object', exists (select 1 from screening_v2.whatsapp_staff_events
                                                    where action = 'invite' and invite_id = inv and count = 1));
  l2 := _wl.person(251); l3 := _wl.person(252);
  v := screening_v2.whatsapp_lexy_request(jsonb_build_array(jsonb_build_object('application_link_id', l2),
         jsonb_build_object('application_link_id', l3)), 'bulk', _wl.actor(), true, _wl.at(160));
  -- Re-check N3: a bulk request holds one lock per person (taken in one sorted order up front; the
  -- per-item lock re-enters it), so the two people add two advisory locks.
  perform _wl.ok(s, 'bulk_locks_per_person', (select count(*) from pg_locks where locktype = 'advisory') = n + 3,
                 (select count(*) from pg_locks where locktype = 'advisory')::text || ' vs ' || n::text);
  perform _wl.ok(s, 'bulk_audit_objects', (select count(*) from screening_v2.whatsapp_staff_events
                   where action = 'invite_bulk' and invite_id in ((_wl.inv(l2)).id, (_wl.inv(l3)).id) and count = 1) = 2, v::text);
  perform _wl.plan(_wl.at(160, 1)); perform _wl.send(_wl.at(160, 2));
  t := (_wl.inv(l)).thread_id;
  perform _wl.inbound(l, 'text', 'other', 'what is the pay?', _wl.at(160, 3));
  q := screening_v2.whatsapp_open_question_add(t, 'salary', _wl.at(160, 4));
  perform screening_v2.whatsapp_open_question_resolve(q, 'dismiss', null, _wl.actor(), _wl.at(160, 5));
  perform _wl.ok(s, 'dismiss_audit_object', exists (select 1 from screening_v2.whatsapp_staff_events
                   where action = 'question_dismiss' and question_id = q and thread_id = t));
  perform screening_v2.whatsapp_conversation_done(t, _wl.actor(), _wl.at(160, 6));
  perform _wl.ok(s, 'done_audit_object', exists (select 1 from screening_v2.whatsapp_staff_events
                   where action = 'conversation_done' and thread_id = t));
  v := screening_v2.whatsapp_conversation_view(t, null);
  perform _wl.ok(s, 'view_again_fields', v -> 'invite' ? 'again_at' and v -> 'invite' ? 'can_invite_again'
                 and not (v -> 'invite' ->> 'can_invite_again')::boolean, v::text);
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'refused', refused_code = 'daily_cap', closed_at = _wl.at(160, 7)
   where id = inv;
  perform _wl.ok(s, 'daily_cap_not_again', screening_v2.whatsapp_lexy_invite_again(inv, _wl.actor(), _wl.at(160, 8)) ->> 'status' = 'not_allowed');
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', refused_code = null where id = inv;
  perform _wl.ok(s, 'expired_can_again', (screening_v2.whatsapp_conversation_view(t, null) -> 'invite' ->> 'can_invite_again')::boolean);
  perform screening_v2.whatsapp_lexy_invite_again(inv, _wl.actor(), _wl.at(160, 9));
  v := screening_v2.whatsapp_conversation_view(t, null);
  perform _wl.ok(s, 'again_once_flag', not (v -> 'invite' ->> 'can_invite_again')::boolean and v -> 'invite' ->> 'again_at' is not null, v::text);
  v := screening_v2.whatsapp_lexy_invites_known(array[upper(_wl.app_id(l)), _wl.uid(99, 1)::text]);
  perform _wl.ok(s, 'known_ids', v ->> 'status' = 'ok' and jsonb_array_length(v -> 'known') = 1
                 and v -> 'known' ->> 0 = lower(_wl.app_id(l)), v::text);
end;
$$;

-- L12e (minor 8): open manual invites whose switch is off do not take the planner's slots from auto ones.
do $$
declare s constant text := 'L12e_plan_starve'; i integer; a uuid; v jsonb;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(161) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_manual', true, _wl.at(161));
  for i in 1..85 loop
    perform _wl.req(_wl.person(260 + i), _wl.at(161));
  end loop;
  perform _wl.switch('lexy_manual', false, _wl.at(161));
  a := _wl.person(350);
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
                                                  requested_at, job_title, job_mapping_id, created_at, updated_at)
  values (_wl.app_id(a), a, _wl.cand(a), 'auto_r1', _wl.at(161), 'Inside Sales Associate', _wl.k('map'), _wl.at(161), _wl.at(161));
  perform screening_v2.whatsapp_lexy_open_thread((_wl.inv(a)).id, _wl.at(161));
  update screening_v2.whatsapp_control set lexy_auto_on = true, lexy_auto_on_at = _wl.at(160) where control_key = 'default';
  v := _wl.plan(_wl.at(161, 1));
  perform _wl.ok(s, 'auto_not_starved', _wl.firsts(a, 'queued') = 1, v::text);
end;
$$;

-- L12f (minor 13, F10): Ashby down keeps the auto request alive, at most hourly, until the 3-day limit.
do $$
declare s constant text := 'L12f_auto_retry'; a uuid; inv uuid; i integer; v jsonb; t timestamptz; claimed integer := 0;
begin
  update screening_v2.whatsapp_lexy_invites set closed_reason = 'expired', closed_at = _wl.at(170) where closed_at is null;
  perform _wl.reset();
  perform _wl.switch('lexy_auto', true, _wl.at(170));
  a := _wl.person(360);
  perform _wl.ok(s, 'nudged', screening_v2.whatsapp_lexy_stage_nudge(_wl.app_id(a), 'wl-r1', _wl.at(170, 1)) ->> 'result' = 'queued');
  inv := (select id from screening_v2.whatsapp_lexy_invites where ashby_application_id = _wl.app_id(a));
  -- F15: the invite keeps the baseline in force when it was recorded; the worker fences the real
  -- R1 entry (Ashby's stage history) with it, so a late or re-driven webhook of an older entry
  -- cannot invite anyone, and a later resume (a new baseline) does not refuse it either.
  v := screening_v2.whatsapp_lexy_auto_claim(_wl.at(170, 1), 10);
  perform _wl.ok(s, 'claim_has_baseline', (v -> 'items' -> 0 ->> 'baseline_at')::timestamptz = _wl.at(170)
                 and (select auto_baseline_at = _wl.at(170) from screening_v2.whatsapp_lexy_invites where id = inv), v::text);
  perform screening_v2.whatsapp_lexy_auto_settle(inv, 'retry', null, null, _wl.at(170, 1));
  update screening_v2.whatsapp_lexy_invites set auto_attempts = 0, auto_next_at = null where id = inv;
  t := _wl.at(170, 2);
  for i in 1..15 loop
    v := screening_v2.whatsapp_lexy_auto_claim(t, 10);
    claimed := claimed + jsonb_array_length(v -> 'items');
    perform screening_v2.whatsapp_lexy_auto_settle(inv, 'retry', null, null, t);
    t := (select auto_next_at from screening_v2.whatsapp_lexy_invites where id = inv);
  end loop;
  perform _wl.ok(s, 'retry_never_gives_up', claimed = 15
                 and (select closed_at is null and auto_attempts = 15 from screening_v2.whatsapp_lexy_invites where id = inv),
                 claimed::text);
  perform _wl.ok(s, 'retry_at_most_hourly', (select auto_next_at - updated_at <= interval '60 minutes'
                                               from screening_v2.whatsapp_lexy_invites where id = inv));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(172, 0), 200);
  perform _wl.ok(s, 'alive_day_2', (select closed_at is null from screening_v2.whatsapp_lexy_invites where id = inv));
  perform screening_v2.whatsapp_lexy_reconcile(_wl.at(173, 0), 200);
  perform _wl.ok(s, 'expired_day_3', (select closed_reason = 'expired' from screening_v2.whatsapp_lexy_invites where id = inv));
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wl.result;
  raise notice 'REPORT >> whatsapp lexy: % checks passed', n;
end;
$$;

rollback;
