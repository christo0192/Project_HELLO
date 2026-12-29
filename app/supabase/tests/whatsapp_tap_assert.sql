-- =====================================================================
-- 0230 "Call me now" on WhatsApp (M053): behaviour on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every migration applied
-- (CI: scripts/test-whatsapp-tap.sh, 0230 applied as a NON-superuser role; locally: the PGlite
-- harness, node run.mjs <repo> scripts/phone-canary/fixtures.sql app/supabase/tests/whatsapp_tap_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wt FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- T01-T02  switch off = today's answer for the same input (cold Yes button, warm button, typed phrase)
-- T03-T04  the warm tap: stamped, tap_calling, listed, gate ok inside the notice wait, admitted; double tap
-- T05-T10  hard rules: out of hours, do-not-call (opt-out, suppression), 2 a day, Guard B, 3 per
--          cycle, halt, test gate, Guard A
-- T11      a missed call's retry brought forward (one ledger row, due now, listed: X4)
-- T12      the cold Yes button is the fast lane; late yes; stale
-- T13-T14  the tap notice waits 2 hours (the planner, the gate, after 21:00, the next day, switch off)
-- T15      follow-ups: missed once, reached silent, lapsed after the ttl, no message outside 24 hours
-- T16      the chat offer: the button once per 30 minutes (R-1); a normal reply stays plain
-- T17      the 7th tap of a day: no reply, the team looks
-- T18      a Lexy thread: unchanged by the tap flag
-- T19      the switch: version, wait bounds, audit, ever_on_at; the overview
-- T21-T22  X3: a tap ends the gate's own park, never another hold
-- T23-T24  M1 (typed "call me now" on an open cold question), M2 (tomorrow / STOP confirmation, then a tap)
-- T25      X2: a tap notice is not "in flight" until its last 10 minutes, so the planner keeps going
-- T26-T29  fix round 1: FX-1 the questions grace and an infra backoff are never shortened; FX-4 "missed"
--          only after a call that rang; FX-5 lapsed outside hours / under a halt; FX-6 a changed number;
--          FX-7 the button after the switch went off
-- T30-T31  fix round 2: FX-11 no chat offer (and no gap line) while the call is on its way; FX-12 a warm
--          ask answered soon / out_of_hours / tomorrow ends the notice wait and nothing else (each hard
--          rule still refuses the dial)
-- T32-T35  fix round 3: FX-15 a stamped warm tap that lapses never falls back to the notice wait; FX-16
--          the old button with the switch off says nothing to a deferred or booked thread; FX-17a the
--          questions grace hidden behind a park is never ended; FX-17b a tap from a changed number
--          clears no "Call me tomorrow" and no STOP confirmation
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wt;
create table _wt.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wt.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wt FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wt.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:05 IST plus m minutes (2026-11-02 plus d days).
create function _wt.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _wt.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000ab'::uuid;
$$;

-- ── Fixtures (as whatsapp_assert.sql) ────────────────────────────────────
create function _wt.role(p_title text, p_bot text)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
  values (p_title, 'tap fixture', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'tq1', 'question', 'Question one?', 'mandatory', true)),
          true, p_bot)
  returning id into v;
  return v;
end;
$$;

create table _wt.r (k text primary key, id uuid not null);
insert into _wt.r values
  ('legacy', _wt.role('wt legacy role', null)),
  ('cold',   _wt.role('wt cold agent', 'cold'));
create function _wt.r(p_k text) returns uuid language sql stable as $$ select id from _wt.r where k = p_k; $$;

create function _wt.mapping(p_tag text, p_role uuid, p_cold uuid default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, activation_at)
  values (p_tag || '-job', p_role, _wt.actor(), p_tag || '-hc', p_tag || '-ta',
          'enabled', 'manual', p_cold, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _wt.candidate(p_tag text, p_digits text, p_role uuid)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (p_role, 'Tara ' || p_tag, p_tag || '@example.test', '+9199993' || p_digits, true)
  returning id into v;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  return v;
end;
$$;

create function _wt.link(p_tag text, p_suffix text, p_map uuid, p_cand uuid, p_lane text default null)
returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane)
  values (p_tag || '-app' || p_suffix, 'ext-' || p_tag, p_tag || '-job', p_map,
          repeat('t', 64), p_cand, '2026-10-30T00:00:00Z', p_lane)
  returning id into v;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
  end loop;
  return v;
end;
$$;

create function _wt.eng(p_link uuid, p_state text default 'eligible', p_cycle integer default 1)
returns uuid language plpgsql as $$
declare v uuid; c uuid; r uuid;
begin
  select l.candidate_id, k.role_id into c, r
    from screening_v2.ashby_application_links l join screening_v2.candidates k on k.id = l.candidate_id
   where l.id = p_link;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
                                              terminal_at, updated_at)
  values (p_link, c, r, p_state, p_cycle,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _wt.at(0) end, _wt.at(-1))
  returning id into v;
  return v;
end;
$$;

create function _wt.fx(p_tag text, p_digits text, p_lane text default null, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare m uuid; c uuid; l uuid; r uuid;
begin
  r := case when p_lane = 'cold' then _wt.r('cold') else _wt.r('legacy') end;
  m := _wt.mapping(p_tag, _wt.r('legacy'), case when p_lane = 'cold' then _wt.r('cold') end);
  c := _wt.candidate(p_tag, p_digits, r);
  l := _wt.link(p_tag, '', m, c, p_lane);
  return _wt.eng(l, p_state);
end;
$$;

create function _wt.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wt.cand_of(p_eng uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wt.digest_of(p_eng uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.phone_engagements e
    join screening_v2.candidates k on k.id = e.candidate_id where e.id = p_eng;
$$;
create function _wt.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wt.next_at(p_eng uuid) returns timestamptz language sql stable as $$
  select next_eligible_at from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wt.admit(p_eng uuid, p_kind text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.admit_phone_attempt(p_eng, p_kind, 'wt', 5, p_now);
$$;
create function _wt.gate(p_eng uuid, p_now timestamptz, p_kind text default 'initial') returns text language sql stable as $$
  select screening_v2.phone_whatsapp_gate(p_eng, p_kind, p_now);
$$;
create function _wt.dialable(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select screening_v2.phone_due_row_dialable(p_eng, p_now);
$$;
create function _wt.thread(p_eng uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select t.* from screening_v2.whatsapp_threads t where t.application_link_id = _wt.link_of(p_eng);
$$;
create function _wt.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_wa_tap_due(p_now, 5, 30, false) d where d.id = p_eng);
$$;
create function _wt.replies(p_eng uuid, p_code text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wt.link_of(p_eng) and m.purpose = 'reply' and m.reply_code = p_code;
$$;
create function _wt.all_replies(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wt.link_of(p_eng) and m.purpose = 'reply';
$$;
-- One finished or live dial on p_eng.
create function _wt.attempt(p_eng uuid, p_at timestamptz, p_state text, p_outcome text, p_answered boolean,
                            p_lease timestamptz default null)
returns uuid language plpgsql as $$
declare v_seq integer; v_day integer; v uuid;
begin
  select coalesce(max(attempt_seq), 0) + 1 into v_seq from screening_v2.phone_call_attempts where engagement_id = p_eng;
  select count(*) + 1 into v_day from screening_v2.phone_call_attempts
   where engagement_id = p_eng and ist_date = screening_v2.phone_ist_date(p_at);
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, answered_at, ended_at, lease_owner, lease_expires_at, created_at)
  values (p_eng, v_seq, 0, 'initial', p_state, p_outcome, screening_v2.phone_ist_date(p_at), v_day,
          'eligible', p_at, case when p_answered then p_at + interval '5 seconds' end,
          case when p_state in ('ended', 'abandoned') then p_at + interval '1 minute' end,
          case when p_lease is not null then 'wt' end, p_lease, p_at)
  returning id into v;
  return v;
end;
$$;

-- The routing switches (0208), set directly.
create function _wt.route(p_cold boolean, p_warm boolean) returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = p_cold, warm_on = p_warm,
         cold_on_at = case when p_cold then _wt.at(-30) end,
         warm_on_at = case when p_warm then _wt.at(-30) end,
         cold_first_on_at = case when p_cold then _wt.at(-30) end,
         warm_first_on_at = case when p_warm then _wt.at(-30) end,
         new_lead_ids = case when p_cold then '{wt-new-lead}'::text[] else '{}'::text[] end
   where control_key = 'default';
$$;
-- The WhatsApp switches, set directly.
create function _wt.wa(p_warm boolean, p_cold boolean) returns void language sql as $$
  update screening_v2.whatsapp_control
     set warm_on = p_warm, cold_on = p_cold, tests_on = false,
         warm_first_on_at = case when p_warm then coalesce(warm_first_on_at, _wt.at(-30)) else warm_first_on_at end,
         cold_first_on_at = case when p_cold then coalesce(cold_first_on_at, _wt.at(-30)) else cold_first_on_at end,
         ever_on_at = case when p_warm or p_cold then coalesce(ever_on_at, _wt.at(-30)) else ever_on_at end,
         paused_at = null, pause_reason = null, updated_at = _wt.at(-30)
   where control_key = 'default';
$$;
create function _wt.tap(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set tap_on = p_on where control_key = 'default';
$$;
create function _wt.beat(p_now timestamptz) returns void language sql as $$
  select null::void from (select screening_v2.whatsapp_heartbeat(p_now)) x;
$$;
-- Every waiting cycle out of the next scenario's way.
create function _wt.quiet() returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _wt.at(0)
   where terminal_at is null and state in ('pending_prereqs', 'eligible', 'awaiting_retry');
$$;

-- Claim everything due; with p_tap, ask whatsapp_tap_choose (template ready) for each claimed row;
-- then settle as sent. Returns the claimed items.
create function _wt.send_all(p_now timestamptz, p_tap boolean default false)
returns jsonb language plpgsql as $$
declare v jsonb; i jsonb;
begin
  v := screening_v2.whatsapp_claim(p_now, 50) -> 'items';
  for i in select * from jsonb_array_elements(v) loop
    if p_tap then
      perform screening_v2.whatsapp_tap_choose((i->>'message_id')::uuid, true, p_now);
    end if;
    perform screening_v2.whatsapp_settle((i->>'message_id')::uuid, 'sent',
      screening_v2.sha256_hex('wamid.' || (i->>'message_id')), null, null, p_now);
  end loop;
  return v;
end;
$$;

-- A warm cycle with its notice sent at p_sent (the real planner and sender).
create function _wt.warm(p_tag text, p_digits text, p_sent timestamptz, p_tap boolean default false)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.beat(p_sent);
  e := _wt.fx(p_tag, p_digits);
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wt.send_all(p_sent, p_tap);
  if (select count(*) from screening_v2.whatsapp_messages m where m.engagement_id = e and m.status = 'sent') <> 1 then
    raise exception 'wt FAIL fixture/%: no warm notice sent', p_tag;
  end if;
  return e;
end;
$$;

-- A cold cycle with its question sent at p_sent.
create function _wt.cold(p_tag text, p_digits text, p_sent timestamptz)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wt.quiet();
  perform _wt.route(true, false);
  perform _wt.wa(false, true);
  perform _wt.beat(p_sent);
  e := _wt.fx(p_tag, p_digits, 'cold');
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wt.send_all(p_sent);
  if (_wt.thread(e)).question_sent_at is null then
    raise exception 'wt FAIL fixture/%: no cold question sent', p_tag;
  end if;
  return e;
end;
$$;

-- A warm thread written directly (no notice): for the ladder's own checks.
create function _wt.bare(p_eng uuid, p_at timestamptz, p_lane text default 'warm') returns uuid language sql as $$
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  values (_wt.link_of(p_eng), _wt.cand_of(p_eng), p_lane, _wt.digest_of(p_eng), p_at, p_at, p_at, p_at)
  returning id;
$$;

-- One inbound message from the person behind p_eng, in reply to the newest message we sent them.
-- p_tap marks it as the API marks the "Call me now" button or a typed "call me now".
create function _wt.inbound(p_eng uuid, p_kind text, p_choice text, p_class text, p_text text, p_at timestamptz,
                            p_tap boolean default false, p_chat boolean default false)
returns jsonb language plpgsql as $$
declare v_ctx text;
begin
  select m.provider_sha256 into v_ctx from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wt.link_of(p_eng) and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
  return screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wt.digest_of(p_eng),
    'context_sha', v_ctx,
    'kind', p_kind, 'choice', p_choice, 'class', p_class, 'text', p_text, 'label', p_choice,
    'tap', case when p_tap then true end,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))),
    p_chat, p_at);
end;
$$;
-- The "Call me now" button from the thread's own number (after the candidate's number changed: FX-6).
create function _wt.tap_btn_old(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', (_wt.thread(p_eng)).recipient_sha256,
    'kind', 'button', 'choice', 'yes', 'label', 'yes', 'tap', true,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), false, p_at);
$$;
-- The "Call me now" button.
create function _wt.tap_btn(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select _wt.inbound(p_eng, 'button', 'yes', null, null, p_at, true);
$$;
create function _wt.act(r jsonb, p_key text) returns integer language sql immutable as $$
  select coalesce((r -> 'actions' ->> p_key)::integer, 0);
$$;

-- p_sql returns jsonb; run it and roll it back.
create function _wt.dry(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'WT001', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'WT001' then
    return sqlerrm::jsonb;
  end;
end;
$$;

insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan)
values ('wt-new-lead', 'New Lead', 'Lead', 0)
on conflict (stage_id) do nothing;

select _wt.route(false, false);
select _wt.tap(false);

-- ═══════════════════════════════════════════════════════════════════════
-- T00 posture: the new columns ship off; every 0230 function service_role only.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T00_posture'; r record; n integer := 0; c screening_v2.whatsapp_control%rowtype;
begin
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wt.ok(s, 'wait_120', c.tap_wait_minutes = 120);
  perform _wt.ok(s, 'constants', screening_v2.whatsapp_tap_ttl_minutes() = 10 and screening_v2.whatsapp_tap_daily_max() = 6
    and screening_v2.whatsapp_tap_offer_gap_minutes() = 30);
  perform _wt.ok(s, 'window_9_to_21', screening_v2.phone_ist_window_open_at() = time '09:00'
    and screening_v2.phone_ist_window_close_at() = time '21:00');
  for r in select p.oid::regprocedure as f, p.prosecdef, p.proconfig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2'
              and (p.proname like 'whatsapp\_tap\_%' or p.proname in ('whatsapp_chat_settle_tap', 'list_phone_wa_tap_due',
                                                                     'set_whatsapp_tap_switch')) loop
    perform _wt.ok(s, 'definer ' || r.f, r.prosecdef);
    perform _wt.ok(s, 'search_path ' || r.f, r.proconfig = array['search_path=pg_catalog, screening_v2'], r.proconfig::text);
    perform _wt.ok(s, 'service_only ' || r.f,
      has_function_privilege('service_role', r.f, 'execute')
      and not has_function_privilege('anon', r.f, 'execute')
      and not has_function_privilege('authenticated', r.f, 'execute')
      and not has_function_privilege('public', r.f, 'execute'));
    n := n + 1;
  end loop;
  perform _wt.ok(s, 'functions_counted', n = 19, n::text);   -- 0267: whatsapp_tap_open; 0268: whatsapp_tap_clock
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T01-T02 switch off: today's answer for the same input.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T01_off_cold_yes_button'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.cold('wt-t01', '00101', _wt.at(1));
  perform _wt.tap(false);
  r := _wt.tap_btn(e, _wt.at(1, 5));
  perform _wt.ok(s, 'today_yes', _wt.act(r, 'yes') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'answer_yes', t.answer = 'yes' and t.answer_source = 'button');
  perform _wt.ok(s, 'yes_in_hours', _wt.replies(e, 'yes_in_hours') = 1 and _wt.replies(e, 'tap_calling') = 0);
  perform _wt.ok(s, 'no_stamp', t.tap_at is null and t.tap_outcome is null and t.tap_count_day = 0);
  perform _wt.ok(s, 'not_listed', not _wt.listed(e, _wt.at(1, 5)));
end;
$$;

do $$
declare s constant text := 'T02_off_warm'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.warm('wt-t02', '00201', _wt.at(2));
  perform _wt.tap(false);
  r := _wt.tap_btn(e, _wt.at(2, 3));
  perform _wt.ok(s, 'button_ack', _wt.act(r, 'ack') = 1, r::text);
  t := _wt.thread(e);
  -- FX-7: the (already sent) button after the switch went off gets today's Yes acknowledgement, never silence
  perform _wt.ok(s, 'nothing_written', t.tap_at is null and t.tap_outcome is null and t.tap_count_day = 0
    and _wt.all_replies(e) = 1 and _wt.replies(e, 'yes_soon') = 1);
  perform _wt.ok(s, 'still_waits', _wt.gate(e, _wt.at(2, 4)) = 'wa_wait');
  -- a typed "abhi call karo" (class other + tap) goes to the chat as today
  r := _wt.inbound(e, 'text', null, 'other', 'abhi call karo', _wt.at(2, 5), true, true);
  perform _wt.ok(s, 'typed_chat', _wt.act(r, 'chat') = 1, r::text);
  perform _wt.ok(s, 'typed_nothing_written', (_wt.thread(e)).tap_outcome is null);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T03-T04 the warm tap.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T03_warm_tap'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.warm('wt-t03', '00301', _wt.at(3, 1));
  perform _wt.tap(true);
  perform _wt.ok(s, 'waits_before', _wt.gate(e, _wt.at(3, 3)) = 'wa_wait' and not _wt.dialable(e, _wt.at(3, 3)));
  r := _wt.tap_btn(e, _wt.at(3, 3));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'thread_stamp', t.tap_at = _wt.at(3, 3) and t.tap_engagement_id = e and t.tap_outcome = 'stamped'
    and t.tap_count_day = 1 and t.tap_day = screening_v2.phone_ist_date(_wt.at(3, 3)));
  perform _wt.ok(s, 'tap_calling', _wt.replies(e, 'tap_calling') = 1 and _wt.all_replies(e) = 1);
  perform _wt.ok(s, 'gate_ok_inside_wait', _wt.gate(e, _wt.at(3, 4)) = 'ok' and _wt.dialable(e, _wt.at(3, 4)));
  perform _wt.ok(s, 'listed', _wt.listed(e, _wt.at(3, 4)));
  perform _wt.ok(s, 'honoured', screening_v2.whatsapp_tap_honoured(e, _wt.at(3, 4)));
  -- T04: a double tap inside the ttl: again, nothing written, no second reply
  r := _wt.tap_btn(e, _wt.at(3, 4));
  perform _wt.ok(s, 'again', _wt.act(r, 'tap_again') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'one_stamp_one_reply', t.tap_at = _wt.at(3, 3) and t.tap_outcome = 'stamped'
    and _wt.replies(e, 'tap_calling') = 1 and t.tap_count_day = 2);
  -- admission dials it (inside the 10-minute notice wait)
  r := _wt.admit(e, 'initial', _wt.at(3, 5));
  perform _wt.ok(s, 'admitted', r->>'status' = 'ok', r::text);
  perform _wt.ok(s, 'no_longer_honoured', not screening_v2.whatsapp_tap_honoured(e, _wt.at(3, 5))
    and not _wt.listed(e, _wt.at(3, 5)));
  -- the ttl: a stamp older than 10 minutes is not honoured
  perform _wt.ok(s, 'ttl', not exists (select 1 from screening_v2.whatsapp_threads x
    where x.id = t.id and screening_v2.whatsapp_tap_honoured(e, _wt.at(3, 14))));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T05-T10 hard rules.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T05_out_of_hours'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.warm('wt-t05', '00501', _wt.at(5, 1));
  perform _wt.tap(true);
  r := _wt.tap_btn(e, _wt.at(5, 745));            -- 21:30 IST
  perform _wt.ok(s, 'out_of_hours', _wt.act(r, 'tap_out_of_hours') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'no_stamp', t.tap_at is null and t.tap_outcome = 'out_of_hours');
  perform _wt.ok(s, 'reply', _wt.replies(e, 'tap_out_of_hours') = 1 and _wt.all_replies(e) = 1);
  perform _wt.ok(s, 'not_listed', not _wt.listed(e, _wt.at(5, 746)));
end;
$$;

do $$
declare s constant text := 'T06_do_not_call'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  -- opted out: nothing reaches tap code
  e := _wt.warm('wt-t06', '00601', _wt.at(6, 1));
  perform _wt.tap(true);
  update screening_v2.whatsapp_threads set opted_out_at = _wt.at(6, 2) where application_link_id = _wt.link_of(e);
  r := _wt.tap_btn(e, _wt.at(6, 3));
  perform _wt.ok(s, 'opted_out', _wt.act(r, 'opted_out') = 1, r::text);
  perform _wt.ok(s, 'no_reply', _wt.all_replies(e) = 0 and (_wt.thread(e)).tap_outcome is null);
  -- a do-not-call suppression without an opt-out: closed, the team looks
  e2 := _wt.warm('wt-t06b', '00602', _wt.at(6, 10));
  perform _wt.tap(true);
  perform screening_v2.suppress_candidate_phone(_wt.cand_of(e2), 'candidate_opt_out', 'candidate', null, _wt.at(6, 11));
  r := _wt.tap_btn(e2, _wt.at(6, 12));
  perform _wt.ok(s, 'suppressed_closed', _wt.act(r, 'tap_closed') = 1, r::text);
  t := _wt.thread(e2);
  perform _wt.ok(s, 'closed_reply_team', _wt.replies(e2, 'tap_closed') = 1 and t.needs_team and t.tap_at is null);
  perform _wt.ok(s, 'not_listed', not _wt.listed(e2, _wt.at(6, 13)));
end;
$$;

do $$
declare s constant text := 'T07_two_a_day_and_guard_b'; e uuid; mm uuid; c uuid; a uuid; b uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  -- 2 dials of this cycle today
  e := _wt.fx('wt-t07', '00701');
  perform _wt.bare(e, _wt.at(7, -2));
  perform _wt.attempt(e, _wt.at(7, -60), 'ended', 'no_answer', false);
  perform _wt.attempt(e, _wt.at(7, -30), 'ended', 'no_answer', false);
  r := _wt.tap_btn(e, _wt.at(7, 5));
  perform _wt.ok(s, 'two_today_tomorrow', _wt.act(r, 'tap_tomorrow') = 1, r::text);
  perform _wt.ok(s, 'reply', _wt.replies(e, 'tap_tomorrow') = 1 and (_wt.thread(e)).tap_at is null);
  -- Guard B: the same person was dialled today on another application
  mm := _wt.mapping('wt-t07b', _wt.r('legacy'));
  c := _wt.candidate('wt-t07b', '00702', _wt.r('legacy'));
  a := _wt.eng(_wt.link('wt-t07b', '-a', mm, c));
  b := _wt.eng(_wt.link('wt-t07b', '-b', mm, c));
  perform _wt.attempt(a, _wt.at(7, -45), 'ended', 'no_answer', false);
  perform _wt.bare(b, _wt.at(7, -2));
  r := _wt.tap_btn(b, _wt.at(7, 6));
  perform _wt.ok(s, 'guard_b_tomorrow', _wt.act(r, 'tap_tomorrow') = 1, r::text);
  perform _wt.ok(s, 'guard_b_no_stamp', (_wt.thread(b)).tap_at is null and not _wt.listed(b, _wt.at(7, 6)));
end;
$$;

do $$
declare s constant text := 'T08_three_per_cycle'; e uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e := _wt.fx('wt-t08', '00801');
  perform _wt.attempt(e, _wt.at(5), 'ended', 'disconnected', true);
  perform _wt.attempt(e, _wt.at(6), 'ended', 'disconnected', true);
  perform _wt.attempt(e, _wt.at(7), 'ended', 'disconnected', true);
  perform _wt.bare(e, _wt.at(8, -2));
  r := _wt.tap_btn(e, _wt.at(8, 5));
  perform _wt.ok(s, 'closed', _wt.act(r, 'tap_closed') = 1, r::text);
  perform _wt.ok(s, 'team', (_wt.thread(e)).needs_team and _wt.replies(e, 'tap_closed') = 1);
end;
$$;

do $$
declare s constant text := 'T09_halt_and_test_gate'; e uuid; r jsonb; g uuid;
begin
  e := _wt.warm('wt-t09', '00901', _wt.at(9, 1));
  perform _wt.tap(true);
  update screening_v2.phone_control set halted_at = _wt.at(9, 2), halt_reason = 'operator_pause', halt_actor_id = _wt.actor()
   where control_key = 'default';
  r := _wt.tap_btn(e, _wt.at(9, 3));
  perform _wt.ok(s, 'halted_soon', _wt.act(r, 'tap_soon') = 1, r::text);
  perform _wt.ok(s, 'halted_no_stamp', (_wt.thread(e)).tap_at is null and _wt.replies(e, 'tap_soon') = 1);
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
  values (_wt.cand_of(e), e, _wt.actor(), 'wt-t09-gate', _wt.at(9, 4), _wt.at(9, 60)) returning id into g;
  r := _wt.tap_btn(e, _wt.at(9, 5));
  perform _wt.ok(s, 'test_gate_soon', _wt.act(r, 'tap_soon') = 1, r::text);
  perform _wt.ok(s, 'test_gate_no_stamp', (_wt.thread(e)).tap_at is null);
  update screening_v2.phone_test_gates set consumed_at = _wt.at(9, 6) where id = g;
end;
$$;

do $$
declare s constant text := 'T10_guard_a'; mm uuid; c uuid; a uuid; b uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  mm := _wt.mapping('wt-t10', _wt.r('legacy'));
  c := _wt.candidate('wt-t10', '01001', _wt.r('legacy'));
  a := _wt.eng(_wt.link('wt-t10', '-a', mm, c));
  b := _wt.eng(_wt.link('wt-t10', '-b', mm, c));
  perform _wt.attempt(a, _wt.at(10, 4), 'ringing', null, false, _wt.at(10, 20));   -- live on the line
  perform _wt.bare(b, _wt.at(10, -2));
  r := _wt.tap_btn(b, _wt.at(10, 5));
  perform _wt.ok(s, 'in_call', _wt.act(r, 'tap_in_call') = 1, r::text);
  perform _wt.ok(s, 'no_reply_no_stamp', _wt.all_replies(b) = 0 and (_wt.thread(b)).tap_at is null
    and (_wt.thread(b)).tap_outcome is null);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T11 a missed call's retry brought forward (X4).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T11_retry_moved'; e uuid; e2 uuid; a uuid; a2 uuid; r jsonb; n integer;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e := _wt.fx('wt-t11', '01101', null, 'awaiting_retry');
  a := _wt.attempt(e, _wt.at(11), 'ended', 'no_answer', false);
  update screening_v2.phone_engagements
     set next_eligible_at = _wt.at(11, 300), last_attempt_at = _wt.at(11), no_answer_attempts = 1
   where id = e;
  perform _wt.bare(e, _wt.at(11, 1));
  r := _wt.tap_btn(e, _wt.at(11, 30));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  perform _wt.ok(s, 'moved', _wt.state(e) = 'eligible/call_now' and _wt.next_at(e) = _wt.at(11, 30), _wt.state(e));
  select count(*) into n from screening_v2.phone_call_events
   where provider_event_id = 'wa_tap:' || e || ':' || a and event_type = 'engagement.call_now_retry'
     and source = 'internal' and metadata->>'site' = 'whatsapp_tap';
  perform _wt.ok(s, 'one_ledger_row', n = 1, n::text);
  perform _wt.ok(s, 'listed_x4', _wt.listed(e, _wt.at(11, 31)));
  perform _wt.ok(s, 'tap_calling', _wt.replies(e, 'tap_calling') = 1);
  -- the same retry brought forward once already (its ledger row exists): no second row, nothing moved
  e2 := _wt.fx('wt-t11b', '01102', null, 'awaiting_retry');
  a2 := _wt.attempt(e2, _wt.at(11, 40), 'ended', 'no_answer', false);
  update screening_v2.phone_engagements
     set next_eligible_at = _wt.at(11, 340), last_attempt_at = _wt.at(11, 40), no_answer_attempts = 1
   where id = e2;
  insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, event_type, received_at, applied,
                                              metadata, created_at)
  values ('internal', 'wa_tap:' || e2 || ':' || a2, e2, 'engagement.call_now_retry', _wt.at(11, 41), true, '{}'::jsonb, _wt.at(11, 41));
  perform _wt.bare(e2, _wt.at(11, 41));
  r := _wt.tap_btn(e2, _wt.at(11, 45));
  perform _wt.ok(s, 'second_soon', _wt.act(r, 'tap_soon') = 1, r::text);
  select count(*) into n from screening_v2.phone_call_events where provider_event_id like 'wa_tap:' || e2 || ':%';
  perform _wt.ok(s, 'still_one_row', n = 1, n::text);
  perform _wt.ok(s, 'undone', _wt.state(e2) = 'awaiting_retry/-' and _wt.next_at(e2) = _wt.at(11, 340)
    and (_wt.thread(e2)).tap_at is null and not _wt.listed(e2, _wt.at(11, 46)), _wt.state(e2));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T12 the cold Yes button is the fast lane; late yes; stale.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T12_cold_yes_button'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.cold('wt-t12', '01201', _wt.at(12));
  perform _wt.tap(true);
  r := _wt.inbound(e, 'button', 'yes', null, null, _wt.at(12, 5));      -- the template's Yes button, no tap flag
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'answer_written', t.answer = 'yes' and t.answer_source = 'button' and t.answer_at = _wt.at(12, 5));
  perform _wt.ok(s, 'tap_calling_not_yes_in_hours', _wt.replies(e, 'tap_calling') = 1 and _wt.replies(e, 'yes_in_hours') = 0);
  perform _wt.ok(s, 'listed', _wt.listed(e, _wt.at(12, 6)) and _wt.gate(e, _wt.at(12, 6)) = 'ok');
  -- stale: an older tap never overrides the newer answer
  r := _wt.inbound(e, 'button', 'yes', null, null, _wt.at(12, 4), true);
  perform _wt.ok(s, 'stale', _wt.act(r, 'stale') = 1, r::text);
  -- after a No (the question closed): today's late yes, no call
  e2 := _wt.cold('wt-t12b', '01202', _wt.at(12, 30));
  perform _wt.tap(true);
  r := _wt.inbound(e2, 'button', 'no', null, null, _wt.at(12, 31));
  perform _wt.ok(s, 'no', _wt.act(r, 'no') = 1, r::text);
  -- "Call me now" after the No is today's late yes (the cycle stays closed), then a Yes is yes_again
  r := _wt.tap_btn(e2, _wt.at(12, 33));
  perform _wt.ok(s, 'late_now_is_late_yes', _wt.act(r, 'late_yes') = 1 and _wt.replies(e2, 'late_yes') = 1
    and (_wt.thread(e2)).needs_team and _wt.state(e2) = 'cancelled/whatsapp_not_interested', r::text);
  r := _wt.inbound(e2, 'button', 'yes', null, null, _wt.at(12, 35));
  perform _wt.ok(s, 'then_yes_again', _wt.act(r, 'yes_again') = 1, r::text);
  perform _wt.ok(s, 'never_stamped', (_wt.thread(e2)).tap_at is null and (_wt.thread(e2)).tap_outcome is null);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T13-T14 the tap notice waits 2 hours.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T13_tap_notice_wait'; e uuid; e2 uuid; e3 uuid; m screening_v2.whatsapp_messages%rowtype; r jsonb;
begin
  perform _wt.tap(true);
  e := _wt.warm('wt-t13', '01301', _wt.at(13, 1), true);
  select * into m from screening_v2.whatsapp_messages where engagement_id = e;
  perform _wt.ok(s, 'variant_tap', m.variant = 'tap' and m.status = 'sent' and m.sent_at = _wt.at(13, 1));
  perform _wt.ok(s, 'choose_again_tap', screening_v2.whatsapp_tap_choose(m.id, false, _wt.at(13, 2)) = 'tap');
  perform _wt.ok(s, 'wait_11', _wt.gate(e, _wt.at(13, 12)) = 'wa_wait');
  perform _wt.ok(s, 'wait_119', _wt.gate(e, _wt.at(13, 120)) = 'wa_wait');
  perform _wt.ok(s, 'ok_120', _wt.gate(e, _wt.at(13, 121)) = 'ok');
  perform _wt.ok(s, 'wait_until_120', screening_v2.whatsapp_wait_until(e, _wt.at(13, 5)) = _wt.at(13, 121));
  -- admission parks it until the automatic call (X3), not 10 minutes
  r := _wt.admit(e, 'initial', _wt.at(13, 5));
  perform _wt.ok(s, 'parked_to_auto', r->>'mapping_status' = 'wa_wait' and _wt.next_at(e) = _wt.at(13, 121), r::text);
  -- sent 19:30 IST: after 21:00 the window is closed; the next day from 09:00 the gate answers ok
  e2 := _wt.warm('wt-t13b', '01302', _wt.at(13, 625), true);
  perform _wt.ok(s, 'evening_wait', _wt.gate(e2, _wt.at(13, 714)) = 'wa_wait'
    and not screening_v2.phone_ist_window_open(_wt.at(13, 746)));
  perform _wt.ok(s, 'next_day_ok', _wt.gate(e2, _wt.at(14, -5)) = 'ok' and _wt.dialable(e2, _wt.at(14, -5)));
  -- a plain notice keeps 0216's 10 minutes
  perform _wt.tap(false);
  e3 := _wt.warm('wt-t13c', '01303', _wt.at(13, 300));
  perform _wt.ok(s, 'plain_variant', (select variant from screening_v2.whatsapp_messages where engagement_id = e3) is null);
  perform _wt.ok(s, 'plain_10', _wt.gate(e3, _wt.at(13, 309)) = 'wa_wait' and _wt.gate(e3, _wt.at(13, 310)) = 'ok'
    and screening_v2.whatsapp_wait_until(e3, _wt.at(13, 301)) = _wt.at(13, 310));
end;
$$;

do $$
declare s constant text := 'T14_switch_off_keeps_promise'; e uuid; e0 uuid; r jsonb;
begin
  -- a tap notice nobody tapped: with the switch off its promise (the automatic call) still holds
  perform _wt.tap(true);
  e0 := _wt.warm('wt-t14a', '01402', _wt.at(14, 0), true);
  perform _wt.tap(false);
  perform _wt.ok(s, 'promise_waits', _wt.gate(e0, _wt.at(14, 3)) = 'wa_wait' and _wt.gate(e0, _wt.at(14, 119)) = 'wa_wait'
    and _wt.gate(e0, _wt.at(14, 120)) = 'ok');
  perform _wt.tap(true);
  e := _wt.warm('wt-t14', '01401', _wt.at(14, 60), true);
  r := _wt.tap_btn(e, _wt.at(14, 62));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  perform _wt.tap(false);
  perform _wt.ok(s, 'not_honoured', not screening_v2.whatsapp_tap_honoured(e, _wt.at(14, 63)));
  perform _wt.ok(s, 'not_listed', not _wt.listed(e, _wt.at(14, 63)));
  -- FX-15: the candidate asked (stamped) while the switch was on: the ask ends the wait whatever the switch
  -- (the normal order and every rule decide the dial, never the urgent read)
  perform _wt.ok(s, 'asked_no_wait', _wt.gate(e, _wt.at(14, 63)) = 'ok');
  -- and a later tap is today's ack
  r := _wt.tap_btn(e, _wt.at(14, 64));
  perform _wt.ok(s, 'off_ack', _wt.act(r, 'ack') = 1, r::text);
  perform _wt.ok(s, 'choose_plain_when_off', screening_v2.whatsapp_tap_choose(gen_random_uuid(), true, _wt.at(14, 64)) = 'not_found');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T15 follow-ups.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T15_followups'; em uuid; er uuid; el uuid; eo uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  em := _wt.fx('wt-t15m', '01501'); perform _wt.bare(em, _wt.at(15, -2));
  er := _wt.fx('wt-t15r', '01502'); perform _wt.bare(er, _wt.at(15, -2));
  el := _wt.fx('wt-t15l', '01503'); perform _wt.bare(el, _wt.at(15, -2));
  eo := _wt.fx('wt-t15o', '01504'); perform _wt.bare(eo, _wt.at(15, -2));
  perform _wt.ok(s, 'm_stamped', _wt.act(_wt.tap_btn(em, _wt.at(15, 1)), 'tap_stamped') = 1);
  perform _wt.ok(s, 'r_stamped', _wt.act(_wt.tap_btn(er, _wt.at(15, 1)), 'tap_stamped') = 1);
  perform _wt.ok(s, 'l_stamped', _wt.act(_wt.tap_btn(el, _wt.at(15, 1)), 'tap_stamped') = 1);
  perform _wt.ok(s, 'o_stamped', _wt.act(_wt.tap_btn(eo, _wt.at(15, 1)), 'tap_stamped') = 1);
  -- em: rang, no answer; er: answered and talked
  perform _wt.attempt(em, _wt.at(15, 2), 'ended', 'no_answer', false);
  perform _wt.attempt(er, _wt.at(15, 2), 'ended', 'completed', true);
  -- eo: its last message is 25 hours old by the time the ttl ends
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(14, -10) where application_link_id = _wt.link_of(eo);
  r := screening_v2.whatsapp_tap_followups(_wt.at(15, 5), 20);
  perform _wt.ok(s, 'first_pass', r->>'status' = 'ok', r::text);
  perform _wt.ok(s, 'missed_once', _wt.replies(em, 'tap_missed') = 1 and (_wt.thread(em)).tap_followup_at = _wt.at(15, 5));
  perform _wt.ok(s, 'reached_silent', _wt.all_replies(er) = 1 and (_wt.thread(er)).tap_followup_at = _wt.at(15, 5));
  perform _wt.ok(s, 'lapsed_waits_ttl', _wt.replies(el, 'tap_lapsed') = 0 and (_wt.thread(el)).tap_followup_at is null);
  r := screening_v2.whatsapp_tap_followups(_wt.at(15, 12), 20);
  perform _wt.ok(s, 'missed_not_twice', _wt.replies(em, 'tap_missed') = 1);
  perform _wt.ok(s, 'lapsed', _wt.replies(el, 'tap_lapsed') = 1 and (_wt.thread(el)).tap_followup_at = _wt.at(15, 12));
  perform _wt.ok(s, 'outside_24h_silent', _wt.replies(eo, 'tap_lapsed') = 0 and (_wt.thread(eo)).tap_followup_at = _wt.at(15, 12));
  -- a tap after the follow-up starts a new one: the "tap again" path
  r := _wt.tap_btn(em, _wt.at(15, 20));
  perform _wt.ok(s, 'tap_again_after_missed', _wt.act(r, 'tap_stamped') = 1 and _wt.listed(em, _wt.at(15, 21)), r::text);
  perform _wt.ok(s, 'invalid', screening_v2.whatsapp_tap_followups(null, 5)->>'status' = 'invalid_request');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T16 the chat offer (R-1).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T16_chat_offer'; e uuid; th uuid; r jsonb; offer constant text := 'Shall I call you now? Tap Call me now and your phone will ring within a couple of minutes.';
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e := _wt.fx('wt-t16', '01601');
  th := _wt.bare(e, _wt.at(16, -2));
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(16, 1) where id = th;
  -- a normal chat reply stays plain
  r := screening_v2.whatsapp_chat_settle(th, _wt.at(16, 1), 'reply', 'It is a short screening call.', null, _wt.at(16, 2));
  perform _wt.ok(s, 'plain_reply', r->>'sent' = 'chat' and _wt.replies(e, 'chat') = 1 and _wt.replies(e, 'chat_tap') = 0);
  -- the model proposed now: the offer with the button
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 3), 'reply', offer, null, _wt.at(16, 4));
  perform _wt.ok(s, 'offer_button', (r->>'tap')::boolean and r->>'status' = 'ok' and r->>'sent' = 'chat'
    and _wt.replies(e, 'chat_tap') = 1 and _wt.replies(e, 'chat') = 1, r::text);
  perform _wt.ok(s, 'offer_text_kept', exists (select 1 from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_chat_messages c on c.id = m.chat_message_id
    where m.thread_id = th and m.reply_code = 'chat_tap' and c.body = offer and c.direction = 'out'));
  -- again within 30 minutes: plain, no button
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 20), 'reply', offer, null, _wt.at(16, 21));
  -- FX-2: inside the gap nothing is settled (the API sends other words): never the offer without its button
  perform _wt.ok(s, 'gap_plain', r->>'status' = 'no_offer' and r->>'reason' = 'gap' and not (r->>'tap')::boolean
    and _wt.replies(e, 'chat_tap') = 1 and _wt.replies(e, 'chat') = 1, r::text);
  -- after 30 minutes: the button again
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 34), 'reply', offer, null, _wt.at(16, 35));
  perform _wt.ok(s, 'after_gap', (r->>'tap')::boolean and _wt.replies(e, 'chat_tap') = 2, r::text);
  -- switch off: never the button
  perform _wt.tap(false);
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 80), 'reply', offer, null, _wt.at(16, 81));
  perform _wt.ok(s, 'off_plain', r->>'status' = 'no_offer' and r->>'reason' = 'off' and not (r->>'tap')::boolean
    and _wt.replies(e, 'chat_tap') = 2 and _wt.replies(e, 'chat') = 1, r::text);
  -- a handoff is today's handoff
  perform _wt.tap(true);
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 120), 'handoff', null, null, _wt.at(16, 121));
  perform _wt.ok(s, 'handoff', r->>'sent' = 'handoff' and not (r->>'tap')::boolean, r::text);
  perform _wt.ok(s, 'invalid_passes_through', screening_v2.whatsapp_chat_settle_tap(th, _wt.at(16, 130), 'reply', '', null, _wt.at(16, 131))->>'status' = 'invalid_request');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T17 the 7th tap of a day.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T17_daily_max'; e uuid; r jsonb; i integer;
begin
  e := _wt.warm('wt-t17', '01701', _wt.at(17, 1));
  perform _wt.tap(true);
  for i in 1..7 loop
    r := _wt.tap_btn(e, _wt.at(17, 745 + i));       -- 21:31.. IST: each answers out_of_hours
    perform _wt.ok(s, 'tap_' || i, _wt.act(r, 'tap_out_of_hours') = 1, r::text);
  end loop;
  perform _wt.ok(s, 'six_replies', _wt.replies(e, 'tap_out_of_hours') = 6, _wt.replies(e, 'tap_out_of_hours')::text);
  perform _wt.ok(s, 'team', (_wt.thread(e)).needs_team and (_wt.thread(e)).tap_count_day = 7);
  -- the next IST day counts again
  r := _wt.tap_btn(e, _wt.at(18, -10));            -- 08:55 IST
  perform _wt.ok(s, 'day_roll', _wt.act(r, 'tap_out_of_hours') = 1 and (_wt.thread(e)).tap_count_day = 1
    and _wt.replies(e, 'tap_out_of_hours') = 7);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T18 a Lexy thread is unchanged by the tap flag.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T18_lexy'; th uuid; d text := screening_v2.sha256_hex('+919999318001'); a jsonb; b jsonb; q text;
begin
  perform _wt.tap(true);
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  values (gen_random_uuid(), gen_random_uuid(), 'lexy', d, _wt.at(18, 1), _wt.at(18, 1), _wt.at(18, 1), _wt.at(18, 1))
  returning id into th;
  q := $q$select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
         'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text), 'from_sha', %L, 'thread_hint', %L,
         'kind', %L, 'choice', %L, 'class', %L, 'text', %L, 'tap', %s,
         'at', '2026-11-20T04:00:00Z'))), true, '2026-11-20T04:00:00Z'::timestamptz)$q$;
  a := _wt.dry(format(q, d, th, 'text', null, 'yes', 'call me now', 'true'));
  b := _wt.dry(format(q, d, th, 'text', null, 'yes', 'call me now', 'null'));
  perform _wt.ok(s, 'text_same', a->'actions' = b->'actions' and a->>'matched' = '1', a::text || ' / ' || b::text);
  a := _wt.dry(format(q, d, th, 'button', 'yes', null, null, 'true'));
  b := _wt.dry(format(q, d, th, 'button', 'yes', null, null, 'null'));
  perform _wt.ok(s, 'button_same', a->'actions' = b->'actions', a::text || ' / ' || b::text);
  perform _wt.ok(s, 'no_tap_key', not exists (select 1 from jsonb_object_keys(a->'actions') k where k like 'tap\_%'));
  perform _wt.ok(s, 'takes_never_lexy', not screening_v2.whatsapp_tap_takes(th, 'now', 'button', _wt.at(18, 2)));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T19 the switch and the overview.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T19_switch'; v integer; r jsonb; c screening_v2.whatsapp_control%rowtype;
begin
  update screening_v2.whatsapp_control set tap_on = false, tap_first_on_at = null, ever_on_at = null where control_key = 'default';
  select version into v from screening_v2.whatsapp_control where control_key = 'default';
  r := screening_v2.set_whatsapp_tap_switch(true, null, v - 1, _wt.actor(), _wt.at(19));
  perform _wt.ok(s, 'version_conflict', r->>'status' = 'version_conflict' and (r->>'version')::int = v, r::text);
  r := screening_v2.set_whatsapp_tap_switch(true, 5, v, _wt.actor(), _wt.at(19));
  perform _wt.ok(s, 'wait_5_invalid', r->>'status' = 'invalid_request', r::text);
  r := screening_v2.set_whatsapp_tap_switch(true, 481, v, _wt.actor(), _wt.at(19));
  perform _wt.ok(s, 'wait_481_invalid', r->>'status' = 'invalid_request', r::text);
  r := screening_v2.set_whatsapp_tap_switch(true, 90, v, _wt.actor(), _wt.at(19, 1));
  perform _wt.ok(s, 'on', r->>'status' = 'ok' and (r->>'version')::int = v + 1, r::text);
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wt.ok(s, 'written', c.tap_on and c.tap_wait_minutes = 90 and c.tap_first_on_at = _wt.at(19, 1)
    and c.ever_on_at = _wt.at(19, 1) and c.updated_by = _wt.actor());
  perform _wt.ok(s, 'event', exists (select 1 from screening_v2.whatsapp_control_events
    where switch_name = 'tap' and turned_on and version = v + 1 and at = _wt.at(19, 1)));
  perform _wt.ok(s, 'auto_at_90', screening_v2.whatsapp_tap_auto_at(_wt.at(19)) = _wt.at(19, 90));
  r := screening_v2.set_whatsapp_tap_switch(false, null, v + 1, _wt.actor(), _wt.at(19, 2));
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wt.ok(s, 'off_keeps_wait', r->>'status' = 'ok' and not c.tap_on and c.tap_wait_minutes = 90
    and c.tap_first_on_at = _wt.at(19, 1) and c.ever_on_at = _wt.at(19, 1));
  perform _wt.ok(s, 'invalid_null', screening_v2.set_whatsapp_tap_switch(null, null, v + 2, _wt.actor(), _wt.at(19, 3))->>'status' = 'invalid_request');
  update screening_v2.whatsapp_control set tap_wait_minutes = 120 where control_key = 'default';
  -- the overview of day 15 (T15's taps and follow-ups)
  r := screening_v2.whatsapp_tap_overview(_wt.at(15, 30));
  perform _wt.ok(s, 'overview', r->>'status' = 'ok' and (r->'today'->>'missed')::int >= 1 and (r->'today'->>'lapsed')::int >= 1
    and (r->'today'->>'taps')::int >= 5 and (r->>'tap_wait_minutes')::int = 120 and r ? 'version', r::text);
  r := screening_v2.whatsapp_tap_overview(_wt.at(3, 30));
  perform _wt.ok(s, 'overview_dialled_2min', (r->'today'->>'dialled_2min')::int >= 1, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T21-T22 X3: a tap ends the gate's own park, never another hold.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T21_gate_park_ended'; e uuid; r jsonb;
begin
  perform _wt.tap(true);
  e := _wt.warm('wt-t21', '02101', _wt.at(21, 1), true);
  r := _wt.admit(e, 'initial', _wt.at(21, 4));           -- the legacy read's path parks it
  perform _wt.ok(s, 'parked', r->>'mapping_status' = 'wa_wait' and _wt.next_at(e) = _wt.at(21, 121), r::text);
  r := _wt.tap_btn(e, _wt.at(21, 5));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  perform _wt.ok(s, 'park_ended', _wt.next_at(e) = _wt.at(21, 5) and _wt.state(e) = 'eligible/-', _wt.state(e));
  perform _wt.ok(s, 'listed', _wt.listed(e, _wt.at(21, 5)));
  r := _wt.admit(e, 'initial', _wt.at(21, 6));
  perform _wt.ok(s, 'admitted', r->>'status' = 'ok', r::text);
end;
$$;

do $$
declare s constant text := 'T22_other_hold_kept'; e uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e := _wt.fx('wt-t22', '02201');
  perform _wt.attempt(e, _wt.at(22, -60), 'ended', 'completed', true);    -- dialled today: announced
  update screening_v2.phone_engagements set next_eligible_at = _wt.at(22, 60) where id = e;   -- a callback hold
  perform _wt.bare(e, _wt.at(22, -2));
  r := _wt.tap_btn(e, _wt.at(22, 5));
  perform _wt.ok(s, 'soon', _wt.act(r, 'tap_soon') = 1, r::text);
  perform _wt.ok(s, 'hold_kept', _wt.next_at(e) = _wt.at(22, 60) and (_wt.thread(e)).tap_at is null
    and not _wt.listed(e, _wt.at(22, 6)));
  -- a hold longer than the gate's own park on a never-dialled cycle is kept too
  delete from screening_v2.phone_call_attempts where engagement_id = e;
  update screening_v2.phone_engagements set next_eligible_at = _wt.at(22, 90) where id = e;
  r := _wt.tap_btn(e, _wt.at(22, 10));
  perform _wt.ok(s, 'long_hold_soon', _wt.act(r, 'tap_soon') = 1 and _wt.next_at(e) = _wt.at(22, 90), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T23-T24 M1 and M2.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T23_m1_typed_now_cold'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.cold('wt-t23', '02301', _wt.at(23));
  perform _wt.tap(true);
  r := _wt.inbound(e, 'text', null, 'yes', 'call me now', _wt.at(23, 4), true);
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'yes_written', t.answer = 'yes' and t.answer_source = 'text' and t.answer_at = _wt.at(23, 4));
  perform _wt.ok(s, 'gate_ok', _wt.gate(e, _wt.at(23, 5)) = 'ok' and _wt.listed(e, _wt.at(23, 5)));
  -- and a cold tap that cannot be called now still keeps the Yes (no 48-hour close)
  e := _wt.cold('wt-t23b', '02302', _wt.at(23, 30));
  perform _wt.tap(true);
  r := _wt.inbound(e, 'text', null, 'yes', 'call me now', _wt.at(23, 746), true);    -- 21:31 IST
  perform _wt.ok(s, 'night_yes_kept', _wt.act(r, 'tap_out_of_hours') = 1 and (_wt.thread(e)).answer = 'yes', r::text);
end;
$$;

do $$
declare s constant text := 'T24_m2_newest_word'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wt.warm('wt-t24', '02401', _wt.at(24, 1));
  perform _wt.tap(true);
  r := _wt.inbound(e, 'button', 'tomorrow', null, null, _wt.at(24, 2));
  perform _wt.ok(s, 'deferred', _wt.act(r, 'tomorrow') = 1 and _wt.gate(e, _wt.at(24, 3)) = 'wa_deferred', r::text);
  r := _wt.tap_btn(e, _wt.at(24, 4));
  perform _wt.ok(s, 'tap_wins', _wt.act(r, 'tap_stamped') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'deferral_cleared', t.deferred_until is null and _wt.listed(e, _wt.at(24, 5)));
  e2 := _wt.warm('wt-t24b', '02402', _wt.at(24, 60));
  perform _wt.tap(true);
  r := _wt.inbound(e2, 'text', null, 'stop_maybe', 'stop calling me in the morning', _wt.at(24, 61));
  perform _wt.ok(s, 'confirm_stop', _wt.act(r, 'stop_maybe') = 1 and _wt.gate(e2, _wt.at(24, 62)) = 'wa_confirm', r::text);
  r := _wt.tap_btn(e2, _wt.at(24, 63));
  perform _wt.ok(s, 'tap_after_stop_maybe', _wt.act(r, 'tap_stamped') = 1, r::text);
  perform _wt.ok(s, 'confirm_cleared', (_wt.thread(e2)).pending_confirm is null and _wt.listed(e2, _wt.at(24, 64)));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T25 X2: a tap notice is in flight only in its last 10 minutes, so the planner keeps going.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T25_planner_pacing'; a uuid; b uuid; c uuid; d uuid; r jsonb;
begin
  perform _wt.tap(true);
  a := _wt.warm('wt-t25', '02501', _wt.at(25, 1), true);         -- a tap notice, sent 09:06, call at 11:06
  update screening_v2.whatsapp_control set warm_held_at = null where control_key = 'default';
  b := _wt.fx('wt-t25b', '02502');
  r := screening_v2.whatsapp_plan(_wt.at(25, 50), 200, 15, 25);   -- 50 minutes after the tap notice
  perform _wt.ok(s, 'b_queued_not_paced', (select status from screening_v2.whatsapp_messages where engagement_id = b) = 'queued', r::text);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wt.at(0)
   where id = b;
  -- in its last 10 minutes the tap notice counts again, but is stale only 30 minutes after that point
  c := _wt.fx('wt-t25c', '02503');
  update screening_v2.phone_engagements set updated_at = _wt.at(25, 110) where id = c;
  r := screening_v2.whatsapp_plan(_wt.at(25, 115), 200, 15, 25);
  perform _wt.ok(s, 'c_queued_not_stale', (select status from screening_v2.whatsapp_messages where engagement_id = c) = 'queued', r::text);
  -- the contrast: were a a plain notice (sent 110 minutes ago), it would be stale and d would wait
  update screening_v2.whatsapp_messages set variant = null where engagement_id = a;
  d := _wt.fx('wt-t25d', '02504');
  update screening_v2.phone_engagements set updated_at = _wt.at(25, 110) where id = d;
  r := screening_v2.whatsapp_plan(_wt.at(25, 116), 200, 15, 25);
  perform _wt.ok(s, 'plain_stale_holds', not exists (select 1 from screening_v2.whatsapp_messages where engagement_id = d), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T26-T29 fix round 1.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T26_fx1_holds_kept'; e uuid; r jsonb; v timestamptz;
begin
  -- 0104's candidate-questions grace on a new cold lead: a Yes tap inside it never ends it (soon, no
  -- stamp); the Yes is written, so the normal read dials when the grace ends
  e := _wt.cold('wt-t26', '02601', _wt.at(26));
  perform _wt.tap(true);
  r := screening_v2.defer_phone_dial_for_questions(e, 150, _wt.at(26, 1));
  perform _wt.ok(s, 'grace_set', r->>'status' = 'deferred', r::text);
  v := _wt.next_at(e);
  r := _wt.tap_btn(e, _wt.at(26, 2));
  perform _wt.ok(s, 'grace_soon', _wt.act(r, 'tap_soon') = 1, r::text);
  perform _wt.ok(s, 'grace_kept', _wt.next_at(e) = v and (_wt.thread(e)).tap_at is null
    and not _wt.listed(e, _wt.at(26, 2)));
  perform _wt.ok(s, 'yes_written', (_wt.thread(e)).answer = 'yes' and _wt.gate(e, _wt.at(26, 4)) = 'ok');
  -- an infra backoff of exactly 15 minutes (0083: updated_at = now, next = now + backoff) is kept
  e := _wt.warm('wt-t26b', '02602', _wt.at(26, 60), true);
  perform _wt.attempt(e, _wt.at(26, 61), 'abandoned', null, false);
  update screening_v2.phone_call_attempts set abandon_reason = 'infra_deferred' where engagement_id = e;
  update screening_v2.phone_engagements set next_eligible_at = _wt.at(26, 77), updated_at = _wt.at(26, 62) where id = e;
  r := _wt.tap_btn(e, _wt.at(26, 63));
  perform _wt.ok(s, 'infra_soon', _wt.act(r, 'tap_soon') = 1 and _wt.next_at(e) = _wt.at(26, 77)
    and (_wt.thread(e)).tap_at is null, r::text);
  -- a 15-minute hold some other writer set without updated_at (not the gate's shape) is kept as well
  e := _wt.warm('wt-t26c', '02603', _wt.at(26, 90), true);
  update screening_v2.phone_engagements set next_eligible_at = _wt.at(26, 100) where id = e;
  r := _wt.tap_btn(e, _wt.at(26, 91));
  perform _wt.ok(s, 'unknown_hold_soon', _wt.act(r, 'tap_soon') = 1 and _wt.next_at(e) = _wt.at(26, 100), r::text);
  -- (the gate's own park is still ended: T21)
end;
$$;

do $$
declare s constant text := 'T27_fx45_followups'; ep uuid; eh uuid; ew uuid; r jsonb;
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  ep := _wt.fx('wt-t27p', '02701'); perform _wt.bare(ep, _wt.at(27, -2));
  ew := _wt.fx('wt-t27w', '02702'); perform _wt.bare(ew, _wt.at(27, -2));
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(27, -1) where application_link_id in (_wt.link_of(ep), _wt.link_of(ew));
  perform _wt.ok(s, 'p_stamped', _wt.act(_wt.tap_btn(ep, _wt.at(27, 1)), 'tap_stamped') = 1);
  -- FX-4: the dial failed at the provider: the phone never rang -> no "Sorry I missed you"
  perform _wt.attempt(ep, _wt.at(27, 2), 'ended', 'provider_error', false);
  r := screening_v2.whatsapp_tap_followups(_wt.at(27, 5), 20);
  perform _wt.ok(s, 'never_rang_not_missed', _wt.replies(ep, 'tap_missed') = 0 and (_wt.thread(ep)).tap_followup_at is null, r::text);
  r := screening_v2.whatsapp_tap_followups(_wt.at(27, 12), 20);
  perform _wt.ok(s, 'never_rang_lapsed', _wt.replies(ep, 'tap_missed') = 0 and _wt.replies(ep, 'tap_lapsed') = 1, r::text);
  -- FX-5: stamped at 20:57 IST, lapsed after 21:00: the out-of-hours text, no "tap again"
  perform _wt.ok(s, 'w_stamped', _wt.act(_wt.tap_btn(ew, _wt.at(27, 712)), 'tap_stamped') = 1);
  r := screening_v2.whatsapp_tap_followups(_wt.at(27, 723), 20);
  perform _wt.ok(s, 'night_lapse_out_of_hours', _wt.replies(ew, 'tap_lapsed') = 0 and _wt.replies(ew, 'tap_out_of_hours') = 1, r::text);
  -- FX-5: lapsed while dialling is halted: the soon text
  eh := _wt.fx('wt-t27h', '02703'); perform _wt.bare(eh, _wt.at(28, -2));
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(28, -1) where application_link_id = _wt.link_of(eh);
  perform _wt.ok(s, 'h_stamped', _wt.act(_wt.tap_btn(eh, _wt.at(28, 1)), 'tap_stamped') = 1);
  update screening_v2.phone_control set halted_at = _wt.at(28, 2), halt_reason = 'operator_pause', halt_actor_id = _wt.actor()
   where control_key = 'default';
  r := screening_v2.whatsapp_tap_followups(_wt.at(28, 12), 20);
  perform _wt.ok(s, 'halted_lapse_soon', _wt.replies(eh, 'tap_lapsed') = 0 and _wt.replies(eh, 'tap_soon') = 1, r::text);
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
end;
$$;

do $$
declare s constant text := 'T28_fx6_number_changed'; e uuid; ec uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype; v timestamptz;
begin
  e := _wt.warm('wt-t28', '02801', _wt.at(28, 60), true);
  perform _wt.tap(true);
  update screening_v2.candidates set phone_e164 = '+919990028019' where id = _wt.cand_of(e);
  v := _wt.next_at(e);
  r := _wt.tap_btn_old(e, _wt.at(28, 62));
  perform _wt.ok(s, 'closed', _wt.act(r, 'tap_closed') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'no_stamp_team', t.tap_at is null and t.needs_team and _wt.replies(e, 'tap_closed') = 1
    and _wt.next_at(e) is not distinct from v and not _wt.listed(e, _wt.at(28, 63)));
  -- a cold Yes tap from the old number writes no Yes either
  ec := _wt.cold('wt-t28c', '02802', _wt.at(28, 90));
  perform _wt.tap(true);
  update screening_v2.candidates set phone_e164 = '+919990028029' where id = _wt.cand_of(ec);
  r := _wt.tap_btn_old(ec, _wt.at(28, 92));
  perform _wt.ok(s, 'cold_closed', _wt.act(r, 'tap_closed') = 1 and (_wt.thread(ec)).answer is null
    and (_wt.thread(ec)).tap_at is null, r::text);
end;
$$;

do $$
declare s constant text := 'T29_fx7_button_after_off'; e uuid; r jsonb;
begin
  e := _wt.warm('wt-t29', '02901', _wt.at(29, 1), true);
  perform _wt.tap(false);
  r := _wt.tap_btn(e, _wt.at(29, 3));
  perform _wt.ok(s, 'ack', _wt.act(r, 'ack') = 1, r::text);
  perform _wt.ok(s, 'yes_soon_once', _wt.replies(e, 'yes_soon') = 1 and (_wt.thread(e)).tap_at is null
    and _wt.gate(e, _wt.at(29, 4)) = 'wa_wait');
  r := _wt.tap_btn(e, _wt.at(29, 5));
  perform _wt.ok(s, 'not_twice', _wt.act(r, 'ack') = 1 and _wt.replies(e, 'yes_soon') = 1, r::text);
  -- after 21:00 IST: today's out-of-hours Yes text
  r := _wt.tap_btn(e, _wt.at(29, 750));
  perform _wt.ok(s, 'night', _wt.replies(e, 'yes_out_of_hours') = 1, r::text);
  -- a typed "call me now" with the switch off is still today's chat / Yes path (not this)
  r := _wt.inbound(e, 'text', null, 'other', 'call me now', _wt.at(29, 751), true, true);
  perform _wt.ok(s, 'typed_unchanged', _wt.act(r, 'ack') = 0, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T30-T31 fix round 2.
-- ═══════════════════════════════════════════════════════════════════════
-- FX-11 (simulation P1): no chat offer while the call is on its way.
do $$
declare s constant text := 'T30_fx11_no_offer_while_calling'; e uuid; e2 uuid; th uuid; th2 uuid; r jsonb; n integer;
  t screening_v2.whatsapp_threads%rowtype;
  offer constant text := 'Shall I call you now? Tap Call me now and your phone will ring within a couple of minutes.';
begin
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e := _wt.fx('wt-t30', '03001');
  th := _wt.bare(e, _wt.at(30, -2));
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(30, 1) where id = th;
  perform _wt.ok(s, 'offerable_before', screening_v2.whatsapp_tap_offerable(th, _wt.at(30, 2)));
  -- a typed request went to the chat (claimed), then the candidate tapped: stamped, "Calling you now"
  update screening_v2.whatsapp_threads set chat_pending_at = _wt.at(30, 1), chat_lease_until = _wt.at(30, 5) where id = th;
  r := _wt.tap_btn(e, _wt.at(30, 2));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1 and _wt.replies(e, 'tap_calling') = 1, r::text);
  perform _wt.ok(s, 'stamped_not_offerable', not screening_v2.whatsapp_tap_offerable(th, _wt.at(30, 3)));
  n := _wt.all_replies(e);
  -- the chat turn then proposes "now": no offer, no gap line, nothing queued; the claim is released
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(30, 1), 'reply', offer, null, _wt.at(30, 3));
  perform _wt.ok(s, 'calling', r->>'status' = 'calling' and not (r->>'tap')::boolean, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'nothing_queued', _wt.all_replies(e) = n and _wt.replies(e, 'chat_tap') = 0 and _wt.replies(e, 'chat') = 0);
  perform _wt.ok(s, 'claim_released', t.chat_lease_until is null and t.chat_pending_at is null and t.last_activity_at = _wt.at(30, 3));
  -- the due pass admits it: the cycle is dialling, still no offer
  r := _wt.admit(e, 'initial', _wt.at(30, 4));
  perform _wt.ok(s, 'admitted', r->>'status' = 'ok', r::text);
  perform _wt.ok(s, 'dialling_not_offerable', not screening_v2.whatsapp_tap_offerable(th, _wt.at(30, 5)));
  r := screening_v2.whatsapp_chat_settle_tap(th, _wt.at(30, 4), 'reply', offer, null, _wt.at(30, 5));
  perform _wt.ok(s, 'dialling_calling', r->>'status' = 'calling' and _wt.all_replies(e) = n, r::text);
  -- a live attempt on a cycle that still reads eligible (no stamp): not offerable while its lease runs
  e2 := _wt.fx('wt-t30b', '03002');
  th2 := _wt.bare(e2, _wt.at(30, 10));
  update screening_v2.whatsapp_threads set last_inbound_at = _wt.at(30, 11) where id = th2;
  perform _wt.attempt(e2, _wt.at(30, 12), 'ringing', null, false, _wt.at(30, 20));
  perform _wt.ok(s, 'live_attempt_not_offerable', not screening_v2.whatsapp_tap_offerable(th2, _wt.at(30, 13)));
  r := screening_v2.whatsapp_chat_settle_tap(th2, _wt.at(30, 12), 'reply', offer, null, _wt.at(30, 13));
  perform _wt.ok(s, 'live_attempt_calling', r->>'status' = 'calling' and _wt.all_replies(e2) = 0, r::text);
  -- the lease over (a dead attempt): offerable again, so the clause is what refused it
  perform _wt.ok(s, 'lease_over_offerable', screening_v2.whatsapp_tap_offerable(th2, _wt.at(30, 21)));
  -- invalid input still passes through to whatsapp_chat_settle
  perform _wt.ok(s, 'invalid_passes_through',
    screening_v2.whatsapp_chat_settle_tap(th, null, 'reply', offer, null, _wt.at(30, 6))->>'status' = 'invalid_request');
end;
$$;

-- FX-12 (simulation D1): a warm ask that could not be served at once ends the notice wait, nothing else.
-- One admission tried with a hard-rule block set up, then rolled back: {"admit": ..., "gate": ..., "dialable": ...}.
create function _wt.dry_admit(p_setup text, p_eng uuid, p_now timestamptz) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_setup;
    r := jsonb_build_object('gate', _wt.gate(p_eng, p_now), 'dialable', _wt.dialable(p_eng, p_now),
                            'admit', _wt.admit(p_eng, 'initial', p_now));
    raise exception using errcode = 'WT001', message = r::text;
  exception when sqlstate 'WT001' then
    return sqlerrm::jsonb;
  end;
end;
$$;

do $$
declare s constant text := 'T31_fx12_ask_ends_wait'; e uuid; e2 uuid; e3 uuid; ec uuid; r jsonb; v timestamptz;
  t screening_v2.whatsapp_threads%rowtype; m uuid; c uuid;
begin
  -- dialling halted; a warm tap notice sent 10:00 IST; the candidate taps at 10:03
  perform _wt.tap(true);
  e := _wt.warm('wt-t31', '03101', _wt.at(31, 55), true);
  update screening_v2.phone_control set halted_at = _wt.at(31, 57), halt_reason = 'operator_pause', halt_actor_id = _wt.actor()
   where control_key = 'default';
  v := _wt.next_at(e);
  r := _wt.tap_btn(e, _wt.at(31, 58));
  perform _wt.ok(s, 'halted_soon', _wt.act(r, 'tap_soon') = 1 and _wt.replies(e, 'tap_soon') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'asked_recorded', t.tap_asked_at = _wt.at(31, 58) and t.tap_asked_engagement_id = e);
  perform _wt.ok(s, 'no_stamp_no_urgent', t.tap_at is null and t.tap_outcome = 'soon' and not _wt.listed(e, _wt.at(31, 58)));
  perform _wt.ok(s, 'next_untouched', _wt.next_at(e) is not distinct from v);
  -- the halt still decides: no dial while halted, even though the wait is over
  r := _wt.admit(e, 'initial', _wt.at(31, 59));
  perform _wt.ok(s, 'halt_decides', r->>'status' = 'halted' and _wt.gate(e, _wt.at(31, 59)) = 'ok'
    and not exists (select 1 from screening_v2.phone_call_attempts a where a.engagement_id = e), r::text);
  -- a second ask on the same cycle keeps the first time
  r := _wt.tap_btn(e, _wt.at(31, 60));
  perform _wt.ok(s, 'first_ask_kept', (_wt.thread(e)).tap_asked_at = _wt.at(31, 58), r::text);
  -- halt cleared 10:08: the normal due read lists it at once, not at the 12:00 automatic call
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  perform _wt.ok(s, 'auto_call_later', screening_v2.whatsapp_tap_auto_at(_wt.at(31, 55)) = _wt.at(31, 175));
  perform _wt.ok(s, 'gate_ok_at_once', _wt.gate(e, _wt.at(31, 63)) = 'ok' and _wt.dialable(e, _wt.at(31, 63)));
  perform _wt.ok(s, 'normal_read_lists', exists (select 1 from screening_v2.list_phone_due(_wt.at(31, 63), 200, 30, null, false) d
    where d.id = e));
  perform _wt.ok(s, 'still_not_urgent', not _wt.listed(e, _wt.at(31, 63)) and (_wt.thread(e)).tap_at is null
    and _wt.next_at(e) is not distinct from v);
  -- every hard rule still decides the dial (each set up, tried once, rolled back)
  select l.job_mapping_id, l.candidate_id into m, c from screening_v2.ashby_application_links l where l.id = _wt.link_of(e);
  r := _wt.dry_admit(format('update screening_v2.phone_control set halted_at = %L, halt_reason = ''operator_pause'', halt_actor_id = %L where control_key = ''default''',
                            _wt.at(31, 62), _wt.actor()), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_halt', r->>'gate' = 'ok' and r->'admit'->>'status' = 'halted', r::text);
  r := _wt.dry_admit(format('select _wt.attempt(%L, %L, ''ended'', ''no_answer'', false), _wt.attempt(%L, %L, ''ended'', ''no_answer'', false)',
                            e, _wt.at(31, 20), e, _wt.at(31, 40)), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_two_a_day', r->>'gate' = 'ok' and r->'admit'->>'status' = 'daily_attempt_exists', r::text);
  r := _wt.dry_admit(format('select _wt.attempt(%L, %L, ''ended'', ''disconnected'', true), _wt.attempt(%L, %L, ''ended'', ''disconnected'', true), _wt.attempt(%L, %L, ''ended'', ''disconnected'', true)',
                            e, _wt.at(28), e, _wt.at(29), e, _wt.at(30)), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_three_per_cycle', r->>'gate' = 'ok' and r->'admit'->>'reason' = 'dial_limit_reached', r::text);
  r := _wt.dry_admit(format('select _wt.attempt(_wt.eng(_wt.link(''wt-t31'', ''-ga'', %L, %L)), %L, ''ringing'', null, false, %L)',
                            m, c, _wt.at(31, 62), _wt.at(31, 80)), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_guard_a', r->>'gate' = 'ok' and r->'admit'->>'status' = 'candidate_call_in_flight', r::text);
  r := _wt.dry_admit(format('select _wt.attempt(_wt.eng(_wt.link(''wt-t31'', ''-gb'', %L, %L)), %L, ''ended'', ''no_answer'', false)',
                            m, c, _wt.at(31, 30)), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_guard_b', r->>'gate' = 'ok' and r->'admit'->>'status' = 'candidate_daily_attempt_exists', r::text);
  r := _wt.dry_admit(format('insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at) values (%L, ''withdrawn'', ''{}'', ''2026-08-04.1'', now() + interval ''1 minute'')',
                            c), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_consent', r->>'gate' = 'ok' and r->'admit'->>'status' = 'consent_not_granted', r::text);
  r := _wt.dry_admit(format('update screening_v2.phone_routing_control set warm_on = false, warm_first_on_at = %L where control_key = ''default''',
                            _wt.at(-30)), e, _wt.at(31, 63));
  perform _wt.ok(s, 'rule_routing', r->>'gate' = 'ok' and not (r->>'dialable')::boolean and r->'admit'->>'mapping_status' = 'lane_off', r::text);
  -- with no block the normal admission dials it
  r := _wt.admit(e, 'initial', _wt.at(31, 64));
  perform _wt.ok(s, 'admitted_normal_order', r->>'status' = 'ok', r::text);

  -- out of hours: a tap notice sent 19:45 IST, a tap at 21:31: the hours decide tonight, 09:00 the gate is ok
  e2 := _wt.warm('wt-t31b', '03102', _wt.at(31, 640), true);
  perform _wt.tap(true);
  r := _wt.tap_btn(e2, _wt.at(31, 746));
  perform _wt.ok(s, 'night_out_of_hours', _wt.act(r, 'tap_out_of_hours') = 1 and (_wt.thread(e2)).tap_asked_engagement_id = e2, r::text);
  r := _wt.admit(e2, 'initial', _wt.at(31, 747));
  perform _wt.ok(s, 'rule_hours', _wt.gate(e2, _wt.at(31, 747)) = 'ok' and r->>'status' = 'window_closed'
    and screening_v2.whatsapp_tap_auto_at(_wt.at(31, 640)) > _wt.at(31, 747), r::text);
  perform _wt.ok(s, 'next_morning_ok', _wt.gate(e2, _wt.at(32, -5)) = 'ok' and _wt.dialable(e2, _wt.at(32, -5)));

  -- 2 dials today: tomorrow; the next day the gate is ok
  perform _wt.quiet();
  perform _wt.route(false, false);
  perform _wt.wa(true, false);
  perform _wt.tap(true);
  e3 := _wt.fx('wt-t31c', '03103');
  perform _wt.bare(e3, _wt.at(31, -2));
  perform _wt.attempt(e3, _wt.at(31, 1), 'ended', 'no_answer', false);
  perform _wt.attempt(e3, _wt.at(31, 30), 'ended', 'no_answer', false);
  r := _wt.tap_btn(e3, _wt.at(31, 60));
  perform _wt.ok(s, 'two_today_tomorrow', _wt.act(r, 'tap_tomorrow') = 1 and (_wt.thread(e3)).tap_asked_engagement_id = e3, r::text);
  perform _wt.ok(s, 'two_today_refused', _wt.admit(e3, 'initial', _wt.at(31, 61))->>'status' = 'daily_attempt_exists');
  perform _wt.ok(s, 'next_day_ok', _wt.gate(e3, _wt.at(32, 0)) = 'ok');

  -- a cold thread is unaffected (its Yes already passes the cold rule): no ask recorded
  ec := _wt.cold('wt-t31d', '03104', _wt.at(31, 30));
  perform _wt.tap(true);
  r := _wt.inbound(ec, 'text', null, 'yes', 'call me now', _wt.at(31, 746), true);
  perform _wt.ok(s, 'cold_unaffected', _wt.act(r, 'tap_out_of_hours') = 1 and (_wt.thread(ec)).tap_asked_at is null
    and (_wt.thread(ec)).answer = 'yes', r::text);
  -- FX-15: a stamped warm tap records the ask on its own cycle too (T32: the gate after a lapse); a
  -- switched-off tap records none
  perform _wt.ok(s, 'stamped_asks', (select bool_and(x.tap_asked_at is not null and x.tap_asked_engagement_id = x.tap_engagement_id)
    from screening_v2.whatsapp_threads x where x.tap_outcome = 'stamped' and x.lane = 'warm'));
  perform _wt.ok(s, 'off_no_ask', (_wt.thread((select id from screening_v2.phone_engagements p
    where p.application_link_id = (select l.id from screening_v2.ashby_application_links l where l.external_application_id = 'wt-t29-app')))).tap_asked_at is null);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- T32-T35 fix round 3.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'T32_fx15_stamped_lapse'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  -- a warm tap notice sent 10:00 IST; the tap at 10:03 is stamped ("Calling you now")
  perform _wt.tap(true);
  e := _wt.warm('wt-t32', '03201', _wt.at(33, 55), true);
  r := _wt.tap_btn(e, _wt.at(33, 58));
  perform _wt.ok(s, 'stamped', _wt.act(r, 'tap_stamped') = 1 and _wt.replies(e, 'tap_calling') = 1, r::text);
  t := _wt.thread(e);
  perform _wt.ok(s, 'ask_recorded', t.tap_asked_at = _wt.at(33, 58) and t.tap_asked_engagement_id = e
    and t.tap_engagement_id = e);
  -- dialling is halted at 10:04, before the dial; the stamp lapses and the follow-up says "as soon as I can"
  update screening_v2.phone_control set halted_at = _wt.at(33, 59), halt_reason = 'operator_pause', halt_actor_id = _wt.actor()
   where control_key = 'default';
  r := screening_v2.whatsapp_tap_followups(_wt.at(33, 70), 20);
  perform _wt.ok(s, 'lapsed_soon', _wt.replies(e, 'tap_soon') = 1 and not screening_v2.whatsapp_tap_honoured(e, _wt.at(33, 70)), r::text);
  perform _wt.ok(s, 'halt_decides', _wt.admit(e, 'initial', _wt.at(33, 71))->>'status' = 'halted');
  -- the halt clears at 10:30: the gate is ok at once (not at the 12:00 automatic call) and the normal read lists it
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  perform _wt.ok(s, 'auto_call_later', screening_v2.whatsapp_tap_auto_at(_wt.at(33, 55)) > _wt.at(33, 85));
  perform _wt.ok(s, 'gate_ok_after_lapse', _wt.gate(e, _wt.at(33, 85)) = 'ok' and _wt.dialable(e, _wt.at(33, 85)));
  perform _wt.ok(s, 'normal_read_lists', exists (select 1 from screening_v2.list_phone_due(_wt.at(33, 85), 200, 30, null, false) d
    where d.id = e) and not _wt.listed(e, _wt.at(33, 85)));
  -- the ask is scoped to its cycle: a later cycle of the same application starts with no ask
  perform _wt.quiet();
  e2 := _wt.eng(_wt.link_of(e), 'eligible', 2);
  perform _wt.ok(s, 'next_cycle_no_ask', screening_v2.whatsapp_tap_gate(e2, _wt.at(33, 86)) is null
    and (_wt.thread(e)).tap_asked_engagement_id = e);
end;
$$;

do $$
declare s constant text := 'T33_fx16_off_button_truthful'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  -- a warm notice with both buttons; the candidate taps "Call me tomorrow"; the switch goes off; then the
  -- old "Call me now" button: nothing is sent (today's warm Yes), the deferral stands
  perform _wt.tap(true);
  e := _wt.warm('wt-t33', '03301', _wt.at(34, 1), true);
  r := _wt.inbound(e, 'button', 'tomorrow', null, null, _wt.at(34, 2));
  perform _wt.ok(s, 'deferred', _wt.act(r, 'tomorrow') = 1 and _wt.gate(e, _wt.at(34, 3)) = 'wa_deferred', r::text);
  perform _wt.tap(false);
  r := _wt.tap_btn(e, _wt.at(34, 4));
  t := _wt.thread(e);
  perform _wt.ok(s, 'deferred_ack_silent', _wt.act(r, 'ack') = 1 and _wt.replies(e, 'yes_soon') = 0
    and _wt.replies(e, 'yes_out_of_hours') = 0 and t.deferred_until > _wt.at(34, 4) and t.tap_at is null, r::text);
  perform _wt.ok(s, 'still_deferred', _wt.gate(e, _wt.at(34, 5)) = 'wa_deferred');
  -- a booked call on the cycle: nothing is sent either
  perform _wt.tap(true);
  e2 := _wt.warm('wt-t33b', '03302', _wt.at(34, 60), true);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e2, _wt.at(35, 120), _wt.at(35, 150), screening_v2.phone_ist_date(_wt.at(35, 120)), 'confirmed', 'hr_manual',
          _wt.actor(), _wt.at(34, 61), _wt.at(34, 61));
  perform _wt.tap(false);
  r := _wt.tap_btn(e2, _wt.at(34, 62));
  perform _wt.ok(s, 'booked_ack_silent', _wt.act(r, 'ack') = 1 and _wt.replies(e2, 'yes_soon') = 0
    and _wt.replies(e2, 'yes_out_of_hours') = 0, r::text);
  -- (an undeferred, unbooked thread still gets today's acknowledgement: T29)
end;
$$;

do $$
declare s constant text := 'T34_fx17a_grace_behind_park'; e uuid; r jsonb;
begin
  -- the gate's own park (until the notice's wait end), then 0103's question job and 0104's grace, which
  -- finds the later park and leaves it "unchanged": a tap inside the grace ends nothing (soon)
  perform _wt.tap(true);
  e := _wt.warm('wt-t34', '03401', _wt.at(35, 1), true);
  r := _wt.admit(e, 'initial', _wt.at(35, 4));
  perform _wt.ok(s, 'parked', r->>'mapping_status' = 'wa_wait' and _wt.next_at(e) = _wt.at(35, 121), r::text);
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts, created_at)
  values ('candidate.questions', jsonb_build_object('applicationLinkId', _wt.link_of(e)),
          'candidate-questions:' || _wt.link_of(e)::text, 3, _wt.at(35, 5));
  r := screening_v2.defer_phone_dial_for_questions(e, 150, _wt.at(35, 5));
  perform _wt.ok(s, 'grace_unchanged', r->>'status' = 'unchanged', r::text);
  r := _wt.tap_btn(e, _wt.at(35, 6));
  perform _wt.ok(s, 'grace_soon', _wt.act(r, 'tap_soon') = 1 and _wt.next_at(e) = _wt.at(35, 121)
    and (_wt.thread(e)).tap_at is null and not _wt.listed(e, _wt.at(35, 6)), r::text);
  -- the questions are ready: the grace is over and the next tap ends the park (X3, as T21)
  insert into screening_v2.candidate_screening_questions (engagement_id, status, questions)
  values (e, 'ready', '[{"key": "q1", "text": "Question one?"}]'::jsonb);
  r := _wt.tap_btn(e, _wt.at(35, 8));
  perform _wt.ok(s, 'ready_park_ended', _wt.act(r, 'tap_stamped') = 1 and _wt.next_at(e) = _wt.at(35, 8)
    and _wt.listed(e, _wt.at(35, 8)), r::text);
end;
$$;

do $$
declare s constant text := 'T35_fx17b_changed_number_clears_nothing'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  -- "Call me tomorrow", then the number changes, then the button from the old number: closed, the
  -- deferral stands
  perform _wt.tap(true);
  e := _wt.warm('wt-t35', '03501', _wt.at(36, 1), true);
  r := _wt.inbound(e, 'button', 'tomorrow', null, null, _wt.at(36, 2));
  perform _wt.ok(s, 'deferred', _wt.act(r, 'tomorrow') = 1, r::text);
  update screening_v2.candidates set phone_e164 = '+919990035019' where id = _wt.cand_of(e);
  r := _wt.tap_btn_old(e, _wt.at(36, 4));
  t := _wt.thread(e);
  perform _wt.ok(s, 'closed_deferral_kept', _wt.act(r, 'tap_closed') = 1 and t.deferred_until > _wt.at(36, 4)
    and t.tap_at is null and t.needs_team, r::text);
  -- a STOP confirmation from the old number's thread stands as well
  e2 := _wt.warm('wt-t35b', '03502', _wt.at(36, 60), true);
  r := _wt.inbound(e2, 'text', null, 'stop_maybe', 'stop calling me in the morning', _wt.at(36, 61));
  perform _wt.ok(s, 'confirm_stop', _wt.act(r, 'stop_maybe') = 1, r::text);
  update screening_v2.candidates set phone_e164 = '+919990035029' where id = _wt.cand_of(e2);
  r := _wt.tap_btn_old(e2, _wt.at(36, 63));
  perform _wt.ok(s, 'closed_confirm_kept', _wt.act(r, 'tap_closed') = 1 and (_wt.thread(e2)).pending_confirm = 'stop', r::text);
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wt.result;
  raise notice 'REPORT >> whatsapp tap: % checks passed', n;
end;
$$;

rollback;
