-- =====================================================================
-- 0260 "Natural chat" on WhatsApp (M066 release A): behaviour on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every migration applied (CI:
-- scripts/test-whatsapp-natural.sh, 0260 applied as a NON-superuser role, twice; locally the PGlite harness:
--   node run.mjs <repo> scripts/phone-canary/fixtures.sql app/supabase/tests/whatsapp_natural_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wn FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
-- A check names the ruling (N1 to N24, m1 to m8) or the acceptance walk it proves. What needs two connections
-- (N20) is in scripts/whatsapp-natural-race.sh.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

-- @helpers begin (scripts/test-whatsapp-natural.sh loads this part for the two-connection cases)

create schema if not exists _wn;
create table _wn.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wn.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wn FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wn.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _wn.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
-- Day d of the run at an IST wall time.
create function _wn.ist(p_day integer, p_hhmm text)
returns timestamptz language sql stable as $$
  select ((date '2026-11-02' + p_day) + p_hhmm::time) at time zone 'Asia/Kolkata';
$$;
-- The 12-digit IST wall time of an instant (the slot code).
create function _wn.s12(p_at timestamptz)
returns text language sql stable as $$
  select to_char(p_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI');
$$;
create function _wn.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000ac'::uuid;
$$;

-- ── Fixtures (as whatsapp_tap_assert.sql) ────────────────────────────────
create function _wn.role(p_title text, p_bot text)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
  values (p_title, 'book fixture', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'bq1', 'question', 'Question one?', 'mandatory', true)),
          true, p_bot)
  returning id into v;
  return v;
end;
$$;

create table _wn.r (k text primary key, id uuid not null);
insert into _wn.r values
  ('legacy', _wn.role('wn legacy role', null)),
  ('cold',   _wn.role('wn cold agent', 'cold'));
create function _wn.r(p_k text) returns uuid language sql stable as $$ select id from _wn.r where k = p_k; $$;

create function _wn.mapping(p_tag text, p_role uuid, p_cold uuid default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, activation_at)
  values (p_tag || '-job', p_role, _wn.actor(), p_tag || '-hc', p_tag || '-ta',
          'enabled', 'manual', p_cold, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _wn.candidate(p_tag text, p_digits text, p_role uuid)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (p_role, 'Mira ' || p_tag, p_tag || '@example.test', '+9199994' || p_digits, true)
  returning id into v;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  return v;
end;
$$;

create function _wn.link(p_tag text, p_suffix text, p_map uuid, p_cand uuid, p_lane text default null)
returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane)
  values (p_tag || '-app' || p_suffix, 'ext-' || p_tag, p_tag || '-job', p_map,
          repeat('b', 64), p_cand, '2026-10-30T00:00:00Z', p_lane)
  returning id into v;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
  end loop;
  return v;
end;
$$;

create function _wn.eng(p_link uuid, p_state text default 'eligible', p_cycle integer default 1)
returns uuid language plpgsql as $$
declare v uuid; c uuid; r uuid;
begin
  select l.candidate_id, k.role_id into c, r
    from screening_v2.ashby_application_links l join screening_v2.candidates k on k.id = l.candidate_id
   where l.id = p_link;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
                                              terminal_at, created_at, updated_at)
  values (p_link, c, r, p_state, p_cycle,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _wn.at(0) end, _wn.at(-1), _wn.at(-1))
  returning id into v;
  return v;
end;
$$;

create function _wn.fx(p_tag text, p_digits text, p_lane text default null, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare m uuid; c uuid; l uuid; r uuid;
begin
  r := case when p_lane = 'cold' then _wn.r('cold') else _wn.r('legacy') end;
  m := _wn.mapping(p_tag, _wn.r('legacy'), case when p_lane = 'cold' then _wn.r('cold') end);
  c := _wn.candidate(p_tag, p_digits, r);
  l := _wn.link(p_tag, '', m, c, p_lane);
  return _wn.eng(l, p_state);
end;
$$;

create function _wn.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wn.cand_of(p_eng uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wn.digest_of(p_eng uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.phone_engagements e
    join screening_v2.candidates k on k.id = e.candidate_id where e.id = p_eng;
$$;
create function _wn.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wn.next_at(p_eng uuid) returns timestamptz language sql stable as $$
  select next_eligible_at from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wn.thread(p_eng uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select t.* from screening_v2.whatsapp_threads t where t.application_link_id = (select _wn.link_of(p_eng));
$$;
create function _wn.tid(p_eng uuid) returns uuid language sql stable as $$
  select t.id from screening_v2.whatsapp_threads t where t.application_link_id = (select _wn.link_of(p_eng));
$$;
-- The replies queued for this application go out, for as long as the caller's own subtransaction lives.
create function _wn.as_sent(p_eng uuid) returns void language sql as $$
  update screening_v2.whatsapp_messages m set status = 'sent', sent_at = coalesce(m.sent_at, m.created_at)
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply' and m.status in ('queued', 'sending');
$$;
-- Since 0268 a call waits for our reply. The scenes before S39 ask what happens once that reply is out: a call that waits
-- for it only is judged as if it had just been sent, and nothing of that stays. _wn.gate_now, _wn.dial_now: this moment.
create function _wn.gate_now(p_eng uuid, p_now timestamptz, p_kind text default 'initial') returns text language sql stable as $$
  select screening_v2.phone_whatsapp_gate(p_eng, p_kind, p_now);
$$;
create function _wn.gate(p_eng uuid, p_now timestamptz, p_kind text default 'initial') returns text language plpgsql as $$
declare v text := _wn.gate_now(p_eng, p_now, p_kind);
begin
  if v is distinct from 'wa_sending' then return v; end if;
  begin
    perform _wn.as_sent(p_eng);
    raise exception using errcode = 'WN001', message = coalesce(_wn.gate_now(p_eng, p_now, p_kind), '-');
  exception when sqlstate 'WN001' then
    return sqlerrm;
  end;
end;
$$;
create function _wn.dialable(p_eng uuid, p_now timestamptz) returns boolean language plpgsql as $$
begin
  if _wn.gate_now(p_eng, p_now) is distinct from 'wa_sending' then return screening_v2.phone_due_row_dialable(p_eng, p_now); end if;
  begin
    perform _wn.as_sent(p_eng);
    raise exception using errcode = 'WN001', message = screening_v2.phone_due_row_dialable(p_eng, p_now)::text;
  exception when sqlstate 'WN001' then
    return sqlerrm::boolean;
  end;
end;
$$;
-- The replies are read by their thread's index, without a join (see _wn.count_rows).
create function _wn.replies(p_eng uuid, p_code text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply' and m.reply_code = p_code;
$$;
create function _wn.replies_like(p_eng uuid, p_prefix text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply' and m.reply_code like p_prefix || '%';
$$;
create function _wn.all_replies(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply';
$$;
create function _wn.last_reply(p_eng uuid) returns text language sql stable as $$
  select m.reply_code from screening_v2.whatsapp_messages m
   where m.thread_id = (select _wn.tid(p_eng)) and m.purpose = 'reply'
   order by m.created_at desc, m.id desc limit 1;
$$;
-- The live appointment of the cycle (any source), and the count of live ones.
create function _wn.live(p_eng uuid) returns screening_v2.phone_appointments language sql stable as $$
  select ap.* from screening_v2.phone_appointments ap
   where ap.engagement_id = p_eng and ap.status in ('scheduled', 'confirmed') limit 1;
$$;
create function _wn.appts(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_appointments ap where ap.engagement_id = p_eng;
$$;
create function _wn.act(r jsonb, p_key text) returns integer language sql immutable as $$
  select coalesce((r -> 'actions' ->> p_key)::integer, 0);
$$;
create function _wn.check(p_eng uuid, p_slot timestamptz, p_now timestamptz, p_xpp boolean default false)
returns text language sql stable as $$
  select screening_v2.whatsapp_book_check(_wn.tid(p_eng), p_slot, p_xpp, p_now);
$$;
create function _wn.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_wa_book_due(p_now, 5, 30, false) d where d.id = p_eng);
$$;

-- One finished or live dial on p_eng.
create function _wn.attempt(p_eng uuid, p_at timestamptz, p_state text, p_outcome text, p_answered boolean,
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
          case when p_lease is not null then 'wn' end, p_lease, p_at)
  returning id into v;
  return v;
end;
$$;

-- A live appointment of another source on p_eng (as the phone lane books one), at p_start for 30 minutes.
create function _wn.booked(p_eng uuid, p_start timestamptz, p_source text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_start, p_start + interval '30 minutes', p_source,
                                                 case when p_source = 'hr_manual' then _wn.actor() end, null, p_now);
$$;

create function _wn.route(p_cold boolean, p_warm boolean) returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = p_cold, warm_on = p_warm,
         cold_on_at = case when p_cold then _wn.at(-30) end,
         warm_on_at = case when p_warm then _wn.at(-30) end,
         cold_first_on_at = case when p_cold then _wn.at(-30) end,
         warm_first_on_at = case when p_warm then _wn.at(-30) end,
         new_lead_ids = case when p_cold then '{wn-new-lead}'::text[] else '{}'::text[] end
   where control_key = 'default';
$$;
create function _wn.wa(p_warm boolean, p_cold boolean) returns void language sql as $$
  update screening_v2.whatsapp_control
     set warm_on = p_warm, cold_on = p_cold, tests_on = false,
         warm_first_on_at = case when p_warm then coalesce(warm_first_on_at, _wn.at(-30)) else warm_first_on_at end,
         cold_first_on_at = case when p_cold then coalesce(cold_first_on_at, _wn.at(-30)) else cold_first_on_at end,
         ever_on_at = case when p_warm or p_cold then coalesce(ever_on_at, _wn.at(-30)) else ever_on_at end,
         paused_at = null, pause_reason = null, updated_at = _wn.at(-30)
   where control_key = 'default';
$$;
create function _wn.book(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set book_on = p_on where control_key = 'default';
$$;
create function _wn.tap(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set tap_on = p_on where control_key = 'default';
$$;
create function _wn.beat(p_now timestamptz) returns void language sql as $$
  select null::void from (select screening_v2.whatsapp_heartbeat(p_now)) x;
$$;
-- Every live booking and every waiting or booked cycle out of the next scenario's way. Only rows that need it: a row
-- written again leaves its old version behind until the transaction ends.
create function _wn.quiet() returns void language sql as $$
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test', version = version + 1
   where status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(0)
   where terminal_at is null and state in ('pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled');
  update screening_v2.whatsapp_threads set chat_pending_at = null, chat_lease_until = null, chat_claimed_at = null
   where chat_pending_at is not null or chat_lease_until is not null or chat_claimed_at is not null;
  update screening_v2.whatsapp_lexy_invites set chat_pending_at = null, chat_lease_until = null, chat_claimed_at = null
   where chat_pending_at is not null or chat_lease_until is not null or chat_claimed_at is not null;
$$;

create function _wn.send_all(p_now timestamptz)
returns jsonb language plpgsql as $$
declare v jsonb; i jsonb;
begin
  v := screening_v2.whatsapp_claim(p_now, 50) -> 'items';
  for i in select * from jsonb_array_elements(v) loop
    perform screening_v2.whatsapp_settle((i->>'message_id')::uuid, 'sent',
      screening_v2.sha256_hex('wamid.' || (i->>'message_id')), null, null, p_now);
  end loop;
  return v;
end;
$$;

-- "I'll call you" was just queued: nothing rings before that reply was sent (0268), and the call is free right after.
create function _wn.free_once_told(p_eng uuid, p_now timestamptz)
returns boolean language plpgsql as $$
begin
  perform _wn.beat(p_now);      -- the sender runs: a call that was coming anyway waits for it only then
  if _wn.gate_now(p_eng, p_now) is distinct from 'wa_sending' or screening_v2.phone_due_row_dialable(p_eng, p_now) then
    return false;
  end if;
  perform _wn.send_all(p_now);
  return _wn.gate_now(p_eng, p_now) = 'ok' and screening_v2.phone_due_row_dialable(p_eng, p_now);
end;
$$;

-- A warm cycle with its notice sent at p_sent (the real planner and sender).
create function _wn.warm(p_tag text, p_digits text, p_sent timestamptz)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wn.quiet();
  perform _wn.route(false, false);
  perform _wn.wa(true, false);
  perform _wn.beat(p_sent);
  e := _wn.fx(p_tag, p_digits);
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wn.send_all(p_sent);
  if (select count(*) from screening_v2.whatsapp_messages m where m.engagement_id = e and m.status = 'sent') <> 1 then
    raise exception 'wn FAIL fixture/%: no warm notice sent', p_tag;
  end if;
  return e;
end;
$$;

-- A cold cycle with its question sent at p_sent.
create function _wn.cold(p_tag text, p_digits text, p_sent timestamptz)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wn.quiet();
  perform _wn.route(true, false);
  perform _wn.wa(false, true);
  perform _wn.beat(p_sent);
  e := _wn.fx(p_tag, p_digits, 'cold');
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wn.send_all(p_sent);
  if (_wn.thread(e)).question_sent_at is null then
    raise exception 'wn FAIL fixture/%: no cold question sent', p_tag;
  end if;
  return e;
end;
$$;

-- A warm thread written directly (no notice): for the ladder's own checks.
create function _wn.bare(p_eng uuid, p_at timestamptz, p_lane text default 'warm') returns uuid language sql as $$
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  values (_wn.link_of(p_eng), _wn.cand_of(p_eng), p_lane, _wn.digest_of(p_eng), p_at, p_at, p_at, p_at)
  returning id;
$$;


-- ── 0260 helpers ─────────────────────────────────────────────────────────
create function _wn.on(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set natural_on = p_on where control_key = 'default';
$$;
create function _wn.iso(p timestamptz) returns text language sql stable as $$
  select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
$$;
-- What the API adds for a word: class, text and the `nat` object of today's lists and the new reader.
create function _wn.word(p_w text) returns jsonb language sql immutable as $$
  select case p_w
    when 'yes'     then '{"text":"yes","class":"yes","nat":{"v":1,"ans":"yes","plain":true}}'
    when 'haan'    then '{"text":"haan","class":"yes","nat":{"v":1,"ans":"yes"}}'
    when 'ok'      then '{"text":"ok","class":"yes","nat":{"v":1,"ans":"ok"}}'
    when 'want'    then '{"text":"call me","class":"yes","call_ask":true,"nat":{"v":1,"ans":"want"}}'
    when 'no'      then '{"text":"no","class":"no","nat":{"v":1,"ans":"no"}}'
    when 'notint'  then '{"text":"not interested","class":"no","nat":{"v":1,"ans":"not_int"}}'
    when 'thumb'   then '{"text":"👍","class":"other","nat":{"v":1,"ans":"thumb"}}'
    when 'stop'    then '{"text":"stop","class":"stop","nat":{"v":1}}'
    when 'stopish' then '{"text":"please dont call me again","class":"stop_maybe","nat":{"v":1}}'
    when 'now'     then '{"text":"call me now","class":"yes","call_ask":true,"tap":true,"nat":{"v":1,"ans":"want"}}'
    when 'tomorrow' then '{"text":"tomorrow","class":"tomorrow","nat":{"v":1}}'
    else jsonb_build_object('text', p_w, 'class', 'other', 'nat', '{"v":1}'::jsonb)::text end::jsonb;
$$;
-- Any item from the number behind p_eng, delivered at p_now, typed at p_at.
create function _wn.item(p_eng uuid, p_item jsonb, p_at timestamptz, p_now timestamptz default null, p_chat boolean default true)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text), 'from_sha', _wn.digest_of(p_eng),
    'kind', 'text', 'at', _wn.iso(p_at)) || p_item), p_chat, coalesce(p_now, p_at));
$$;
-- A typed word with no reply context (what most people do).
create function _wn.say(p_eng uuid, p_w text, p_at timestamptz, p_now timestamptz default null)
returns jsonb language sql as $$ select _wn.item(p_eng, _wn.word(p_w), p_at, p_now); $$;
-- One of our buttons.
create function _wn.tap_btn(p_eng uuid, p_choice text, p_at timestamptz, p_more jsonb default '{}')
returns jsonb language sql as $$
  select _wn.item(p_eng, jsonb_build_object('kind', 'button', 'choice', p_choice, 'label', p_choice,
                                            'thread_hint', _wn.tid(p_eng), 'nat', '{"v":1}'::jsonb) || p_more, p_at);
$$;
-- One of our messages on a thread, already sent (or in p_status).
create function _wn.put(p_thread uuid, p_code text, p_at timestamptz, p_body text default null, p_status text default 'sent')
returns uuid language plpgsql as $$
declare c uuid; m uuid;
begin
  if p_body is not null then
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
    values (p_thread, 'out', 'text', p_body, p_at) returning id into c;
  end if;
  m := screening_v2.whatsapp_queue_reply(p_thread, p_code, p_at, c);
  update screening_v2.whatsapp_messages
     set status = p_status, sent_at = case when p_status in ('sent', 'delivered', 'read') then p_at end,
         provider_sha256 = case when p_status in ('sent', 'delivered', 'read') then screening_v2.sha256_hex('put.' || m) end
   where id = m;
  return m;
end;
$$;
create function _wn.keys(r jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(k || '=' || v, ',' order by k), '-') from jsonb_each_text(r -> 'actions') x(k, v);
$$;
create function _wn.waits(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_chat_messages cm where cm.thread_id = (select _wn.tid(p_eng)) and cm.awaiting;
$$;
create function _wn.claim(p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_natural_claim(p_now, 5, 300);
$$;
create function _wn.settle(p_item jsonb, p_fn text, p_args jsonb, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_natural_settle((p_item ->> 'thread_id')::uuid, (p_item ->> 'claimed_at')::timestamptz,
                                              p_fn, p_args, p_now);
$$;
create function _wn.texts(p_item jsonb) returns text language sql immutable as $$
  select coalesce(string_agg((h ->> 'text') || case when h ->> 'awaiting' = 'true' then '*' else '' end, '|' order by o), '')
    from jsonb_array_elements(p_item -> 'chat') with ordinality x(h, o) where h ->> 'from' = 'candidate';
$$;
-- A second application of the same person: its own job, title, link, cycle and thread.
create function _wn.second(p_eng uuid, p_tag text, p_title text, p_at timestamptz, p_lane text default 'warm',
                           p_state text default 'eligible')
returns uuid language plpgsql as $$
declare m uuid; l uuid; e uuid; t uuid;
begin
  m := _wn.mapping(p_tag, _wn.r('legacy'), case when p_lane = 'cold' then _wn.r('cold') end);
  update screening_v2.ashby_job_mappings set label = p_title where id = m;
  l := _wn.link(p_tag, '', m, _wn.cand_of(p_eng), case when p_lane = 'cold' then 'cold' end);
  e := _wn.eng(l, p_state);
  t := _wn.bare(e, p_at, p_lane);
  return e;
end;
$$;
create function _wn.titled(p_eng uuid, p_title text) returns void language sql as $$
  update screening_v2.ashby_job_mappings set label = p_title
   where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(p_eng));
$$;
-- A Lexy invite, sent. Returns the cycle the fixture makes (Lexy never reads it), so every helper works.
create function _wn.lexy(p_tag text, p_digits text, p_at timestamptz, p_cand_of uuid default null)
returns uuid language plpgsql as $$
declare e uuid; t uuid; m uuid;
begin
  if p_cand_of is null then
    e := _wn.fx(p_tag, p_digits);
  else
    m := _wn.mapping(p_tag, _wn.r('legacy'));
    e := _wn.eng(_wn.link(p_tag, '', m, _wn.cand_of(p_cand_of)));
  end if;
  t := _wn.bare(e, p_at, 'lexy');
  update screening_v2.whatsapp_control set lexy_manual_on = true, ever_on_at = coalesce(ever_on_at, p_at) where control_key = 'default';
  insert into screening_v2.whatsapp_lexy_invites
    (ashby_application_id, application_link_id, candidate_id, thread_id, source, requested_at, job_title,
     invite_sent_at, created_at, updated_at)
  values (gen_random_uuid()::text, _wn.link_of(e), _wn.cand_of(e), t, 'manual', p_at, 'Interview Role',
          p_at, p_at, p_at);
  insert into screening_v2.whatsapp_messages
    (thread_id, purpose, status, recipient_sha256, ist_date, attempts, created_at, sent_at, status_at, provider_sha256)
  values (t, 'lexy_invite', 'sent', _wn.digest_of(e), screening_v2.phone_ist_date(p_at), 1, p_at, p_at, p_at,
          screening_v2.sha256_hex('lx.' || t));
  return e;
end;
$$;
create function _wn.inv(p_eng uuid) returns screening_v2.whatsapp_lexy_invites language sql stable as $$
  select i.* from screening_v2.whatsapp_lexy_invites i where i.thread_id = (select _wn.tid(p_eng));
$$;
create function _wn.lclaim(p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_natural_lexy_claim(p_now, 5, 300);
$$;
-- Everything a message may change on the number's threads, without ids and without the 0260 marks.
create function _wn.world(p_eng uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'threads', (select jsonb_agg(to_jsonb(t) - array['id', 'chat_first_at', 'chat_claimed_at', 'chat_claim_seq', 'chat_discards',
                                                     'role_slot', 'role_until'] order by t.created_at, t.lane, t.id)
                  from screening_v2.whatsapp_threads t where t.recipient_sha256 = (select _wn.digest_of(p_eng))),
    'invites', (select jsonb_agg(to_jsonb(i) - array['id', 'chat_first_at', 'chat_claimed_at', 'chat_claim_seq', 'chat_discards'] order by i.id)
                  from screening_v2.whatsapp_lexy_invites i join screening_v2.whatsapp_threads t on t.id = i.thread_id
                 where t.recipient_sha256 = (select _wn.digest_of(p_eng))),
    'replies', (select jsonb_agg(jsonb_build_array(t.lane, m.purpose, m.reply_code, m.status, m.created_at, m.voice)
                                 order by m.created_at, m.reply_code, t.lane)
                  from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
                 where t.recipient_sha256 = (select _wn.digest_of(p_eng))),
    'chat', (select jsonb_agg(jsonb_build_array(c.direction, c.kind, c.body, c.created_at) order by c.created_at, c.body)
               from screening_v2.whatsapp_chat_messages c join screening_v2.whatsapp_threads t on t.id = c.thread_id
              where t.recipient_sha256 = (select _wn.digest_of(p_eng))),
    'cycles', (select jsonb_agg(jsonb_build_array(e.state, e.state_reason, e.next_eligible_at) order by e.id)
                 from screening_v2.phone_engagements e where e.candidate_id = (select _wn.cand_of(p_eng))));
$$;
create function _wn.try(p_eng uuid, p_item jsonb, p_at timestamptz) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    r := _wn.item(p_eng, p_item, p_at);
    raise exception using errcode = 'WN001', message = jsonb_build_object('r', r, 'w', _wn.world(p_eng))::text;
  exception when sqlstate 'WN001' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- "Shall I call you now?": would "Call me now", pressed right away, ring once our answer is out? Undone at once.
create function _wn.yes_rings(p_eng uuid, p_at timestamptz) returns boolean language plpgsql as $$
declare e uuid; t timestamptz;
begin
  begin
    select greatest(p_at, max(m.created_at)) + interval '1 second' into t from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(p_eng);
    perform _wn.tap_btn(p_eng, 'yes', t, '{"tap":true,"label":"Call me now"}');
    select x.id into e from screening_v2.phone_engagements x where x.application_link_id = (select _wn.link_of(p_eng))
     order by x.cycle_number desc, x.created_at desc, x.id desc limit 1;
    raise exception using errcode = 'WN001', message = (_wn.last_reply(p_eng) = 'tap_calling' and _wn.dial(e, 'initial', t) = 'ok')::text;
  exception when sqlstate 'WN001' then
    return sqlerrm::boolean;
  end;
end;
$$;
-- N63: our newest reply against what the gate and the dialler would really do at p_at. Null: it is true.
create function _wn.untrue(p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare
  c      text := _wn.last_reply(p_eng);
  e      screening_v2.phone_engagements%rowtype;
  t      screening_v2.whatsapp_threads%rowtype := _wn.thread(p_eng);
  v_ap   boolean;
  v_kind text;
  v_ring boolean;
  v_now  text;   -- one dial at this moment, or the word of the halt
  v_day  text;   -- the gate at the end of the calling day
  v_next text;   -- one dial tomorrow at 10:30
  v_none boolean; -- the dialler refuses it for the rest of the day (N85)
  v_used integer;
  v_true boolean;
begin
  select x.* into e from screening_v2.phone_engagements x where x.application_link_id = (select _wn.link_of(p_eng))
   order by x.cycle_number desc, x.created_at desc, x.id desc limit 1;
  v_ap := (_wn.live(e.id)).id is not null;
  v_kind := case when v_ap then 'scheduled' when e.state = 'reconnecting' then 'reconnect' else 'initial' end;
  v_ring := e.state = 'dialing' or exists (select 1 from screening_v2.phone_call_attempts a
             where a.engagement_id = e.id and a.state in ('admitted', 'ringing') and a.lease_expires_at > p_at);
  v_now := case when screening_v2.whatsapp_warm_hold(p_at) then 'hold' else _wn.dial(e.id, v_kind, p_at) end;
  v_day := _wn.gate(e.id, greatest(p_at, screening_v2.whatsapp_ist_at(p_at, 0, time '20:59')), v_kind);
  v_next := _wn.gate(e.id, screening_v2.whatsapp_ist_at(p_at, 1, time '10:30'), v_kind);
  v_none := _wn.dial(e.id, v_kind, greatest(p_at, screening_v2.whatsapp_ist_at(p_at, 0, time '20:50'))) in ('daily_attempt_exists', 'candidate_daily_attempt_exists');
  select count(*) into v_used from screening_v2.phone_call_attempts a where a.engagement_id = e.id and a.ist_date = screening_v2.phone_ist_date(p_at);
  v_true := case
    when c = 'tap_calling' then v_ring or (screening_v2.whatsapp_tap_honoured(e.id, p_at) and v_now = 'ok')
    when c in ('tomorrow', 'tap_tomorrow') then e.terminal_at is null and not v_ap and (v_day <> 'ok' or v_used > 0 or v_none) and v_next = 'ok'
    when c = 'tap_out_of_hours' then e.terminal_at is null and not v_ap and v_next = 'ok' and not screening_v2.phone_ist_window_open(p_at)
    when c in ('nat_ack', 'tap_soon', 'nat_when_call') or c like 'yes\_%' then e.terminal_at is null and not v_ap and v_day = 'ok' and not v_none
    when c = 'tap_booked' or c like 'bkhave%' or c like 'bkok%' then v_ap
    when c in ('nat_none', 'tap_closed', 'late_yes') then e.terminal_at is not null or e.no_answer_attempts >= e.no_answer_limit
    -- "We won't call you about this role". Whoever booked the call, it does not go out (N81, 0261); one that rings already is
    -- not cut off; the team is told
    when c = 'not_interested' then e.terminal_at is not null or e.no_answer_attempts >= e.no_answer_limit or v_next <> 'ok'
      or (t.needs_team and e.state = 'dialing')
    when c in ('fallback', 'fallback_buttons', 'no_more_deferrals', 'bknone') then t.needs_team   -- "our hiring team will see your message"
    when c like 'bktaken%' then v_ap and t.needs_team
    when c = 'bkcancelled' then e.terminal_at is null and not v_ap and v_day <> 'ok' and v_next = 'ok'
    when c in ('confirm_no', 'confirm_stop') then _wn.gate(e.id, p_at, v_kind) = 'wa_confirm'
    when c = 'nat_done' then e.state = 'completed'
    when c = 'nat_now' then _wn.yes_rings(e.id, p_at)
    when c in ('nat_call', 'nat_when', 'nat_still', 'nat_role') or c like 'bkask%' or c like 'bkpick%' or c like 'bklist%' then true
  end;
  if v_true then return null; end if;
  return concat_ws(' ', 'untrue:', coalesce(c, '-'), 'state', e.state, 'now', v_now, 'day', v_day, 'next', v_next, 'booked', v_ap, 'used', v_used, case when v_true is null then '(no rule for this code)' end);
end;
$$;
-- Before every scenario group: count the rows as they are now. These files run in ONE long transaction, and the server's
-- own analyze counts none of its rows: if it passed by, every plan was made for empty tables and the everyday times took
-- 16 to over 40 minutes instead of half a minute. Ours counts them, and holds the tables until the transaction ends, so
-- the server's own cannot come between.
create procedure _wn.count_rows() language plpgsql as $$
begin
  analyze screening_v2.ashby_job_mappings, screening_v2.ashby_application_links, screening_v2.ashby_resume_ingestions,
    screening_v2.candidates, screening_v2.phone_engagements, screening_v2.phone_appointments,
    screening_v2.phone_call_attempts, screening_v2.phone_suppressions, screening_v2.whatsapp_threads,
    screening_v2.whatsapp_messages, screening_v2.whatsapp_chat_messages, screening_v2.whatsapp_inbound_receipts,
    screening_v2.whatsapp_lexy_invites;
end;
$$;
-- @helpers end

-- ═════════════════════════════════════════════════════════════════════
-- S00 posture, S01 switch.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S00_N14_posture'; r record; n integer := 0; c screening_v2.whatsapp_control%rowtype; v jsonb;
begin
  for r in select p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl from pg_proc p
             join pg_namespace x on x.oid = p.pronamespace
            where x.nspname = 'screening_v2' and (p.proname like 'whatsapp\_natural\_%'
                  or p.proname in ('set_whatsapp_natural_switch', 'whatsapp_record_inbound')) loop
    n := n + 1;
    perform _wn.ok(s, 'definer/' || r.proname, r.prosecdef and r.proconfig = array['search_path=pg_catalog, screening_v2'],
                   r.proconfig::text);
    perform _wn.ok(s, 'grants/' || r.proname,
      not has_function_privilege('anon', r.oid, 'execute') and not has_function_privilege('authenticated', r.oid, 'execute')
      and has_function_privilege('service_role', r.oid, 'execute'));
  end loop;
  perform _wn.ok(s, 'count', n >= 47, n::text);   -- 47 of 0260; the rest is 0261 (its own file)
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S01_N13_switch'; c screening_v2.whatsapp_control%rowtype; v jsonb; n integer;
begin
  select * into c from screening_v2.whatsapp_control where control_key = 'default';
  perform _wn.ok(s, 'ships_off', c.natural_on = false and not screening_v2.whatsapp_natural_on());
  v := screening_v2.set_whatsapp_natural_switch(true, c.version + 1, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'conflict', v ->> 'status' = 'version_conflict' and not screening_v2.whatsapp_natural_on(), v::text);
  v := screening_v2.set_whatsapp_natural_switch(true, c.version, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'on', v ->> 'status' = 'ok' and screening_v2.whatsapp_natural_on()
    and screening_v2.whatsapp_natural_switch_state() - 'times_on' - 'natural_hinglish_on' = jsonb_build_object('status', 'ok', 'natural_on', true, 'version', c.version + 1), v::text);
  select count(*) into n from screening_v2.whatsapp_control_events where switch_name = 'natural' and turned_on and version = c.version + 1;
  perform _wn.ok(s, 'audit', n = 1);
  v := screening_v2.set_whatsapp_natural_switch(false, c.version + 1, _wn.actor(), _wn.at(0));
  perform _wn.ok(s, 'off', v ->> 'status' = 'ok' and not screening_v2.whatsapp_natural_on());
  perform _wn.ok(s, 'invalid', screening_v2.set_whatsapp_natural_switch(null, 1, null, _wn.at(0)) ->> 'status' = 'invalid_request');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S02 (N13) one arm off: exactly today's answers and rows.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S02_N13_off_is_today'; e uuid; w text; a jsonb; b jsonb; c jsonb; who text; d integer := 1; q jsonb;
begin
  foreach who in array array['warm', 'cold', 'lexy', 'two'] loop
    d := d + 1;
    perform _wn.on(false);
    e := case who when 'cold' then _wn.cold('wn-s02' || who, '0' || d || '021', _wn.at(d, 0))
                  when 'lexy' then _wn.lexy('wn-s02' || who, '0' || d || '021', _wn.at(d, 0))
                  else _wn.warm('wn-s02' || who, '0' || d || '021', _wn.at(d, 0)) end;
    if who = 'two' then
      perform _wn.second(e, 'wn-s02second', 'Second job', _wn.at(d, 1));
    end if;
    perform _wn.book(true); perform _wn.tap(true);
    foreach w in array array['yes', 'haan', 'ok', 'want', 'no', 'notint', 'thumb', 'stop', 'stopish', 'now', 'tomorrow', 'where is the office?'] loop
      q := _wn.word(w);
      perform _wn.on(false);
      a := _wn.try(e, q - 'nat', _wn.at(d, 3));
      b := _wn.try(e, q, _wn.at(d, 3));
      perform _wn.ok(s, who || '/db_arm_off/' || w, a = b, a::text || ' <> ' || b::text);
      perform _wn.on(true);
      c := _wn.try(e, q - 'nat', _wn.at(d, 3));
      -- the env arm off: no `nat`, so the same path; only the voice of a new row differs
      perform _wn.ok(s, who || '/env_arm_off/' || w, a -> 'r' = c -> 'r' and a -> 'w' -> 'threads' = c -> 'w' -> 'threads'
        and a -> 'w' -> 'cycles' = c -> 'w' -> 'cycles' and a -> 'w' -> 'chat' = c -> 'w' -> 'chat', a::text || ' <> ' || c::text);
    end loop;
    perform _wn.on(false);
    a := _wn.try(e, '{"kind":"media"}', _wn.at(d, 3));
    b := _wn.try(e, '{"kind":"media","nat":{"v":1,"mtype":"voice"}}', _wn.at(d, 3));
    perform _wn.ok(s, who || '/db_arm_off/media', a = b);
    a := _wn.try(e, '{"kind":"reaction"}', _wn.at(d, 3));
    b := _wn.try(e, '{"kind":"reaction","nat":{"v":1,"ans":"thumb"}}', _wn.at(d, 3));
    perform _wn.ok(s, who || '/db_arm_off/reaction', a = b);
  end loop;
  -- no mark, no voice while off
  perform _wn.ok(s, 'no_marks', not exists (select 1 from screening_v2.whatsapp_chat_messages where awaiting)
    and not exists (select 1 from screening_v2.whatsapp_messages where voice is not null));
end;
$$;

-- The claims and settles pass through while off: same items, same marks on nothing.
call _wn.count_rows();
do $$
declare s constant text := 'S02_N13_off_turn'; e uuid; r jsonb; i jsonb; d constant integer := 7; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wn.warm('wn-s02t', '02090', _wn.at(d, 0));
  perform _wn.on(false);
  r := _wn.say(e, 'where is the office?', _wn.at(d, 3));
  perform _wn.ok(s, 'queued', _wn.keys(r) = 'chat=1' and (_wn.thread(e)).chat_lease_until is null and _wn.waits(e) = 0, r::text);
  r := _wn.claim(_wn.at(d, 4));
  i := r -> 'items' -> 0;
  perform _wn.ok(s, 'claim_plain', jsonb_array_length(r -> 'items') = 1 and not i ? 'natural' and not i ? 'mid_sha' and not i ? 'call', r::text);
  -- the old fault, kept while off: a message during the writing gets the "only read the buttons" line
  r := _wn.say(e, 'and is it 5 days?', _wn.at(d, 4) + interval '2 seconds');
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"At the Pune office."}', _wn.at(d, 4) + interval '4 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'settle_plain', r = '{"status":"ok","sent":"chat"}' and t.chat_pending_at is not null and t.chat_lease_until is null
    and _wn.last_reply(e) = 'chat', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S03 (N3, N4, m3) Christy: a message during the writing; one discard; two workers; ends.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S03_christy_turn'; e uuid; r jsonb; i jsonb; j jsonb; k jsonb; d constant integer := 8; t screening_v2.whatsapp_threads%rowtype;
        x timestamptz; n integer;
begin
  e := _wn.warm('wn-s03', '03010', _wn.at(d, 0));
  perform _wn.on(true);
  x := _wn.at(d, 3);
  r := _wn.say(e, 'where is the office?', x);
  t := _wn.thread(e);
  perform _wn.ok(s, 'waits_4s', _wn.keys(r) = 'chat=1' and t.chat_lease_until = x + interval '4 seconds' and _wn.waits(e) = 1);
  perform _wn.ok(s, 'not_claimed_early', jsonb_array_length(_wn.claim(x + interval '3 seconds') -> 'items') = 0);
  -- a burst moves the wait, never past 10 s from its first message
  r := _wn.say(e, 'hello', x + interval '3 seconds');
  perform _wn.ok(s, 'burst_moves', (_wn.thread(e)).chat_lease_until = x + interval '7 seconds');
  r := _wn.say(e, 'and the hours', x + interval '6 seconds');
  r := _wn.say(e, 'pls', x + interval '8 seconds');
  perform _wn.ok(s, 'burst_max_10s', (_wn.thread(e)).chat_lease_until = x + interval '10 seconds');
  r := _wn.claim(x + interval '11 seconds');
  i := r -> 'items' -> 0;
  perform _wn.ok(s, 'claimed_all', _wn.texts(i) = 'where is the office?*|hello*|and the hours*|pls*' and i ->> 'call' = 'live'
    and i ->> 'natural' = 'true' and i ->> 'mid_sha' ~ '^[0-9a-f]{64}$', i::text);
  t := _wn.thread(e);
  -- walk 1: "and is it 5 days?" while she types
  r := _wn.say(e, 'and is it 5 days?', x + interval '13 seconds');
  perform _wn.ok(s, 'lease_kept', _wn.keys(r) = 'chat=1' and (_wn.thread(e)).chat_lease_until = t.chat_lease_until
    and (_wn.thread(e)).chat_claimed_at = t.chat_claimed_at);
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"At the Pune office."}', x + interval '15 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'N4_discarded', r ->> 'status' = 'superseded' and _wn.all_replies(e) = n and t.chat_claimed_at is null
    and t.chat_pending_at is not null and t.chat_discards = 1 and t.chat_turns_day = 0 and t.chat_turns_cycle = 0, r::text || t::text);
  perform _wn.ok(s, 'N4_old_claim_dead', _wn.settle(i, 'chat', '{"kind":"handoff"}', x + interval '16 seconds') ->> 'status' = 'superseded'
    and _wn.all_replies(e) = n);
  r := _wn.claim(x + interval '18 seconds');
  j := r -> 'items' -> 0;
  perform _wn.ok(s, 'rewritten_with_all', _wn.texts(j) = 'where is the office?*|hello*|and the hours*|pls*|and is it 5 days?*', j::text);
  -- a third message during the second writing: this draft goes, the third is answered next
  r := _wn.say(e, 'also the salary', x + interval '20 seconds');
  r := _wn.settle(j, 'chat', '{"kind":"reply","text":"Pune, five days."}', x + interval '22 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'one_discard_only', r = '{"status":"ok","sent":"chat","again":true}' and _wn.all_replies(e) = n + 1 and _wn.waits(e) = 1
    and t.chat_pending_at is not null and t.chat_discards = 0 and t.chat_claimed_at is null, r::text);
  k := _wn.claim(x + interval '27 seconds') -> 'items' -> 0;
  perform _wn.ok(s, 'rest_answered', _wn.texts(k) like '%and is it 5 days?|also the salary*', k::text);
  -- two workers, one lease: the second takes over after the lease, the first may not send
  perform _wn.ok(s, 'held', jsonb_array_length(_wn.claim(x + interval '60 seconds') -> 'items') = 0);
  j := _wn.claim(x + interval '160 seconds') -> 'items' -> 0;
  perform _wn.ok(s, 'taken_over', j is not null);
  perform _wn.ok(s, 'first_superseded', _wn.settle(k, 'chat', '{"kind":"reply","text":"Old."}', x + interval '161 seconds') ->> 'status' = 'superseded'
    and _wn.all_replies(e) = n + 1);
  r := _wn.settle(j, 'chat', '{"kind":"reply","text":"New."}', x + interval '162 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'second_sends', r ->> 'sent' = 'chat' and _wn.all_replies(e) = n + 2 and _wn.waits(e) = 0 and t.chat_pending_at is null
    and t.chat_first_at is null, r::text);
  perform _wn.ok(s, 'never_twice', _wn.settle(j, 'chat', '{"kind":"reply","text":"New."}', x + interval '163 seconds') ->> 'status' = 'superseded'
    and _wn.all_replies(e) = n + 2);
  -- the voice of every new row
  perform _wn.ok(s, 'N8_voice', (select bool_and(m.voice = 'en') from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e) and m.purpose = 'reply')
    and (select bool_and(m.voice is null) from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e) and m.purpose <> 'reply'));
end;
$$;

call _wn.count_rows();
do $$
declare s constant text := 'S03_ends_while_writing'; e uuid; r jsonb; i jsonb; d integer := 9; t screening_v2.whatsapp_threads%rowtype; n integer; x timestamptz;
begin
  -- STOP while she writes: the STOP reply only
  e := _wn.warm('wn-s03s', '03020', _wn.at(d, 0)); perform _wn.on(true); x := _wn.at(d, 3);
  r := _wn.say(e, 'what is this', x);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  r := _wn.say(e, 'stop', x + interval '6 seconds');
  perform _wn.ok(s, 'stop_acts', _wn.keys(r) = 'stop=1' and (_wn.thread(e)).opted_out_at is not null, r::text);
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"Hello."}', x + interval '7 seconds');
  perform _wn.ok(s, 'stop_draft_dropped', r ->> 'sent' = 'none' and _wn.all_replies(e) = n and _wn.last_reply(e) = 'stop' and _wn.waits(e) = 0, r::text);
  -- a STOP phrase: the confirmation only
  d := 10; e := _wn.warm('wn-s03m', '03030', _wn.at(d, 0)); x := _wn.at(d, 3);
  r := _wn.say(e, 'what is this', x);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  r := _wn.say(e, 'stopish', x + interval '6 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"Hello."}', x + interval '7 seconds');
  perform _wn.ok(s, 'stop_maybe_draft_dropped', r ->> 'sent' = 'none' and _wn.all_replies(e) = n and _wn.last_reply(e) = 'confirm_stop'
    and (_wn.thread(e)).needs_team, r::text);
  -- m3: Not interested tapped while she writes
  d := 11; e := _wn.warm('wn-s03n', '03040', _wn.at(d, 0)); x := _wn.at(d, 3);
  r := _wn.say(e, 'what is this', x);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  r := _wn.tap_btn(e, 'no', x + interval '6 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"Hello."}', x + interval '7 seconds');
  perform _wn.ok(s, 'm3_not_interested', r ->> 'sent' = 'none' and _wn.all_replies(e) = n and _wn.last_reply(e) = 'not_interested', r::text);
  -- the same tap while the message still waits: no chat turn at all
  d := 12; e := _wn.warm('wn-s03w', '03050', _wn.at(d, 0)); x := _wn.at(d, 3);
  r := _wn.say(e, 'what is this', x);
  r := _wn.tap_btn(e, 'no', x + interval '2 seconds');
  r := _wn.claim(x + interval '8 seconds');
  perform _wn.ok(s, 'm3_waiting', jsonb_array_length(r -> 'items') = 0 and (_wn.thread(e)).chat_pending_at is null and _wn.waits(e) = 0
    and (_wn.thread(e)).needs_team, r::text);
  -- a cold Yes tapped while she writes: written again once, knowing the Yes
  d := 13; e := _wn.cold('wn-s03y', '03060', _wn.at(d, 0)); x := _wn.at(d, 3);
  r := _wn.say(e, 'what is this', x);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  r := _wn.tap_btn(e, 'yes', x + interval '6 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'chat', '{"kind":"confirm","action":"yes"}', x + interval '7 seconds');
  perform _wn.ok(s, 'yes_rewrites', r ->> 'status' = 'superseded' and _wn.all_replies(e) = n and (_wn.thread(e)).answer = 'yes', r::text);
  i := _wn.claim(x + interval '12 seconds') -> 'items' -> 0;
  perform _wn.ok(s, 'yes_known', i ->> 'state' <> 'cold_asked' and i is not null, i ->> 'state');
end;
$$;

-- N3: the phone rings while she writes.
call _wn.count_rows();
do $$
declare s constant text := 'S05_N3_calling'; e uuid; r jsonb; i jsonb; d integer := 14; t screening_v2.whatsapp_threads%rowtype; x timestamptz; a uuid; n integer;
begin
  e := _wn.warm('wn-s05', '05010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); x := _wn.at(d, 20);
  r := _wn.say(e, 'when is the call', x);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  a := _wn.attempt(e, x + interval '6 seconds', 'ringing', null, false, x + interval '5 minutes');
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'tap', '{"kind":"reply","text":"Shall I call you now?"}', x + interval '7 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'nothing_cleared', r ->> 'status' = 'calling' and _wn.waits(e) = 1 and t.chat_pending_at is not null
    and t.chat_claimed_at = (i ->> 'claimed_at')::timestamptz and _wn.all_replies(e) = n, r::text);
  r := _wn.settle(i, 'finish', '{}', x + interval '8 seconds');
  t := _wn.thread(e);
  perform _wn.ok(s, 'finish_clears', r ->> 'status' = 'ok' and r ->> 'sent' = 'none' and _wn.waits(e) = 0 and t.chat_pending_at is null
    and t.chat_claimed_at is null and t.chat_lease_until is null and _wn.all_replies(e) = n, r::text);
  -- with words: the second settle sends and clears
  r := _wn.say(e, 'hello', x + interval '20 seconds');
  i := _wn.claim(x + interval '25 seconds') -> 'items' -> 0;
  r := _wn.settle(i, 'tap', '{"kind":"reply","text":"Shall I call you now?"}', x + interval '26 seconds');
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"The phone is ringing."}', x + interval '27 seconds');
  perform _wn.ok(s, 'words_clear', r ->> 'sent' = 'chat' and _wn.waits(e) = 0 and _wn.all_replies(e) = n + 1, r::text);
  -- typed words while it rings: silent (table row "Calling now")
  r := _wn.say(e, 'yes', x + interval '40 seconds');
  perform _wn.ok(s, 'yes_silent_while_ringing', _wn.keys(r) = 'nat_quiet=1' or _wn.keys(r) like '%chat%', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S04 (N2) Lexy: the same turn, the marks on the invite.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S04_N2_lexy_turn'; e uuid; r jsonb; i jsonb; j jsonb; d integer := 15; v screening_v2.whatsapp_lexy_invites%rowtype; x timestamptz; n integer;
        t screening_v2.whatsapp_threads%rowtype;
begin
  perform _wn.quiet();
  e := _wn.lexy('wn-s04', '04010', _wn.at(d, 0)); perform _wn.on(true); x := _wn.at(d, 3);
  r := _wn.say(e, 'what will she ask', x);
  v := _wn.inv(e); t := _wn.thread(e);
  perform _wn.ok(s, 'waits_4s', _wn.keys(r) = 'chat=1' and v.chat_lease_until = x + interval '4 seconds' and v.chat_first_at = x
    and t.chat_first_at is null and t.chat_lease_until is null and _wn.waits(e) = 1, r::text || v::text);
  perform _wn.ok(s, 'not_early', jsonb_array_length(_wn.lclaim(x + interval '2 seconds') -> 'items') = 0);
  i := _wn.lclaim(x + interval '5 seconds') -> 'items' -> 0;
  v := _wn.inv(e);
  perform _wn.ok(s, 'claimed', _wn.texts(i) = 'what will she ask*' and v.chat_claimed_at = x + interval '5 seconds' and v.chat_claim_seq is not null
    and i -> 'chat' -> 0 ->> 'code' = 'lexy_invite' and i -> 'chat' -> 0 ->> 'kind' = 'template' and i ->> 'mid_sha' is not null, i::text);
  -- walk 18: "is camera needed?" while she types
  r := _wn.say(e, 'is camera needed?', x + interval '6 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'lexy', '{"kind":"reply","text":"About your sales work."}', x + interval '8 seconds');
  v := _wn.inv(e);
  perform _wn.ok(s, 'N4_discarded', r ->> 'status' = 'superseded' and _wn.all_replies(e) = n and v.chat_claimed_at is null and v.chat_discards = 1
    and v.chat_pending_at is not null and v.chat_turns_day = 0 and v.chat_turns_total = 0, r::text);
  j := _wn.lclaim(x + interval '12 seconds') -> 'items' -> 0;
  perform _wn.ok(s, 'both', _wn.texts(j) = 'what will she ask*|is camera needed?*', j::text);
  perform _wn.ok(s, 'old_dead', _wn.settle(i, 'lexy', '{"kind":"send_link"}', x + interval '13 seconds') ->> 'status' = 'superseded' and _wn.all_replies(e) = n);
  r := _wn.settle(j, 'lexy', '{"kind":"reply","text":"Your sales work. Yes, camera on."}', x + interval '14 seconds');
  v := _wn.inv(e);
  perform _wn.ok(s, 'sent_once', r ->> 'sent' = 'chat' and _wn.all_replies(e) = n + 1 and _wn.waits(e) = 0 and v.chat_pending_at is null
    and v.chat_lease_until is null and v.chat_discards = 0, r::text);
  -- STOP and Not interested while she writes
  r := _wn.say(e, 'hmm', x + interval '60 seconds');
  i := _wn.lclaim(x + interval '66 seconds') -> 'items' -> 0;
  r := _wn.say(e, 'stop', x + interval '67 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'lexy', '{"kind":"reply","text":"Hi."}', x + interval '68 seconds');
  perform _wn.ok(s, 'stop', r ->> 'sent' = 'none' and _wn.all_replies(e) = n and _wn.last_reply(e) = 'stop', r::text);
  e := _wn.lexy('wn-s04n', '04020', _wn.at(d, 0));
  r := _wn.say(e, 'hmm', x);
  i := _wn.lclaim(x + interval '5 seconds') -> 'items' -> 0;
  r := _wn.tap_btn(e, 'no', x + interval '6 seconds');
  n := _wn.all_replies(e);
  r := _wn.settle(i, 'lexy', '{"kind":"send_link"}', x + interval '7 seconds');
  perform _wn.ok(s, 'm3_not_interested', r ->> 'sent' = 'none' and _wn.all_replies(e) = n and _wn.last_reply(e) = 'lexy_not_interested', r::text);
  -- the wrong settle function for the bot
  perform _wn.ok(s, 'wrong_bot', _wn.settle(i, 'chat', '{"kind":"handoff"}', x + interval '8 seconds') ->> 'status' = 'invalid_request');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S09 cold question: consent only for the call just asked about (N5).
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S09_cold'; e uuid; r jsonb; d integer := 16; w text; x timestamptz; q jsonb;
begin
  e := _wn.cold('wn-s09', '09010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(false); perform _wn.book(true); x := _wn.at(d, 3);
  -- walk 13
  foreach w in array array['yes', 'haan', 'ok', 'want'] loop
    q := _wn.try(e, _wn.word(w), x);
    perform _wn.ok(s, 'first/' || w || '_consents', q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'yes' and q -> 'r' -> 'actions' ? 'yes', q::text);
  end loop;
  foreach w in array array['no', 'notint'] loop
    q := _wn.try(e, _wn.word(w), x);
    perform _wn.ok(s, 'first/' || w || '_closes', q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'no' and q -> 'r' -> 'actions' ? 'no', q::text);
  end loop;
  q := _wn.try(e, _wn.word('thumb'), x);
  perform _wn.ok(s, 'N11_first/thumb_never_consents', q -> 'w' -> 'threads' -> 0 ->> 'answer' is null and q -> 'r' -> 'actions' ? 'nat_call', q::text);
  -- walk 11: after an answer from the chat, "ok" is no consent
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 5), 'It is an inside sales role.');
  foreach w in array array['yes', 'haan', 'ok'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 6));
    perform _wn.ok(s, 'after_answer/' || w, q -> 'w' -> 'threads' -> 0 ->> 'answer' is null and q -> 'r' -> 'actions' ? 'nat_call', q::text);
  end loop;
  q := _wn.try(e, _wn.word('want'), _wn.at(d, 6));
  perform _wn.ok(s, 'after_answer/want_consents', q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'yes', q::text);
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 6));
  perform _wn.ok(s, 'after_answer/no_asks', q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null and q -> 'r' -> 'actions' ? 'nat_confirm', q::text);
  -- walk 12: "anything else I can help with?" "no": never closes
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 7), 'Five days. Anything else I can help with?');
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 8));
  perform _wn.ok(s, 'else_form/no', q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' is null
    and q -> 'r' -> 'actions' ? 'nat_bye', q::text);
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 8));
  perform _wn.ok(s, 'else_form/yes_is_for_the_chat', q -> 'w' -> 'threads' -> 0 ->> 'answer' is null and q -> 'r' -> 'actions' ? 'chat', q::text);
  -- N10: another question is no "anything else?" form
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 9), 'Do you live in Pune?');
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 10));
  perform _wn.ok(s, 'N10_other_question/no', q -> 'r' -> 'actions' ? 'nat_confirm' and q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null, q::text);
  -- the new question: yes / ok consent, no asks
  perform _wn.put(_wn.tid(e), 'nat_call', _wn.at(d, 11));
  q := _wn.try(e, _wn.word('ok'), _wn.at(d, 12));
  perform _wn.ok(s, 'nat_call/ok_consents', q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'yes', q::text);
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 12));
  perform _wn.ok(s, 'nat_call/no_asks', q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null and q -> 'r' -> 'actions' ? 'nat_confirm', q::text);
  -- a question older than 24 hours, and one still going out, are not fresh
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 20));
  perform _wn.ok(s, 'N5_old_ask', q -> 'w' -> 'threads' -> 0 ->> 'answer' is null and q -> 'r' -> 'actions' ? 'nat_call', q::text);
  perform _wn.put(_wn.tid(e), 'nat_call', _wn.at(d, 13), null, 'unknown');
  q := _wn.try(e, _wn.word('ok'), _wn.at(d, 14));
  perform _wn.ok(s, 'm2_unknown_fate', q -> 'w' -> 'threads' -> 0 ->> 'answer' is null, q::text);
  -- typed before our question went out
  perform _wn.put(_wn.tid(e), 'nat_call', _wn.at(d, 15));
  q := _wn.item(e, _wn.word('ok'), _wn.at(d, 14), _wn.at(d, 16));
  perform _wn.ok(s, 'N5_typed_before_the_ask', (_wn.thread(e)).answer is null, q::text);
  -- the second message after the question is not its answer
  r := _wn.say(e, 'which city', _wn.at(d, 17));
  r := _wn.claim(_wn.at(d, 18));
  r := _wn.settle(r -> 'items' -> 0, 'finish', '{}', _wn.at(d, 18));
  r := _wn.say(e, 'ok', _wn.at(d, 19));
  perform _wn.ok(s, 'N5_second_message', (_wn.thread(e)).answer is null and _wn.last_reply(e) = 'nat_call', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S10 (N6) "Are you not interested in this role?"
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S10_N6_not_interested'; e uuid; d integer := 18; w text; q jsonb; t jsonb; lane text;
begin
  foreach lane in array array['warm', 'cold'] loop
    d := d + 1;
    e := case lane when 'warm' then _wn.warm('wn-s10w', '10010', _wn.at(d, 0)) else _wn.cold('wn-s10c', '10020', _wn.at(d, 0)) end;
    perform _wn.on(true); perform _wn.book(true);
    update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = _wn.at(d, 2) where id = _wn.tid(e);
    perform _wn.put(_wn.tid(e), 'confirm_no', _wn.at(d, 2));
    foreach w in array array['yes', 'notint'] loop
      q := _wn.try(e, _wn.word(w), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
      perform _wn.ok(s, lane || '/' || w || '_closes', t ->> 'answer' = 'no' and t ->> 'closed_reason' = 'whatsapp_not_interested'
        and t ->> 'answer_source' = 'confirm' and q -> 'w' -> 'cycles' -> 0 ->> 0 = 'cancelled', q::text);
    end loop;
    foreach w in array array['ok', 'haan', 'thumb'] loop
      q := _wn.try(e, _wn.word(w), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
      perform _wn.ok(s, lane || '/' || w || '_asks_again', t ->> 'answer' is null and t ->> 'closed_reason' is null
        and (q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_no') and jsonb_array_length(q -> 'w' -> 'replies') = 3
          , q::text);
    end loop;
    foreach w in array array['no', 'want'] loop
      q := _wn.try(e, _wn.word(w), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
      perform _wn.ok(s, lane || '/' || w || '_still_interested', t ->> 'closed_reason' is null and t ->> 'pending_confirm' is null
        and q -> 'w' -> 'replies' -> -1 ->> 2 = case lane when 'warm' then 'nat_still' else 'nat_call' end, q::text);
    end loop;
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S11 (N7) "Do you want us to stop all calls and messages?"
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S11_N7_stop_question'; e uuid; d integer := 21; w text; q jsonb; t jsonb; b jsonb;
begin
  e := _wn.warm('wn-s11', '11010', _wn.at(d, 0)); perform _wn.on(true);
  q := _wn.say(e, 'stopish', _wn.at(d, 2)); perform _wn.send_all(_wn.at(d, 2));
  perform _wn.ok(s, 'asked', _wn.last_reply(e) = 'confirm_stop' and (_wn.thread(e)).pending_confirm = 'stop');
  foreach w in array array['yes', 'haan', 'stop'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
    perform _wn.ok(s, w || '_is_a_full_stop', t ->> 'opted_out_at' is not null and q -> 'r' -> 'actions' ? 'stop', q::text);
  end loop;
  -- "no" is today's Call me later: the same rows as the button, never a freed call at once
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
  b := _wn.try(e, jsonb_build_object('kind', 'button', 'choice', 'later', 'label', 'x', 'thread_hint', _wn.tid(e)), _wn.at(d, 3));
  perform _wn.ok(s, 'no_is_call_me_later', t ->> 'opted_out_at' is null and (t ->> 'deferred_until')::timestamptz > _wn.at(d + 1, -10)
    and t - 'deferrals' - 'not_stop_at' = (b -> 'w' -> 'threads' -> 0) - 'deferrals' - 'not_stop_at' and t ->> 'not_stop_at' is not null and t ->> 'deferrals' = '0'   -- not counted (N57)
    and q -> 'w' -> 'replies' = b -> 'w' -> 'replies' and q -> 'w' -> 'cycles' = b -> 'w' -> 'cycles', q::text || b::text);
  foreach w in array array['ok', 'want', 'notint'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 3)); t := q -> 'w' -> 'threads' -> 0;
    perform _wn.ok(s, w || '_asks_again', t ->> 'opted_out_at' is null and t ->> 'pending_confirm' = 'stop' and t ->> 'closed_reason' is null
      and q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_stop' and jsonb_array_length(q -> 'w' -> 'replies') = 3, q::text);
  end loop;
  -- the question is not the newest message any more: asked again, never acted on
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 4), 'It is in Pune.');
  foreach w in array array['yes', 'haan'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 5)); t := q -> 'w' -> 'threads' -> 0;
    perform _wn.ok(s, 'N5_stale_' || w, t ->> 'opted_out_at' is null and t ->> 'pending_confirm' = 'stop'
      and q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_stop', q::text);
  end loop;
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 5)); t := q -> 'w' -> 'threads' -> 0;
  perform _wn.ok(s, 'stale_no', t ->> 'pending_confirm' = 'stop' and q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_stop', q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S12 booking questions.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S12_book'; e uuid; d integer := 22; w text; q jsonb; t jsonb; r jsonb; slot timestamptz; lane text; n integer;
begin
  foreach lane in array array['warm', 'cold'] loop
    d := d + 1;
    e := case lane when 'warm' then _wn.warm('wn-s12w', '12010', _wn.at(d, 0)) else _wn.cold('wn-s12c', '12020', _wn.at(d, 0)) end;
    perform _wn.on(true); perform _wn.book(true); perform _wn.tap(false);
    slot := _wn.ist(d, '17:00');
    r := _wn.item(e, _wn.word('today 5 pm') || jsonb_build_object('book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(slot))), _wn.at(d, 3));
    perform _wn.send_all(_wn.at(d, 3));
    perform _wn.ok(s, lane || '/asked', _wn.last_reply(e) = 'bkask_' || _wn.s12(slot) and (_wn.live(e)).id is null, r::text);
    q := _wn.try(e, _wn.word('thumb'), _wn.at(d, 4));
    perform _wn.ok(s, lane || '/N11_thumb_repeats', q -> 'w' -> 'replies' -> -1 ->> 2 = 'bkask_' || _wn.s12(slot)
      and q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled' and q -> 'w' -> 'threads' -> 0 ->> 'answer' is null, q::text);
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 4));
    perform _wn.ok(s, lane || '/no_lists', q -> 'w' -> 'replies' -> -1 ->> 2 like 'bklist%' and q -> 'w' -> 'threads' -> 0 ->> 'closed_reason' is null, q::text);
    q := _wn.try(e, _wn.word('notint'), _wn.at(d, 4));
    perform _wn.ok(s, lane || '/not_interested', case lane when 'warm' then q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_no'
      else q -> 'w' -> 'threads' -> 0 ->> 'answer' = 'no' end, q::text);
    q := _wn.try(e, _wn.word('ok'), _wn.at(d, 4));
    perform _wn.ok(s, lane || '/ok_books', q -> 'r' -> 'actions' ? 'book_take_ok' and q -> 'w' -> 'cycles' -> 0 ->> 0 = 'scheduled', q::text);
    -- walk 5: the time has passed
    q := _wn.try(e, _wn.word('yes'), slot + interval '5 minutes');
    perform _wn.ok(s, lane || '/walk5_past', q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled' and (q -> 'w' -> 'replies' -> -1 ->> 2) ~ '^bk', q::text);
    -- walk 3: "yes" books that time
    r := _wn.say(e, 'yes', _wn.at(d, 6));
    perform _wn.ok(s, lane || '/walk3_yes_books', _wn.keys(r) = 'book_take_ok=1' and (_wn.live(e)).starts_at = slot
      and _wn.last_reply(e) = 'bkok_' || _wn.s12(slot), r::text);
    perform _wn.ok(s, lane || '/source', case lane when 'cold' then (_wn.thread(e)).answer = 'yes' and (_wn.thread(e)).answer_source = 'text'
      else (_wn.thread(e)).answer is null end);
    perform _wn.send_all(_wn.at(d, 6));
    -- booked: closing words get no reply; "no" asks, the booking stays
    n := _wn.all_replies(e);
    foreach w in array array['ok', 'yes', 'thumb'] loop
      q := _wn.try(e, _wn.word(w), _wn.at(d, 7));
      perform _wn.ok(s, lane || '/booked_silent/' || w, q -> 'r' -> 'actions' = '{"nat_quiet":1}', q::text);
    end loop;
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 7));
    perform _wn.ok(s, lane || '/booked_no', q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_no' and q -> 'w' -> 'cycles' -> 0 ->> 0 = 'scheduled'
      and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' = 'no', q::text);
  end loop;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S12_book_stale'; e uuid; d integer := 25; q jsonb; r jsonb; slot timestamptz; w text;
begin
  e := _wn.warm('wn-s12s', '12030', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(false);
  slot := _wn.ist(d, '17:00');
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(slot), _wn.at(d, 3));
  perform _wn.put(_wn.tid(e), 'staff', _wn.at(d, 4), 'Hello from the team.');
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 5));
  perform _wn.ok(s, 'N5_staff_wrote_after', q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled'
    and q -> 'w' -> 'replies' -> -1 ->> 2 = 'bkask_' || _wn.s12(slot), q::text);
  -- walk 20: days later, never the old time
  q := _wn.try(e, _wn.word('yes'), _wn.at(d + 4, 5));
  perform _wn.ok(s, 'walk20_old_time_never', q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled' and (q -> 'w' -> 'replies' -> -1 ->> 2) !~ '^bk', q::text);
  -- the list: words do not pick a time
  r := _wn.item(e, _wn.word('other times') || '{"kind":"button","choice":"times","label":"Other times"}'::jsonb
                   || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d, 6));
  perform _wn.send_all(_wn.at(d, 6));
  foreach w in array array['yes', 'ok', 'want'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 7));
    perform _wn.ok(s, 'list_again/' || w, q -> 'w' -> 'replies' -> -1 ->> 2 like 'bklist%' and q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled', q::text);
  end loop;
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 7));
  perform _wn.ok(s, 'N10_list_no', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_when_call', q::text);
  -- the booking switch off: the ask on the phone is dead
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(slot), _wn.at(d, 8));
  perform _wn.book(false);
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 9));
  perform _wn.ok(s, 'book_off', q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled' and q -> 'r' -> 'actions' ? 'book_off', q::text);
end;
$$;

call _wn.count_rows();
do $$
declare s constant text := 'S12_N5_fresh'; e uuid; b uuid; d integer := 101; q jsonb; r jsonb; slot timestamptz; w text;
begin
  -- N5: "yes" books only when the ask is the newest message sent to the NUMBER and nothing was typed after it
  e := _wn.warm('wn-s12f', '12050', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(false);
  slot := _wn.ist(d, '17:00');
  r := _wn.item(e, _wn.word('today 5 pm') || jsonb_build_object('book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(slot))), _wn.at(d, 3));
  perform _wn.send_all(_wn.at(d, 3));
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 6));
  perform _wn.ok(s, 'fresh_books', q -> 'w' -> 'cycles' -> 0 ->> 0 = 'scheduled', q::text);
  -- a message with no answer between the ask and the "yes" (the bot was paused)
  update screening_v2.whatsapp_control set paused_at = _wn.at(d, 4), pause_reason = 'manual' where control_key = 'default';
  r := _wn.say(e, 'hmm wait, not today', _wn.at(d, 4));
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  perform _wn.ok(s, 'kept', _wn.keys(r) = 'kept=1', r::text);
  foreach w in array array['yes', 'ok'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 6));
    perform _wn.ok(s, w || '_after_their_own_words', q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled'
      and q -> 'w' -> 'replies' -> -1 ->> 2 = 'bkask_' || _wn.s12(slot), q::text);
  end loop;
  -- another (finished) application of the same number wrote last
  e := _wn.warm('wn-s12g', '12060', _wn.at(d + 1, 0)); perform _wn.on(true);
  b := _wn.second(e, 'wn-s12h', 'Other job', _wn.at(d + 1, 1), 'warm', 'completed');
  slot := _wn.ist(d + 1, '17:00');
  r := _wn.item(e, _wn.word('today 5 pm') || jsonb_build_object('thread_hint', _wn.tid(e), 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(slot))), _wn.at(d + 1, 3));
  perform _wn.send_all(_wn.at(d + 1, 3));
  perform _wn.ok(s, 'asked', _wn.last_reply(e) = 'bkask_' || _wn.s12(slot), r::text);
  perform _wn.put(_wn.tid(b), 'staff', _wn.at(d + 1, 4), 'Hello, a word about the other job.');
  q := _wn.try(e, _wn.word('yes'), _wn.at(d + 1, 6));
  perform _wn.ok(s, 'yes_after_another_thread', not (q -> 'w' -> 'cycles')::text like '%scheduled%'
    and q -> 'w' -> 'replies' -> -1 ->> 2 = 'bkask_' || _wn.s12(slot), q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S13 the call questions.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S13_call'; e uuid; d integer := 30; w text; q jsonb; code text;
begin
  e := _wn.warm('wn-s13', '13010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  update screening_v2.whatsapp_threads set last_inbound_at = _wn.at(d, 1) where id = _wn.tid(e);
  foreach code in array array['nat_now', 'tap_missed', 'tap_lapsed'] loop
    perform _wn.put(_wn.tid(e), code, _wn.at(d, 20) + interval '1 second' * ascii(right(code, 1)));
    foreach w in array array['yes', 'haan', 'ok', 'want'] loop
      q := _wn.try(e, _wn.word(w), _wn.at(d, 25));
      perform _wn.ok(s, code || '/' || w || '_is_the_tap', (select bool_or(k like 'tap\_%') from jsonb_object_keys(q -> 'r' -> 'actions') k), q::text);
    end loop;
    q := _wn.try(e, _wn.word('thumb'), _wn.at(d, 25));
    perform _wn.ok(s, code || '/N11_thumb_never_dials', q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null
      and q -> 'r' -> 'actions' ? 'nat_now', q::text);
    q := _wn.try(e, _wn.word('no'), _wn.at(d, 25));
    perform _wn.ok(s, code || '/no_lists', q -> 'w' -> 'replies' -> -1 ->> 2 like 'bklist%' and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  end loop;
  -- N5: "Shall I call you now?" with something of ours after it is not what a "yes" answers: no dial, one question
  perform _wn.put(_wn.tid(e), 'nat_now', _wn.at(d, 25) + interval '30 seconds');
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 25) + interval '40 seconds', 'It is in Pune.');
  foreach w in array array['yes', 'haan', 'ok'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 25) + interval '50 seconds');
    perform _wn.ok(s, 'N5_stale_' || w || '_never_dials', q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null
      and not (select coalesce(bool_or(k like 'tap\_%'), false) from jsonb_object_keys(q -> 'r' -> 'actions') k)
      and q -> 'r' -> 'actions' ? 'nat_now', q::text);
  end loop;
  -- N11: the second thumb repeats nothing
  q := _wn.say(e, 'thumb', _wn.at(d, 26)); perform _wn.send_all(_wn.at(d, 26));
  q := _wn.try(e, _wn.word('thumb'), _wn.at(d, 27));
  perform _wn.ok(s, 'N11_once', q -> 'r' -> 'actions' ? 'chat', q::text);
  -- the plain notice: planned, once in 6 hours, never "calling now"
  e := _wn.warm('wn-s13p', '13020', _wn.at(d + 1, 0)); perform _wn.tap(true);
  foreach w in array array['yes', 'ok'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d + 1, 2));
    perform _wn.ok(s, 'notice/' || w, q -> 'r' -> 'actions' ? 'nat_ack' and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  end loop;
  q := _wn.try(e, _wn.word('want'), _wn.at(d + 1, 2));
  perform _wn.ok(s, 'notice/want_offers', q -> 'r' -> 'actions' ? 'nat_now' and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  q := _wn.try(e, _wn.word('now'), _wn.at(d + 1, 2));
  perform _wn.ok(s, 'notice/now_acts_as_today', (select bool_or(k like 'tap\_%') from jsonb_object_keys(q -> 'r' -> 'actions') k), q::text);
  q := _wn.say(e, 'ok', _wn.at(d + 1, 2)); perform _wn.send_all(_wn.at(d + 1, 2));
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 3));
  perform _wn.ok(s, 'ok_after_ack_silent', q -> 'r' -> 'actions' = '{"nat_quiet":1}', q::text);
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d + 1, 4), 'It is in Pune.');
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 5));
  perform _wn.ok(s, 'ack_once_in_6h', q -> 'r' -> 'actions' = '{"nat_quiet":1}', q::text);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 6 * 60 + 10));
  perform _wn.ok(s, 'ack_again_after_6h', q -> 'r' -> 'actions' ? 'nat_ack', q::text);
  -- N10: the true state
  q := _wn.try(e, _wn.word('ok'), _wn.ist(d + 1, '21:30'));
  perform _wn.ok(s, 'N10_out_of_hours', q -> 'w' -> 'replies' -> -1 ->> 2 = 'tap_out_of_hours', q::text);
  update screening_v2.whatsapp_threads set deferred_until = _wn.at(d + 2, 10), deferral_cycle = 1, deferrals = 1 where id = _wn.tid(e);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 6 * 60 + 10));
  perform _wn.ok(s, 'N10_deferred', q -> 'w' -> 'replies' -> -1 ->> 2 = 'tomorrow', q::text);
  update screening_v2.whatsapp_threads set deferred_until = null, deferral_cycle = null, deferrals = 0 where id = _wn.tid(e);
  perform _wn.attempt(e, _wn.at(d + 1, 30), 'ended', 'no_answer', false);
  perform _wn.attempt(e, _wn.at(d + 1, 200), 'ended', 'no_answer', false);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 1, 6 * 60 + 10));
  perform _wn.ok(s, 'N10_two_calls_today', q -> 'w' -> 'replies' -> -1 ->> 2 = 'tap_tomorrow', q::text);
  perform _wn.attempt(e, _wn.at(d + 2, 30), 'ended', 'no_answer', false);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 3, 10));
  -- (0268) our three calls are over: an "ok" to nothing in particular is offered a call, never "Sorry, I can't call you"
  perform _wn.ok(s, 'N10_after_the_third_call', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_now', q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S14 after the screening call; ended otherwise.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S14_done'; e uuid; d integer := 35; w text; q jsonb; r jsonb; code text;
begin
  e := _wn.warm('wn-s14', '14010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  perform _wn.put(_wn.tid(e), 'chat_tap', _wn.at(d, 5), 'Shall I call you now?');
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 10) where id = e;
  foreach w in array array['yes', 'haan', 'ok', 'want', 'now', 'tomorrow'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 20));
    perform _wn.ok(s, 'walk15/' || w, q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_done' and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  end loop;
  q := _wn.try(e, _wn.word('today 5 pm') || jsonb_build_object('book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d, '17:00')))), _wn.at(d, 20));
  perform _wn.ok(s, 'walk15/time', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_done', q::text);
  q := _wn.try(e, jsonb_build_object('kind', 'button', 'choice', 'yes', 'tap', true, 'label', 'Call me now', 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb), _wn.at(d, 20));
  perform _wn.ok(s, 'walk15/button', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_done', q::text);
  q := _wn.try(e, _wn.word('stop'), _wn.at(d, 20));
  perform _wn.ok(s, 'stop_still_acts', q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is not null, q::text);
  r := _wn.say(e, 'when will you call?', _wn.at(d, 21));
  r := _wn.claim(_wn.at(d, 22)) -> 'items' -> 0;
  perform _wn.ok(s, 'walk15/chat_knows', r ->> 'call' = 'done', r::text);
  -- a warm cycle that ended otherwise: nothing is promised
  e := _wn.warm('wn-s14e', '14020', _wn.at(d + 1, 0));
  update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d + 1, 10) where id = e;
  foreach w in array array['yes', 'ok', 'want'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d + 1, 20));
    perform _wn.ok(s, 'ended/' || w, q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_none', q::text);
  end loop;
  -- cold, closed for no reply: a clear yes is today's late yes, "ok" is not
  e := _wn.cold('wn-s14c', '14030', _wn.at(d + 2, 0));
  update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_no_reply', closed_at = _wn.at(d + 2, 10) where id = _wn.tid(e);
  update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d + 2, 10) where id = e;
  q := _wn.try(e, _wn.word('yes'), _wn.at(d + 2, 20));
  perform _wn.ok(s, 'late_yes', q -> 'r' -> 'actions' ? 'late_yes', q::text);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d + 2, 20));
  perform _wn.ok(s, 'late_ok', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_none' and q -> 'w' -> 'threads' -> 0 ->> 'answer' is null, q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S16 two applications on one number.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S16_two_roles'; a uuid; b uuid; d integer := 40; q jsonb; r jsonb; body text; i jsonb; w text; m text; x timestamptz;
begin
  a := _wn.warm('wn-s16', '16010', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Advisor');
  b := _wn.second(a, 'wn-s16b', 'Inside Sales Manager', _wn.at(d, 1)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  -- walk 17
  r := _wn.say(a, 'is it remote?', _wn.at(d, 3));
  select cm.body into body from screening_v2.whatsapp_chat_messages cm join screening_v2.whatsapp_threads t on t.id = cm.thread_id
   where t.recipient_sha256 = _wn.digest_of(a) and cm.direction = 'out' order by cm.seq desc limit 1;
  perform _wn.ok(s, 'asked', _wn.keys(r) = 'nat_role=1' and body = E'You have more than one application with us. Which one is this about?\n1. Inside Sales Manager\n2. Sales Advisor', body);
  perform _wn.ok(s, 'waits', _wn.waits(b) = 1 and (_wn.thread(b)).chat_pending_at is null and (_wn.thread(b)).needs_team);
  perform _wn.send_all(_wn.at(d, 3));
  select ms.provider_sha256 into m from screening_v2.whatsapp_messages ms where ms.thread_id = _wn.tid(b) and ms.reply_code = 'nat_role';
  -- acting words never act on a guess: the question goes once more (N29)
  foreach w in array array['yes', 'ok', 'no', 'want', 'now'] loop
    q := _wn.try(a, _wn.word(w), _wn.at(d, 4));
    perform _wn.ok(s, 'again/' || w, q -> 'r' -> 'actions' = '{"nat_role": 1}'::jsonb and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null
      and q -> 'w' -> 'threads' -> 1 ->> 'tap_at' is null, q::text);
  end loop;
  q := _wn.try(a, _wn.word('stop'), _wn.at(d, 4));
  perform _wn.ok(s, 'stop_whole_number', q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is not null and q -> 'w' -> 'threads' -> 1 ->> 'opted_out_at' is not null, q::text);
  q := _wn.try(a, _wn.word('stopish'), _wn.at(d, 4));
  perform _wn.ok(s, 'stop_phrase_never_asks_which', q -> 'r' -> 'actions' ? 'stop_maybe', q::text);
  -- typed "2" and a typed title
  q := _wn.try(a, _wn.word('2') || '{"nat":{"v":1,"role":"b"}}', _wn.at(d, 4));
  perform _wn.ok(s, 'typed_number', q -> 'r' -> 'actions' ? 'chat', q::text);
  q := _wn.try(a, _wn.word('sales advisor'), _wn.at(d, 4));
  perform _wn.ok(s, 'typed_title', q -> 'r' -> 'actions' ? 'chat', q::text);
  -- the tap on "2. Sales Advisor"
  x := _wn.at(d, 4);
  r := _wn.item(a, jsonb_build_object('kind', 'button', 'label', '2. Sales Advisor', 'context_sha', m, 'thread_hint', _wn.tid(b),
                                      'nat', '{"v":1,"role":"b","pick":true}'::jsonb), x);
  perform _wn.ok(s, 'chosen', _wn.keys(r) = 'chat=1' and _wn.waits(a) = 1 and _wn.waits(b) = 0 and (_wn.thread(a)).role_until = x + interval '24 hours'
    and (select count(*) = 1 and bool_and(c.thread_id = _wn.tid(a) and c.body = '2. Sales Advisor' and not c.awaiting)
           from screening_v2.whatsapp_chat_messages c where c.kind = 'button' and c.thread_id in (_wn.tid(a), _wn.tid(b))), r::text);
  i := _wn.claim(x + interval '5 seconds') -> 'items' -> 0;
  perform _wn.ok(s, 'answered_for_that_role', (i ->> 'thread_id')::uuid = _wn.tid(a) and i ->> 'job_title' = 'Sales Advisor' and _wn.texts(i) = 'is it remote?*', i::text);
  r := _wn.settle(i, 'chat', '{"kind":"reply","text":"No, in Pune."}', x + interval '6 seconds'); perform _wn.send_all(x + interval '6 seconds');
  r := _wn.say(a, 'and the hours?', _wn.at(d, 6));
  perform _wn.ok(s, 'remembered', _wn.keys(r) = 'chat=1' and _wn.waits(a) = 1, r::text);
  -- N5 across the number: the other application asked last, so its question is the one answered
  r := _wn.settle(_wn.claim(_wn.at(d, 7)) -> 'items' -> 0, 'finish', '{}', _wn.at(d, 7));
  perform _wn.put(_wn.tid(b), 'bkask_' || _wn.s12(_wn.ist(d, '17:00')), _wn.at(d, 8));
  r := _wn.say(a, 'yes', _wn.at(d, 9));
  perform _wn.ok(s, 'newest_question_wins', _wn.keys(r) = 'book_take_ok=1' and (_wn.live(b)).id is not null and (_wn.live(a)).id is null, r::text);
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S16_one_open'; a uuid; b uuid; l uuid; d integer := 42; q jsonb; r jsonb; x text;
begin
  -- walk 16: one of two is over
  a := _wn.warm('wn-s16o', '16020', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Advisor'); perform _wn.on(true);
  b := _wn.second(a, 'wn-s16p', 'Manager', _wn.at(d, 1), 'warm', 'completed');
  r := _wn.say(a, 'what are the hours?', _wn.at(d, 3));
  perform _wn.ok(s, 'walk16', _wn.keys(r) = 'chat=1' and _wn.waits(a) = 1 and _wn.waits(b) = 0, r::text);
  -- a Lexy invite came last: "yes" is hers, never a call for Christy's job (challenge walk)
  l := _wn.lexy('wn-s16l', '16021', _wn.at(d, 20), a);
  perform _wn.on(true);
  r := _wn.settle(_wn.claim(_wn.at(d, 10)) -> 'items' -> 0, 'finish', '{}', _wn.at(d, 10));
  r := _wn.say(a, 'yes', _wn.at(d, 21));
  perform _wn.ok(s, 'yes_when_lexy_wrote_last', _wn.last_reply(l) = 'lexy_link' and (_wn.thread(a)).tap_at is null and (_wn.live(a)).id is null, r::text);
  -- paused, or a colleague is writing: kept, no question
  a := _wn.warm('wn-s16q', '16030', _wn.at(d + 1, 0)); perform _wn.titled(a, 'Sales Advisor');
  b := _wn.second(a, 'wn-s16r', 'Manager', _wn.at(d + 1, 1));
  update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d + 1, 100) where id = _wn.tid(a);
  r := _wn.say(a, 'is it remote?', _wn.at(d + 1, 3));
  perform _wn.ok(s, 'staff_quiet', _wn.keys(r) = 'kept=1', r::text);
  -- the same title twice: no question
  update screening_v2.whatsapp_threads set staff_quiet_until = null where id = _wn.tid(a);
  perform _wn.titled(a, 'Manager');
  r := _wn.say(a, 'is it remote?', _wn.at(d + 1, 4));
  perform _wn.ok(s, 'same_title', _wn.keys(r) = 'chat=1', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S17 media, S18 reactions, S19 staff and pause.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S17_media'; e uuid; d integer := 45; r jsonb; q jsonb; n integer; m text; b text;
begin
  -- walk 19
  e := _wn.warm('wn-s17', '17010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  r := _wn.item(e, '{"kind":"media","nat":{"v":1,"mtype":"voice"}}', _wn.at(d, 2));
  perform _wn.ok(s, 'voice', _wn.last_reply(e) = 'nat_voice' and (_wn.thread(e)).needs_team, r::text);
  n := _wn.all_replies(e);
  r := _wn.item(e, '{"kind":"media","nat":{"v":1,"mtype":"file"}}', _wn.at(d, 2) + interval '5 seconds');
  r := _wn.item(e, '{"kind":"other","nat":{"v":1,"mtype":"other"}}', _wn.at(d, 2) + interval '9 seconds');
  perform _wn.ok(s, 'one_per_minute', _wn.all_replies(e) = n, r::text);
  r := _wn.item(e, '{"kind":"media","nat":{"v":1,"mtype":"file"}}', _wn.at(d, 4));
  perform _wn.ok(s, 'file', _wn.last_reply(e) = 'nat_file' and _wn.all_replies(e) = n + 1);
  perform _wn.ok(s, 'stored', (select count(*) from screening_v2.whatsapp_chat_messages c where c.thread_id = _wn.tid(e) and c.kind = 'media'
    and c.body in ('[voice note]', '[file]', '[a message that cannot be shown here]')) = 4);
  perform _wn.ok(s, 'no_chat_turn', (_wn.thread(e)).chat_pending_at is null);
  perform _wn.send_all(_wn.at(d, 4));
  r := _wn.say(e, '?', _wn.at(d, 5));
  perform _wn.ok(s, 'question_mark_is_chat', _wn.keys(r) = 'chat=1', r::text);
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S18_N11_reaction'; e uuid; d integer := 46; r jsonb; n integer; m text; f jsonb;
begin
  e := _wn.warm('wn-s18', '18010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(_wn.ist(d, '17:00')), _wn.at(d, 2));
  select provider_sha256 into m from screening_v2.whatsapp_messages where thread_id = _wn.tid(e) and reply_code like 'bkask%';
  n := _wn.all_replies(e);
  f := jsonb_build_object('kind', 'reaction', 'nat', jsonb_build_object('v', 1, 'ans', 'thumb', 'on_sha', m));
  r := _wn.item(e, jsonb_build_object('kind', 'reaction', 'nat', jsonb_build_object('v', 1, 'on_sha', m)), _wn.at(d, 3));
  perform _wn.ok(s, 'another_emoji_nothing', _wn.all_replies(e) = n, r::text);
  r := _wn.item(e, f, _wn.at(d, 3));
  perform _wn.ok(s, 'repeats_never_books', _wn.all_replies(e) = n + 1 and _wn.last_reply(e) like 'bkask%' and (_wn.live(e)).id is null, r::text);
  perform _wn.send_all(_wn.at(d, 3));
  r := _wn.item(e, f, _wn.at(d, 4));
  perform _wn.ok(s, 'old_message_nothing', _wn.all_replies(e) = n + 1);
  select provider_sha256 into m from screening_v2.whatsapp_messages where thread_id = _wn.tid(e) and reply_code like 'bkask%' order by created_at desc limit 1;
  r := _wn.item(e, jsonb_set(f, '{nat,on_sha}', to_jsonb(m)), _wn.at(d, 4));
  perform _wn.ok(s, 'once', _wn.all_replies(e) = n + 1, r::text);
  -- a reaction is no message: the question stays fresh
  r := _wn.say(e, 'yes', _wn.at(d, 5));
  perform _wn.ok(s, 'yes_still_books', _wn.keys(r) = 'book_take_ok=1', r::text);
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S19_quiet_paused'; e uuid; d integer := 47; r jsonb; q jsonb; n integer;
begin
  e := _wn.warm('wn-s19', '19010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(_wn.ist(d, '17:00')), _wn.at(d, 2));
  update screening_v2.whatsapp_threads set staff_quiet_until = _wn.at(d, 200) where id = _wn.tid(e);
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 3));
  perform _wn.ok(s, 'fresh_question_acts', q -> 'r' -> 'actions' ? 'book_take_ok', q::text);
  perform _wn.put(_wn.tid(e), 'staff', _wn.at(d, 4), 'Hello, can you share your city?');
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 5));
  perform _wn.ok(s, 'answer_to_staff_kept', q -> 'r' -> 'actions' = '{"kept":1}' and (q -> 'w' -> 'threads' -> 0 ->> 'needs_team')::boolean, q::text);
  q := _wn.try(e, '{"kind":"media","nat":{"v":1,"mtype":"voice"}}', _wn.at(d, 5));
  perform _wn.ok(s, 'media_kept', q -> 'r' -> 'actions' = '{"kept":1}', q::text);
  update screening_v2.whatsapp_threads set staff_quiet_until = null where id = _wn.tid(e);
  update screening_v2.whatsapp_control set paused_at = _wn.at(d, 5), pause_reason = 'manual' where control_key = 'default';
  q := _wn.try(e, _wn.word('is it remote?'), _wn.at(d, 6));
  perform _wn.ok(s, 'paused_kept', q -> 'r' -> 'actions' = '{"kept":1}', q::text);
  q := _wn.try(e, _wn.word('stop'), _wn.at(d, 6));
  perform _wn.ok(s, 'paused_stop_acts', q -> 'r' -> 'actions' ? 'stop', q::text);
  update screening_v2.whatsapp_control set paused_at = null, pause_reason = null where control_key = 'default';
  -- m4: with a message waiting, only STOP acts
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(_wn.ist(d, '18:00')), _wn.at(d, 7));
  r := _wn.say(e, 'is it remote?', _wn.at(d, 8));
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 8) + interval '2 seconds');
  perform _wn.ok(s, 'm4_yes_joins_the_burst', q -> 'r' -> 'actions' = '{"chat":1}' and q -> 'w' -> 'cycles' -> 0 ->> 0 <> 'scheduled', q::text);
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 8) + interval '2 seconds');
  perform _wn.ok(s, 'm4_no_joins', q -> 'r' -> 'actions' = '{"chat":1}', q::text);
  q := _wn.try(e, _wn.word('stop'), _wn.at(d, 8) + interval '2 seconds');
  perform _wn.ok(s, 'm4_stop_acts', q -> 'r' -> 'actions' = '{"stop":1}' and q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is not null, q::text);
  -- after STOP: silence, whatever they type
  r := _wn.say(e, 'stop', _wn.at(d, 9));
  n := _wn.all_replies(e);
  r := _wn.say(e, 'yes', _wn.at(d, 10)); r := _wn.say(e, 'want', _wn.at(d, 11)); r := _wn.say(e, 'hello', _wn.at(d, 12));
  perform _wn.ok(s, 'after_stop_silent', _wn.all_replies(e) = n and (_wn.live(e)).id is null and jsonb_array_length(_wn.claim(_wn.at(d, 20)) -> 'items') = 0);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S22 Lexy's words.
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S22_lexy_words'; e uuid; d integer := 50; q jsonb; r jsonb; w text;
begin
  perform _wn.quiet(); perform _wn.on(true);
  e := _wn.lexy('wn-s22', '22010', _wn.at(d, 0));
  foreach w in array array['yes', 'haan', 'ok'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 2));
    perform _wn.ok(s, 'invite/' || w || '_link', q -> 'w' -> 'replies' -> -1 ->> 2 = 'lexy_link', q::text);
  end loop;
  q := _wn.try(e, _wn.word('want'), _wn.at(d, 2));
  perform _wn.ok(s, 'invite/call_me_is_chat', q -> 'r' -> 'actions' ? 'chat', q::text);
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 2));
  perform _wn.ok(s, 'invite/no_asks', q -> 'w' -> 'replies' -> -1 ->> 2 = 'lexy_confirm_no' and q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' is null, q::text);
  r := _wn.say(e, 'no', _wn.at(d, 2)); perform _wn.send_all(_wn.at(d, 2));
  -- walk 18, the second half
  foreach w in array array['yes', 'notint'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 3));
    perform _wn.ok(s, 'N6/' || w || '_closes', q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' = 'not_interested', q::text);
  end loop;
  foreach w in array array['ok', 'haan'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 3));
    perform _wn.ok(s, 'N6/' || w || '_again', q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' is null
      and q -> 'w' -> 'replies' -> -1 ->> 2 = 'lexy_confirm_no', q::text);
  end loop;
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 3));
  perform _wn.ok(s, 'N6/no_link', q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' is null and q -> 'w' -> 'replies' -> -1 ->> 2 = 'lexy_link', q::text);
  -- link sent: "ok" sends no second link
  r := _wn.say(e, 'no', _wn.at(d, 3)); perform _wn.send_all(_wn.at(d, 3));
  q := _wn.try(e, _wn.word('ok'), _wn.at(d, 4));
  perform _wn.ok(s, 'link_sent/ok', q -> 'r' -> 'actions' ? 'chat', q::text);
  -- "anything else?" "no"
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 5), 'Yes, camera on. Anything else?');
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 6));
  perform _wn.ok(s, 'else_form/no', q -> 'r' -> 'actions' ? 'nat_bye' and q -> 'w' -> 'invites' -> 0 ->> 'closed_reason' is null, q::text);
  -- the stop question
  r := _wn.say(e, 'stopish', _wn.at(d, 7)); perform _wn.send_all(_wn.at(d, 7));
  q := _wn.try(e, _wn.word('ok'), _wn.at(d, 8));
  perform _wn.ok(s, 'stop/ok_again', q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is null and q -> 'w' -> 'replies' -> -1 ->> 2 = 'lexy_confirm_stop', q::text);
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 8));
  perform _wn.ok(s, 'stop/yes', q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is not null, q::text);
  q := _wn.try(e, _wn.word('no'), _wn.at(d, 8));
  perform _wn.ok(s, 'stop/no', q -> 'w' -> 'threads' -> 0 ->> 'opted_out_at' is null and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' is null, q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S23 the words: which chat endings ask "anything else?".
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S23_else_form'; x text;
begin
  foreach x in array array['Five days. Anything else I can help with?', 'Is there anything else you want to know?', 'Do you have any other questions?',
                           'Any questions for me?', 'Aur kuch puchna hai?', 'Koi aur sawaal?', 'Kuch aur?'] loop
    perform _wn.ok(s, x, screening_v2.whatsapp_natural_else_form(x) and screening_v2.whatsapp_natural_kind('reply', null, 'chat', 'en', x) = 'chat_q');
  end loop;
  foreach x in array array['Do you live in Pune?', 'Anything else is fine. Shall I call you?', 'Is there anything else.', ''] loop
    perform _wn.ok(s, 'not/' || x, not screening_v2.whatsapp_natural_else_form(x));
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S24 (N25) a cold application that said Yes, then "no": no call while "Are you not interested?" is open
-- ═════════════════════════════════════════════════════════════════════
-- What admission says to one dial, undone at once (admission parks a held row).
create function _wn.expire(p_at timestamptz) returns integer language sql as $$ select screening_v2.whatsapp_natural_expire(p_at); $$;
create function _wn.dial_now(p_eng uuid, p_kind text, p_at timestamptz) returns text language plpgsql as $$
declare r jsonb;
begin
  begin
    r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'wn', 5, p_at);
    raise exception using errcode = 'WN001', message = coalesce(r ->> 'mapping_status', r ->> 'status');
  exception when sqlstate 'WN001' then
    return sqlerrm;
  end;
end;
$$;
create function _wn.dial(p_eng uuid, p_kind text, p_at timestamptz) returns text language plpgsql as $$
declare v text := _wn.dial_now(p_eng, p_kind, p_at);
begin
  if v is distinct from 'wa_sending' then return v; end if;
  begin
    perform _wn.as_sent(p_eng);
    raise exception using errcode = 'WN001', message = coalesce(_wn.dial_now(p_eng, p_kind, p_at), '-');
  exception when sqlstate 'WN001' then
    return sqlerrm;
  end;
end;
$$;
create function _wn.due(p_at timestamptz, p_limit integer) returns uuid[] language sql as $$
  select coalesce(array_agg(d.id), '{}'::uuid[]) from screening_v2.list_phone_due(p_at, p_limit, 30, null, false) d;
$$;
-- A cold application that said Yes at p_day 5 minutes and "no" 5 minutes later (switch on).
create function _wn.yes_then_no(p_tag text, p_digits text, p_day integer, p_book boolean default true) returns uuid language plpgsql as $$
declare e uuid;
begin
  e := _wn.cold(p_tag, p_digits, _wn.at(p_day, 0));
  perform _wn.on(true); perform _wn.book(p_book); perform _wn.tap(true);
  perform _wn.say(e, 'yes', _wn.at(p_day, 5)); perform _wn.send_all(_wn.at(p_day, 5));
  return e;
end;
$$;

call _wn.count_rows();
do $$
declare s constant text := 'S24_N25_hold'; e uuid; o uuid; d integer := 150; q jsonb; t jsonb; k text; w text; r jsonb;
        slot timestamptz; at0 timestamptz; lim timestamptz; src text; ap screening_v2.phone_appointments%rowtype; v_off text; v_n integer;
begin
  e := _wn.yes_then_no('wn-s24', '24010', d);
  at0 := _wn.at(d, 15); lim := at0 + interval '48 hours';
  perform _wn.ok(s, 'dialable_after_yes', (_wn.thread(e)).answer = 'yes' and _wn.gate(e, _wn.at(d, 12)) = 'ok'
    and _wn.dialable(e, _wn.at(d, 12)), _wn.gate(e, _wn.at(d, 12)));
  q := _wn.say(e, 'no', at0); perform _wn.send_all(at0);
  perform _wn.ok(s, 'asked', _wn.last_reply(e) = 'confirm_no' and (_wn.thread(e)).pending_confirm = 'no'
    and (_wn.thread(e)).answer = 'yes' and (_wn.thread(e)).closed_reason is null, q::text);
  foreach k in array array['initial', 'no_answer_retry', 'scheduled'] loop
    perform _wn.ok(s, k || '/held', _wn.gate(e, _wn.at(d, 20), k) = 'wa_confirm' and screening_v2.whatsapp_book_gate(e, k, _wn.at(d, 20)) = 'wa_confirm');
    perform _wn.ok(s, k || '/no_time_limit', screening_v2.whatsapp_book_gate(e, k, lim) = 'wa_confirm'
      and screening_v2.whatsapp_book_gate(e, k, lim + interval '20 days') = 'wa_confirm');
  end loop;
  foreach k in array array['initial', 'no_answer_retry'] loop
    perform _wn.ok(s, k || '/not_admitted', _wn.dial(e, k, _wn.at(d, 20)) = 'wa_confirm', _wn.dial(e, k, _wn.at(d, 20)));
  end loop;
  perform _wn.ok(s, 'reconnect_is_never_held', _wn.gate(e, _wn.at(d, 20), 'reconnect') = 'ok');
  perform _wn.ok(s, 'not_dialable', not screening_v2.phone_due_row_dialable(e, _wn.at(d, 20)));

  -- a held row never blocks the queue for others: with room for one row, the next person is offered
  o := _wn.fx('wn-s24o', '24011', 'cold');
  perform _wn.bare(o, _wn.at(d, 1), 'cold');
  update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 6), answer_source = 'button' where id = _wn.tid(o);
  update screening_v2.phone_engagements set updated_at = _wn.at(d, 0) where id = e;
  update screening_v2.phone_engagements set updated_at = _wn.at(d, 1) where id = o;
  perform _wn.ok(s, 'queue_goes_on', _wn.due(_wn.at(d, 20), 1) = array[o], _wn.due(_wn.at(d, 20), 1)::text);
  -- the chat was off for five days, so nothing ended it: still held, still in nobody's way
  perform _wn.ok(s, 'chat_off/still_held', _wn.gate(e, _wn.at(d + 5, 20)) = 'wa_confirm' and _wn.dial(e, 'initial', _wn.at(d + 5, 20)) = 'wa_confirm'
    and not screening_v2.phone_due_row_dialable(e, _wn.at(d + 5, 20)), _wn.dial(e, 'initial', _wn.at(d + 5, 20)));
  perform _wn.ok(s, 'chat_off/queue_goes_on', _wn.due(_wn.at(d + 5, 20), 1) = array[o], _wn.due(_wn.at(d + 5, 20), 1)::text);
  begin
    perform _wn.expire(_wn.at(d + 5, 21));
    perform _wn.ok(s, 'chat_off/ended_when_it_is_back', (_wn.thread(e)).closed_reason = 'whatsapp_not_interested' and (_wn.thread(e)).pending_confirm is null);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  begin
    perform _wn.tap_btn(e, 'keep', _wn.at(d + 5, 21));
    perform _wn.ok(s, 'chat_off/late_keep_frees', _wn.free_once_told(e, _wn.at(d + 5, 22)), _wn.gate(e, _wn.at(d + 5, 22)));
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(d, 20) where id = o;

  -- answered: "no" and "call me" keep it and free the call; "yes" and Not interested end it
  foreach w in array array['no', 'want'] loop
    begin
      q := _wn.say(e, w, _wn.at(d, 21));
      perform _wn.ok(s, w || '/frees', (_wn.thread(e)).pending_confirm is null and _wn.last_reply(e) = 'nat_still'
        and _wn.free_once_told(e, _wn.at(d, 22)), q::text);
      raise exception using errcode = 'WN002';
    exception when sqlstate 'WN002' then null; end;
  end loop;
  foreach w in array array['keep', 'yes', 'yes_tap', 'tomorrow'] loop
    begin
      q := _wn.tap_btn(e, case w when 'yes_tap' then 'yes' else w end, _wn.at(d, 21), case when w = 'yes_tap' then '{"tap":true}'::jsonb else '{}' end);
      perform _wn.ok(s, w || '_button/frees', (_wn.thread(e)).pending_confirm is null, q::text);
      if w in ('keep', 'yes', 'yes_tap') then
        perform _wn.ok(s, w || '_button/dialable', _wn.free_once_told(e, _wn.at(d, 22)), q::text);
      end if;
      raise exception using errcode = 'WN002';
    exception when sqlstate 'WN002' then null; end;
  end loop;
  -- the same second Yes with "Call me now" switched off: today it changes nothing (yes_again)
  perform _wn.tap(false);
  q := _wn.try(e, jsonb_build_object('kind', 'button', 'choice', 'yes', 'label', 'x', 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb), _wn.at(d, 21));
  perform _wn.ok(s, 'yes_again_frees_and_is_answered', q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' is null
    and q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_ack', q::text);
  perform _wn.tap(true);
  -- an old Yes delivered late (tapped before the question) frees nothing
  q := _wn.try(e, jsonb_build_object('kind', 'button', 'choice', 'yes', 'label', 'x', 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb,
                                     'at', _wn.iso(_wn.at(d, 14))), _wn.at(d, 21));
  perform _wn.ok(s, 'older_yes_frees_nothing', q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' = 'no'
    and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  q := _wn.try(e, _wn.word('now') || jsonb_build_object('at', _wn.iso(_wn.at(d, 14))), _wn.at(d, 21));
  perform _wn.ok(s, 'older_call_me_now_frees_nothing', q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' = 'no'
    and q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null, q::text);
  q := _wn.try(e, _wn.word('yes'), _wn.at(d, 21)); t := q -> 'w' -> 'threads' -> 0;
  perform _wn.ok(s, 'yes_ends', t ->> 'closed_reason' = 'whatsapp_not_interested' and q -> 'w' -> 'cycles' -> 0 ->> 0 = 'cancelled', q::text);

  -- the words stay true while held: the question again, never "I'll call you"
  perform _wn.ok(s, 'ack_code', screening_v2.whatsapp_natural_ack_code(_wn.tid(e), false, _wn.at(d, 22)) = 'confirm_no');
  perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 23), 'It is in Pune.');
  foreach w in array array['ok', 'haan', 'yes', 'want'] loop
    q := _wn.try(e, _wn.word(w), _wn.at(d, 24)); t := q -> 'w' -> 'threads' -> 0;
    perform _wn.ok(s, 'later_' || w || '_asks_again', q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_no' and t ->> 'pending_confirm' = 'no'
      and t ->> 'closed_reason' is null, q::text);
  end loop;
  q := _wn.say(e, 'is it remote?', _wn.at(d, 25)); r := _wn.claim(_wn.at(d, 26));
  perform _wn.ok(s, 'chat_told_held', r -> 'items' -> 0 ->> 'call' = 'held', r::text);
  r := _wn.settle(r -> 'items' -> 0, 'chat', '{"kind":"reply","text":"No, it is in the office.","action":null}', _wn.at(d, 27));
  perform _wn.ok(s, 'chat_does_not_free', r ->> 'status' = 'ok' and (_wn.thread(e)).pending_confirm = 'no', r::text);

  -- N32: they wrote after the question ("is it remote?"), so it never closes on its own: held, and the team is told
  begin
    perform _wn.expire(lim - interval '4 minutes');
    perform _wn.ok(s, 'wrote_since_stays_held', (_wn.thread(e)).pending_confirm = 'no' and (_wn.thread(e)).closed_reason is null
      and (_wn.thread(e)).needs_team and _wn.gate(e, lim) = 'wa_confirm', to_jsonb(_wn.thread(e))::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  -- nobody answers: it ends as a cold "no" ends, and no call fits in between
  update screening_v2.whatsapp_threads set last_inbound_at = pending_confirm_at - interval '1 second' where id = _wn.tid(e);
  perform _wn.expire(lim - interval '6 minutes');
  perform _wn.ok(s, 'not_before_the_limit', (_wn.thread(e)).pending_confirm = 'no' and (_wn.thread(e)).closed_reason is null);
  perform _wn.expire(lim - interval '4 minutes');
  perform _wn.ok(s, 'ends_unanswered', (_wn.thread(e)).answer = 'no' and (_wn.thread(e)).closed_reason = 'whatsapp_not_interested'
    and (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).answer_source = 'text' and (_wn.thread(e)).opted_out_at is null
    and (select x.state = 'cancelled' and x.state_reason = 'whatsapp_not_interested' from screening_v2.phone_engagements x where x.id = e),
    to_jsonb(_wn.thread(e))::text);
  perform _wn.send_all(lim);
  perform _wn.ok(s, 'no_words_outside_24h', not exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e)
    and m.reply_code = 'not_interested' and m.status = 'sent'));

  -- a booked call is held too, whoever booked it; unanswered it ends (a booking of staff or of a call: the team sees it)
  foreach src in array array['candidate_whatsapp', 'candidate_voice', 'hr_manual'] loop
    d := d + 5;
    e := _wn.yes_then_no('wn-s24b' || d, '24' || d, d);
    slot := _wn.ist(d + 1, '17:00');
    r := _wn.booked(e, slot, src, _wn.at(d, 8));
    perform _wn.ok(s, src || '/booked', (_wn.live(e)).id is not null, r::text);
    q := _wn.say(e, 'no', _wn.at(d, 15)); perform _wn.send_all(_wn.at(d, 15));
    perform _wn.ok(s, src || '/held', _wn.last_reply(e) = 'confirm_no' and _wn.gate(e, slot, 'scheduled') = 'wa_confirm'
      and not screening_v2.phone_due_row_dialable(e, slot) and _wn.dial(e, 'scheduled', slot + interval '1 minute') = 'wa_confirm'
      and (_wn.live(e)).id is not null, _wn.dial(e, 'scheduled', slot + interval '1 minute'));
    perform _wn.on(false);
    perform _wn.ok(s, src || '/off_as_today', _wn.gate(e, slot, 'scheduled') = 'ok', _wn.gate(e, slot, 'scheduled'));
    perform _wn.on(true);
    begin
      perform _wn.tap_btn(e, 'keep', _wn.at(d, 16));
      perform _wn.ok(s, src || '/keep_dials_it', _wn.gate(e, slot, 'scheduled') = 'ok' and (_wn.live(e)).starts_at = slot);
      raise exception using errcode = 'WN002';
    exception when sqlstate 'WN002' then null; end;
    perform _wn.expire(_wn.at(d, 15) + interval '47 hours 57 minutes');
    perform _wn.ok(s, src || '/ends', (_wn.thread(e)).answer = 'no' and (_wn.thread(e)).pending_confirm is null
      and (src <> 'candidate_whatsapp' or (_wn.live(e)).id is null) and (src = 'candidate_whatsapp' or (_wn.thread(e)).needs_team)
      and _wn.gate(e, slot, 'scheduled') <> 'ok', to_jsonb(_wn.thread(e))::text);
  end loop;

  -- a question stored before the switch (today's chat asks it and holds nothing) never ends an application
  d := d + 5;
  e := _wn.yes_then_no('wn-s24x', '24900', d); perform _wn.on(false);
  update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = _wn.at(d, 10) where id = _wn.tid(e);
  perform _wn.put(_wn.tid(e), 'confirm_no', _wn.at(d, 10));
  perform _wn.ok(s, 'off/not_held', _wn.gate(e, _wn.at(d, 20)) = 'ok' and screening_v2.whatsapp_book_gate(e, 'initial', _wn.at(d, 20)) is null
    and screening_v2.whatsapp_natural_expire(_wn.at(d + 3, 0)) = 0);
  perform _wn.on(true);
  foreach k in array array['initial', 'no_answer_retry', 'scheduled'] loop
    perform _wn.ok(s, 'old_question_holds_nothing/' || k, screening_v2.whatsapp_book_gate(e, k, _wn.at(d, 20)) is null
      and screening_v2.whatsapp_book_gate(e, k, _wn.at(d + 9, 20)) is null);
  end loop;
  perform _wn.ok(s, 'old_question_dialable', _wn.dialable(e, _wn.at(d, 20)));
  perform _wn.expire(_wn.at(d + 3, 0));
  perform _wn.ok(s, 'old_question_ends_nothing', (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer = 'yes');
  -- no live cycle: the question is cleared, so it can never end a later cycle
  d := d + 5;
  e := _wn.yes_then_no('wn-s24y', '24901', d);
  perform _wn.say(e, 'no', _wn.at(d, 15)); perform _wn.send_all(_wn.at(d, 15));
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 60) where id = e;
  perform _wn.expire(_wn.at(d + 3, 0));
  perform _wn.ok(s, 'over/cleared_only', (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer = 'yes');
end;
$$;

-- a "Yes, call me now" tap, then "no": the follow-up of the tap ("I couldn't call you", "I'll call you soon") stays
-- away while the question is open; the same for a tap on the other application of a number asked about STOP
call _wn.count_rows();
do $$
declare s constant text := 'S24b_tap_followup'; e uuid; b uuid; d integer := 200; w text;
begin
  e := _wn.cold('wn-s24t', '24902', _wn.at(d, 0));
  perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  perform _wn.tap_btn(e, 'yes', _wn.at(d, 5), '{"tap":true}'); perform _wn.send_all(_wn.at(d, 5));
  perform _wn.ok(s, 'stamped', (_wn.thread(e)).tap_outcome = 'stamped' and (_wn.thread(e)).tap_followup_at is null, to_jsonb(_wn.thread(e))::text);
  begin
    perform screening_v2.whatsapp_tap_followups(_wn.at(d, 30), 50);
    perform _wn.ok(s, 'without_a_question_as_today', _wn.replies(e, 'tap_lapsed') = 1);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  perform _wn.say(e, 'no', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  foreach w in array array['30', '700'] loop
    perform screening_v2.whatsapp_tap_followups(_wn.at(d, w::integer), 50);
    perform _wn.ok(s, 'no_followup/' || w, (select bool_and(m.reply_code not like 'tap_%' or m.created_at <= _wn.at(d, 5))
      from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e)));
  end loop;
  perform _wn.tap_btn(e, 'keep', _wn.at(d, 31));
  perform _wn.ok(s, 'keep_is_dialled', _wn.dialable(e, _wn.at(d, 32)));
  perform _wn.tap_btn(e, 'yes', _wn.at(d, 33), '{"tap":true}');
  perform _wn.ok(s, 'a_new_tap_is_followed_up', (_wn.thread(e)).tap_at = _wn.at(d, 33) and (_wn.thread(e)).tap_followup_at is null,
    to_jsonb(_wn.thread(e))::text);
  b := _wn.second(e, 'wn-s24u', 'Support Associate', _wn.at(d, 34));
  perform screening_v2.whatsapp_queue_reply(_wn.tid(b), 'confirm_stop', _wn.at(d, 35));
  perform _wn.ok(s, 'stop_settles_the_other_tap', (_wn.thread(e)).tap_followup_at = _wn.at(d, 35));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S25 (N26) an open "stop all calls and messages?" holds every application of the number
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S25_N26_line_hold'; a uuid; b uuid; x uuid; d integer := 210; q jsonb; k text; w text; slot timestamptz; r jsonb; n integer; lim timestamptz;
begin
  a := _wn.warm('wn-s25a', '25010', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s25b', 'Support Associate', _wn.at(d, 1));
  perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  -- another number is not held
  x := _wn.fx('wn-s25x', '25011'); perform _wn.bare(x, _wn.at(d, 1));
  update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = _wn.at(d, 20), last_inbound_at = _wn.at(d, 20) where id = _wn.tid(a);
  update screening_v2.whatsapp_threads set last_inbound_at = _wn.at(d, 20) where id = _wn.tid(b);
  perform _wn.put(_wn.tid(a), 'confirm_stop', _wn.at(d, 20));
  lim := _wn.at(d, 20) + interval '48 hours';
  foreach k in array array['initial', 'no_answer_retry', 'scheduled'] loop
    perform _wn.ok(s, k || '/both_held', _wn.gate(a, _wn.at(d, 30), k) = 'wa_confirm' and _wn.gate(b, _wn.at(d, 30), k) = 'wa_confirm'
      and screening_v2.whatsapp_book_gate(b, k, _wn.at(d, 30)) = 'wa_confirm');
    perform _wn.ok(s, k || '/other_number_free', screening_v2.whatsapp_book_gate(x, k, _wn.at(d, 30)) is null);
    perform _wn.ok(s, k || '/limit', screening_v2.whatsapp_book_gate(b, k, lim - interval '1 second') = 'wa_confirm'
      and screening_v2.whatsapp_book_gate(b, k, lim) is null);
  end loop;
  perform _wn.ok(s, 'not_admitted', _wn.dial(b, 'initial', _wn.at(d, 30)) = 'wa_confirm' and not screening_v2.phone_due_row_dialable(b, _wn.at(d, 30)),
    _wn.dial(b, 'initial', _wn.at(d, 30)));
  perform _wn.on(false);
  perform _wn.ok(s, 'off_as_today', screening_v2.whatsapp_book_gate(b, 'initial', _wn.at(d, 30)) is null and _wn.gate(b, _wn.at(d, 30)) <> 'wa_confirm'
    and _wn.gate(a, _wn.at(d, 30)) = 'wa_confirm', _wn.gate(b, _wn.at(d, 30)));
  perform _wn.on(true);

  -- on the other application nothing promises a call: a call or booking button, "call me now", a time, a yes
  perform _wn.put(_wn.tid(b), 'chat', _wn.at(d, 31), 'It is in Pune.');
  perform _wn.ok(s, 'ack_code', screening_v2.whatsapp_natural_ack_code(_wn.tid(b), false, _wn.at(d, 32)) = 'confirm_stop');
  foreach w in array array['yes', 'now', 'tomorrow', 'keep', 'times', 'at'] loop
    q := _wn.try(b, jsonb_build_object('kind', 'button', 'choice', w, 'label', 'x', 'thread_hint', _wn.tid(b), 'nat', '{"v":1}'::jsonb)
      || case w when 'at' then jsonb_build_object('book_slot', to_char(_wn.ist(d + 1, '17:00') at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'))
                when 'now' then '{"choice":"yes","tap":true}'::jsonb else '{}' end, _wn.at(d, 32));
    perform _wn.ok(s, w || '_button/asks_the_open_question', q -> 'w' -> 'replies' -> -1 ->> 2 = 'confirm_stop' and jsonb_array_length(q -> 'w' -> 'replies') = 4
      and not (q -> 'w' -> 'threads')::text ~ '"tap_at": "' and q -> 'w' -> 'cycles' -> 0 ->> 0 = 'eligible' and q -> 'w' -> 'cycles' -> 1 ->> 0 = 'eligible', q::text);
  end loop;
  foreach w in array array['now', 'tomorrow'] loop
    q := _wn.try(b, _wn.word(w) || jsonb_build_object('thread_hint', _wn.tid(b)), _wn.at(d, 32));
    perform _wn.ok(s, w || '_typed/asks_the_open_question', q -> 'w' -> 'replies' -> -1 ->> 2 in ('confirm_stop', 'nat_role')
      and not (q -> 'w' -> 'threads')::text ~ '"tap_at": "', q::text);
  end loop;
  -- the question goes on ITS thread, so the answer reaches it
  begin
    perform _wn.tap_btn(b, 'yes', _wn.at(d, 32)); perform _wn.send_all(_wn.at(d, 32));
    perform _wn.ok(s, 'asked_on_its_own_thread', _wn.last_reply(a) = 'confirm_stop' and _wn.replies(b, 'confirm_stop') = 0
      and _wn.replies(a, 'confirm_stop') = 2 and (_wn.thread(b)).needs_team);
    begin
      q := _wn.say(b, 'yes', _wn.at(d, 33));
      perform _wn.ok(s, 'yes_stops_the_number', (_wn.thread(a)).opted_out_at is not null and (_wn.thread(b)).opted_out_at is not null
        and not screening_v2.phone_due_row_dialable(b, _wn.at(d, 34)) and not screening_v2.phone_due_row_dialable(a, _wn.at(d, 34))
        and _wn.dial(b, 'initial', _wn.at(d, 34)) is distinct from 'ok'
        and (select count(*) = 2 from screening_v2.phone_engagements y where y.id in (a, b) and y.terminal_at is not null), q::text);
      raise exception using errcode = 'WN003';
    exception when sqlstate 'WN003' then null; end;
    q := _wn.say(b, 'no', _wn.at(d, 33));
    perform _wn.ok(s, 'no_frees_the_other', (_wn.thread(a)).pending_confirm is null and (_wn.thread(a)).opted_out_at is null
      and screening_v2.whatsapp_book_gate(b, 'initial', _wn.at(d, 34)) = 'wa_deferred'      -- the other one too (N57, N65)
      and screening_v2.whatsapp_book_gate(b, 'initial', _wn.at(d + 1, 60)) is null
      and (_wn.thread(a)).deferred_until > _wn.at(d + 1, -10), q::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  -- Not interested on the other application is still taken
  q := _wn.try(b, jsonb_build_object('kind', 'button', 'choice', 'no', 'label', 'x', 'thread_hint', _wn.tid(b), 'nat', '{"v":1}'::jsonb), _wn.at(d, 32));
  perform _wn.ok(s, 'not_interested_acts', q -> 'r' -> 'actions' ? 'no', q::text);
  -- STOP still wins
  q := _wn.try(b, _wn.word('stop'), _wn.at(d, 32));
  perform _wn.ok(s, 'stop_wins', q -> 'r' -> 'actions' ? 'stop', q::text);
  -- a chat turn on the other application is told
  perform _wn.item(b, _wn.word('is it remote?') || jsonb_build_object('thread_hint', _wn.tid(b)), _wn.at(d, 35));
  r := _wn.claim(_wn.at(d, 36));
  perform _wn.ok(s, 'chat_told_held', (select bool_and(i ->> 'call' = 'held') and count(*) = 1 from jsonb_array_elements(r -> 'items') i), r::text);
  -- unanswered: the asked application ends as today, the other one only goes on
  perform screening_v2.whatsapp_reconcile(lim + interval '1 minute', 50);
  perform _wn.ok(s, 'closing_stays_on_the_asked_one', (_wn.thread(a)).closed_reason = 'whatsapp_opt_out' and (_wn.thread(b)).closed_reason is null
    and (select x1.terminal_at is null from screening_v2.phone_engagements x1 where x1.id = b)
    and screening_v2.whatsapp_book_gate(b, 'initial', lim + interval '2 minutes') is null);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S26 (N28, N29) what is typed after "Which one is this about?" is never lost and never asked twice in a row.
-- The items carry only what the API sends: no `tap` and no `book` when there is nothing to say.
-- ═════════════════════════════════════════════════════════════════════
create function _wn.sentence(p_eng uuid, p_text text, p_class text, p_at timestamptz) returns jsonb language sql as $$
  select _wn.item(p_eng, jsonb_build_object('text', p_text, 'class', p_class, 'nat', '{"v":1}'::jsonb), p_at);
$$;
create function _wn.stored(p_eng uuid, p_text text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_chat_messages c join screening_v2.whatsapp_threads t on t.id = c.thread_id
   where t.recipient_sha256 = _wn.digest_of(p_eng) and c.direction = 'in' and c.body = p_text;
$$;
create function _wn.asked(p_eng uuid, p_code text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.recipient_sha256 = _wn.digest_of(p_eng) and m.reply_code = p_code;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S26_N28_after_the_role_question'; a uuid; b uuid; d integer := 230; n integer := 0; q jsonb; r jsonb; v text; f text; w text;
begin
  foreach f in array array['call me', 'where is the office?'] loop
    foreach v in array array['please stop calling me about Sales Associate', 'dont call me for Sales Associate',
                             'I am not interested in the Sales Associate role', 'I applied for Sales Associate and want to know the timings'] loop
      n := n + 1;
      a := _wn.warm('wn-s26a' || n, '26' || lpad(n::text, 3, '0'), _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
      b := _wn.second(a, 'wn-s26b' || n, 'Support Associate', _wn.at(d, 1));
      perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
      perform _wn.say(a, case when f = 'call me' then 'want' else f end, _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
      perform _wn.ok(s, n || '/asked_which', _wn.asked(a, 'nat_role') = 1);
      q := _wn.sentence(a, v, case when v ~ '(stop|dont)' then 'stop_maybe' else 'other' end, _wn.at(d, 12)); perform _wn.send_all(_wn.at(d, 12));
      perform _wn.ok(s, n || '/stored', _wn.stored(a, v) = 1, f || ' > ' || v);
      perform _wn.ok(s, n || '/no_offer_no_choice', _wn.asked(a, 'nat_now') = 0 and (_wn.thread(a)).role_until is null and (_wn.thread(b)).role_until is null, q::text);
      if v ~ '(stop|dont)' then
        perform _wn.ok(s, n || '/stop_question_holds_both', _wn.asked(a, 'confirm_stop') = 1 and q -> 'actions' ? 'stop_maybe'
          and _wn.gate(a, _wn.at(d, 13)) = 'wa_confirm' and _wn.gate(b, _wn.at(d, 13)) = 'wa_confirm', q::text);
        -- the question from before is still kept for the answer, not thrown away
        perform _wn.ok(s, n || '/first_kept', f = 'call me' or _wn.waits(a) + _wn.waits(b) = 1);
        q := _wn.say(a, 'yes', _wn.at(d, 14));
        perform _wn.ok(s, n || '/yes_stops', (_wn.thread(a)).opted_out_at is not null and (_wn.thread(a)).tap_at is null and (_wn.thread(b)).tap_at is null, q::text);
      else
        perform _wn.ok(s, n || '/answered_by_the_chat', q -> 'actions' ? 'chat' and _wn.asked(a, 'nat_role') = 1, q::text);
        r := _wn.claim(_wn.at(d, 13)) -> 'items';
        perform _wn.ok(s, n || '/model_reads_all', jsonb_array_length(r) = 1 and position(v || '*' in _wn.texts(r -> 0)) > 0
          and (f = 'call me' or position(f || '*' in _wn.texts(r -> 0)) > 0), r::text);
        q := _wn.say(a, 'yes', _wn.at(d, 14));
        perform _wn.ok(s, n || '/yes_is_no_call', (_wn.thread(a)).tap_at is null and (_wn.thread(b)).tap_at is null, q::text);
      end if;
      perform _wn.quiet();
    end loop;
  end loop;
  -- a whole title, a part of it, a full stop after it still choose, and the choice itself is kept in the chat
  foreach v in array array['Sales Associate', 'sales associate.', 'support', '2'] loop
    n := n + 1;
    a := _wn.warm('wn-s26a' || n, '26' || lpad(n::text, 3, '0'), _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
    b := _wn.second(a, 'wn-s26b' || n, 'Support Associate', _wn.at(d, 1));
    perform _wn.say(a, 'where is the office?', _wn.at(d, 10)); perform _wn.send_all(_wn.at(d, 10));
    q := _wn.item(a, _wn.word(v) || case when v = '2' then '{"nat":{"v":1,"role":"b"}}'::jsonb else '{}' end, _wn.at(d, 12));
    perform _wn.ok(s, v || '/chooses', q -> 'actions' ? 'chat' and _wn.waits(case when v = 'support' then b else a end) = 1
      and (_wn.thread(case when v = 'support' then b else a end)).role_until is not null, q::text);
    perform _wn.ok(s, v || '/stored', _wn.stored(a, v) = 1);
    r := _wn.claim(_wn.at(d, 13)) -> 'items' -> 0;
    perform _wn.ok(s, v || '/question_still_waits_last', right(_wn.texts(r), 21) = 'where is the office?*', _wn.texts(r));
    perform _wn.quiet();
  end loop;
  -- N29: ordinary messages after it, and words that act: one role question, then the chat of the newest application
  n := n + 1;
  a := _wn.warm('wn-s26a' || n, '26' || lpad(n::text, 3, '0'), _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s26b' || n, 'Support Associate', _wn.at(d, 1));
  n := 0;
  foreach v in array array['where is the office?', 'I have three years of experience', 'hello, are you there?', 'what is the salary?'] loop
    q := _wn.say(a, v, _wn.at(d, 10 + 3 * n)); perform _wn.send_all(_wn.at(d, 10 + 3 * n));
    perform _wn.ok(s, 'N29/' || n, _wn.asked(a, 'nat_role') = 1 and _wn.stored(a, v) = 1 and (n = 0 or q -> 'actions' ? 'chat'), q::text);
    n := n + 1;
  end loop;
  r := _wn.claim(_wn.at(d, 25)) -> 'items';
  perform _wn.ok(s, 'N29/all_four_answered', jsonb_array_length(r) = 1 and (r -> 0 ->> 'thread_id')::uuid = _wn.tid(b)
    and _wn.texts(r -> 0) ~ 'where is the office\?\*.*experience\*.*there\?\*.*salary\?\*$', _wn.texts(r -> 0));
  -- and once the chat has answered, ordinary words stay in that chat; a wish for a call still asks which one
  perform _wn.settle(r -> 0, 'chat', '{"kind":"reply","text":"It is in Pune.","action":null}', _wn.at(d, 25)); perform _wn.send_all(_wn.at(d, 25));
  q := _wn.try(a, _wn.word('want'), _wn.at(d, 27));
  perform _wn.ok(s, 'N29/call_me_still_asks_which', q -> 'r' -> 'actions' ? 'nat_role' and not (q -> 'w' -> 'threads')::text ~ '"tap_at": "', q::text);
  q := _wn.say(a, 'is there a bus?', _wn.at(d, 27));
  perform _wn.ok(s, 'N29/goes_on_after_an_answer', q -> 'actions' ? 'chat' and _wn.asked(a, 'nat_role') = 1 and _wn.waits(b) = 1, q::text);
  -- "yes" to the role question: once more, never a third time in a row, and it never calls or books
  a := _wn.warm('wn-s26y', '26901', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s26z', 'Support Associate', _wn.at(d, 1));
  n := 0;
  foreach v in array array['where is the office?', 'yes', 'yes', 'yes'] loop
    q := _wn.say(a, v, _wn.at(d, 10 + 3 * n)); perform _wn.send_all(_wn.at(d, 10 + 3 * n));
    n := n + 1;
    perform _wn.ok(s, 'N29/yes_' || n, _wn.asked(a, 'nat_role') = least(n, 2) and (n < 3 or q -> 'actions' ? 'chat')
      and (_wn.thread(a)).tap_at is null and (_wn.thread(b)).tap_at is null, q::text);
  end loop;
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S27 (N30, N31) a wish typed before the question, and a wish typed under the other application's question
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S27_N30_N31_wishes'; e uuid; a uuid; b uuid; d integer := 240; q jsonb; w text; t jsonb;
begin
  e := _wn.yes_then_no('wn-s27', '27010', d);
  perform _wn.say(e, 'no', _wn.at(d, 15)); perform _wn.send_all(_wn.at(d, 15));
  q := _wn.try(e, _wn.word('tomorrow') || jsonb_build_object('at', _wn.iso(_wn.at(d, 14))), _wn.at(d, 16));
  perform _wn.ok(s, 'N30_older_tomorrow_is_stale', q -> 'r' -> 'actions' ? 'stale' and q -> 'w' -> 'threads' -> 0 ->> 'pending_confirm' = 'no'
    and q -> 'w' -> 'threads' -> 0 ->> 'deferred_until' is null, q::text);
  q := _wn.try(e, _wn.word('tomorrow'), _wn.at(d, 17));
  perform _wn.ok(s, 'N30_newer_tomorrow_acts', q -> 'w' -> 'threads' -> 0 ->> 'deferred_until' is not null, q::text);

  a := _wn.warm('wn-s27a', '27011', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s27b', 'Support Associate', _wn.at(d, 1));
  perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  update screening_v2.whatsapp_threads set role_until = _wn.at(d + 1, 0), last_inbound_at = _wn.at(d, 5) where id = _wn.tid(a);
  update screening_v2.whatsapp_threads set last_inbound_at = _wn.at(d, 5) where id = _wn.tid(b);
  perform _wn.put(_wn.tid(b), 'nat_now', _wn.at(d, 20));
  begin
    q := _wn.say(a, 'tomorrow', _wn.at(d, 21));
    perform _wn.ok(s, 'N31_tomorrow_is_for_B', (_wn.thread(b)).deferred_until is not null and (_wn.thread(a)).deferred_until is null, q::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  begin
    q := _wn.item(a, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
                                        'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 21));
    perform _wn.ok(s, 'N31_a_time_is_for_B', left(_wn.last_reply(b), 6) = 'bkask_' and _wn.last_reply(a) is distinct from _wn.last_reply(b), q::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  begin
    q := _wn.say(a, 'no', _wn.at(d, 21));
    perform _wn.ok(s, 'N31_no_is_for_B', _wn.replies(a, 'bklist') + _wn.replies(a, 'nat_when') + _wn.replies(a, 'nat_when_call') = 0
      and _wn.last_reply(b) <> 'nat_now', q::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  -- something came after B's question: not clear any more, so which one is asked; A is never put off or called unasked
  perform _wn.put(_wn.tid(b), 'nat_still', _wn.at(d, 22));
  foreach w in array array['tomorrow', 'now'] loop
    q := _wn.try(a, _wn.word(w), _wn.at(d, 23));
    perform _wn.ok(s, 'N31_' || w || '_unclear_asks_which', q -> 'r' -> 'actions' ? 'nat_role' and not (q -> 'w' -> 'threads')::text ~ '"(tap_at|deferred_until)": "', q::text);
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S28 (N32, N33, N34) how an unanswered "Are you not interested in this role?" ends
-- ═════════════════════════════════════════════════════════════════════
create function _wn.cyc(p_eng uuid) returns screening_v2.phone_engagements language sql stable as $$
  select e.* from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _wn.boom() returns trigger language plpgsql as $$
begin
  if new.application_link_id::text = current_setting('wn.boom', true) and new.closed_reason is not null then
    raise exception 'boom';
  end if;
  return new;
end;
$$;
create function _wn.switch_off(p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.set_whatsapp_natural_switch(false, (select c.version from screening_v2.whatsapp_control c where c.control_key = 'default'), null, p_at);
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S28_unanswered'; e uuid; o uuid; d integer := 250; n integer := 0; q jsonb; r jsonb; w text; said boolean; lim timestamptz; mode text; c integer;
begin
  perform _wn.on(true); perform _wn.expire(_wn.at(d, 0));
  foreach mode in array array['tick', 'off'] loop
    foreach said in array array[true, false] loop
      foreach w in array array['silent', 'wrote'] loop
        n := n + 1; d := d + 4;
        e := _wn.cold('wn-s28' || n, '28' || lpad(n::text, 3, '0'), _wn.at(d, 0));
        perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
        if said then perform _wn.say(e, 'yes', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5)); end if;
        perform _wn.say(e, 'I do not think night shifts suit me', _wn.at(d, 14));
        r := _wn.claim(_wn.at(d, 15));
        r := _wn.settle(r -> 'items' -> 0, 'chat', '{"kind":"confirm","text":null,"action":"no"}', _wn.at(d, 15)); perform _wn.send_all(_wn.at(d, 15));
        lim := _wn.at(d, 15) + interval '48 hours';
        perform _wn.ok(s, n || '/open', (_wn.thread(e)).pending_confirm = 'no', r::text);
        if w = 'wrote' then
          perform _wn.say(e, 'oh it is a day shift, then I am very much interested in this job', _wn.at(d, 1500));
          r := _wn.claim(_wn.at(d, 1501));
          perform _wn.settle(r -> 'items' -> 0, 'chat', '{"kind":"reply","text":"It is in Pune.","action":null}', _wn.at(d, 1502)); perform _wn.send_all(_wn.at(d, 1502));
        end if;
        update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
        if mode = 'tick' then
          perform _wn.expire(lim - interval '6 minutes');
          perform _wn.ok(s, n || '/not_before', (_wn.thread(e)).pending_confirm = 'no');
          c := _wn.expire(lim - interval '4 minutes');
          perform _wn.ok(s, n || '/one_row', c = 1, c::text);
        else
          q := _wn.switch_off(_wn.at(d, 1600));
          perform _wn.ok(s, n || '/switched', q ->> 'status' = 'ok' and not screening_v2.whatsapp_natural_on(), q::text);
        end if;
        if said and w = 'silent' then
          perform _wn.ok(s, n || '/ended_as_no', (_wn.thread(e)).answer = 'no' and (_wn.thread(e)).answer_source = 'text' and (_wn.thread(e)).closed_reason = 'whatsapp_not_interested'
            and (_wn.thread(e)).pending_confirm is null and (_wn.cyc(e)).state = 'cancelled', to_jsonb(_wn.thread(e))::text);
        else
          perform _wn.ok(s, n || '/never_closed', (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).opted_out_at is null and (_wn.cyc(e)).terminal_at is null
            and _wn.replies(e, 'not_interested') = 0, to_jsonb(_wn.thread(e))::text);
          perform _wn.ok(s, n || '/nobody_dialled', _wn.dial(e, 'initial', _wn.at(d + 3, 0)) is distinct from 'ok' and not screening_v2.phone_due_row_dialable(e, _wn.at(d + 3, 0)),
            _wn.dial(e, 'initial', _wn.at(d + 3, 0)) || ' ' || _wn.gate(e, _wn.at(d + 3, 0)));
          if mode = 'tick' then
            perform _wn.ok(s, n || '/hold_or_cleared', ((_wn.thread(e)).pending_confirm is null) = not said, to_jsonb(_wn.thread(e))::text);
            if said then
              perform _wn.ok(s, n || '/team_flagged', (_wn.thread(e)).needs_team and _wn.gate(e, _wn.at(d + 3, 0)) = 'wa_confirm');
              -- once: a colleague clears the mark and it stays cleared; and it is not picked up at every tick
              update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
              perform _wn.ok(s, n || '/flagged_once', _wn.expire(lim + interval '1 day') = 0 and not (_wn.thread(e)).needs_team);
              q := _wn.tap_btn(e, 'keep', _wn.at(d + 3, 1));
              perform _wn.ok(s, n || '/keep_frees', _wn.gate(e, _wn.at(d + 3, 2)) = 'ok', q::text);
            end if;
          else
            perform _wn.ok(s, n || '/off_flagged', (_wn.thread(e)).needs_team and (_wn.thread(e)).pending_confirm is null, to_jsonb(_wn.thread(e))::text);
            -- the reconcile of today leaves it alone, and a new Yes makes it callable again
            perform screening_v2.whatsapp_reconcile(_wn.at(d + 3, 0), 50);
            perform _wn.ok(s, n || '/off_reconcile_leaves_it', (_wn.cyc(e)).terminal_at is null and (_wn.thread(e)).closed_reason is null);
            perform _wn.item(e, '{"kind":"button","choice":"yes","label":"x"}'::jsonb || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d + 3, 3));
            perform _wn.ok(s, n || '/off_new_yes_is_called', (_wn.thread(e)).answer = 'yes' and _wn.gate(e, _wn.at(d + 3, 4)) = 'ok', to_jsonb(_wn.thread(e))::text);
          end if;
        end if;
        perform _wn.quiet();
      end loop;
    end loop;
  end loop;

  -- a call already reached them in this cycle, so the cold rule alone would dial: never freed, never closed
  foreach mode in array array['tick', 'off'] loop
    d := d + 4; n := n + 1;
    e := _wn.cold('wn-s28' || n, '28' || lpad(n::text, 3, '0'), _wn.at(d, 0)); perform _wn.on(true);
    perform _wn.attempt(e, _wn.at(d, 2), 'ended', 'no_answer', false);
    perform _wn.ok(s, mode || '/reached', screening_v2.phone_engagement_reached_dials(e) > 0);
    update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = _wn.at(d, 15), last_inbound_at = _wn.at(d, 14) where id = _wn.tid(e);
    perform _wn.put(_wn.tid(e), 'confirm_no', _wn.at(d, 15));
    if mode = 'tick' then perform _wn.expire(_wn.at(d + 2, 15)); else perform _wn.switch_off(_wn.at(d, 30)); end if;
    perform screening_v2.whatsapp_reconcile(_wn.at(d + 2, 20), 50);
    perform _wn.ok(s, mode || '/reached_not_dialled', _wn.gate(e, _wn.at(d + 2, 20)) <> 'ok' and (_wn.thread(e)).needs_team
      and (_wn.cyc(e)).terminal_at is null and (_wn.thread(e)).closed_reason is null, _wn.gate(e, _wn.at(d + 2, 20)) || to_jsonb(_wn.thread(e))::text);
    perform _wn.quiet();
  end loop;

  -- N33: off answers 0; one bad row never stops the others; the chat claim ends nothing
  perform _wn.on(false);
  perform _wn.ok(s, 'off_is_0', _wn.expire(_wn.at(d + 4, 0)) = 0);
  d := d + 4;
  o := _wn.yes_then_no('wn-s28y', '28902', d);
  -- (made by hand: making a person the usual way ends every other open cycle)
  e := _wn.fx('wn-s28x', '28901', 'cold'); perform _wn.bare(e, _wn.at(d, 1), 'cold');
  update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 6), answer_source = 'button' where id = _wn.tid(e);
  perform _wn.say(o, 'no', _wn.at(d, 15)); perform _wn.say(e, 'no', _wn.at(d, 15)); perform _wn.send_all(_wn.at(d, 15));
  perform _wn.claim(_wn.at(d + 2, 20));
  perform _wn.ok(s, 'claim_ends_nothing', (_wn.thread(e)).pending_confirm = 'no' and (_wn.thread(o)).pending_confirm = 'no');
  perform set_config('wn.boom', (_wn.cyc(e)).application_link_id::text, true);
  create trigger boom before update on screening_v2.whatsapp_threads for each row execute function _wn.boom();
  foreach mode in array array['tick', 'off'] loop
    begin
      if mode = 'tick' then perform _wn.expire(_wn.at(d + 2, 20)); else perform _wn.switch_off(_wn.at(d + 2, 20)); end if;
      perform _wn.ok(s, mode || '/bad_row_does_not_stop_the_other', (_wn.thread(o)).closed_reason = 'whatsapp_not_interested', to_jsonb(_wn.thread(o))::text);
      perform _wn.ok(s, mode || '/bad_row_not_dialled', _wn.gate(e, _wn.at(d + 2, 21)) <> 'ok' and (_wn.thread(e)).needs_team, _wn.gate(e, _wn.at(d + 2, 21)) || to_jsonb(_wn.thread(e))::text);
      raise exception using errcode = 'WN002';
    exception when sqlstate 'WN002' then null; end;
  end loop;
  drop trigger boom on screening_v2.whatsapp_threads;
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S29 (N35, N36, N37, N38) true words
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S29_true_words'; e uuid; a uuid; b uuid; d integer := 310; q jsonb; r jsonb; w text; k text; i integer; m uuid;
begin
  -- N35: at 22:00 and after two calls today nothing asks "Shall I call you now?"
  e := _wn.warm('wn-s29', '29010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  perform _wn.put(_wn.tid(e), 'chat', _wn.ist(d, '21:30'), 'It is in Pune.');
  q := _wn.try(e, _wn.word('want'), _wn.ist(d, '22:00'));
  perform _wn.ok(s, 'N35_night', q -> 'w' -> 'replies' -> -1 ->> 2 = 'tap_out_of_hours', q::text);
  perform _wn.put(_wn.tid(e), 'chat', _wn.ist(d + 1, '11:00'), 'It is in Pune.');
  q := _wn.try(e, _wn.word('want'), _wn.ist(d + 1, '11:05'));
  perform _wn.ok(s, 'N35_possible_offers', q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_now', q::text);
  perform _wn.attempt(e, _wn.ist(d + 1, '11:10'), 'ended', 'no_answer', false); perform _wn.attempt(e, _wn.ist(d + 1, '11:40'), 'ended', 'no_answer', false);
  perform _wn.put(_wn.tid(e), 'chat', _wn.ist(d + 1, '12:00'), 'It is in Pune.');
  q := _wn.try(e, _wn.word('want'), _wn.ist(d + 1, '12:05'));
  perform _wn.ok(s, 'N35_two_calls_today', q -> 'w' -> 'replies' -> -1 ->> 2 = 'tap_tomorrow', q::text);
  -- B is chosen by its title while the STOP question of A is open
  a := _wn.warm('wn-s29a', '29011', _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s29b', 'Support Associate', _wn.at(d, 1));
  update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = _wn.at(d, 20), last_inbound_at = _wn.at(d, 20) where id = _wn.tid(a);
  update screening_v2.whatsapp_threads set last_inbound_at = _wn.at(d, 20) where id = _wn.tid(b);
  perform _wn.put(_wn.tid(a), 'confirm_stop', _wn.at(d, 20));
  perform screening_v2.whatsapp_natural_ask_role(_wn.tid(b), false, null, _wn.at(d, 21)); perform _wn.send_all(_wn.at(d, 21));
  q := _wn.say(a, 'Support Associate', _wn.at(d, 22));
  perform _wn.ok(s, 'N35_stop_question_open', _wn.asked(a, 'nat_now') = 0 and _wn.last_reply(a) = 'confirm_stop', q::text);
  perform _wn.quiet();

  -- N36: "no" (typed, or the button) to "stop all calls?"
  foreach k in array array['typed', 'button'] loop
    foreach w in array array['cold_unanswered', 'cold_reached', 'booked', 'two_used', 'one_left', 'over'] loop
      d := d + 3;
      i := 100 + d;
      if w like 'cold%' then e := _wn.cold('wn-s29c' || i, '29' || i, _wn.at(d, 0)); else e := _wn.warm('wn-s29c' || i, '29' || i, _wn.at(d, 0)); end if;
      perform _wn.on(true);
      if w = 'cold_reached' then perform _wn.attempt(e, _wn.at(d, 2), 'ended', 'no_answer', false); end if;
      if w = 'booked' then perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'candidate_voice', _wn.at(d, 8)); end if;
      if w = 'two_used' then update screening_v2.whatsapp_threads set deferrals = 2, deferral_cycle = (_wn.cyc(e)).cycle_number where id = _wn.tid(e); end if;
      if w = 'over' then update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 9) where id = e; end if;
      update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = _wn.at(d, 10), last_inbound_at = _wn.at(d, 10) where id = _wn.tid(e);
      perform _wn.put(_wn.tid(e), 'confirm_stop', _wn.at(d, 10));
      q := case when k = 'typed' then _wn.say(e, 'no', _wn.at(d, 12)) else _wn.tap_btn(e, 'later', _wn.at(d, 12)) end;
      perform _wn.ok(s, 'N36/' || k || '/' || w || '/cleared', (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).opted_out_at is null, q::text);
      perform _wn.ok(s, 'N36/' || k || '/' || w || '/words', _wn.last_reply(e) = case when w in ('two_used', 'one_left') then 'tomorrow' else 'nat_still' end, _wn.last_reply(e));
      if w = 'booked' then
        perform _wn.ok(s, 'N36/' || k || '/booking_stays', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00'));
      elsif w <> 'over' then
        perform _wn.ok(s, 'N36/' || k || '/' || w || '/not_the_same_day', _wn.gate(e, _wn.at(d, 13)) <> 'ok' and _wn.gate(e, _wn.at(d, 300)) <> 'ok', _wn.gate(e, _wn.at(d, 13)));
      end if;
      if w = 'two_used' then
        perform _wn.ok(s, 'N36/' || k || '/not_counted', (_wn.thread(e)).deferrals = 2 and (_wn.thread(e)).deferred_until > _wn.at(d + 1, -60)
          and _wn.gate(e, _wn.at(d + 2, 0)) = 'ok', to_jsonb(_wn.thread(e))::text);
      end if;
      perform _wn.quiet();
    end loop;
  end loop;

  -- N37: Lexy's daily limit keeps the words of today; a fallback of hers below the limit has the new ones
  d := d + 3;
  e := _wn.lexy('wn-s29l', '29900', _wn.at(d, 0)); perform _wn.on(true);
  update screening_v2.whatsapp_lexy_invites set chat_day = screening_v2.phone_ist_date(_wn.at(d, 5)), chat_turns_day = 20 where thread_id = _wn.tid(e);
  perform _wn.say(e, 'what is the exercise?', _wn.at(d, 5));
  perform screening_v2.whatsapp_natural_lexy_claim(_wn.at(d, 6), 5, 300);
  perform _wn.ok(s, 'N37_limit_old_words', (select m1.reply_code = 'lexy_fallback' and m1.voice is null from screening_v2.whatsapp_messages m1
    where m1.thread_id = _wn.tid(e) order by m1.created_at desc limit 1));
  perform screening_v2.whatsapp_queue_reply(_wn.tid(e), 'lexy_fallback', _wn.at(d, 7));
  perform _wn.ok(s, 'N37_others_new_words', (select m1.voice = 'en' from screening_v2.whatsapp_messages m1
    where m1.thread_id = _wn.tid(e) order by m1.created_at desc limit 1));

  -- N38: "interested" on the notice with Call me now asks; "ok" (0268) and "call me" are the call
  d := d + 1;
  e := _wn.warm('wn-s29n', '29901', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  update screening_v2.whatsapp_messages set variant = 'tap' where thread_id = _wn.tid(e) and purpose = 'warm_notice';
  q := _wn.try(e, '{"text":"I am interested","class":"yes","nat":{"v":1,"ans":"want"}}', _wn.at(d, 5));
  perform _wn.ok(s, 'N38_interested_asks', q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is null and q -> 'w' -> 'replies' -> -1 ->> 2 = 'nat_now', q::text);
  q := _wn.try(e, _wn.word('ok'), _wn.at(d, 5));
  perform _wn.ok(s, 'N38_ok_calls', q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is not null and q -> 'w' -> 'replies' -> -1 ->> 2 = 'tap_calling', q::text);
  q := _wn.try(e, _wn.word('want'), _wn.at(d, 5));
  perform _wn.ok(s, 'N38_call_me_calls', q -> 'w' -> 'threads' -> 0 ->> 'tap_at' is not null, q::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S30 (N45) a warm "no" holds the call as well: never closed by time, freed only by an answer
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S30_N45_warm_no'; e uuid; d integer := 420; n integer := 0; q jsonb; k text; w text; c integer;
begin
  -- held for every kind of call, with no time limit; after 48 hours the team is told once and nothing else changes
  e := _wn.warm('wn-s30', '30010', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
  perform _wn.ok(s, 'callable_before', _wn.gate(e, _wn.at(d, 31)) = 'ok', _wn.gate(e, _wn.at(d, 31)));
  q := _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  perform _wn.ok(s, 'asked', _wn.last_reply(e) = 'confirm_no' and (_wn.thread(e)).pending_confirm = 'no', q::text);
  foreach k in array array['initial', 'no_answer_retry', 'scheduled'] loop
    foreach c in array array[31, 1500, 4320] loop
      perform _wn.ok(s, 'held/' || k || '/' || c, _wn.gate(e, _wn.at(d, c), k) = 'wa_confirm', _wn.gate(e, _wn.at(d, c), k));
    end loop;
  end loop;
  perform _wn.ok(s, 'not_dialled', _wn.dial(e, 'initial', _wn.at(d + 1, 0)) is distinct from 'ok' and not screening_v2.phone_due_row_dialable(e, _wn.at(d + 1, 0)));
  update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
  perform _wn.expire(_wn.at(d + 1, 0));
  perform _wn.ok(s, 'not_flagged_before', not (_wn.thread(e)).needs_team);
  c := _wn.expire(_wn.at(d + 2, 10));
  perform _wn.ok(s, 'flagged', c = 1 and (_wn.thread(e)).needs_team and (_wn.thread(e)).pending_confirm = 'no', c::text);
  perform _wn.ok(s, 'never_closed', (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer is distinct from 'no' and (_wn.cyc(e)).terminal_at is null
    and _wn.replies(e, 'not_interested') = 0, to_jsonb(_wn.thread(e))::text);
  update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
  perform _wn.ok(s, 'flagged_once', _wn.expire(_wn.at(d + 4, 10)) = 0 and not (_wn.thread(e)).needs_team);
  perform _wn.ok(s, 'still_held', _wn.gate(e, _wn.at(d + 4, 10)) = 'wa_confirm');
  perform _wn.quiet();

  -- what frees it
  foreach w in array array['no', 'keep', 'want', 'tomorrow'] loop
    d := d + 6; n := n + 1;
    e := _wn.warm('wn-s30f' || n, '301' || lpad(n::text, 2, '0'), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
    perform _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
    q := case when w = 'keep' then _wn.tap_btn(e, 'keep', _wn.at(d, 8)) else _wn.say(e, w, _wn.at(d, 8)) end;
    perform _wn.ok(s, 'freed_by/' || w, (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).closed_reason is null
      and _wn.gate(e, _wn.at(d + 1, 60)) = 'ok', _wn.gate(e, _wn.at(d + 1, 60)) || q::text);
    perform _wn.quiet();
  end loop;

  -- a "no" button and "yes" on the question close it, as today: that is a clear answer to exactly that
  d := d + 6;
  e := _wn.warm('wn-s30g', '30150', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  q := _wn.say(e, 'yes', _wn.at(d, 8));
  perform _wn.ok(s, 'yes_to_the_question_closes', (_wn.thread(e)).closed_reason = 'whatsapp_not_interested' and (_wn.thread(e)).opted_out_at is null, q::text);
  perform _wn.quiet();

  -- the switch goes off: held, flagged once, not closed; only an answer frees it, with the switch off too
  foreach w in array array['silent', 'wrote'] loop
    d := d + 6; n := n + 1;
    e := _wn.warm('wn-s30o' || n, '302' || lpad(n::text, 2, '0'), _wn.at(d, 0)); perform _wn.on(true);
    perform _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
    if w = 'wrote' then perform _wn.say(e, 'what are the timings?', _wn.at(d, 9)); end if;
    update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
    q := _wn.switch_off(_wn.at(d, 20));
    perform _wn.ok(s, 'off/' || w || '/held', _wn.gate(e, _wn.at(d, 40)) = 'wa_confirm' and _wn.gate(e, _wn.at(d + 5, 0)) = 'wa_confirm' and (_wn.thread(e)).needs_team, q::text);
    perform screening_v2.whatsapp_reconcile(_wn.at(d + 3, 0), 50);
    perform _wn.ok(s, 'off/' || w || '/not_closed', (_wn.thread(e)).closed_reason is null and (_wn.cyc(e)).terminal_at is null and _wn.gate(e, _wn.at(d + 3, 1)) = 'wa_confirm');
    q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', 'keep', 'label', 'x', 'thread_hint', _wn.tid(e)), _wn.at(d + 3, 3));
    perform _wn.ok(s, 'off/' || w || '/answer_frees', _wn.gate(e, _wn.at(d + 4, 0)) = 'ok', q::text || _wn.gate(e, _wn.at(d + 4, 0)));
    perform _wn.quiet();
  end loop;
  -- a question asked while the switch is off holds nothing (as today)
  d := d + 6;
  e := _wn.warm('wn-s30p', '30290', _wn.at(d, 0)); perform _wn.on(false);
  q := _wn.item(e, '{"text":"no","class":"no"}', _wn.at(d, 5));
  perform _wn.ok(s, 'asked_while_off_as_today', _wn.last_reply(e) = 'confirm_no' and _wn.gate(e, _wn.at(d, 40)) = 'ok', q::text || _wn.gate(e, _wn.at(d, 40)));
  -- and switching on over it changes nothing for that question
  perform _wn.on(true);
  perform _wn.ok(s, 'old_question_never_holds', _wn.gate(e, _wn.at(d, 41)) = 'ok');
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S31 (N39 to N42, N44) a time before the role question, answered marks, the ended call, thumbs, the time asked again
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S31_round_two'; e uuid; a uuid; b uuid; d integer := 500; n integer := 0; q jsonb; r jsonb; w text; at_ jsonb; m uuid;
begin
  -- N39: the time and "tomorrow" wait for the choice and are for the chosen application only
  foreach w in array array['time', 'time_on_notice_with_buttons', 'tomorrow', 'time_and_more', 'refused'] loop
    d := d + 5; n := n + 1;
    a := _wn.warm('wn-s31a' || n, '311' || lpad(n::text, 2, '0'), _wn.at(d, 0)); perform _wn.titled(a, 'Sales Associate');
    b := _wn.second(a, 'wn-s31b' || n, 'Support Associate', _wn.at(d, 1));
    perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
    at_ := case when w = 'refused' then '{"kind":"refused","why":"hours"}'::jsonb
                else jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00'))) end;
    if w = 'time_on_notice_with_buttons' then
      update screening_v2.whatsapp_messages set variant = 'tap' where thread_id in (_wn.tid(a), _wn.tid(b)) and purpose = 'warm_notice';
    end if;
    if w = 'time_and_more' then perform _wn.say(a, 'where is the office?', _wn.at(d, 9)); perform _wn.send_all(_wn.at(d, 9)); end if;
    q := case when w = 'tomorrow' then _wn.say(a, 'tomorrow', _wn.at(d, 10))
              else _wn.item(a, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', at_), _wn.at(d, 10)) end;
    perform _wn.send_all(_wn.at(d, 10));
    perform _wn.ok(s, 'N39/' || w || '/asks_which', _wn.last_reply(a) = 'nat_role' or _wn.last_reply(b) = 'nat_role', q::text);
    perform _wn.ok(s, 'N39/' || w || '/nothing_done_yet', (_wn.thread(a)).deferred_until is null and (_wn.thread(b)).deferred_until is null and _wn.appts(a) + _wn.appts(b) = 0);
    q := _wn.say(a, 'Sales Associate', _wn.at(d, 12)); perform _wn.send_all(_wn.at(d, 12));
    perform _wn.ok(s, 'N39/' || w || '/never_now', _wn.asked(a, 'nat_now') = 0, q::text);
    perform _wn.ok(s, 'N39/' || w || '/other_untouched', (_wn.thread(b)).deferred_until is null and _wn.appts(b) = 0 and _wn.replies_like(b, 'bk') = 0);
    if w like 'time_on%' or w = 'time' then
      perform _wn.ok(s, 'N39/time/asked_for_it', _wn.last_reply(a) = 'bkask_' || _wn.s12(_wn.ist(d + 1, '17:00')) and _wn.appts(a) = 0, _wn.last_reply(a));
      q := _wn.say(a, 'yes', _wn.at(d, 14));
      perform _wn.ok(s, 'N39/time/yes_books_only_it', (_wn.live(a)).starts_at = _wn.ist(d + 1, '17:00') and _wn.appts(b) = 0, q::text);
    elsif w = 'tomorrow' then
      perform _wn.ok(s, 'N39/tomorrow/moved', (_wn.thread(a)).deferred_until is not null and _wn.gate(a, _wn.at(d, 15)) <> 'ok', q::text);
    elsif w = 'time_and_more' then
      r := _wn.claim(_wn.at(d, 13)) -> 'items' -> 0;
      perform _wn.ok(s, 'N39/time_and_more/one_chat_answer', q -> 'actions' ? 'chat' and _wn.texts(r) ~ 'where is the office\?\*\|tomorrow 5 pm\*$', _wn.texts(r));
    end if;
    perform _wn.quiet();
  end loop;

  -- N40: answered while the switch was off: not waiting when it is on again
  d := d + 5;
  e := _wn.warm('wn-s31c', '31201', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'where is the office?', _wn.at(d, 5));
  perform _wn.ok(s, 'N40/waits', _wn.waits(e) = 1);
  perform _wn.switch_off(_wn.at(d, 6));
  perform _wn.ok(s, 'N40/off_clears', _wn.waits(e) = 0);
  perform _wn.on(true);
  perform _wn.say(e, 'and what are the hours?', _wn.at(d, 60));
  r := _wn.claim(_wn.at(d, 61)) -> 'items' -> 0;
  perform _wn.ok(s, 'N40/only_the_new_one', right(_wn.texts(r), 24) = 'and what are the hours?*' and position('office?*' in _wn.texts(r)) = 0, _wn.texts(r));
  perform _wn.quiet();

  -- N42: the repeat of a question has another code: a thumbs up on it does not repeat it again
  d := d + 5;
  e := _wn.warm('wn-s31d', '31202', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  update screening_v2.whatsapp_messages set variant = 'tap' where thread_id = _wn.tid(e) and purpose = 'warm_notice';
  perform _wn.say(e, 'thumb', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  n := _wn.all_replies(e);
  perform _wn.ok(s, 'N42/first_repeats', n = 1, n::text);
  perform _wn.say(e, 'thumb', _wn.at(d, 7)); perform _wn.send_all(_wn.at(d, 7));
  perform _wn.ok(s, 'N42/second_does_not', _wn.all_replies(e) = 1, _wn.last_reply(e));
  perform _wn.quiet();

  -- N41: "yes" after the call was done, our last confirmation is from before it
  d := d + 5;
  e := _wn.cold('wn-s31e', '31203', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'yes', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  w := _wn.last_reply(e);
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 30), updated_at = _wn.at(d, 30) where id = e;
  q := _wn.try(e, _wn.word('want'), _wn.at(d, 150));
  r := _wn.try(e, _wn.word('yes'), _wn.at(d, 150));
  perform _wn.ok(s, 'N41/yes_says_what_call_me_says', jsonb_array_length(r -> 'w' -> 'replies') = jsonb_array_length(q -> 'w' -> 'replies')
    and r -> 'w' -> 'replies' -> -1 ->> 2 = q -> 'w' -> 'replies' -> -1 ->> 2 and r -> 'w' -> 'replies' -> -1 ->> 2 like 'nat_%', r::text);
  perform _wn.quiet();

  -- N44: the question about the time is still open: the turn says so, and `again` asks it once more; it never books
  d := d + 5;
  e := _wn.warm('wn-s31f', '31204', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
  perform _wn.say(e, 'where is the office?', _wn.at(d, 4));
  r := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.ok(s, 'N44/no_time_open', coalesce(r ->> 'time_open', 'false') = 'false', r::text);
  perform _wn.settle(r, 'chat', '{"kind":"reply","text":"It is in Pune.","action":null}', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  perform _wn.item(e, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
                                         'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 6));
  perform _wn.send_all(_wn.at(d, 6));
  w := _wn.last_reply(e);
  perform _wn.ok(s, 'N44/asked', w = 'bkask_' || _wn.s12(_wn.ist(d + 1, '17:00')), w);
  perform _wn.say(e, 'haan bilkul', _wn.at(d, 8));
  r := _wn.claim(_wn.at(d, 9)) -> 'items' -> 0;
  perform _wn.ok(s, 'N44/time_open', r ->> 'time_open' = 'true', r::text);
  begin
    q := _wn.settle(r, 'again', '{"xpp":false}', _wn.at(d, 9)); perform _wn.send_all(_wn.at(d, 9));
    perform _wn.ok(s, 'N44/asked_again', q ->> 'status' = 'ok' and _wn.last_reply(e) = w and _wn.replies(e, w) = 2 and _wn.appts(e) = 0 and _wn.waits(e) = 0, q::text);
    perform _wn.ok(s, 'N44/once', _wn.settle(r, 'again', '{"xpp":false}', _wn.at(d, 9)) ->> 'status' <> 'ok' and _wn.replies(e, w) = 2);
    q := _wn.say(e, 'yes', _wn.at(d, 11));
    perform _wn.ok(s, 'N44/then_yes_books', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00'), q::text);
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  -- the switch went off while she wrote: the turn ends as today, no new question
  begin
    perform _wn.on(false);
    q := _wn.settle(r, 'again', '{"xpp":false}', _wn.at(d, 9));
    perform _wn.ok(s, 'N44/off_meanwhile', q ->> 'status' = 'ok' and _wn.last_reply(e) = 'handoff' and _wn.replies(e, w) = 1 and _wn.appts(e) = 0, q::text || _wn.last_reply(e));
    raise exception using errcode = 'WN002';
  exception when sqlstate 'WN002' then null; end;
  -- a tap booked it while she wrote: the question does not go again
  perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'candidate_voice', _wn.at(d, 9));
  q := _wn.settle(r, 'again', '{"xpp":false}', _wn.at(d, 10));
  perform _wn.ok(s, 'N44/not_over_a_booking', _wn.replies(e, w) = 1 and (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00'), q::text || _wn.last_reply(e));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S32 (N52 to N58) the second review: a later word, a person asked for, the words that close or stop
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S32_third_round'; e uuid; e2 uuid; a uuid; b uuid; c uuid; d integer := 620; n integer := 0; q jsonb; r jsonb;
        k text; l text; w text; f text; it jsonb;
begin
  -- N52: warm "no", held, the switch goes off; they decline again in the chat of today: still held, for every day after
  e := _wn.warm('wn-s32a', '32001', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  perform _wn.switch_off(_wn.at(d, 20));
  perform _wn.item(e, '{"text":"I took another job","class":"other"}', _wn.at(d, 25));
  r := screening_v2.whatsapp_chat_claim(_wn.at(d, 26), 5, 300) -> 'items' -> 0;
  q := screening_v2.whatsapp_chat_settle((r ->> 'thread_id')::uuid, (r ->> 'claimed_at')::timestamptz, 'confirm', null, 'no', _wn.at(d, 27));
  perform _wn.ok(s, 'N52/asked_again', q ->> 'sent' = 'confirm_no' and (_wn.thread(e)).pending_confirm_at = _wn.at(d, 27), q::text);
  perform _wn.ok(s, 'N52/still_held', _wn.gate(e, _wn.at(d, 40)) = 'wa_confirm' and _wn.gate(e, _wn.at(d + 1, 60)) = 'wa_confirm'
    and _wn.dial(e, 'initial', _wn.at(d + 1, 60)) = 'wa_confirm', _wn.gate(e, _wn.at(d + 1, 60)));
  perform _wn.item(e, '{"text":"yes","class":"yes"}', _wn.at(d, 45));
  perform _wn.quiet();

  -- N53: a booking or a cycle made after the question is the later word; the question holds nothing then
  foreach l in array array['warm', 'cold'] loop
    foreach k in array array['candidate_voice', 'hr_manual', 'new_cycle'] loop
      d := d + 6; n := n + 1; f := 'N53/' || l || '/' || k;
      e := case l when 'warm' then _wn.warm('wn-s32b' || n, '3201' || n, _wn.at(d, 0)) else _wn.yes_then_no('wn-s32b' || n, '3201' || n, d) end;
      perform _wn.on(true);
      perform _wn.say(e, 'no', _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30));
      perform _wn.ok(s, f || '/held_before', _wn.gate(e, _wn.at(d, 40)) = 'wa_confirm');
      if k = 'new_cycle' then
        update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(d, 60) where id = e;
        e2 := _wn.eng(_wn.link_of(e), 'eligible', 2);
        update screening_v2.phone_engagements set created_at = _wn.at(d, 60) where id = e2;
        perform _wn.ok(s, f || '/free', screening_v2.whatsapp_natural_hold(e2, _wn.at(d + 1, 0)) is null and _wn.gate(e2, _wn.at(d + 3, 0)) = 'ok', _wn.gate(e2, _wn.at(d + 3, 0)));
      else
        e2 := e;
        perform _wn.booked(e, _wn.ist(d + 3, '17:00'), k, _wn.at(d, 60));
        perform _wn.ok(s, f || '/dialled_at_its_time', _wn.gate(e, _wn.ist(d + 3, '17:00'), 'scheduled') = 'ok'
          and _wn.dial(e, 'scheduled', _wn.ist(d + 3, '17:00')) = 'ok', _wn.dial(e, 'scheduled', _wn.ist(d + 3, '17:00')));
        -- what they are told is true
        perform _wn.ok(s, f || '/words', screening_v2.whatsapp_natural_ack_code(_wn.tid(e), false, _wn.at(d, 70)) = 'tap_booked');
      end if;
      -- the clock never closes it, and a word typed later is no answer to the old question
      perform _wn.expire(_wn.at(d + 2, 40));
      perform _wn.ok(s, f || '/not_closed_by_time', (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer is distinct from 'no'
        and (_wn.cyc(e2)).terminal_at is null, to_jsonb(_wn.thread(e))::text);
      begin
        q := _wn.say(e, 'yes', _wn.at(d + 2, 45));
        perform _wn.ok(s, f || '/a_yes_does_not_close', (_wn.thread(e)).closed_reason is null and (_wn.cyc(e2)).terminal_at is null
          and _wn.last_reply(e) is distinct from 'not_interested', q::text || _wn.last_reply(e));
        raise exception using errcode = 'WN002';
      exception when sqlstate 'WN002' then null; end;
      -- the switch goes off over it: the booking or the new cycle still goes ahead
      begin
        perform _wn.switch_off(_wn.at(d + 2, 50));
        perform _wn.ok(s, f || '/switch_off', (_wn.thread(e)).answer is distinct from 'no'
          and (k = 'new_cycle' or _wn.dial(e, 'scheduled', _wn.ist(d + 3, '17:00')) = 'ok')
          and (k <> 'new_cycle' or _wn.gate(e2, _wn.at(d + 3, 0)) = 'ok'), to_jsonb(_wn.thread(e))::text);
        raise exception using errcode = 'WN002';
      exception when sqlstate 'WN002' then null; end;
      -- the booking is cancelled again: the question counts once more
      if k <> 'new_cycle' then
        update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test', version = version + 1 where engagement_id = e and status in ('scheduled', 'confirmed');
        perform _wn.ok(s, f || '/cancelled_holds_again', screening_v2.whatsapp_natural_hold(e, _wn.at(d + 2, 55)) ->> 'ask' = 'no');
      end if;
      perform _wn.quiet();
    end loop;
  end loop;
  -- never for the STOP question
  d := d + 6;
  e := _wn.warm('wn-s32c', '32020', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'stopish', _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30));
  perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'candidate_voice', _wn.at(d, 60));
  perform _wn.ok(s, 'N53/stop_still_holds', _wn.gate(e, _wn.ist(d + 1, '17:00'), 'scheduled') = 'wa_confirm');
  perform _wn.quiet();

  -- N54: a time is open and they want a person: the time goes again, and the team sees it
  foreach w in array array['team', 'plain'] loop
    d := d + 6; n := n + 1;
    e := _wn.warm('wn-s32d' || n, '3203' || n, _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
    perform _wn.item(e, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
                                           'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 6));
    perform _wn.send_all(_wn.at(d, 6)); f := _wn.last_reply(e);
    perform _wn.say(e, 'I want to talk to a human', _wn.at(d, 8));
    r := _wn.claim(_wn.at(d, 9)) -> 'items' -> 0;
    update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
    q := _wn.settle(r, 'again', jsonb_build_object('xpp', false) || case w when 'team' then '{"team":true}' else '{}' end::jsonb, _wn.at(d, 9));
    perform _wn.ok(s, 'N54/' || w, q ->> 'status' = 'ok' and _wn.last_reply(e) = f and _wn.replies(e, f) = 2
      and (_wn.thread(e)).needs_team = (w = 'team') and _wn.appts(e) = 0, q::text || (_wn.thread(e)).needs_team);
    perform _wn.quiet();
  end loop;

  -- N55: only the words of before close a cold question at once; the new short ones are asked, and held
  foreach it in array array['{"text":"na","nat":{"v":1,"ans":"no"}}', '{"text":"noo","nat":{"v":1,"ans":"no"}}', '{"text":"mat karo","nat":{"v":1,"ans":"no"}}',
                            '{"text":"ok not interested","nat":{"v":1,"ans":"not_int"}}', '{"text":"no","class":"no","nat":{"v":1,"ans":"no"}}',
                            '{"text":"not interested","class":"no","nat":{"v":1,"ans":"not_int"}}']::jsonb[] loop
    d := d + 4; n := n + 1; f := 'N55/' || (it ->> 'text');
    e := _wn.cold('wn-s32e' || n, '320' || (40 + n), _wn.at(d, 0)); perform _wn.on(true);
    q := _wn.item(e, '{"class":"other"}'::jsonb || it, _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
    if it ? 'class' then
      perform _wn.ok(s, f || '/closes_as_today', (_wn.thread(e)).closed_reason = 'whatsapp_not_interested', q::text);
    else
      perform _wn.ok(s, f || '/asked', (_wn.thread(e)).closed_reason is null and (_wn.cyc(e)).terminal_at is null and _wn.last_reply(e) = 'confirm_no'
        and (_wn.thread(e)).pending_confirm = 'no' and _wn.gate(e, _wn.at(d, 30)) = 'wa_confirm', q::text);
      q := _wn.say(e, 'yes', _wn.at(d, 8));
      perform _wn.ok(s, f || '/then_yes_closes', (_wn.thread(e)).closed_reason = 'whatsapp_not_interested', q::text);
    end if;
    perform _wn.quiet();
  end loop;
  -- the same after a Yes, and after the call
  foreach k in array array['said_yes', 'over'] loop
    d := d + 4; n := n + 1;
    e := _wn.yes_then_no('wn-s32f' || n, '320' || (40 + n), d);
    if k = 'over' then
      update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 10), updated_at = _wn.at(d, 10) where id = e;
    end if;
    q := _wn.item(e, '{"text":"ok not interested","class":"other","nat":{"v":1,"ans":"not_int"}}', _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.ok(s, 'N55/' || k, (_wn.thread(e)).closed_reason is null and (_wn.thread(e)).answer = 'yes' and _wn.last_reply(e) = 'confirm_no', q::text || _wn.last_reply(e));
    perform _wn.quiet();
  end loop;

  -- N56: "stop all calls and messages?": a yes that speaks of a call is no yes to that; both bots
  foreach l in array array['warm', 'lexy'] loop
    foreach it in array array['{"text":"yes call","nat":{"v":1,"ans":"yes","call":true}}', '{"text":"yes you can","nat":{"v":1,"ans":"yes","call":true}}',
                              '{"text":"haan","class":"yes","nat":{"v":1,"ans":"yes"}}']::jsonb[] loop
      d := d + 4; n := n + 1; f := 'N56/' || l || '/' || (it ->> 'text');
      e := case l when 'warm' then _wn.warm('wn-s32g' || n, '32' || (100 + n), _wn.at(d, 0)) else _wn.lexy('wn-s32g' || n, '32' || (100 + n), _wn.at(d, 0)) end;
      perform _wn.on(true);
      perform _wn.say(e, 'stopish', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5)); w := _wn.last_reply(e);
      q := _wn.item(e, '{"class":"other"}'::jsonb || it, _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
      if it -> 'nat' ? 'call' then
        perform _wn.ok(s, f || '/asked_again', (_wn.thread(e)).opted_out_at is null and _wn.last_reply(e) = w and _wn.replies(e, w) = 2
          and (l = 'lexy' or _wn.gate(e, _wn.at(d, 40)) = 'wa_confirm'), q::text || _wn.last_reply(e));
        perform _wn.say(e, 'yes', _wn.at(d, 10));
        perform _wn.ok(s, f || '/then_yes_stops', (_wn.thread(e)).opted_out_at is not null);
      else
        perform _wn.ok(s, f || '/stops', (_wn.thread(e)).opted_out_at is not null, q::text);
      end if;
      perform _wn.quiet();
    end loop;
  end loop;

  -- N57: "no" to that question moves every live, unbooked call of the number to the next calling day, not counted
  d := d + 6;
  a := _wn.warm('wn-s32h', '32200', _wn.at(d, 0)); perform _wn.on(true); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s32hb', 'Support Associate', _wn.at(d, 1)); c := _wn.second(a, 'wn-s32hc', 'Team Lead', _wn.at(d, 1));
  perform _wn.booked(c, _wn.ist(d, '16:00'), 'candidate_voice', _wn.at(d, 2));
  perform _wn.say(a, 'stopish', _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40));
  perform _wn.ok(s, 'N57/all_held', _wn.gate(a, _wn.at(d, 41)) = 'wa_confirm' and _wn.gate(b, _wn.at(d, 41)) = 'wa_confirm' and _wn.gate(c, _wn.ist(d, '16:00'), 'scheduled') = 'wa_confirm');
  q := _wn.say(a, 'no', _wn.at(d, 45));
  foreach e in array array[a, b] loop
    f := case when e = a then 'asked' else 'other' end;
    perform _wn.ok(s, 'N57/' || f || '/not_the_same_day', _wn.gate(e, _wn.at(d, 46)) = 'wa_deferred' and _wn.gate(e, _wn.at(d, 600)) = 'wa_deferred'
      and _wn.dial(e, 'initial', _wn.at(d, 60)) <> 'ok', q::text || _wn.gate(e, _wn.at(d, 46)));
    perform _wn.ok(s, 'N57/' || f || '/next_day', _wn.gate(e, _wn.at(d + 1, 60)) = 'ok', _wn.gate(e, _wn.at(d + 1, 60)));
    perform _wn.ok(s, 'N57/' || f || '/not_counted', (_wn.thread(e)).deferrals = 0, (_wn.thread(e)).deferrals::text);
  end loop;
  perform _wn.ok(s, 'N57/booking_keeps_its_time', (_wn.thread(c)).deferred_until is null and (_wn.live(c)).starts_at = _wn.ist(d, '16:00')
    and _wn.gate(c, _wn.ist(d, '16:00'), 'scheduled') = 'ok', _wn.gate(c, _wn.ist(d, '16:00'), 'scheduled'));
  perform _wn.quiet();

  -- N58: a turn that waits, not yet read, goes with its messages to the application they choose; one being written stays
  foreach k in array array['queued', 'leased'] loop
    d := d + 6; n := n + 1; f := 'N58/' || k;
    a := _wn.warm('wn-s32i' || n, '32' || (300 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
    perform _wn.titled(a, 'Sales Associate'); b := _wn.second(a, 'wn-s32j' || n, 'Support Associate', _wn.at(d, 1));
    perform _wn.item(a, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb,
                                           'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 10));
    perform _wn.send_all(_wn.at(d, 10));
    perform _wn.ok(s, f || '/which_role', _wn.replies(a, 'nat_role') + _wn.replies(b, 'nat_role') = 1);
    perform _wn.say(a, 'my notice period is 60 days', _wn.at(d, 12));
    if k = 'leased' then r := _wn.claim(_wn.at(d, 13)) -> 'items' -> 0; end if;
    -- "2" when the turn waits on the first, "1" when it waits on the second
    e := case when (_wn.thread(a)).chat_pending_at is not null then b else a end;
    e2 := case when e = a then b else a end;
    q := _wn.item(a, jsonb_build_object('text', (_wn.thread(e)).role_slot::text, 'class', 'other',
                    'nat', jsonb_build_object('v', 1, 'role', case (_wn.thread(e)).role_slot when 1 then 'a' else 'b' end)), _wn.at(d, 14));
    perform _wn.ok(s, f || '/never_call_you_now', k = 'leased' or _wn.last_reply(e) is distinct from 'nat_now', q::text || coalesce(_wn.last_reply(e), '-'));
    if k = 'queued' then
      perform _wn.ok(s, f || '/moved', _wn.waits(e) = 2 and _wn.waits(e2) = 0 and (_wn.thread(e2)).chat_pending_at is null and (_wn.thread(e)).chat_pending_at is not null,
                     _wn.waits(e) || ' ' || _wn.waits(e2) || ' ' || q::text);
      r := _wn.claim(_wn.at(d, 16)) -> 'items';
      perform _wn.ok(s, f || '/one_turn', jsonb_array_length(r) = 1 and (r -> 0 ->> 'thread_id')::uuid = _wn.tid(e)
        and _wn.texts(r -> 0) like '%tomorrow 5 pm*%60 days*%', r::text);
    else
      perform _wn.ok(s, f || '/stays', _wn.waits(e2) >= 1 and (_wn.thread(e2)).chat_claimed_at is not null, q::text);
    end if;
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S33 (N59 to N62) a filler, the same words twice, a tap is always answered
-- ═════════════════════════════════════════════════════════════════════
create function _wn.sec(p_day integer, p_min integer, p_sec integer) returns timestamptz language sql immutable as $$
  select _wn.at(p_day, p_min) + make_interval(secs => p_sec);
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S33_never_silent'; e uuid; a uuid; b uuid; d integer := 900; n integer := 0; q jsonb; r jsonb;
        k text; l text; w text; f text; it jsonb; x integer; y integer; btn jsonb; m text;
        hmm constant jsonb := '{"text":"hmm","class":"other","nat":{"v":1,"filler":true}}';
        t5 constant text := 'tomorrow 5 pm';
begin
  -- N61 (chat a12): call moved to tomorrow, "not interested", the tap "Call me", "haan"
  foreach l in array array['warm', 'cold'] loop
    d := d + 4; n := n + 1; f := 'N61/' || l;
    e := case l when 'warm' then _wn.warm('wn-s33a' || n, '3300' || n, _wn.at(d, 0)) else _wn.yes_then_no('wn-s33a' || n, '3300' || n, d) end;
    perform _wn.on(true); perform _wn.tap(true);
    if l = 'cold' then update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = _wn.tid(e); end if;
    perform _wn.tap_btn(e, 'tomorrow', _wn.at(d, 13)); perform _wn.send_all(_wn.at(d, 13));
    perform _wn.item(e, '{"text":"ok not interested","class":"other","nat":{"v":1,"ans":"not_int"}}', _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
    perform _wn.ok(s, f || '/asked', _wn.last_reply(e) = 'confirm_no' and (_wn.thread(e)).pending_confirm = 'no' and _wn.gate(e, _wn.at(d + 1, 60)) = 'wa_confirm', _wn.last_reply(e));
    q := _wn.tap_btn(e, 'keep', _wn.at(d, 23)); perform _wn.send_all(_wn.at(d, 23));
    perform _wn.ok(s, f || '/tap_answered_true', _wn.last_reply(e) = 'tomorrow', q::text || _wn.last_reply(e));
    perform _wn.ok(s, f || '/question_closed_and_free', (_wn.thread(e)).pending_confirm is null and _wn.gate(e, _wn.at(d + 1, 60)) = 'ok'
      and _wn.gate(e, _wn.at(d, 60)) = 'wa_deferred' and (_wn.thread(e)).deferrals = 1, _wn.gate(e, _wn.at(d + 1, 60)));
    x := _wn.replies(e, 'confirm_no');
    q := _wn.say(e, 'haan', _wn.at(d, 25));
    perform _wn.ok(s, f || '/haan_is_not_asked_again', _wn.replies(e, 'confirm_no') = x and (_wn.thread(e)).answer is distinct from 'no'
      and (_wn.thread(e)).closed_reason is null, q::text);
    perform _wn.quiet();
  end loop;

  -- N62: a closed application (chats a19, a22, a13)
  d := d + 4;
  e := _wn.cold('wn-s33b', '33020', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  perform _wn.tap_btn(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  q := _wn.tap_btn(e, 'yes', _wn.at(d, 8)); perform _wn.send_all(_wn.at(d, 8));
  perform _wn.ok(s, 'N62/closed/first_yes_as_today', _wn.last_reply(e) = 'late_yes', _wn.last_reply(e));
  q := _wn.tap_btn(e, 'yes', _wn.at(d, 11)); perform _wn.send_all(_wn.at(d, 11));
  perform _wn.ok(s, 'N62/closed/yes_again', _wn.last_reply(e) = 'nat_none', q::text || _wn.last_reply(e));
  q := _wn.tap_btn(e, 'keep', _wn.at(d, 13)); perform _wn.send_all(_wn.at(d, 13));
  perform _wn.ok(s, 'N62/closed/call_me', _wn.last_reply(e) = 'nat_none' and _wn.replies(e, 'nat_none') = 2, q::text);
  q := _wn.tap_btn(e, 'keep', _wn.sec(d, 13, 40));
  perform _wn.ok(s, 'N62/the_same_tap_twice', _wn.replies(e, 'nat_none') = 2, q::text);
  q := _wn.tap_btn(e, 'no', _wn.sec(d, 13, 50)); perform _wn.send_all(_wn.at(d, 14));
  perform _wn.ok(s, 'N62/another_tap_is_answered', _wn.last_reply(e) = 'not_interested', q::text || _wn.last_reply(e));
  q := _wn.tap_btn(e, 'no', _wn.at(d, 17)); perform _wn.send_all(_wn.at(d, 17));
  perform _wn.ok(s, 'N62/closed/not_interested_again', _wn.replies(e, 'not_interested') = 3 and (_wn.thread(e)).closed_reason = 'whatsapp_not_interested', _wn.replies(e, 'not_interested')::text);
  x := _wn.all_replies(e); perform _wn.say(e, 'ok', _wn.at(d, 19));
  perform _wn.ok(s, 'N62/a_typed_closing_word_stays_silent', _wn.all_replies(e) = x);
  perform _wn.ok(s, 'N62/nothing_dialled', (_wn.cyc(e)).terminal_at is not null and (_wn.thread(e)).tap_at is null);
  perform _wn.quiet();
  -- after a STOP nothing is written
  d := d + 4;
  e := _wn.warm('wn-s33c', '33030', _wn.at(d, 0)); perform _wn.on(true); perform _wn.say(e, 'stop', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  x := _wn.all_replies(e); perform _wn.tap_btn(e, 'keep', _wn.at(d, 9)); perform _wn.tap_btn(e, 'yes', _wn.at(d, 12));
  perform _wn.ok(s, 'N62/after_stop_silent', _wn.all_replies(e) = x and (_wn.thread(e)).opted_out_at is not null);
  perform _wn.quiet();
  -- the switch off: today's silence
  d := d + 4;
  e := _wn.warm('wn-s33d', '33040', _wn.at(d, 0)); perform _wn.on(false); x := _wn.all_replies(e);
  perform _wn.tap_btn(e, 'yes', _wn.at(d, 5)); perform _wn.tap_btn(e, 'keep', _wn.at(d, 9));
  perform _wn.ok(s, 'N62/off_as_today', _wn.all_replies(e) = x);
  perform _wn.quiet();

  -- N62: every button on every state, with the two switches on and off
  foreach m in array array['both', 'none'] loop
    foreach l in array array['warm', 'cold'] loop
      foreach k in array array['open', 'yes', 'tomorrow', 'booked', 'voice', 'not_int', 'stop', 'closed', 'noreply', 'done', 'dialing', 'pressed', 'used', 'nocycle',
                             'moved', 'not_stop', 'halted'] loop
        d := d + 3; n := n + 1;
        e := case l when 'warm' then _wn.warm('wn-s33m' || n, '33' || (100 + n), _wn.at(d, 0)) else _wn.cold('wn-s33m' || n, '33' || (100 + n), _wn.at(d, 0)) end;
        perform _wn.on(true); perform _wn.tap(m = 'both'); perform _wn.book(true);
        if l = 'cold' and k <> 'open' then
          update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 2), answer_source = 'button' where id = _wn.tid(e);
        end if;
        case k
          when 'tomorrow' then perform _wn.tap_btn(e, 'tomorrow', _wn.at(d, 3));
          when 'booked' then perform _wn.tap_btn(e, 'at', _wn.at(d, 3), jsonb_build_object('book_slot', _wn.s12(_wn.ist(d + 1, '17:00'))));
          when 'voice' then perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'candidate_voice', _wn.at(d, 3));
          when 'not_int' then perform _wn.item(e, '{"text":"ok not interested","class":"other","nat":{"v":1,"ans":"not_int"}}', _wn.at(d, 3));
          when 'stop' then perform _wn.say(e, 'stopish', _wn.at(d, 3));
          when 'closed' then perform _wn.tap_btn(e, 'no', _wn.at(d, 3));
          when 'noreply' then
            update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wn.at(d, 3) where id = e;
            update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_no_reply', closed_at = _wn.at(d, 3) where id = _wn.tid(e);
          when 'done' then update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 3) where id = e;
          when 'dialing' then
            perform _wn.attempt(e, _wn.at(d, 9), 'ringing', null, false, _wn.at(d, 12));
            update screening_v2.phone_engagements set state = 'dialing' where id = e;
          when 'pressed' then perform _wn.item(e, '{"text":"call me now","class":"yes","call_ask":true,"tap":true,"nat":{"v":1,"ans":"want"}}', _wn.at(d, 9));
          when 'moved' then perform _wn.say(e, 'now', _wn.at(d, 8)); perform _wn.tap_btn(e, 'tomorrow', _wn.at(d, 9));
          when 'not_stop' then
            perform _wn.say(e, 'now', _wn.at(d, 7)); perform _wn.send_all(_wn.at(d, 7)); perform _wn.say(e, 'stopish', _wn.at(d, 8));
            perform _wn.send_all(_wn.at(d, 8)); perform _wn.say(e, 'no', _wn.at(d, 9));
          when 'halted' then perform _wn.say(e, 'now', _wn.at(d, 8)); update screening_v2.phone_control set halted_at = _wn.at(d, 9), halt_reason = 'operator_pause', halt_actor_id = _wn.actor() where control_key = 'default';
          when 'used' then
            for x in 1..3 loop perform _wn.attempt(e, _wn.at(d - 2 + x, -60 * 5), 'ended', 'no_answer', false); end loop;
            update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit where id = e;
          when 'nocycle' then update screening_v2.phone_engagements set state = 'failed', terminal_at = _wn.at(d, 3) where id = e;
          else null;
        end case;
        perform _wn.send_all(_wn.at(d, 9)); perform _wn.book(m = 'both');
        foreach w in array array['yes', 'no', 'tomorrow', 'later', 'keep', 'tap', 'at', 'past', 'times', 'unbook', 'pick'] loop
          btn := case w when 'tap' then '{"choice":"yes","tap":true}'::jsonb
                        when 'at' then jsonb_build_object('choice', 'at', 'book_slot', _wn.s12(_wn.ist(d + 1, '17:00')))
                        when 'past' then jsonb_build_object('choice', 'at', 'book_slot', _wn.s12(_wn.ist(d - 1, '17:00')))
                        when 'pick' then jsonb_build_object('choice', 'pick', 'book_slot', _wn.s12(_wn.ist(d + 1, '11:00')))
                        else jsonb_build_object('choice', w) end || jsonb_build_object('label', w);
          foreach y in array array[1, 2] loop
            begin
              x := _wn.all_replies(e); r := null;
              if y = 2 then   -- and again two minutes later
                perform _wn.tap_btn(e, btn ->> 'choice', _wn.at(d, 10), btn); perform _wn.send_all(_wn.at(d, 10));
                x := _wn.all_replies(e);
              end if;
              q := _wn.tap_btn(e, btn ->> 'choice', _wn.at(d, 8 + 2 * y), btn);
              r := jsonb_build_object('n', _wn.all_replies(e) - x, 'last', _wn.last_reply(e), 'q', q, 'untrue', _wn.untrue(e, _wn.at(d, 8 + 2 * y)));
              raise exception using errcode = 'WN003';
            exception when sqlstate 'WN003' then null; end;
            perform _wn.ok(s, concat_ws('/', 'N62', m, l, k, w, y), (r ->> 'n')::integer = 1, r::text);
            perform _wn.ok(s, concat_ws('/', 'N63', m, l, k, w, y), r ->> 'untrue' is null, r::text);
          end loop;
        end loop;
        update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
        perform _wn.quiet();
      end loop;
    end loop;
  end loop;
  -- Lexy's buttons
  foreach k in array array['open', 'not_int', 'stop', 'closed', 'booked', 'interviewed'] loop
    d := d + 3; n := n + 1;
    e := _wn.lexy('wn-s33l' || n, '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true);
    case k
      when 'not_int' then perform _wn.say(e, 'notint', _wn.at(d, 3));
      when 'stop' then perform _wn.say(e, 'stopish', _wn.at(d, 3));
      when 'closed' then perform _wn.tap_btn(e, 'no', _wn.at(d, 3));
      when 'booked' then update screening_v2.whatsapp_lexy_invites set closed_reason = 'booked', closed_at = _wn.at(d, 3) where thread_id = _wn.tid(e);
      when 'interviewed' then update screening_v2.whatsapp_lexy_invites set closed_reason = 'interviewed', closed_at = _wn.at(d, 3) where thread_id = _wn.tid(e);
      else null;
    end case;
    perform _wn.send_all(_wn.at(d, 4));
    foreach w in array array['yes', 'no', 'keep', 'later'] loop
      foreach y in array array[10, 2] loop    -- in order, and one older than the last decision
        continue when k = 'closed' and w = 'no' and y = 2;   -- the same tap as the one that closed it, within 60 seconds
        begin
          x := _wn.all_replies(e);
          q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', w, 'label', w, 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb), _wn.at(d, y), _wn.at(d, 10));
          r := jsonb_build_object('n', _wn.all_replies(e) - x, 'last', _wn.last_reply(e), 'q', q,
                                  'chat', (select i.chat_pending_at is not null from screening_v2.whatsapp_lexy_invites i where i.thread_id = _wn.tid(e)));
          raise exception using errcode = 'WN003';
        exception when sqlstate 'WN003' then null; end;
        perform _wn.ok(s, concat_ws('/', 'N62/lexy', k, w, y), (r ->> 'n')::integer >= 1 or (r ->> 'chat')::boolean, r::text);
      end loop;
    end loop;
    perform _wn.quiet();
  end loop;

  -- N59: "hmm" straight after a question
  foreach l in array array['book', 'cold_first', 'not_int', 'stop', 'chat_q'] loop
    d := d + 4; n := n + 1; f := 'N59/' || l;
    e := case l when 'cold_first' then _wn.cold('wn-s33f' || n, '33' || (100 + n), _wn.at(d, 0)) else _wn.warm('wn-s33f' || n, '33' || (100 + n), _wn.at(d, 0)) end;
    perform _wn.on(true); perform _wn.book(true);
    case l when 'book' then perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(_wn.ist(d + 1, '17:00')), _wn.at(d, 5));
           when 'not_int' then perform _wn.say(e, 'notint', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
           when 'stop' then perform _wn.say(e, 'stopish', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
           when 'chat_q' then perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 5), 'Would you like to know the shift timing?');
           else null; end case;
    x := _wn.all_replies(e); k := _wn.last_reply(e);
    q := _wn.item(e, hmm, _wn.at(d, 8));
    perform _wn.ok(s, f || '/no_reply', _wn.all_replies(e) = x and (_wn.thread(e)).chat_pending_at is null and _wn.waits(e) = 0
      and (select count(*) from screening_v2.whatsapp_chat_messages cm where cm.thread_id = _wn.tid(e) and cm.body = 'hmm') = 1, q::text);
    -- the question stands: a clear answer after it is its answer
    begin
      perform _wn.say(e, 'yes', _wn.at(d, 10));
      perform _wn.ok(s, f || '/the_question_stands', case l when 'book' then (_wn.live(e)).id is not null
                       when 'cold_first' then (_wn.thread(e)).answer = 'yes' when 'not_int' then (_wn.thread(e)).closed_reason = 'whatsapp_not_interested'
                       when 'stop' then (_wn.thread(e)).opted_out_at is not null else (_wn.thread(e)).chat_pending_at is not null end, _wn.last_reply(e));
      raise exception using errcode = 'WN003';
    exception when sqlstate 'WN003' then null; end;
    -- a second one that settles nothing: the question again (the chat's own goes to the chat)
    q := _wn.item(e, hmm, _wn.at(d, 10));
    perform _wn.ok(s, f || '/second', case l when 'chat_q' then (_wn.thread(e)).chat_pending_at is not null
        when 'cold_first' then _wn.last_reply(e) = 'nat_call' else _wn.last_reply(e) = k and _wn.all_replies(e) = x + 1 end
      and (_wn.live(e)).id is null and (_wn.thread(e)).answer is null and (_wn.thread(e)).opted_out_at is null, q::text || _wn.last_reply(e));
    perform _wn.quiet();
  end loop;
  -- with nothing asked it goes to the chat, as before; in a burst it is part of it
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33g', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.put(_wn.tid(e), 'nat_ack', _wn.at(d, 5));
  q := _wn.item(e, hmm, _wn.at(d, 8));
  perform _wn.ok(s, 'N59/no_question', (_wn.thread(e)).chat_pending_at is not null and _wn.waits(e) = 1, q::text);
  q := _wn.item(e, hmm, _wn.sec(d, 8, 2)); perform _wn.ok(s, 'N59/burst', _wn.waits(e) = 2, q::text);
  perform _wn.quiet();
  -- two applications: it belongs to the one that asked
  d := d + 4; n := n + 1;
  a := _wn.warm('wn-s33h', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.titled(a, 'Sales Associate');
  b := _wn.second(a, 'wn-s33hb', 'Support Associate', _wn.at(d, 1)); perform _wn.put(_wn.tid(b), 'bkask_' || _wn.s12(_wn.ist(d + 1, '17:00')), _wn.at(d, 5));
  q := _wn.item(a, hmm, _wn.at(d, 8));
  perform _wn.ok(s, 'N59/two_roles', _wn.replies(a, 'nat_role') + _wn.replies(b, 'nat_role') = 0 and _wn.all_replies(b) = 1, q::text);
  q := _wn.say(a, 'yes', _wn.at(d, 9));
  perform _wn.ok(s, 'N59/two_roles_then_yes', (_wn.live(b)).id is not null and (_wn.live(a)).id is null, q::text);
  perform _wn.quiet();

  -- N60: "tomorrow 5 pm", then "ok" two seconds later: one question
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33i', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
  it := jsonb_build_object('text', t5, 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00'))));
  perform _wn.item(e, it, _wn.at(d, 5)); q := _wn.say(e, 'ok', _wn.sec(d, 5, 2)); f := _wn.last_reply(e);
  perform _wn.ok(s, 'N60/one_question', f like 'bkask%' and _wn.all_replies(e) = 1 and (_wn.live(e)).id is null, q::text);
  perform _wn.send_all(_wn.sec(d, 5, 4));
  begin
    q := _wn.say(e, 'haan', _wn.sec(d, 5, 20));
    perform _wn.ok(s, 'N60/then_haan_books', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00') and _wn.replies_like(e, 'bkok') = 1, q::text);
    raise exception using errcode = 'WN003';
  exception when sqlstate 'WN003' then null; end;
  q := _wn.item(e, it, _wn.sec(d, 5, 30));
  perform _wn.ok(s, 'N64/the_same_time_typed_again', _wn.all_replies(e) = 2 and (_wn.live(e)).id is null, q::text);
  q := _wn.item(e, it || jsonb_build_object('book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '18:00')))), _wn.sec(d, 5, 40));
  perform _wn.ok(s, 'N60/another_time_is_asked', _wn.all_replies(e) = 3 and _wn.last_reply(e) <> f, q::text);
  perform _wn.quiet();
  -- a minute later it goes again; a thumbs up counts the same way
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33j', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
  perform _wn.put(_wn.tid(e), 'bkask_' || _wn.s12(_wn.ist(d + 1, '17:00')), _wn.at(d, 5));
  q := _wn.say(e, 'thumb', _wn.sec(d, 5, 20)); perform _wn.ok(s, 'N64/thumb_at_once', _wn.all_replies(e) = 2 and _wn.last_reply(e) like 'bkask%' and (_wn.live(e)).id is null, q::text);
  perform _wn.send_all(_wn.sec(d, 5, 21)); q := _wn.say(e, 'yes', _wn.sec(d, 5, 40));
  perform _wn.ok(s, 'N64/yes_after_the_thumb', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00') and _wn.appts(e) = 1, q::text);
  perform _wn.quiet();
  -- the call is over: "call me now", "thursday 11 am" together get one line
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33k', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 3) where id = e;
  perform _wn.say(e, 'now', _wn.at(d, 5)); perform _wn.item(e, it, _wn.sec(d, 5, 3));
  perform _wn.ok(s, 'N60/done_once', _wn.replies(e, 'nat_done') = 1 and _wn.all_replies(e) = 1);
  -- a tap in between is answered, whatever was said before
  q := _wn.tap_btn(e, 'tomorrow', _wn.sec(d, 5, 9)); perform _wn.ok(s, 'N60/not_for_a_tap', _wn.replies(e, 'nat_done') = 2, q::text);
  perform _wn.quiet();
  -- never the STOP question; and never when something was done
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33n', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'stopish', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5)); q := _wn.say(e, 'ok', _wn.sec(d, 5, 10));
  perform _wn.ok(s, 'N60/stop_goes_again', _wn.replies(e, 'confirm_stop') = 2 and (_wn.thread(e)).opted_out_at is null, q::text);
  perform _wn.quiet();
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33o', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'tomorrow', _wn.at(d, 5)); q := _wn.say(e, 'tomorrow', _wn.sec(d, 5, 10));
  perform _wn.ok(s, 'N60/an_action_is_told', (_wn.thread(e)).deferrals = 2 and _wn.replies(e, 'tomorrow') = 2, q::text);
  perform _wn.quiet();
  -- a "no" asked anew after a booking is held by its own message: it goes
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33p', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'no', _wn.at(d, 5)); perform _wn.send_all(_wn.at(d, 5));
  perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'candidate_voice', _wn.sec(d, 5, 20));
  q := _wn.say(e, 'no', _wn.sec(d, 5, 40));
  perform _wn.ok(s, 'N60/asked_anew_is_held', _wn.replies(e, 'confirm_no') = 2 and _wn.gate(e, _wn.ist(d + 1, '17:00'), 'scheduled') = 'wa_confirm', q::text);
  perform _wn.quiet();
  -- the switch off: twice, as today
  d := d + 4; n := n + 1;
  e := _wn.warm('wn-s33q', '33' || (100 + n), _wn.at(d, 0)); perform _wn.on(false); perform _wn.book(true);
  it := jsonb_build_object('text', t5, 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00'))));
  perform _wn.item(e, it, _wn.at(d, 5)); perform _wn.item(e, it, _wn.sec(d, 5, 10));
  perform _wn.ok(s, 'N60/off_as_today', _wn.replies_like(e, 'bkask') = 2);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S34 (N27, 0268) a closed-out person rang in (0256) and somebody else answered for them ("wrong person"): their cycle is
-- open, but nobody dials it and the chat offers nothing. Not held, it is a round they can have a call on: S39
-- ═════════════════════════════════════════════════════════════════════
-- The cycle of p_eng ends without an answer and the person rings in: cycle 2, as open_phone_inbound_cycle leaves it.
-- p_held: the one who rang said that the candidate is not there (phone_inbound_marker_hold).
create function _wn.rings_in(p_eng uuid, p_at timestamptz, p_held boolean default false) returns uuid language plpgsql as $$
declare v uuid; a uuid;
begin
  update screening_v2.phone_engagements set state = 'dialing' where id = p_eng;
  update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = p_at - interval '1 minute' where id = p_eng;
  v := _wn.eng(_wn.link_of(p_eng), 'eligible', 2);
  update screening_v2.phone_engagements set inbound_only = true, state_reason = 'inbound_waiting', no_answer_limit = 1, created_at = p_at where id = v;
  if p_held then
    a := _wn.attempt(v, p_at, 'ended', 'wrong_number', true);
    update screening_v2.phone_call_attempts set kind = 'inbound', inbound_note = 'wrong_person' where id = a;
  end if;
  return v;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S34_N27_rang_in'; e uuid; b uuid; v uuid; d integer := 1500; n integer := 0; f text; l text; m text; w text;
        q jsonb; r jsonb; i jsonb; it jsonb; x integer; c screening_v2.phone_engagements%rowtype; wish boolean;
        slot text;
begin
  foreach m in array array['both', 'none'] loop
    foreach l in array array['warm', 'cold_yes', 'cold_none'] loop
      d := d + 4; n := n + 1; slot := _wn.s12(_wn.ist(d + 1, '17:00'));
      e := case l when 'warm' then _wn.warm('wn-s34a' || n, '34' || (100 + n), _wn.at(d, 0)) else _wn.cold('wn-s34a' || n, '34' || (100 + n), _wn.at(d, 0)) end;
      perform _wn.on(true); perform _wn.tap(m = 'both'); perform _wn.book(m = 'both');
      if l = 'cold_yes' then update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 1), answer_source = 'button' where id = _wn.tid(e); end if;
      v := _wn.rings_in(e, _wn.at(d, 5), true);
      perform _wn.put(_wn.tid(e), 'chat', _wn.at(d, 6), 'The working hours are 10 AM to 7 PM.');
      foreach w in array array['yes', 'haan', 'want', 'now', 'tomorrow', '5pm', 'late', 'b:yes', 'b:tap', 'b:tomorrow', 'b:later', 'b:keep', 'b:at', 'b:pick', 'b:times'] loop
        r := null; f := concat_ws('/', m, l, w); wish := w in ('yes', 'haan', 'want', 'now', 'b:yes', 'b:tap');
        it := case w when '5pm' then jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', slot))
                     when 'late' then '{"text":"call me at 11 pm","class":"other","nat":{"v":1},"book":{"kind":"refused","why":"out_of_hours"}}'
                     when 'b:tap' then '{"choice":"yes","tap":true}'
                     when 'b:at' then jsonb_build_object('choice', 'at', 'book_slot', slot)
                     when 'b:pick' then jsonb_build_object('choice', 'pick', 'book_slot', slot)
                     else case when w like 'b:%' then jsonb_build_object('choice', substr(w, 3)) else _wn.word(w) end end;
        begin
          x := _wn.all_replies(e);
          if w like 'b:%' then q := _wn.tap_btn(e, it ->> 'choice', _wn.at(d, 10), it || jsonb_build_object('label', w)); else q := _wn.item(e, it, _wn.at(d, 10)); end if;
          select * into c from screening_v2.phone_engagements where id = v;
          r := jsonb_build_object('n', _wn.all_replies(e) - x, 'last', _wn.last_reply(e), 'marked', c.inbound_only, 'state', c.state,
                 'next', c.next_eligible_at, 'booked', (_wn.live(v)).id is not null, 'dial', _wn.dialable(v, _wn.at(d, 11)),
                 'team', (_wn.thread(e)).needs_team, 'late', (_wn.thread(e)).late_yes_at is not null, 'tap', (_wn.thread(e)).tap_at, 'q', q);
          raise exception using errcode = 'WN034';
        exception when sqlstate 'WN034' then null; end;
        perform _wn.ok(s, f || '/still_marked', (r ->> 'marked')::boolean, r::text);
        perform _wn.ok(s, f || '/one_true_closed_text', (r ->> 'n')::integer = 1
          and r ->> 'last' = case when l = 'cold_none' and wish then 'late_yes' else 'nat_none' end, r::text);
        perform _wn.ok(s, f || '/nothing_moved', r ->> 'state' = 'eligible' and not (r ->> 'booked')::boolean and not (r ->> 'dial')::boolean
          and r ->> 'tap' is null and (r ->> 'team')::boolean and (l <> 'cold_none' or (r ->> 'late')::boolean = wish), r::text);
      end loop;

      -- "when will you call": the model is told that no call is planned, and what it may offer is refused
      begin
      q := _wn.item(e, '{"text":"when will you call","class":"other","nat":{"v":1}}', _wn.at(d, 12));
      i := _wn.claim(_wn.at(d, 13)) -> 'items' -> 0;
      perform _wn.ok(s, m || '/' || l || '/when/the_model_is_told', i ->> 'call' = 'ended' and not (i ->> 'ask')::boolean, concat_ws(' ', i ->> 'call', i ->> 'ask'));
      begin
        r := _wn.settle(i, 'tap', '{"kind":"reply","text":"Shall I call you now?"}', _wn.at(d, 13));
        perform _wn.ok(s, m || '/' || l || '/when/no_call_button', r ->> 'status' = 'no_offer', r::text);
        x := _wn.all_replies(e);
        r := _wn.settle(i, 'book', jsonb_build_object('kind', 'at', 'arg', slot), _wn.at(d, 13));
        perform _wn.ok(s, m || '/' || l || '/when/no_time_question', r ->> 'status' = 'ok' and _wn.all_replies(e) = x + 1 and _wn.last_reply(e) = 'nat_none'
          and _wn.waits(e) = 0 and (_wn.thread(e)).chat_pending_at is null, r::text || _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;

        raise exception using errcode = 'WN035';   -- the message is answered: nothing waits in the queue
      exception when sqlstate 'WN035' then null; end;

      -- an old question about a call or a time, a thumbs up on it, "yes" to it
      foreach w in array array['bkask_' || slot, 'nat_now', 'confirm_tomorrow'] loop
        begin
          perform _wn.put(_wn.tid(e), w, _wn.at(d, 14));
          perform _wn.say(e, 'thumb', _wn.at(d, 15));
          perform _wn.ok(s, concat_ws('/', m, l, w, 'thumb'), _wn.last_reply(e) = 'nat_none' and (_wn.live(v)).id is null, _wn.last_reply(e));
          raise exception using errcode = 'WN034';
        exception when sqlstate 'WN034' then null; end;
        begin
          perform _wn.put(_wn.tid(e), w, _wn.at(d, 14));
          perform _wn.say(e, 'yes', _wn.at(d, 15));
          perform _wn.ok(s, concat_ws('/', m, l, w, 'yes'), _wn.last_reply(e) = case l when 'cold_none' then 'late_yes' else 'nat_none' end
            and (_wn.live(v)).id is null and (_wn.cyc(v)).inbound_only, _wn.last_reply(e));
          raise exception using errcode = 'WN034';
        exception when sqlstate 'WN034' then null; end;
      end loop;

      -- what we said before their calls ended is not what a "yes" of now closes: it is answered
      begin
        update screening_v2.whatsapp_messages set status = 'failed' where thread_id = _wn.tid(e) and created_at > _wn.at(d, 4);
        perform _wn.put(_wn.tid(e), 'nat_ack', _wn.at(d, 3)); x := _wn.all_replies(e);
        perform _wn.say(e, 'yes', _wn.at(d, 15));
        perform _wn.ok(s, m || '/' || l || '/yes_after_our_old_promise', _wn.all_replies(e) = x + 1
          and _wn.last_reply(e) = case l when 'cold_none' then 'late_yes' else 'nat_none' end, _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;

      -- "not interested" and STOP act as ever
      begin
        perform _wn.tap_btn(e, 'no', _wn.at(d, 16));
        perform _wn.ok(s, m || '/' || l || '/not_interested', _wn.last_reply(e) = 'not_interested', _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
      begin
        perform _wn.say(e, 'stop', _wn.at(d, 16));
        perform _wn.ok(s, m || '/' || l || '/stop', (_wn.thread(e)).opted_out_at is not null);
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;

      -- finished, it counts as any other cycle
      begin
        update screening_v2.phone_engagements set state = 'completed', terminal_at = _wn.at(d, 18) where id = v;
        perform _wn.say(e, 'yes', _wn.at(d, 19));
        perform _wn.ok(s, m || '/' || l || '/finished_and_scored', screening_v2.whatsapp_natural_call_state(_wn.link_of(e)) = 'done' and _wn.last_reply(e) = 'nat_done', _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
      begin
        update screening_v2.phone_engagements set state = 'dialing' where id = v;
        update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = _wn.at(d, 18) where id = v;
        perform _wn.ok(s, m || '/' || l || '/finished_unscored', screening_v2.whatsapp_natural_call_state(_wn.link_of(e)) = 'ended');
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;

      -- N57: "no" to the STOP question moves no such cycle and promises nothing
      begin
        perform _wn.say(e, 'stopish', _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
        perform _wn.say(e, 'no', _wn.at(d, 22));
        perform _wn.ok(s, m || '/' || l || '/no_to_stop', _wn.last_reply(e) = 'nat_still' and (_wn.thread(e)).deferred_until is null
          and (_wn.thread(e)).pending_confirm is null, _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
      perform _wn.quiet();
    end loop;
  end loop;

  -- the switch off: 0260 changes nothing for such a cycle
  d := d + 4; e := _wn.warm('wn-s34b', '34200', _wn.at(d, 0)); perform _wn.on(false); perform _wn.tap(true);
  v := _wn.rings_in(e, _wn.at(d, 5)); x := _wn.all_replies(e);
  perform _wn.item(e, _wn.word('yes') - 'nat', _wn.at(d, 10));
  perform _wn.ok(s, 'off/yes_as_today', _wn.all_replies(e) = x and (_wn.cyc(v)).inbound_only);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S35 (N63 to N68) what we say is what the dialler does; answers inside a minute; "no" to the STOP question
-- ═════════════════════════════════════════════════════════════════════
create function _wn.halt(p_at timestamptz) returns void language sql as $$
  update screening_v2.phone_control
     set halted_at = p_at, halt_reason = case when p_at is not null then 'operator_pause' end,
         halt_actor_id = case when p_at is not null then _wn.actor() end where control_key = 'default';
$$;
create function _wn.press(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select _wn.tap_btn(p_eng, 'yes', p_at, '{"tap":true,"label":"Call me now"}');
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S35_true_words'; e uuid; b uuid; c uuid; x uuid; d integer := 2100; n integer := 0; q jsonb; f text; k text; l text; w text;
        m integer; it jsonb;
begin
  -- N63: the five chats where "Calling you now" went out and no call came
  d := d + 4; e := _wn.warm('wn-s35a', '35001', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  q := _wn.press(e, _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30));
  perform _wn.ok(s, 'N63/a_press_that_goes_out', _wn.last_reply(e) = 'tap_calling' and _wn.untrue(e, _wn.at(d, 30)) is null, coalesce(_wn.untrue(e, _wn.at(d, 30)), q::text));
  perform _wn.tap_btn(e, 'tomorrow', _wn.at(d, 31)); perform _wn.send_all(_wn.at(d, 31));
  perform _wn.say(e, 'notint', _wn.at(d, 32)); perform _wn.send_all(_wn.at(d, 32));
  q := _wn.tap_btn(e, 'keep', _wn.at(d, 33));
  perform _wn.ok(s, 'N63/now_tomorrow_not_interested_call_me', _wn.last_reply(e) = 'tomorrow' and _wn.untrue(e, _wn.at(d, 33)) is null, q::text || _wn.last_reply(e));
  perform _wn.quiet();
  d := d + 4; e := _wn.warm('wn-s35b', '35002', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  perform _wn.press(e, _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30)); perform _wn.say(e, 'stopish', _wn.at(d, 31)); perform _wn.send_all(_wn.at(d, 31));
  perform _wn.say(e, 'no', _wn.at(d, 32)); perform _wn.send_all(_wn.at(d, 32));
  q := _wn.tap_btn(e, 'keep', _wn.at(d, 34));
  perform _wn.ok(s, 'N63/now_stop_no_call_me', _wn.last_reply(e) = 'tomorrow' and _wn.untrue(e, _wn.at(d, 34)) is null, q::text || _wn.last_reply(e));
  perform _wn.quiet();
  d := d + 4; e := _wn.warm('wn-s35c', '35003', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
  perform _wn.press(e, _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30)); perform _wn.halt(_wn.at(d, 31));
  q := _wn.press(e, _wn.at(d, 32));
  perform _wn.ok(s, 'N63/halted', _wn.last_reply(e) = 'tap_soon' and _wn.untrue(e, _wn.at(d, 32)) is null, q::text || _wn.last_reply(e));
  perform _wn.halt(null); perform _wn.quiet();
  d := d + 4; e := _wn.warm('wn-s35d', '35004', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.beat(_wn.ist(d, '20:55'));
  perform _wn.press(e, _wn.ist(d, '20:56')); perform _wn.send_all(_wn.ist(d, '20:56')); k := _wn.last_reply(e);
  q := _wn.press(e, _wn.ist(d, '21:01'));
  perform _wn.ok(s, 'N63/after_hours', k = 'tap_calling' and _wn.last_reply(e) = 'tap_out_of_hours' and _wn.untrue(e, _wn.ist(d, '21:01')) is null, q::text || _wn.last_reply(e));
  perform _wn.quiet();
  -- on the phone with us: no text, for this application, another one of the number, and a call they made themselves
  foreach k in array array['dialing', 'in_call', 'reconnecting', 'other_application', 'rang_in'] loop
    d := d + 4; n := n + 1; f := 'N63/' || k;
    e := _wn.warm('wn-s35e' || n, '35' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
    b := case k when 'other_application' then _wn.second(e, 'wn-s35eb', 'Support Associate', _wn.at(d, 1)) when 'rang_in' then _wn.rings_in(e, _wn.at(d, 5)) else e end;
    perform _wn.attempt(b, _wn.at(d, 29), case k when 'dialing' then 'ringing' else 'human' end, null, k <> 'dialing', _wn.at(d, 60));
    update screening_v2.phone_engagements set state = 'dialing' where id = b;
    if k <> 'dialing' then update screening_v2.phone_engagements set state = 'in_call' where id = b; end if;
    if k = 'reconnecting' then update screening_v2.phone_engagements set state = 'reconnecting' where id = b; end if;
    m := _wn.all_replies(e);
    foreach w in array array['press', 'keep', 'yes'] loop
      begin
        q := case w when 'press' then _wn.press(e, _wn.at(d, 30)) else _wn.tap_btn(e, w, _wn.at(d, 30)) end;
        perform _wn.ok(s, f || '/' || w, case when k = 'dialing' then _wn.all_replies(e) = m + 1 and _wn.last_reply(e) = 'tap_calling' else _wn.all_replies(e) = m end,
          q::text || coalesce(_wn.last_reply(e), '-'));
        raise exception using errcode = 'WN003';
      exception when sqlstate 'WN003' then null; end;
    end loop;
    update screening_v2.phone_call_attempts set state = 'ended', lease_expires_at = null, lease_owner = null, ended_at = _wn.at(d, 31) where engagement_id = b;
    update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(d, 31) where id = b;
    perform _wn.quiet();
  end loop;

  -- N64: "tomorrow 5 pm", our question sent one second later, then their answer inside the minute
  foreach k in array array['thumb', 'retype', 'ok_before', 'not_int_haan', 'not_int_ok'] loop
    d := d + 4; n := n + 1; f := 'N64/' || k;
    e := _wn.warm('wn-s35f' || n, '35' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true); perform _wn.tap(true);
    it := jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00'))));
    if k like 'not_int%' then
      perform _wn.say(e, 'notint', _wn.sec(d, 30, 0)); perform _wn.send_all(_wn.sec(d, 30, 1)); m := _wn.all_replies(e);
      q := _wn.say(e, case k when 'not_int_haan' then 'haan' else 'ok' end, _wn.sec(d, 30, 15));
      perform _wn.ok(s, f || '/asked_again', _wn.all_replies(e) = m + 1 and _wn.last_reply(e) = 'confirm_no' and _wn.gate(e, _wn.at(d, 60)) = 'wa_confirm'
        and (_wn.thread(e)).closed_reason is null, q::text);
      perform _wn.quiet(); continue;
    end if;
    perform _wn.item(e, it, _wn.sec(d, 30, 0));
    if k = 'ok_before' then      -- typed before our question was even sent
      q := _wn.say(e, 'ok', _wn.sec(d, 30, 0), _wn.sec(d, 30, 2)); perform _wn.send_all(_wn.sec(d, 30, 3));
      perform _wn.ok(s, f || '/one_question', _wn.all_replies(e) = 1 and (_wn.live(e)).id is null, q::text);
    else
      perform _wn.send_all(_wn.sec(d, 30, 1));
      q := case k when 'thumb' then _wn.say(e, 'thumb', _wn.sec(d, 30, 15)) else _wn.item(e, it, _wn.sec(d, 30, 15)) end;
      perform _wn.ok(s, f || '/answered', _wn.all_replies(e) = 2 and _wn.last_reply(e) like 'bkask%' and (_wn.live(e)).id is null, q::text);   -- N11: nothing booked
      perform _wn.send_all(_wn.sec(d, 30, 16));
    end if;
    q := _wn.say(e, 'yes', _wn.sec(d, 30, 25)); perform _wn.send_all(_wn.sec(d, 30, 26));
    perform _wn.ok(s, f || '/then_yes_books', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00') and _wn.replies_like(e, 'bkok') = 1, q::text);
    perform _wn.say(e, 'yes', _wn.sec(d, 30, 40));
    perform _wn.ok(s, f || '/once', _wn.appts(e) = 1 and _wn.replies_like(e, 'bkok') = 1);
    perform _wn.quiet();
  end loop;
  -- the same time typed again in the first second, the question not sent yet: taken back, and the question stays open
  d := d + 4; e := _wn.warm('wn-s35g', '35030', _wn.at(d, 0)); perform _wn.on(true); perform _wn.book(true);
  it := jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00'))));
  perform _wn.item(e, it, _wn.sec(d, 30, 0)); perform _wn.item(e, it, _wn.sec(d, 30, 1)); perform _wn.send_all(_wn.sec(d, 30, 2));
  perform _wn.ok(s, 'N64/met_whatever_the_words', _wn.all_replies(e) = 1);
  q := _wn.say(e, 'yes', _wn.sec(d, 30, 25));
  perform _wn.ok(s, 'N64/met_then_yes_books', (_wn.live(e)).starts_at = _wn.ist(d + 1, '17:00') and _wn.appts(e) = 1, q::text);
  perform _wn.quiet();

  -- N65: "no" to the STOP question asked by either bot: every unbooked call to the number waits for the next calling day
  foreach l in array array['christy', 'lexy_no', 'lexy_button'] loop
    d := d + 6; n := n + 1; f := 'N65/' || l;
    e := _wn.warm('wn-s35h' || n, '35' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); perform _wn.titled(e, 'Sales Associate');
    b := _wn.second(e, 'wn-s35hb' || n, 'Support Associate', _wn.at(d, 1)); delete from screening_v2.whatsapp_messages where thread_id = _wn.tid(b);
    delete from screening_v2.whatsapp_threads where id = _wn.tid(b);      -- no WhatsApp thread at all
    c := _wn.second(e, 'wn-s35hc' || n, 'Team Lead', _wn.at(d, 1)); perform _wn.booked(c, _wn.ist(d, '17:00'), 'candidate_voice', _wn.at(d, 5));
    x := case when l = 'christy' then e else _wn.lexy('wn-s35hx' || n, 'x', _wn.at(d, 10), e) end;
    perform _wn.item(x, _wn.word('stopish') || jsonb_build_object('thread_hint', _wn.tid(x)), _wn.at(d, 22)); perform _wn.send_all(_wn.at(d, 22));
    perform _wn.ok(s, f || '/held', _wn.gate(e, _wn.at(d, 23)) = 'wa_confirm' and _wn.gate(b, _wn.at(d, 23)) = 'wa_confirm', _wn.gate(b, _wn.at(d, 23)));
    if l = 'lexy_button' then q := _wn.tap_btn(x, 'later', _wn.at(d, 24)); else q := _wn.say(x, 'no', _wn.at(d, 24)); end if;
    perform _wn.send_all(_wn.at(d, 24));
    perform _wn.ok(s, f || '/closed', (_wn.thread(x)).pending_confirm is null and (_wn.thread(x)).not_stop_at = _wn.at(d, 24), q::text);
    foreach k in array array['asked', 'no_thread'] loop
      m := case k when 'asked' then 1 else 2 end;
      perform _wn.ok(s, f || '/' || k || '/not_the_same_day', _wn.gate(case m when 1 then e else b end, _wn.at(d, 25)) = 'wa_deferred'
        and _wn.gate(case m when 1 then e else b end, _wn.ist(d, '20:50')) = 'wa_deferred'
        and _wn.dial(case m when 1 then e else b end, 'initial', _wn.at(d, 25)) <> 'ok'
        and not screening_v2.phone_due_row_dialable(case m when 1 then e else b end, _wn.at(d, 25)), _wn.gate(case m when 1 then e else b end, _wn.at(d, 25)));
      perform _wn.ok(s, f || '/' || k || '/next_day', _wn.gate(case m when 1 then e else b end, _wn.at(d + 1, 60)) not in ('wa_deferred', 'wa_confirm'), _wn.gate(case m when 1 then e else b end, _wn.at(d + 1, 60)));
    end loop;
    perform _wn.ok(s, f || '/booking_keeps_its_time', _wn.gate(c, _wn.ist(d, '17:00'), 'scheduled') = 'ok', _wn.gate(c, _wn.ist(d, '17:00'), 'scheduled'));
    -- what we answer about it is true
    q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', 'keep', 'label', 'Call me', 'thread_hint', _wn.tid(e), 'nat', '{"v":1}'::jsonb), _wn.at(d, 27));
    perform _wn.ok(s, f || '/call_me_says_tomorrow', _wn.last_reply(e) = 'tomorrow' and _wn.untrue(e, _wn.at(d, 27)) is null, q::text || _wn.last_reply(e));
    -- they ask for a call after that "no": it goes, for that application only
    q := _wn.press(e, _wn.at(d, 30));
    perform _wn.ok(s, f || '/a_press_after_it_goes', _wn.last_reply(e) = 'tap_calling' and _wn.dial(e, 'initial', _wn.at(d, 30)) = 'ok' and _wn.gate(b, _wn.at(d, 30)) = 'wa_deferred', q::text || _wn.dial(e, 'initial', _wn.at(d, 30)));
    -- the switch goes off: they were told tomorrow, so it stays tomorrow for the others
    perform _wn.on(false);
    perform _wn.ok(s, f || '/switch_off_keeps_it', _wn.gate(b, _wn.at(d, 40)) = 'wa_deferred');
    perform _wn.quiet();
  end loop;
  -- a cold one never asked, cold WhatsApp not in force; and a cold question still open: a yes to it after the "no" frees it
  d := d + 6; e := _wn.warm('wn-s35i', '35050', _wn.at(d, 0)); perform _wn.on(true); perform _wn.titled(e, 'Sales Associate');
  c := _wn.second(e, 'wn-s35ic', 'Cold Role', _wn.at(d, 1), 'cold'); delete from screening_v2.whatsapp_messages where thread_id = _wn.tid(c); delete from screening_v2.whatsapp_threads where id = _wn.tid(c);
  update screening_v2.whatsapp_control set cold_first_on_at = null, tests_first_on_at = null where control_key = 'default';
  k := _wn.gate(c, _wn.at(d, 20));
  perform _wn.say(e, 'stopish', _wn.at(d, 22)); perform _wn.send_all(_wn.at(d, 22)); perform _wn.say(e, 'no', _wn.at(d, 24)); perform _wn.send_all(_wn.at(d, 24));
  perform _wn.ok(s, 'N65/cold_never_asked', k = 'ok' and _wn.gate(c, _wn.at(d, 25)) = 'wa_deferred' and _wn.gate(c, _wn.at(d + 1, 60)) = 'ok', k || '/' || _wn.gate(c, _wn.at(d, 25)));
  perform _wn.quiet();
  d := d + 6; e := _wn.cold('wn-s35j', '35051', _wn.at(d, 0)); perform _wn.on(true);
  perform _wn.say(e, 'stopish', _wn.at(d, 22)); perform _wn.send_all(_wn.at(d, 22)); perform _wn.say(e, 'no', _wn.at(d, 24)); perform _wn.send_all(_wn.at(d, 24));
  k := _wn.gate(e, _wn.at(d, 25)); q := _wn.tap_btn(e, 'yes', _wn.at(d, 26)); perform _wn.send_all(_wn.at(d, 26));
  perform _wn.ok(s, 'N65/cold_yes_after_it', k <> 'ok' and (_wn.thread(e)).answer = 'yes' and _wn.gate(e, _wn.at(d, 27)) = 'ok' and _wn.untrue(e, _wn.at(d, 27)) is null, k || q::text || _wn.gate(e, _wn.at(d, 27)));
  perform _wn.quiet();

  -- N66: the question is the newest message on their phone, a booking or a new cycle came between: "yes" is about it
  foreach l in array array['team_booking', 'new_cycle'] loop
    foreach w in array array['yes', 'haan', 'ok', 'thumb'] loop
      d := d + 4; n := n + 1; f := concat_ws('/', 'N66', l, w);
      e := _wn.warm('wn-s35k' || n, '35' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
      perform _wn.say(e, 'notint', _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30));
      if l = 'team_booking' then perform _wn.booked(e, _wn.ist(d + 1, '17:00'), 'hr_manual', _wn.at(d, 60)); b := e;
      else
        update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(d, 60) where id = e;
        b := _wn.eng(_wn.link_of(e), 'eligible', 2); update screening_v2.phone_engagements set created_at = _wn.at(d, 60) where id = b;
      end if;
      k := case l when 'team_booking' then 'scheduled' else 'initial' end;
      m := _wn.replies(b, 'confirm_no');
      perform _wn.ok(s, f || '/free_until_they_answer', _wn.gate(b, _wn.ist(d + 1, '17:00'), k) <> 'wa_confirm', _wn.gate(b, _wn.ist(d + 1, '17:00'), k));
      q := _wn.say(b, w, _wn.at(d, 70)); perform _wn.send_all(_wn.at(d, 70));
      perform _wn.ok(s, f || '/asked_again', _wn.replies(b, 'confirm_no') = m + 1 and _wn.last_reply(b) = 'confirm_no', q::text || _wn.last_reply(b));
      if w <> 'thumb' then
        perform _wn.ok(s, f || '/held', _wn.gate(b, _wn.ist(d + 1, '17:00'), k) = 'wa_confirm' and _wn.dial(b, k, _wn.ist(d + 1, '17:00')) = 'wa_confirm', _wn.dial(b, k, _wn.ist(d + 1, '17:00')));
        q := _wn.say(b, 'yes', _wn.at(d, 75));
        -- a call the team booked is not cancelled by "Not interested" today (0216); the team is told
        perform _wn.ok(s, f || '/a_plain_yes_then_closes', (_wn.thread(b)).answer = 'no'
          and case l when 'team_booking' then (_wn.thread(b)).needs_team else _wn.dial(b, k, _wn.ist(d + 1, '17:00')) <> 'ok' end, q::text);
      else
        perform _wn.ok(s, f || '/closes_nothing', (_wn.thread(b)).answer is distinct from 'no' and (_wn.cyc(b)).terminal_at is null);
      end if;
      perform _wn.quiet();
    end loop;
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S36 (N76) switched off while "Are you not interested?" is open: a typed yes frees no warm call
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S36_N76_yes_while_off'; e uuid; d integer := 2600; n integer := 0; q jsonb; m text; w text; f text; v integer; x integer; it jsonb;
begin
  -- off: the switch of the database; api: the API sends no `nat` any more, our own switch still on
  foreach m in array array['off', 'off_no_nat', 'api'] loop
    foreach w in array array['yes', 'haan', 'ok', 'interested'] loop
      d := d + 4; n := n + 1; f := m || '/' || w;
      e := _wn.warm('wn-s36a' || n, '36' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true);
      perform _wn.say(e, 'no', _wn.at(d, 2)); perform _wn.send_all(_wn.at(d, 2));
      if m <> 'api' then
        select version into v from screening_v2.whatsapp_control where control_key = 'default';
        perform screening_v2.set_whatsapp_natural_switch(false, v, _wn.actor(), _wn.at(d, 4));
      end if;
      perform _wn.ok(s, f || '/held_before', _wn.gate(e, _wn.at(d, 5)) = 'wa_confirm', _wn.gate(e, _wn.at(d, 5)));
      x := _wn.all_replies(e);
      it := case w when 'interested' then '{"text":"I am interested","class":"yes","nat":{"v":1,"ans":"want"}}'::jsonb else _wn.word(w) end;
      q := _wn.item(e, case m when 'off' then it else it - 'nat' end, _wn.at(d, 5));
      perform _wn.ok(s, f || '/still_held', _wn.gate(e, _wn.at(d, 65)) = 'wa_confirm' and _wn.dial(e, 'initial', _wn.at(d, 65)) = 'wa_confirm'
        and not screening_v2.phone_due_row_dialable(e, _wn.at(d + 3, 65)) and (_wn.thread(e)).pending_confirm = 'no', q::text || _wn.gate(e, _wn.at(d, 65)));
      perform _wn.ok(s, f || '/the_team_sees_it', (_wn.thread(e)).needs_team and _wn.all_replies(e) = x and (_wn.cyc(e)).terminal_at is null);
      -- "Call me" frees it: in words, or the button
      begin
        q := _wn.item(e, case m when 'off' then _wn.word('want') else _wn.word('want') - 'nat' end, _wn.at(d, 70));
        perform _wn.ok(s, f || '/call_me_in_words', _wn.gate(e, _wn.at(d, 135)) = 'ok' and (_wn.thread(e)).pending_confirm is null, q::text || _wn.gate(e, _wn.at(d, 135)));
        raise exception using errcode = 'WN036';
      exception when sqlstate 'WN036' then null; end;
      begin
        q := _wn.item(e, _wn.word('now') - 'nat', _wn.at(d, 70));
        perform _wn.ok(s, f || '/call_me_now_in_words', _wn.dial(e, 'initial', _wn.at(d, 71)) = 'ok', q::text || _wn.dial(e, 'initial', _wn.at(d, 71)));
        raise exception using errcode = 'WN036';
      exception when sqlstate 'WN036' then null; end;
      begin
        q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', 'keep', 'label', 'Call me', 'thread_hint', _wn.tid(e)), _wn.at(d, 70));
        perform _wn.ok(s, f || '/call_me_button', _wn.gate(e, _wn.at(d, 135)) = 'ok', q::text || _wn.gate(e, _wn.at(d, 135)));
        raise exception using errcode = 'WN036';
      exception when sqlstate 'WN036' then null; end;
      begin
        q := _wn.item(e, jsonb_build_object('kind', 'button', 'choice', 'no', 'label', 'Not interested', 'thread_hint', _wn.tid(e)), _wn.at(d, 70));
        perform _wn.ok(s, f || '/not_interested_button_closes', (_wn.thread(e)).answer = 'no' and (_wn.cyc(e)).terminal_at is not null, q::text);
        raise exception using errcode = 'WN036';
      exception when sqlstate 'WN036' then null; end;
      perform _wn.quiet();
    end loop;
  end loop;
  -- nothing of ours holds it: a typed yes is as today
  d := d + 4; e := _wn.warm('wn-s36b', '36200', _wn.at(d, 0)); perform _wn.on(false);
  q := _wn.item(e, _wn.word('yes') - 'nat', _wn.at(d, 5));
  perform _wn.ok(s, 'not_held/as_today', q -> 'actions' ? 'ack' and not (_wn.thread(e)).needs_team and _wn.gate(e, _wn.at(d, 65)) = 'ok', q::text);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S37 (N82 to N86) the third review: a press from before the "no", a press after it, a dropped call during a halt,
-- another application called today, a time typed during the call
-- ═════════════════════════════════════════════════════════════════════
call _wn.count_rows();
do $$
declare s constant text := 'S37_third_review'; e uuid; b uuid; d integer := 3000; n integer := 0; q jsonb; f text; k text; l text; m integer; i integer; t timestamptz; it jsonb; r jsonb;
begin
  -- N82: pressed (or typed, or a late Yes to the first question) before the "no", handled after it: nothing goes out today
  foreach l in array array['same', 'other', 'before_question'] loop
    foreach k in array array['press', 'now', 'tomorrow', 'at', 'cold_yes', 'cold_yes_typed'] loop
      foreach i in array array[1, 5, 60] loop
        continue when k like 'cold%' and l <> 'other';
        d := d + 4; n := n + 1; f := concat_ws('/', 'N82', l, k, i);
        e := _wn.warm('wn-s37a' || n, '37' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); b := e;
        if l = 'other' then perform _wn.titled(e, 'Sales Associate'); b := _wn.second(e, 'wn-s37ab' || n, 'Support Associate', _wn.at(d, 1), case when k like 'cold%' then 'cold' else 'warm' end); end if;
        perform _wn.item(e, _wn.word('stopish') || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d, 22)); perform _wn.send_all(_wn.at(d, 22));
        perform _wn.say(e, 'no', _wn.at(d, 24)); perform _wn.send_all(_wn.at(d, 24));
        t := case when l = 'before_question' then _wn.at(d, 21) else _wn.at(d, 24) end - make_interval(secs => i);
        it := case k when 'press' then '{"kind":"button","choice":"yes","tap":true,"label":"Call me now"}'
                     when 'at' then jsonb_build_object('kind', 'button', 'choice', 'at', 'label', '5 pm', 'book_slot', _wn.s12(_wn.ist(d, '17:00')))
                     when 'cold_yes' then '{"kind":"button","choice":"yes","label":"Yes"}'
                     when 'cold_yes_typed' then _wn.word('yes') else _wn.word(k) end || jsonb_build_object('thread_hint', _wn.tid(b), 'nat', coalesce(_wn.word(k) -> 'nat', '{"v":1}'));
        m := _wn.all_replies(b); q := _wn.item(b, it, t, _wn.sec(d, 24, 5));
        perform _wn.ok(s, f || '/not_called_today', _wn.dial(b, 'initial', _wn.at(d, 26)) <> 'ok' and _wn.dial(b, 'initial', _wn.ist(d, '20:50')) <> 'ok'
          and _wn.gate(b, _wn.ist(d, '17:00')) <> 'ok' and _wn.appts(b) = 0, q::text || _wn.dial(b, 'initial', _wn.at(d, 26)));
        perform _wn.ok(s, f || '/nothing_promised', _wn.last_reply(b) is distinct from 'tap_calling' and (_wn.all_replies(b) = m or _wn.untrue(b, _wn.at(d, 26)) is null), _wn.last_reply(b));
        perform _wn.quiet();
      end loop;
    end loop;
  end loop;

  -- N83: pressed, "don't call me", "no", pressed again inside the ten minutes of the first press: a new request
  foreach l in array array['same', 'other'] loop
    foreach k in array array['press', 'now'] loop
      foreach i in array array[24, 26, 28, 33] loop
        d := d + 4; n := n + 1; f := concat_ws('/', 'N83', l, k, i);
        e := _wn.warm('wn-s37b' || n, '37' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); b := e;
        if l = 'other' then perform _wn.titled(e, 'Sales Associate'); b := _wn.second(e, 'wn-s37bb' || n, 'Support Associate', _wn.at(d, 1)); end if;
        perform _wn.press(b, _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20));
        perform _wn.item(e, _wn.word('stopish') || jsonb_build_object('thread_hint', _wn.tid(e)), _wn.at(d, 21)); perform _wn.send_all(_wn.at(d, 21));
        perform _wn.say(e, 'no', _wn.at(d, 23)); perform _wn.send_all(_wn.at(d, 23));
        perform _wn.ok(s, f || '/waits', _wn.dial(b, 'initial', _wn.at(d, 23)) = 'wa_deferred', _wn.dial(b, 'initial', _wn.at(d, 23)));
        t := _wn.at(d, i);
        q := case k when 'press' then _wn.press(b, t) else _wn.item(b, _wn.word('now') || jsonb_build_object('thread_hint', _wn.tid(b)), t) end;
        if l = 'other' and k = 'now' then      -- typed, with two applications: which one, then what is true for it; the button calls
          perform _wn.ok(s, f || '/asks_which', q -> 'actions' ? 'nat_role', q::text); perform _wn.send_all(t);
          t := t + interval '1 minute'; q := _wn.say(b, 'Support Associate', t);
          perform _wn.ok(s, f || '/true_for_that_one', _wn.last_reply(b) = 'tomorrow' and _wn.dial(b, 'initial', t) = 'wa_deferred' and _wn.untrue(b, t) is null, q::text || _wn.last_reply(b));
          perform _wn.send_all(t); t := t + interval '1 minute'; q := _wn.press(b, t);
        end if;
        perform _wn.ok(s, f || '/called', q -> 'actions' ? 'tap_stamped' and _wn.last_reply(b) = 'tap_calling' and (_wn.thread(b)).tap_outcome_at = t
          and _wn.dial(b, 'initial', t + interval '1 minute') = 'ok' and _wn.untrue(b, t) is null, q::text || _wn.last_reply(b) || _wn.dial(b, 'initial', t));
        if l = 'other' then perform _wn.ok(s, f || '/the_other_one_waits', _wn.gate(e, _wn.ist(d, '20:50')) = 'wa_deferred'); end if;
        perform _wn.send_all(t); q := _wn.press(b, t + interval '1 minute');
        perform _wn.ok(s, f || '/twice_is_the_same_one', q -> 'actions' ? 'tap_again' and (_wn.thread(b)).tap_outcome_at = t, q::text);
        perform _wn.quiet();
      end loop;
    end loop;
  end loop;

  -- N84: the line dropped and nobody can call back (a halt, or after hours): an answer, never silence for days
  foreach l in array array['reconnecting', 'in_call'] loop
    foreach k in array array['press', 'now', 'keep', 'yes_button', 'yes', 'ok'] loop
      foreach i in array array[4, 20, 1440, 2880, 725] loop
        continue when l = 'in_call' and i = 4;
        d := d + 6; n := n + 1; f := concat_ws('/', 'N84', l, k, i);
        e := _wn.warm('wn-s37c' || n, '37' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
        perform _wn.attempt(e, _wn.at(d, 28), 'ended', 'disconnected', true); update screening_v2.phone_call_attempts set ended_at = _wn.at(d, 30) where engagement_id = e;
        update screening_v2.phone_engagements set state = 'dialing' where id = e; update screening_v2.phone_engagements set state = 'in_call' where id = e;
        if l = 'reconnecting' then update screening_v2.phone_engagements set state = 'reconnecting' where id = e; end if;
        if i <> 725 then perform _wn.halt(_wn.at(d, 31)); end if;
        t := _wn.at(d, 30 + i); m := _wn.all_replies(e); update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e);
        q := case k when 'press' then _wn.press(e, t) when 'keep' then _wn.tap_btn(e, 'keep', t, '{"label":"Call me"}') when 'yes_button' then _wn.tap_btn(e, 'yes', t) else _wn.say(e, k, t) end;
        if i = 4 then
          perform _wn.ok(s, f || '/just_dropped_is_quiet', _wn.all_replies(e) = m, q::text || coalesce(_wn.last_reply(e), '-'));
        else
          perform _wn.ok(s, f || '/answered', _wn.all_replies(e) = m + 1 and _wn.last_reply(e) = case when i = 725 then 'tap_out_of_hours' else 'tap_soon' end
            and _wn.untrue(e, t) is null, q::text || coalesce(_wn.last_reply(e), '-') || coalesce(_wn.untrue(e, t), ''));
        end if;
        perform _wn.halt(null); update screening_v2.phone_engagements set state = 'cancelled', terminal_at = t where id = e; perform _wn.quiet();
      end loop;
    end loop;
  end loop;

  -- N85: another application of the number was called once today, so the dialler refuses this one until tomorrow. A call
  -- they ask for is the second of the day, and goes out (0268)
  foreach l in array array['no_press_before', 'pressed_before'] loop
    foreach k in array array['press', 'now', 'keep', 'want', 'yes', 'ok'] loop
      d := d + 4; n := n + 1; f := concat_ws('/', 'N85', l, k);
      e := _wn.warm('wn-s37d' || n, '37' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); perform _wn.titled(e, 'Sales Associate');
      b := _wn.second(e, 'wn-s37db' || n, 'Support Associate', _wn.at(d, 1));
      if l = 'pressed_before' then perform _wn.press(b, _wn.at(d, 20)); perform _wn.send_all(_wn.at(d, 20)); end if;
      perform _wn.attempt(e, _wn.at(d, 21), 'ended', 'no_answer', false);
      perform _wn.ok(s, f || '/refused_all_day', _wn.dial(b, 'initial', _wn.ist(d, '20:50')) = 'candidate_daily_attempt_exists', _wn.dial(b, 'initial', _wn.ist(d, '20:50')));
      m := _wn.all_replies(b);
      q := case k when 'press' then _wn.press(b, _wn.at(d, 27)) when 'keep' then _wn.tap_btn(b, 'keep', _wn.at(d, 27), '{"label":"Call me"}')
                  else _wn.item(b, _wn.word(k) || jsonb_build_object('thread_hint', _wn.tid(b)), _wn.at(d, 27)) end;
      if q -> 'actions' ? 'nat_role' then      -- typed, with two applications: which one, then its answer
        perform _wn.send_all(_wn.at(d, 27)); m := _wn.all_replies(b); q := _wn.say(b, 'Support Associate', _wn.at(d, 27) + interval '20 seconds');
      end if;
      if l = 'pressed_before' and k in ('now', 'want', 'yes', 'ok') then      -- typed after "Calling you now", which stands: no second reply
        perform _wn.ok(s, f || '/quiet', _wn.all_replies(b) = m and _wn.dial(b, 'initial', _wn.at(d, 28)) = 'ok', q::text); perform _wn.quiet(); continue;
      end if;
      perform _wn.ok(s, f || '/second_of_the_day', _wn.all_replies(b) = m + 1 and _wn.untrue(b, _wn.at(d, 27)) is null
        and _wn.last_reply(b) = case when l = 'pressed_before' or k = 'press' then 'tap_calling' when k = 'keep' then 'tap_tomorrow' else 'nat_now' end,
        q::text || coalesce(_wn.last_reply(b), '-') || coalesce(_wn.untrue(b, _wn.at(d, 27)), ''));
      perform _wn.quiet();
    end loop;
  end loop;
  -- ... Christy offers "Shall I call you now?" in the chat after one call of the day, and not after two
  foreach m in array array[1, 2] loop
    d := d + 4; e := _wn.warm('wn-s37e' || m, '3790' || m, _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.titled(e, 'Sales Associate');
    b := _wn.second(e, 'wn-s37eb' || m, 'Support Associate', _wn.at(d, 1));
    for i in 1..m loop perform _wn.attempt(e, _wn.at(d, 20 + i), 'ended', 'no_answer', false); end loop;
    perform _wn.item(b, _wn.word('can you call today?') || jsonb_build_object('thread_hint', _wn.tid(b)), _wn.at(d, 27));
    r := _wn.claim(_wn.at(d, 28)) -> 'items' -> 0;
    q := _wn.settle(r, 'tap', '{"kind":"reply","text":"Shall I call you now?"}', _wn.at(d, 28));
    perform _wn.ok(s, 'N85/offer_in_the_chat/' || m, case m when 1 then q ->> 'status' = 'ok' and (q ->> 'tap')::boolean and _wn.last_reply(b) = 'chat_tap' and _wn.yes_rings(b, _wn.at(d, 28))
      else q ->> 'status' = 'no_offer' and _wn.all_replies(b) = 0 end, q::text || coalesce(_wn.last_reply(b), '-'));
    perform _wn.quiet();
  end loop;

  -- N86: a time typed while they are on the phone: no words, the team sees it
  foreach k in array array['in_call', 'reconnecting', 'dialing', 'rang_in'] loop
    d := d + 4; n := n + 1; f := 'N86/' || k;
    e := _wn.warm('wn-s37f' || n, '37' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
    b := case k when 'rang_in' then _wn.rings_in(e, _wn.at(d, 5)) else e end;
    perform _wn.attempt(b, _wn.at(d, 29), case k when 'dialing' then 'ringing' else 'human' end, null, k <> 'dialing', _wn.at(d, 60));
    update screening_v2.phone_engagements set state = 'dialing' where id = b;
    if k <> 'dialing' then update screening_v2.phone_engagements set state = 'in_call' where id = b; end if;
    if k = 'reconnecting' then update screening_v2.phone_engagements set state = 'reconnecting' where id = b; end if;
    update screening_v2.whatsapp_threads set needs_team = false where id = _wn.tid(e); m := _wn.all_replies(e);
    q := _wn.item(e, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 30));
    perform _wn.ok(s, f, _wn.all_replies(e) = m and (_wn.thread(e)).needs_team and _wn.appts(e) = 0, q::text || coalesce(_wn.last_reply(e), '-'));
    update screening_v2.phone_call_attempts set state = 'ended', lease_expires_at = null, lease_owner = null, ended_at = _wn.at(d, 31) where engagement_id = b;
    update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wn.at(d, 31) where id = b;
    perform _wn.quiet();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S38 (0267) "your phone will ring" only while a call can go out: not under a halt, a one-person test or after 9 PM
-- ═════════════════════════════════════════════════════════════════════
create function _wn.offer(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_chat_settle_tap(_wn.tid(p_eng), p_at - interval '10 seconds', 'reply',
    'Shall I call you now? Tap Call me now and your phone will ring within a couple of minutes.', null, p_at);
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S38_offer_held'; e uuid; x uuid; t uuid; d integer := 2500; n integer := 0; l text; k text; f text; w text; r jsonb; q jsonb;
        h timestamptz; m integer; g uuid;
begin
  foreach l in array array['warm', 'cold'] loop
    foreach k in array array['halted', 'test', 'night'] loop
      d := d + 4; n := n + 1; f := l || '/' || k;
      e := case l when 'warm' then _wn.warm('wn-s38a' || n, '38' || lpad(n::text, 3, '0'), _wn.at(d, 0))
                  else _wn.cold('wn-s38a' || n, '38' || lpad(n::text, 3, '0'), _wn.at(d, 0)) end;
      perform _wn.on(true); perform _wn.tap(true); t := _wn.tid(e);
      if l = 'cold' then
        update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 1), answer_source = 'button' where id = t;
      end if;
      h := case k when 'night' then _wn.ist(d, '21:10') else _wn.at(d, 30) end;
      update screening_v2.whatsapp_threads set last_inbound_at = h - interval '1 minute' where id = t;
      perform _wn.ok(s, f || '/free', screening_v2.whatsapp_tap_offerable(t, _wn.at(d, 20)));
      if k = 'halted' then
        perform _wn.halt(_wn.at(d, 25));
      elsif k = 'test' then
        x := _wn.fx('wn-s38x' || n, '39' || lpad(n::text, 3, '0'));
        insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
        values (_wn.cand_of(x), x, _wn.actor(), 'wn-s38-' || n, h - interval '1 minute', h + interval '10 minutes') returning id into g;
      end if;
      perform _wn.ok(s, f || '/open_but_held', screening_v2.whatsapp_tap_open(t, h) and screening_v2.whatsapp_warm_hold(h)
        and not screening_v2.whatsapp_tap_offerable(t, h));
      m := _wn.all_replies(e);
      r := _wn.offer(e, h);
      perform _wn.ok(s, f || '/held', r = '{"status":"no_offer","reason":"held","tap":false}'::jsonb and _wn.all_replies(e) = m, r::text);
      -- "ok", then "call me" twice, over a minute apart: an answer each time, never "Shall I call you now?"
      w := case k when 'night' then 'tap_out_of_hours' else 'tap_soon' end;
      q := _wn.say(e, 'ok', h); perform _wn.send_all(h);
      for i in 1 .. 2 loop
        m := _wn.all_replies(e);
        q := _wn.say(e, 'want', h + make_interval(secs => 70 * i - 60)); perform _wn.send_all(h + make_interval(secs => 70 * i - 60));
        perform _wn.ok(s, f || '/call_me_' || i, _wn.asked(e, 'nat_now') = 0 and _wn.all_replies(e) = m + 1 and _wn.last_reply(e) = w,
                       q::text || coalesce(_wn.last_reply(e), '-'));
      end loop;
      perform _wn.ok(s, f || '/a_yes_is_not_shortly', screening_v2.whatsapp_yes_reply_code(e, h) = case k when 'night' then 'yes_out_of_hours' else 'yes_soon' end);
      -- the chat turn behind it: nothing right after that line, the line again later
      m := _wn.all_replies(e);
      if k <> 'night' then
        q := to_jsonb(screening_v2.whatsapp_natural_again(t, null, false, h + interval '90 seconds'));
        perform _wn.ok(s, f || '/not_twice', q = '"none"' and _wn.all_replies(e) = m, q::text);
        q := to_jsonb(screening_v2.whatsapp_natural_again(t, null, false, h + interval '150 seconds')); perform _wn.send_all(h + interval '150 seconds');
        perform _wn.ok(s, f || '/again_later', q = '"nat_tap"' and _wn.all_replies(e) = m + 1 and _wn.last_reply(e) = w,
                       q::text || coalesce(_wn.last_reply(e), '-'));
      end if;
      -- a tap on an older button is answered as before
      q := _wn.press(e, h + interval '4 minutes'); perform _wn.send_all(h + interval '4 minutes');
      perform _wn.ok(s, f || '/older_button', _wn.last_reply(e) = w, q::text || coalesce(_wn.last_reply(e), '-'));
      -- the hold over: the offer with its button
      perform _wn.halt(null);
      update screening_v2.phone_test_gates set consumed_at = h + interval '5 minutes' where id = g and consumed_at is null;
      h := case k when 'night' then _wn.ist(d + 1, '09:20') else h + interval '40 minutes' end;
      r := _wn.offer(e, h);
      perform _wn.ok(s, f || '/offered_again', (r ->> 'tap')::boolean and _wn.last_reply(e) = 'chat_tap', r::text);
      perform _wn.ok(s, f || '/a_yes_is_shortly_again', screening_v2.whatsapp_yes_reply_code(e, h) = 'yes_in_hours', screening_v2.whatsapp_yes_reply_code(e, h));
      perform _wn.quiet();
    end loop;
  end loop;
  -- the thread itself is closed for an offer: `off`, held or not
  d := d + 4; e := _wn.warm('wn-s38c', '38900', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); t := _wn.tid(e);
  update screening_v2.whatsapp_threads set last_inbound_at = _wn.at(d - 2, 0) where id = t;
  perform _wn.ok(s, 'window_over', _wn.offer(e, _wn.at(d, 30)) ->> 'reason' = 'off');
  perform _wn.halt(_wn.at(d, 31));
  perform _wn.ok(s, 'window_over_halted', _wn.offer(e, _wn.at(d, 32)) ->> 'reason' = 'off');
  perform _wn.halt(null); perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S39 (0268) their calls are over and they write: a call now, or at a time they choose; rung only after our reply was sent
-- ═════════════════════════════════════════════════════════════════════
-- The cycle ends at p_at after p_dials calls of that day that nobody answered.
create function _wn.over(p_eng uuid, p_at timestamptz, p_dials integer default 1, p_state text default 'abandoned_no_answer') returns void language plpgsql as $$
begin
  for i in 1..p_dials loop
    perform _wn.attempt(p_eng, p_at - make_interval(mins => 5 * i), 'ended', 'no_answer', false);
  end loop;
  update screening_v2.phone_engagements set state = 'dialing' where id = p_eng and state = 'eligible';
  if p_state = 'completed' then update screening_v2.phone_engagements set state = 'in_call' where id = p_eng; end if;
  update screening_v2.phone_engagements set state = p_state, terminal_at = p_at where id = p_eng;
end;
$$;
create function _wn.newest(p_eng uuid) returns screening_v2.phone_engagements language sql stable as $$
  select e.* from screening_v2.phone_engagements e where e.application_link_id = (select _wn.link_of(p_eng))
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
$$;
-- What admission says now, of the kind this round would be dialled with.
create function _wn.rings(p_eng uuid, p_at timestamptz) returns text language sql as $$
  select case when (n).terminal_at is not null then 'closed'
              else _wn.dial_now((n).id, case when (_wn.live((n).id)).id is not null then 'scheduled' else 'initial' end, p_at) end
    from (select _wn.newest(p_eng) as n) x;
$$;
create function _wn.listed_due(p_eng uuid, p_at timestamptz) returns boolean language sql as $$
  select (_wn.newest(p_eng)).id = any (_wn.due(p_at, 50));
$$;
-- Everything the checks of a case read, in one line.
create function _wn.now_is(p_eng uuid, p_at timestamptz) returns jsonb language sql as $$
  select jsonb_build_object('cycle', (n).cycle_number, 'state', (n).state, 'why', (n).state_reason, 'marked', (n).inbound_only,
                            'last', _wn.last_reply(p_eng), 'rings', _wn.rings(p_eng, p_at), 'due', _wn.listed_due(p_eng, p_at),
                            'booked', (_wn.live((n).id)).starts_at, 'team', (_wn.thread(p_eng)).needs_team)
    from (select _wn.newest(p_eng) as n) x;
$$;
create function _wn.settle_as(p_eng uuid, p_status text, p_kind text, p_at timestamptz) returns integer language plpgsql as $$
declare i jsonb; n integer := 0;
begin
  for i in select * from jsonb_array_elements(screening_v2.whatsapp_claim(p_at, 50) -> 'items') loop
    if (i ->> 'thread_id')::uuid = _wn.tid(p_eng) then
      perform screening_v2.whatsapp_settle((i ->> 'message_id')::uuid, p_status, null, 'meta_test', p_kind, p_at); n := n + 1;
    end if;
  end loop;
  return n;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S39_ask_after_the_end'; e uuid; b uuid; v uuid; d integer := 3000; n integer := 0; f text; l text; w text; k text;
        q jsonb; r jsonb; r2 jsonb; it jsonb; i jsonb; x integer; j integer; slot text; t timestamptz; c screening_v2.phone_engagements%rowtype; a uuid;
begin
  -- 1. every way to ask, in both lanes, with one call of the day used (the owner's test of 28 December)
  foreach l in array array['warm', 'cold_yes', 'cold_none'] loop
    d := d + 4; n := n + 1; slot := _wn.s12(_wn.ist(d + 1, '17:00'));
    e := case l when 'warm' then _wn.warm('wn-s39a' || n, '39' || (100 + n), _wn.at(d, 0)) else _wn.cold('wn-s39a' || n, '39' || (100 + n), _wn.at(d, 0)) end;
    perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
    if l = 'cold_yes' then update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 1), answer_source = 'button' where id = _wn.tid(e); end if;
    perform _wn.over(e, _wn.at(d, 20));
    foreach w in array array['now', 'b:tap', 'want', 'hello', 'thanks', 'ok', 'yes', 'thumb', 'tomorrow', '5pm', 'late', 'b:tomorrow', 'b:at', 'b:pick', 'b:times', 'no', 'notint', 'stop', 'stopish'] loop
      r := null; f := l || '/' || w; t := _wn.at(d, 30);
      it := case w when '5pm' then jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', slot))
                   when 'late' then '{"text":"call me at 11 pm","class":"other","nat":{"v":1},"book":{"kind":"refused","why":"out_of_hours"}}'
                   when 'b:tap' then '{"choice":"yes","tap":true}'
                   when 'b:at' then jsonb_build_object('choice', 'at', 'book_slot', slot)
                   when 'b:pick' then jsonb_build_object('choice', 'pick', 'book_slot', slot)
                   else case when w like 'b:%' then jsonb_build_object('choice', substr(w, 3)) else _wn.word(w) end end;
      begin
        if w like 'b:%' then q := _wn.tap_btn(e, it ->> 'choice', t, it || jsonb_build_object('label', w)); else q := _wn.item(e, it, t); end if;
        r := _wn.now_is(e, t); perform _wn.send_all(t + interval '3 seconds'); r2 := _wn.now_is(e, t + interval '4 seconds');
        if w in ('now', 'b:tap') then
          perform _wn.ok(s, f || '/a_call_now', r ->> 'last' = 'tap_calling' and r ->> 'cycle' = '2' and not (r ->> 'marked')::boolean, r::text || q::text);
          perform _wn.ok(s, f || '/not_before_our_reply', r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean, r::text);
          perform _wn.ok(s, f || '/rings_after_it', r2 ->> 'rings' = 'ok' and (r2 ->> 'due')::boolean, r2::text);
        elsif w = 'b:at' then
          perform _wn.ok(s, f || '/booked', r ->> 'last' = 'bkok_' || slot and r ->> 'booked' is not null and not (r ->> 'marked')::boolean, r::text || q::text);
          perform _wn.ok(s, f || '/rings_at_the_time', _wn.rings(e, _wn.ist(d + 1, '17:00')) = 'ok' and not (r2 ->> 'due')::boolean, _wn.rings(e, _wn.ist(d + 1, '17:00')) || r2::text);
        elsif w in ('5pm', 'b:pick') then
          perform _wn.ok(s, f || '/asks_that_time', r ->> 'last' = 'bkask_' || slot and (r ->> 'marked')::boolean and r2 ->> 'rings' <> 'ok', r::text || q::text);
          perform _wn.say(e, 'yes', t + interval '1 minute'); perform _wn.send_all(t + interval '1 minute');
          r := _wn.now_is(e, t + interval '2 minutes');
          perform _wn.ok(s, f || '/yes_books_it', r ->> 'last' = 'bkok_' || slot and _wn.rings(e, _wn.ist(d + 1, '17:00')) = 'ok', r::text || _wn.rings(e, _wn.ist(d + 1, '17:00')));
        elsif l = 'cold_none' and w in ('want', 'ok', 'yes') then      -- the Yes our first question asks for
          perform _wn.ok(s, f || '/a_yes', r ->> 'last' in ('yes_soon', 'yes_in_hours') and r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean, r::text || q::text);
          perform _wn.ok(s, f || '/rings_after_it', r2 ->> 'rings' = 'ok' and (_wn.thread(e)).answer = 'yes', r2::text);
        elsif l = 'cold_none' and w in ('tomorrow', 'b:tomorrow') then      -- still no Yes: its two buttons again
          perform _wn.ok(s, f || '/asks_for_the_yes', r ->> 'last' = 'fallback_buttons' and (r ->> 'marked')::boolean and r2 ->> 'rings' <> 'ok', r::text || q::text);
        elsif w in ('tomorrow', 'b:tomorrow') then
          perform _wn.ok(s, f || '/tomorrow', r ->> 'last' in ('tomorrow', 'tap_tomorrow') and not (r ->> 'marked')::boolean and r2 ->> 'rings' <> 'ok'
            and _wn.rings(e, _wn.ist(d + 1, '10:30')) = 'ok', r::text || q::text || _wn.rings(e, _wn.ist(d + 1, '10:30')));
        else
          -- an offer or a question at most: nobody is ever dialled for it
          perform _wn.ok(s, f || '/never_rung_for_it', r2 ->> 'rings' <> 'ok' and not (r2 ->> 'due')::boolean and _wn.rings(e, _wn.ist(d + 1, '10:30')) <> 'ok'
            and not _wn.listed_due(e, _wn.ist(d + 3, '10:30')) and (r2 ->> 'cycle' = '1' or (r2 ->> 'marked')::boolean), r2::text || q::text);
          perform _wn.ok(s, f || '/true_words', case w
            when 'want' then r ->> 'last' = 'nat_now'
            when 'yes' then r ->> 'last' in ('nat_now', 'nat_call') when 'ok' then r ->> 'last' in ('nat_now', 'nat_call')
            when 'late' then r ->> 'last' like 'bkno%' or r ->> 'last' like 'bkopt%' or r ->> 'last' like 'bk%'
            when 'b:times' then r ->> 'last' like 'bklist%'
            when 'no' then r ->> 'last' in ('confirm_no', 'not_interested') and r ->> 'cycle' = '1'
            when 'notint' then r ->> 'last' in ('confirm_no', 'not_interested') and r ->> 'cycle' = '1'
            when 'stop' then r ->> 'cycle' = '1' and (_wn.thread(e)).opted_out_at is not null
            when 'stopish' then r ->> 'last' = 'confirm_stop' and r ->> 'cycle' = '1'
            else coalesce(r ->> 'last', '-') <> 'nat_none' end, r::text || q::text);
        end if;
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
    end loop;

    -- 2. "when will you call": the model may offer a call now and a time, and never says that one is coming
    begin
      q := _wn.item(e, '{"text":"when will you call","class":"other","nat":{"v":1}}', _wn.at(d, 30));
      i := _wn.claim(_wn.at(d, 31)) -> 'items' -> 0;
      -- (a cold application that never said Yes: the first question stands, with its two buttons, as on any open round)
      perform _wn.ok(s, l || '/claim', case when l = 'cold_none' then i ->> 'call' = 'live' and not (i ->> 'ask')::boolean and i ->> 'state' = 'asked'
        else i ->> 'call' = 'ended' and (i ->> 'ask')::boolean end, i::text);
      begin
        r := _wn.settle(i, 'tap', '{"kind":"reply","text":"Shall I call you now?"}', _wn.at(d, 31)); perform _wn.send_all(_wn.at(d, 31));
        perform _wn.ok(s, l || '/offer', case when l = 'cold_none' then r ->> 'status' = 'no_offer' else r ->> 'status' = 'ok' and _wn.last_reply(e) = 'chat_tap' end, r::text || coalesce(_wn.last_reply(e), '-'));
        perform _wn.ok(s, l || '/an_offer_rings_nobody', (_wn.newest(e)).inbound_only and _wn.rings(e, _wn.at(d, 32)) <> 'ok' and _wn.rings(e, _wn.ist(d + 1, '10:30')) <> 'ok'
          and not _wn.listed_due(e, _wn.ist(d + 1, '10:30')), _wn.now_is(e, _wn.at(d, 32))::text);
        perform _wn.press(e, _wn.at(d, 33)); perform _wn.send_all(_wn.at(d, 33));
        perform _wn.ok(s, l || '/the_press_does', _wn.rings(e, _wn.at(d, 34)) = 'ok', _wn.now_is(e, _wn.at(d, 34))::text);
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
      begin
        r := _wn.settle(i, 'book', jsonb_build_object('kind', 'at', 'arg', slot), _wn.at(d, 31));
        perform _wn.ok(s, l || '/a_time_from_the_chat', r ->> 'status' = 'ok' and _wn.last_reply(e) = 'bkask_' || slot and (_wn.newest(e)).inbound_only, r::text || _wn.last_reply(e));
        raise exception using errcode = 'WN034';
      exception when sqlstate 'WN034' then null; end;
      r := _wn.settle(i, 'chat', '{"kind":"reply","text":"The working hours are 10 AM to 7 PM."}', _wn.at(d, 31)); perform _wn.send_all(_wn.at(d, 31));
      perform _wn.ok(s, l || '/an_answer_rings_nobody', (_wn.newest(e)).inbound_only and _wn.rings(e, _wn.ist(d + 1, '10:30')) <> 'ok', r::text);
      raise exception using errcode = 'WN034';
    exception when sqlstate 'WN034' then null; end;
    perform _wn.quiet();
  end loop;

  -- 3. at night, under a halt, with both calls of the day used: a true word, no call today, and the call after it
  foreach l in array array['warm', 'cold_yes'] loop
    foreach k in array array['night', 'halt', 'two'] loop
      foreach w in array array['now', 'b:tap', 'want'] loop
        d := d + 4; n := n + 1; f := concat_ws('/', l, k, w);
        e := case l when 'warm' then _wn.warm('wn-s39c' || n, '39' || (100 + n), _wn.at(d, 0)) else _wn.cold('wn-s39c' || n, '39' || (100 + n), _wn.at(d, 0)) end;
        perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
        if l = 'cold_yes' then update screening_v2.whatsapp_threads set answer = 'yes', answer_at = _wn.at(d, 1), answer_source = 'button' where id = _wn.tid(e); end if;
        perform _wn.over(e, _wn.at(d, 20), case k when 'two' then 2 else 1 end);
        t := case k when 'night' then _wn.ist(d, '21:20') else _wn.at(d, 30) end;
        if k = 'halt' then perform _wn.halt(_wn.at(d, 25)); end if;
        if w = 'b:tap' then q := _wn.press(e, t); else q := _wn.say(e, w, t); end if;
        perform _wn.send_all(t + interval '2 seconds'); r := _wn.now_is(e, t + interval '3 seconds');
        perform _wn.ok(s, f || '/word', r ->> 'last' = case k when 'night' then 'tap_out_of_hours' when 'halt' then 'tap_soon' else 'tap_tomorrow' end, r::text || q::text);
        perform _wn.ok(s, f || '/true', _wn.untrue(e, t) is null, _wn.untrue(e, t));
        perform _wn.ok(s, f || '/not_now', (k = 'halt' or r ->> 'rings' <> 'ok') and not (r ->> 'marked')::boolean, r::text);
        perform _wn.halt(null);
        perform _wn.ok(s, f || '/then_called', _wn.rings(e, _wn.ist(d + 1, '10:30')) = 'ok' and _wn.listed_due(e, _wn.ist(d + 1, '10:30')), _wn.now_is(e, _wn.ist(d + 1, '10:30'))::text);
        if k = 'two' then perform _wn.ok(s, f || '/two_a_day_stay_two', _wn.rings(e, _wn.at(d, 200)) <> 'ok', _wn.rings(e, _wn.at(d, 200))); end if;
        perform _wn.quiet();
      end loop;
    end loop;
  end loop;

  -- 4. the call waits for our reply to that request, whatever becomes of it
  foreach l in array array['open', 'over'] loop
    foreach k in array array['queued', 'sending', 'retried', 'refused', 'unknown', 'slow', 'again'] loop
      d := d + 4; n := n + 1; f := concat_ws('/', 'reply', l, k);
      e := _wn.warm('wn-s39d' || n, '39' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
      if l = 'over' then perform _wn.over(e, _wn.at(d, 20)); end if;
      perform _wn.press(e, _wn.at(d, 30)); r := _wn.now_is(e, _wn.at(d, 30));
      perform _wn.ok(s, f || '/told', r ->> 'last' = 'tap_calling' and r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean, r::text);
      if k = 'queued' then
        perform _wn.ok(s, f || '/five_minutes_later', _wn.rings(e, _wn.at(d, 35)) <> 'ok' and not _wn.listed_due(e, _wn.at(d, 35)), _wn.rings(e, _wn.at(d, 35)));
      elsif k = 'sending' then
        perform screening_v2.whatsapp_claim(_wn.at(d, 30), 50);
        perform _wn.ok(s, f || '/on_its_way', _wn.rings(e, _wn.at(d, 31)) <> 'ok', _wn.rings(e, _wn.at(d, 31)));
      elsif k = 'retried' then
        x := _wn.settle_as(e, 'failed', 'transient', _wn.at(d, 30));
        perform _wn.ok(s, f || '/not_yet', x = 1 and _wn.rings(e, _wn.sec(d, 30, 30)) <> 'ok', x || _wn.rings(e, _wn.sec(d, 30, 30)));
        perform _wn.send_all(_wn.at(d, 42));
        perform _wn.ok(s, f || '/then_it_rings', _wn.rings(e, _wn.at(d, 43)) = 'ok', _wn.now_is(e, _wn.at(d, 43))::text);
      elsif k in ('refused', 'unknown') then
        if k = 'refused' then x := _wn.settle_as(e, 'failed', 'other', _wn.at(d, 30));
        else
          perform screening_v2.whatsapp_claim(_wn.at(d, 30), 50); perform screening_v2.whatsapp_reconcile(_wn.at(d, 37), 50);
        end if;
        r := _wn.now_is(e, _wn.at(d, 38));
        perform _wn.ok(s, f || '/no_call_and_the_team_sees_it', r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean and (r ->> 'team')::boolean, r::text);
        perform screening_v2.whatsapp_reconcile(_wn.at(d, 38), 50);
        perform _wn.ok(s, f || '/a_round_of_the_chat_waits_again', (l = 'over') = (_wn.newest(e)).inbound_only and _wn.rings(e, _wn.ist(d + 1, '10:30')) = case l when 'over' then 'state_not_admissible' else 'ok' end,
          _wn.now_is(e, _wn.ist(d + 1, '10:30'))::text);
        -- not stuck: they ask again, that reply arrives, the phone rings
        perform _wn.press(e, _wn.at(d, 39)); perform _wn.send_all(_wn.at(d, 39)); r := _wn.now_is(e, _wn.at(d, 40));
        perform _wn.ok(s, f || '/asked_again_it_rings', r ->> 'rings' = 'ok', r::text);
      elsif k = 'slow' then
        perform _wn.send_all(_wn.at(d, 44)); r := _wn.now_is(e, _wn.at(d, 45));
        perform _wn.ok(s, f || '/the_ten_minutes_start_with_our_reply', r ->> 'rings' = 'ok' and screening_v2.whatsapp_tap_honoured((_wn.newest(e)).id, _wn.at(d, 53)), r::text);
      else
        perform _wn.send_all(_wn.at(d, 30));
        perform _wn.ok(s, f || '/rings', _wn.rings(e, _wn.at(d, 31)) = 'ok' and _wn.listed_due(e, _wn.at(d, 31)), _wn.now_is(e, _wn.at(d, 31))::text);
        perform _wn.press(e, _wn.at(d, 32)); perform _wn.ok(s, f || '/a_second_press_stops_nothing', _wn.rings(e, _wn.at(d, 32)) = 'ok', _wn.now_is(e, _wn.at(d, 32))::text);
      end if;
      perform _wn.quiet();
    end loop;
  end loop;
  -- a booked time: the message that names that time. Not sent: no call at that time
  foreach k in array array['sent', 'refused', 'moved'] loop
    d := d + 4; n := n + 1; f := 'slot/' || k; slot := _wn.s12(_wn.ist(d, '17:00'));
    e := _wn.warm('wn-s39e' || n, '39' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); perform _wn.over(e, _wn.at(d, 20));
    perform _wn.tap_btn(e, 'at', _wn.at(d, 30), jsonb_build_object('book_slot', slot));
    if k = 'refused' then perform _wn.settle_as(e, 'failed', 'other', _wn.at(d, 30)); else perform _wn.send_all(_wn.at(d, 30)); end if;
    if k = 'moved' then
      perform _wn.tap_btn(e, 'at', _wn.at(d, 40), jsonb_build_object('book_slot', _wn.s12(_wn.ist(d, '18:00'))));
      perform _wn.ok(s, f || '/the_old_message_is_not_enough', _wn.rings(e, _wn.ist(d, '18:00')) <> 'ok', _wn.now_is(e, _wn.ist(d, '18:00'))::text);
      perform _wn.send_all(_wn.at(d, 41));
      perform _wn.ok(s, f || '/after_the_new_one', _wn.rings(e, _wn.ist(d, '18:00')) = 'ok', _wn.now_is(e, _wn.ist(d, '18:00'))::text);
    else
      perform _wn.ok(s, f, (_wn.rings(e, _wn.ist(d, '17:00')) = 'ok') = (k = 'sent'), _wn.now_is(e, _wn.ist(d, '17:00'))::text);
    end if;
    perform _wn.quiet();
  end loop;
  -- one whose reply cannot be sent holds up nobody else
  d := d + 4; e := _wn.warm('wn-s39f1', '39801', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.over(e, _wn.at(d, 20)); perform _wn.press(e, _wn.at(d, 30));
  b := _wn.fx('wn-s39f2', '39802'); perform _wn.wa(false, false); perform _wn.on(true);
  perform _wn.ok(s, 'queue/the_next_one_is_dialled', _wn.due(_wn.at(d, 31), 1) = array[b], _wn.now_is(e, _wn.at(d, 31))::text || _wn.now_is(b, _wn.at(d, 31))::text);
  perform _wn.quiet();

  -- 5. who gets no round: the switch off, a finished screening, a STOP, "not interested", a wrong person, the team's word
  foreach k in array array['off', 'completed', 'opted_out', 'said_no', 'suppressed', 'wrong_person', 'stage_left', 'cancelled_in_ashby', 'no_consent', 'new_number', 'job_off', 'no_reply', 'failed'] loop
    d := d + 4; n := n + 1; f := 'round/' || k;
    e := case when k = 'no_reply' then _wn.cold('wn-s39g' || n, '39' || (100 + n), _wn.at(d, 0)) else _wn.warm('wn-s39g' || n, '39' || (100 + n), _wn.at(d, 0)) end;
    perform _wn.on(k <> 'off'); perform _wn.tap(true); perform _wn.book(true);
    if k = 'no_reply' then
      update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'whatsapp_no_reply', terminal_at = _wn.at(d, 20) where id = e;
      update screening_v2.whatsapp_threads set closed_reason = 'whatsapp_no_reply', closed_at = _wn.at(d, 20) where id = _wn.tid(e);
    elsif k in ('stage_left', 'cancelled_in_ashby') then
      update screening_v2.phone_engagements set state = 'cancelled', state_reason = case k when 'stage_left' then 'ashby_stage_left' else 'cancelled_in_ashby' end, terminal_at = _wn.at(d, 20) where id = e;
    else
      perform _wn.over(e, _wn.at(d, 20), 1, case k when 'completed' then 'completed' when 'failed' then 'failed' else 'abandoned_no_answer' end);
    end if;
    case k
      when 'opted_out' then update screening_v2.whatsapp_threads set opted_out_at = _wn.at(d, 21) where id = _wn.tid(e);
      when 'said_no' then update screening_v2.whatsapp_threads set answer = 'no', answer_at = _wn.at(d, 21), answer_source = 'button', closed_reason = 'whatsapp_not_interested', closed_at = _wn.at(d, 21) where id = _wn.tid(e);
      when 'suppressed' then insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at) values (_wn.cand_of(e), _wn.digest_of(e), 'candidate_opt_out', 'candidate', _wn.at(d, 21));
      when 'wrong_person' then a := _wn.attempt(e, _wn.at(d, 19), 'ended', 'wrong_number', true); update screening_v2.phone_call_attempts set kind = 'inbound', inbound_note = 'wrong_person' where id = a;
      when 'no_consent' then update screening_v2.consent_records set status = 'withdrawn' where candidate_id = _wn.cand_of(e);
      when 'new_number' then update screening_v2.candidates set phone_e164 = '+916300000009' where id = _wn.cand_of(e);
      when 'job_off' then update screening_v2.ashby_job_mappings set status = 'paused' where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(e));
      else null;
    end case;
    perform _wn.ok(s, f || '/open', screening_v2.whatsapp_ask_open(_wn.tid(e), _wn.at(d, 30)) = (k in ('no_reply', 'failed')), k);
    q := to_jsonb(screening_v2.whatsapp_ask_round(_wn.tid(e), _wn.at(d, 30)));
    perform _wn.ok(s, f || '/round', q = to_jsonb(k in ('no_reply', 'failed'))
      and (_wn.newest(e)).cycle_number = case when k in ('no_reply', 'failed') then 2 else 1 end, (_wn.newest(e)).cycle_number::text);
    if k in ('no_reply', 'failed') then
      perform _wn.ok(s, f || '/once', not screening_v2.whatsapp_ask_round(_wn.tid(e), _wn.at(d, 30)) and (_wn.thread(e)).closed_reason is null);
      perform _wn.press(e, _wn.at(d, 31)); perform _wn.send_all(_wn.at(d, 31));
      perform _wn.ok(s, f || '/rings', _wn.rings(e, _wn.at(d, 32)) = 'ok', _wn.now_is(e, _wn.at(d, 32))::text);
    end if;
    if k = 'suppressed' then delete from screening_v2.phone_suppressions where candidate_id = _wn.cand_of(e); end if;
    perform _wn.quiet();
  end loop;

  -- 6. an open question of ours: "stop all calls?" is never overtaken; "are you not interested?" only by words that ask for a call
  foreach k in array array['stop', 'no'] loop
    foreach w in array array['hello', 'ok', 'now', '5pm', 'b:tap'] loop
      d := d + 4; n := n + 1; f := concat_ws('/', 'question', k, w); slot := _wn.s12(_wn.ist(d + 1, '17:00'));
      e := _wn.warm('wn-s39h' || n, '39' || (100 + n), _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); perform _wn.over(e, _wn.at(d, 20));
      perform _wn.say(e, case k when 'stop' then 'stopish' else 'notint' end, _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30));
      perform _wn.ok(s, f || '/asked', (_wn.thread(e)).pending_confirm = k and (_wn.newest(e)).cycle_number = 1, _wn.now_is(e, _wn.at(d, 30))::text);
      it := case w when '5pm' then jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', slot)) else _wn.word(w) end;
      if w = 'b:tap' then q := _wn.press(e, _wn.at(d, 32)); else q := _wn.item(e, it, _wn.at(d, 32)); end if;
      perform _wn.send_all(_wn.at(d, 32)); r := _wn.now_is(e, _wn.at(d, 33));
      perform _wn.ok(s, f || '/round', (r ->> 'cycle' = '2') = (k = 'no' and w in ('now', '5pm', 'b:tap')), r::text || q::text);
      perform _wn.ok(s, f || '/rings', (r ->> 'rings' = 'ok') = (k = 'no' and w in ('now', 'b:tap')), r::text || q::text);
      perform _wn.quiet();
    end loop;
  end loop;

  -- 7. how many: three rounds of the team's, and those they ask for beside them
  d := d + 4; e := _wn.warm('wn-s39i', '39901', _wn.at(d, 0)); perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true); perform _wn.over(e, _wn.at(d, 20));
  for j in 1..3 loop
    perform _wn.press(e, _wn.at(d + j, 30)); perform _wn.send_all(_wn.at(d + j, 30)); r := _wn.now_is(e, _wn.at(d + j, 31));
    perform _wn.ok(s, 'count/asked_' || j, r ->> 'rings' = 'ok' and (r ->> 'cycle')::integer = j + 1 and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 1, r::text);
    perform _wn.over((_wn.newest(e)).id, _wn.at(d + j, 40), 1);
  end loop;
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S40 (0268) the edges of it: a screening whose score still lands, the same job elsewhere, lost replies, a cancelled time,
-- the numbers of rounds, and what the team does with such a round
-- ═════════════════════════════════════════════════════════════════════
-- They spoke with her on this round: the session it belongs to (never started here, nothing scored).
create function _wn.talked(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at)
  select e.candidate_id, e.role_id, 'live', 'livekit', 'created', p_at from screening_v2.phone_engagements e where e.id = p_eng
  returning id into v;
  update screening_v2.phone_engagements set session_id = v where id = p_eng;
  return v;
end;
$$;
create function _wn.team_round(p_eng uuid, p_id text, p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.request_phone_rescreen(_wn.cand_of(p_eng), 'candidate_requested', p_id, 'hr_manual', _wn.actor(), p_at);
$$;
-- The provider's word on the newest reply of the thread.
create function _wn.provider(p_eng uuid, p_status text, p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.whatsapp_apply_statuses(jsonb_build_array(jsonb_build_object('id_sha', m.provider_sha256, 'status', p_status, 'kind', 'other')), p_at)
    from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(p_eng) and m.purpose = 'reply' and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
$$;
create function _wn.a_warm(p_tag text, p_digits text, p_day integer) returns uuid language plpgsql as $$
declare e uuid := _wn.warm(p_tag, p_digits, _wn.at(p_day, 0));
begin
  perform _wn.on(true); perform _wn.tap(true); perform _wn.book(true);
  return e;
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S40_ask_edges'; e uuid; b uuid; v uuid; d integer := 4000; n integer := 0; f text; k text; slot text; q jsonb; r jsonb; x integer; j integer;
begin
  -- 1. the call took place: while its score can still land, no second screening is opened
  foreach k in array array['nothing', 'job', 'scored', 'scored_not_stranded'] loop
    d := d + 4; n := n + 1; f := 'talked/' || k; e := _wn.a_warm('wn-s40a' || n, '40' || (100 + n), d);
    v := _wn.talked(e, _wn.at(d, 10)); perform _wn.over(e, _wn.at(d, 20), 1, 'failed');
    if k = 'job' then insert into screening_v2.job_queue (name, payload) values ('phone.assessment', jsonb_build_object('session_id', v)); end if;
    if k like 'scored%' then
      insert into screening_v2.assessments (session_id, candidate_id, recommendation, overall_score, source, scoring_status, provenance, created_at)
      values (v, _wn.cand_of(e), 'advance', 4, 'phone', 'complete',
              '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"wn-test","timestamp":"2045-12-01T00:00:00Z"}'::jsonb, _wn.at(d, 22));
    end if;
    if k = 'scored' then
      insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, event_type, received_at, applied, metadata, created_at)
      values ('internal', 'stranded:' || v || ':assessment.aborted', e, 'assessment.aborted', _wn.at(d, 20), true, '{}'::jsonb, _wn.at(d, 20));
    end if;
    perform _wn.ok(s, f, screening_v2.whatsapp_ask_open(_wn.tid(e), _wn.at(d, 30)) = (k in ('nothing', 'scored_not_stranded')), k);
    perform _wn.quiet();
  end loop;

  -- 2. the same person finished the screening for the same job on another application
  foreach k in array array['same_job', 'other_job', 'same_job_open_again'] loop
    d := d + 4; n := n + 1; f := 'elsewhere/' || k; e := _wn.a_warm('wn-s40b' || n, '40' || (100 + n), d);
    b := _wn.second(e, 'wn-s40c' || n, 'Another job', _wn.at(d, 1));
    if k like 'same_job%' then update screening_v2.ashby_application_links set job_mapping_id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wn.link_of(e)) where id = _wn.link_of(b); end if;
    perform _wn.over(b, _wn.at(d, 10), 1, 'completed'); perform _wn.over(e, _wn.at(d, 20));
    if k = 'same_job_open_again' then
      insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, cycle_number, no_answer_limit, state, state_reason, created_at, updated_at)
      select application_link_id, candidate_id, role_id, 2, 1, 'pending_prereqs', 'rescreen_requested', _wn.at(d, 15), _wn.at(d, 15) from screening_v2.phone_engagements where id = b;
    end if;
    perform _wn.ok(s, f, screening_v2.whatsapp_ask_open(_wn.tid(e), _wn.at(d, 30)) = (k <> 'same_job'), k);
    perform _wn.quiet();
  end loop;

  -- 3. our word is lost on a round the chat opened: it waits again, and the team can take it from there
  d := d + 4; e := _wn.a_warm('wn-s40d', '40201', d); perform _wn.over(e, _wn.at(d, 20)); d := d + 1; perform _wn.press(e, _wn.at(d, 30));
  perform _wn.settle_as(e, 'failed', 'recipient', _wn.at(d, 30)); perform screening_v2.whatsapp_reconcile(_wn.at(d, 31), 50);
  perform _wn.ok(s, 'lost/waits_again', (_wn.newest(e)).inbound_only and (_wn.newest(e)).state_reason = 'inbound_waiting' and (_wn.thread(e)).needs_team, _wn.now_is(e, _wn.at(d, 32))::text);
  q := _wn.team_round(e, 'wn-s40-team', _wn.at(d, 40)); r := _wn.now_is(e, _wn.at(d, 41));
  perform _wn.ok(s, 'lost/the_team_rings', q ->> 'status' = 'ok' and r ->> 'cycle' = '2' and not (r ->> 'marked')::boolean and r ->> 'rings' = 'ok' and (r ->> 'due')::boolean
    and not screening_v2.whatsapp_own_round((_wn.newest(e)).id), q::text || r::text);
  perform _wn.ok(s, 'lost/and_it_counts', screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 2, screening_v2.phone_outbound_cycles(_wn.link_of(e))::text);
  perform _wn.quiet();

  -- 4. a booked time whose confirmation is lost: they are told once more, and never rung untold
  foreach k in array array['refused', 'refused_twice', 'provider_says_failed'] loop
    d := d + 4; n := n + 1; f := 'slot/' || k; slot := _wn.s12(_wn.ist(d, '17:00')); e := _wn.a_warm('wn-s40e' || n, '40' || (100 + n), d); perform _wn.over(e, _wn.at(d, 20));
    perform _wn.tap_btn(e, 'at', _wn.at(d, 30), jsonb_build_object('book_slot', slot));
    if k = 'provider_says_failed' then
      perform _wn.send_all(_wn.at(d, 30)); perform _wn.ok(s, f || '/was_sent', _wn.rings(e, _wn.ist(d, '17:00')) = 'ok');
      q := _wn.provider(e, 'failed', _wn.at(d, 31));
    else x := _wn.settle_as(e, 'failed', 'other', _wn.at(d, 30)); q := to_jsonb(x); end if;
    r := _wn.now_is(e, _wn.ist(d, '17:00'));
    perform _wn.ok(s, f || '/told_again', _wn.replies(e, 'bkhave_' || slot) = 1 and (r ->> 'team')::boolean and r ->> 'booked' is not null and r ->> 'rings' <> 'ok', r::text || q::text);
    if k = 'refused_twice' then
      x := _wn.settle_as(e, 'failed', 'other', _wn.at(d, 32)); perform screening_v2.whatsapp_reconcile(_wn.at(d, 40), 50);
      perform _wn.ok(s, f || '/no_third', x = 1 and _wn.replies(e, 'bkhave_' || slot) = 1 and _wn.rings(e, _wn.ist(d, '17:00')) <> 'ok', _wn.now_is(e, _wn.ist(d, '17:00'))::text);
    else
      perform _wn.send_all(_wn.at(d, 32)); perform _wn.ok(s, f || '/then_it_rings', _wn.rings(e, _wn.ist(d, '17:00')) = 'ok', _wn.now_is(e, _wn.ist(d, '17:00'))::text);
    end if;
    perform _wn.quiet();
  end loop;

  -- 5. they cancel the time: nothing is announced, nobody rings, and a new request does
  d := d + 4; slot := _wn.s12(_wn.ist(d + 1, '17:00')); e := _wn.a_warm('wn-s40f', '40301', d); perform _wn.over(e, _wn.at(d, 20));
  perform _wn.tap_btn(e, 'at', _wn.at(d, 30), jsonb_build_object('book_slot', slot)); perform _wn.send_all(_wn.at(d, 30));
  q := _wn.tap_btn(e, 'unbook', _wn.at(d, 40)); perform _wn.send_all(_wn.at(d, 40)); r := _wn.now_is(e, _wn.at(d, 41));
  perform _wn.ok(s, 'cancel/true_word', r ->> 'last' = 'nat_when' and r ->> 'booked' is null and (r ->> 'marked')::boolean, r::text || q::text);
  perform _wn.ok(s, 'cancel/nobody_rings', _wn.rings(e, _wn.ist(d + 1, '10:30')) <> 'ok' and _wn.rings(e, _wn.ist(d + 1, '17:00')) <> 'ok' and not _wn.listed_due(e, _wn.ist(d + 1, '10:30')));
  perform _wn.press(e, _wn.at(d, 50)); r := _wn.now_is(e, _wn.at(d, 50)); perform _wn.send_all(_wn.at(d, 50));
  perform _wn.ok(s, 'cancel/a_new_request_rings', r ->> 'rings' <> 'ok' and _wn.rings(e, _wn.at(d, 51)) = 'ok', r::text || _wn.now_is(e, _wn.at(d, 51))::text);
  perform _wn.quiet();

  -- 6. a press that counts is always answered, also after many of them on one day
  d := d + 4; e := _wn.a_warm('wn-s40g', '40302', d); perform _wn.over(e, _wn.at(d, 20)); x := 0;
  for j in 1..9 loop
    perform _wn.press(e, _wn.at(d, 30 + 12 * j));
    if (_wn.thread(e)).tap_at = _wn.at(d, 30 + 12 * j) and not exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(e) and m.purpose = 'reply'
         and m.created_at >= _wn.at(d, 30 + 12 * j) and screening_v2.whatsapp_reply_tells(m.reply_code)) then x := x + 1; end if;
    perform _wn.send_all(_wn.at(d, 30 + 12 * j));
  end loop;
  perform _wn.ok(s, 'many_presses/none_unanswered', x = 0 and _wn.all_replies(e) >= 6, x || '/' || _wn.all_replies(e));
  perform _wn.quiet();

  -- 7. our three calls are used up and the round is not closed yet (the dialler does that the next morning): they are not refused for it
  d := d + 4; e := _wn.a_warm('wn-s40h', '40303', d);
  perform _wn.attempt(e, _wn.at(d, 20), 'ended', 'no_answer', false); perform _wn.attempt(e, _wn.at(d, 80), 'ended', 'no_answer', false); perform _wn.attempt(e, _wn.at(d + 1, 20), 'ended', 'no_answer', false);
  update screening_v2.phone_engagements set next_eligible_at = _wn.ist(d + 2, '10:00') where id = e;
  perform _wn.press(e, _wn.at(d + 1, 40)); perform _wn.send_all(_wn.at(d + 1, 40)); r := _wn.now_is(e, _wn.at(d + 1, 41));
  perform _wn.ok(s, 'used_up/closed_as_the_dialler_does', exists (select 1 from screening_v2.phone_engagements p where p.id = e and p.state = 'abandoned_no_answer' and p.state_reason = 'dial_limit_reached'), r::text);
  perform _wn.ok(s, 'used_up/rings', r ->> 'cycle' = '2' and r ->> 'last' = 'tap_calling' and r ->> 'rings' = 'ok', r::text);
  perform _wn.quiet();

  -- 8. "Sorry I missed you. Tap Call me now ...": ok is a yes to that; a thumbs up is asked "Shall I call you now?"
  foreach k in array array['thumb', 'thanks', 'ok', 'yes'] loop
    d := d + 4; n := n + 1; f := 'missed/' || k; e := _wn.a_warm('wn-s40i' || n, '40' || (100 + n), d); perform _wn.over(e, _wn.at(d, 20));
    perform _wn.put(_wn.tid(e), 'tap_missed', _wn.at(d, 21));
    q := _wn.say(e, k, _wn.at(d, 30)); perform _wn.send_all(_wn.at(d, 30)); r := _wn.now_is(e, _wn.at(d, 31));
    perform _wn.ok(s, f, case when k in ('ok', 'yes') then r ->> 'last' = 'tap_calling' and r ->> 'rings' = 'ok'
      else r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean and coalesce(r ->> 'last', '-') <> 'tap_calling' and (k <> 'thumb' or r ->> 'last' = 'nat_now') end, r::text || q::text);
    perform _wn.quiet();
  end loop;

  -- 9. how many rounds: three of the team's, and those they asked for beside them
  d := d + 4; e := _wn.a_warm('wn-s40j', '40401', d); perform _wn.over(e, _wn.at(d, 20));
  for j in 1..5 loop
    if j in (1, 3, 5) then perform _wn.press(e, _wn.at(d + j, 30)); perform _wn.send_all(_wn.at(d + j, 30)); q := '{"status":"asked"}'::jsonb;
    else q := _wn.team_round(e, 'wn-s40j-' || j, _wn.at(d + j, 30)); end if;
    r := _wn.now_is(e, _wn.at(d + j, 31));
    perform _wn.ok(s, 'count/' || j, (r ->> 'cycle')::integer = j + 1 and r ->> 'rings' = 'ok' and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 1 + j / 2, r::text || q::text);
    perform _wn.over((_wn.newest(e)).id, _wn.at(d + j, 40));
  end loop;
  q := _wn.team_round(e, 'wn-s40j-9', _wn.at(d + 7, 30));
  perform _wn.ok(s, 'count/a_fourth_of_the_team_is_refused', q ->> 'status' = 'cycle_limit_reached' and (_wn.newest(e)).cycle_number = 6, q::text);
  perform _wn.press(e, _wn.at(d + 8, 30)); perform _wn.send_all(_wn.at(d + 8, 30)); r := _wn.now_is(e, _wn.at(d + 8, 31));
  perform _wn.ok(s, 'count/they_can_still_ask', r ->> 'cycle' = '7' and r ->> 'rings' = 'ok', r::text);
  perform _wn.quiet();
  -- the technical end of it: a refusal, never an error
  d := d + 12; e := _wn.a_warm('wn-s40k', '40402', d); update screening_v2.phone_engagements set cycle_number = 50 where id = e; perform _wn.over(e, _wn.at(d, 20));
  q := screening_v2.open_phone_inbound_cycle(e, _wn.at(d, 30));
  perform _wn.ok(s, 'count/50_rung_in', q ->> 'status' = 'cycle_limit_reached', q::text);
  q := _wn.press(e, _wn.at(d, 31));
  perform _wn.ok(s, 'count/50_written', not screening_v2.whatsapp_ask_round(_wn.tid(e), _wn.at(d, 32)) and (_wn.newest(e)).cycle_number = 50 and _wn.last_reply(e) not in ('tap_calling', 'tap_soon', 'tap_tomorrow'), q::text || coalesce(_wn.last_reply(e), '-'));
  perform _wn.quiet();

  -- 10. they agreed to the screening, the line dropped, and the round goes on tomorrow: no second round beside it, no untrue word
  foreach k in array array['now', 'want', 'b:tap', '5pm'] loop
    d := d + 4; n := n + 1; f := 'dropped/' || k; e := _wn.a_warm('wn-s40l' || n, '40' || (100 + n), d); perform _wn.talked(e, _wn.at(d, 10));
    perform _wn.attempt(e, _wn.at(d, 10), 'ended', 'disconnected', true);
    update screening_v2.phone_engagements set next_eligible_at = _wn.ist(d + 1, '10:00') where id = e;
    q := case k when 'b:tap' then _wn.press(e, _wn.at(d, 30))
                when '5pm' then _wn.item(e, jsonb_build_object('text', 'tomorrow 5 pm', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', _wn.s12(_wn.ist(d + 1, '17:00')))), _wn.at(d, 30))
                else _wn.say(e, k, _wn.at(d, 30)) end;
    perform _wn.send_all(_wn.at(d, 30)); r := _wn.now_is(e, _wn.at(d, 31));
    perform _wn.ok(s, f || '/one_round', r ->> 'cycle' = '1' and not (r ->> 'marked')::boolean, r::text || q::text);
    perform _wn.ok(s, f || '/true_word', _wn.untrue(e, _wn.at(d, 30)) is null and ((r ->> 'rings') = 'ok') = (r ->> 'last' = 'tap_calling'), coalesce(_wn.untrue(e, _wn.at(d, 30)), '-') || r::text);
    perform _wn.quiet();
  end loop;

  -- 12. the call is marked as theirs (requested_by), so it never counts as one of our three: also when our reply went out late
  foreach k in array array['now', 'now_late', 'b:tap', 'tomorrow', 'open_now', 'open_now_late', 'team'] loop
    d := d + 4; n := n + 1; f := 'theirs/' || k; e := _wn.a_warm('wn-s40o' || n, '40' || (100 + n), d);
    if k not like 'open%' then perform _wn.over(e, _wn.at(d, 20)); end if;
    if k = 'team' then perform _wn.team_round(e, 'wn-s40o', _wn.at(d + 1, 30));
    elsif k = 'b:tap' then perform _wn.press(e, _wn.at(d, 30)); else perform _wn.say(e, case when k like '%now%' then 'now' else k end, _wn.at(d, 30)); end if;
    x := case when k like '%late' then 44 else 31 end; perform _wn.send_all(_wn.at(d, x));
    j := case when k in ('tomorrow', 'team') then 1 else 0 end; if j = 1 then x := 90; end if;
    r := screening_v2.admit_phone_attempt((_wn.newest(e)).id, 'initial', 'wn', 5, _wn.at(d + j, x + 1));
    q := to_jsonb(screening_v2.stamp_phone_attempt_dial((r ->> 'attempt_id')::uuid, (r ->> 'lease_token')::uuid, null, _wn.sec(d + j, x + 1, 2)));
    perform _wn.ok(s, f, q = '"stamped"'::jsonb and (select a.requested_by is not distinct from case when k <> 'team' then 'wa_tap' end
      from screening_v2.phone_call_attempts a where a.id = (r ->> 'attempt_id')::uuid), q::text || r::text || coalesce(_wn.last_reply(e), '-'));
    update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'no_answer', ended_at = _wn.at(d + j, x + 2), lease_token = null, lease_owner = null, lease_expires_at = null where id = (r ->> 'attempt_id')::uuid;
    update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = _wn.at(d + j, x + 2) where id = (_wn.newest(e)).id and state = 'dialing';
    perform _wn.quiet();
  end loop;

  -- 11. a held row is parked for a minute only, and a round that was coming anyway never waits for a sender that is down
  d := d + 4; e := _wn.a_warm('wn-s40m', '40501', d); perform _wn.over(e, _wn.at(d, 20)); perform _wn.press(e, _wn.at(d, 30));
  q := screening_v2.admit_phone_attempt((_wn.newest(e)).id, 'initial', 'wn', 5, _wn.at(d, 30));
  perform _wn.ok(s, 'parked/a_minute', (_wn.newest(e)).next_eligible_at <= _wn.at(d, 31) and (_wn.newest(e)).state = 'eligible', q::text || coalesce((_wn.newest(e)).next_eligible_at::text, '-'));
  perform _wn.send_all(_wn.sec(d, 30, 10));
  perform _wn.ok(s, 'parked/then_rings', _wn.rings(e, _wn.sec(d, 31, 5)) = 'ok' and _wn.listed_due(e, _wn.sec(d, 31, 5)), _wn.now_is(e, _wn.sec(d, 31, 5))::text);
  perform _wn.quiet();
  d := d + 4; e := _wn.a_warm('wn-s40n', '40502', d); perform _wn.say(e, 'ok', _wn.at(d, 30)); perform _wn.beat(_wn.at(d, 30));
  if screening_v2.whatsapp_reply_tells(_wn.last_reply(e)) then
    perform _wn.ok(s, 'coming_anyway/waits', _wn.rings(e, _wn.at(d, 31)) <> 'ok', _wn.now_is(e, _wn.at(d, 31))::text);
  end if;
  perform _wn.beat(_wn.at(d, 46));
  perform _wn.ok(s, 'coming_anyway/not_for_ever', _wn.rings(e, _wn.at(d, 46)) = 'ok', _wn.now_is(e, _wn.at(d, 46))::text);
  perform _wn.quiet();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S41 (0268) a waiting round and the other ways to a call: the team's Re-screen and Call now, "press 1" on our phone line,
-- a call of theirs after a lost reply, a time cancelled while a call session is bound
-- ═════════════════════════════════════════════════════════════════════
-- Their calls are over after p_cycles rounds of ours, and the day after they write "Hello" (no request).
create function _wn.wrote_hello(p_tag text, p_digits text, p_day integer, p_cycles integer, p_sent boolean default true, p_word text default 'Hello') returns uuid language plpgsql as $$
declare e uuid := _wn.a_warm(p_tag, p_digits, p_day);
begin
  update screening_v2.phone_engagements set cycle_number = p_cycles where id = e;
  perform _wn.over(e, _wn.at(p_day, 20));
  perform _wn.say(e, p_word, _wn.at(p_day + 1, 10));
  if p_sent then perform _wn.beat(_wn.at(p_day + 1, 10)); perform _wn.send_all(_wn.at(p_day + 1, 10)); end if;
  return e;
end;
$$;
-- TA presses Call now in Ashby: the start, then the request itself.
create function _wn.ta_calls(p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare c uuid := md5('wn:conn')::uuid; ty uuid := md5('wn:type')::uuid; x text := 'wn-ext-' || p_eng; r jsonb;
begin
  if not exists (select 1 from screening_v2.partner_connections where id = c) then
    insert into auth.users (id, email) values (md5('wn:owner')::uuid, 'wn-owner@example.invalid');
    update screening_v2.partner_connections set is_home = false where is_home;
    insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap, max_live_assessments, service_user_id)
    values (c, 'WN home', 'active', true, array['r1', 'phone'], 50, 50, md5('wn:owner')::uuid);
    update screening_v2.partner_assessment_types set active = false where product = 'phone' and active;
    insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
    values (ty, c, 'phone', null, 'WN call now', true, true);
  end if;
  if not exists (select 1 from screening_v2.partner_assessments a where a.connection_id = c and a.external_candidate_id = x) then
    r := screening_v2.partner_start_phone_assessment(c, ty,
      (select l.external_application_id from screening_v2.ashby_application_links l where l.id = _wn.link_of(p_eng)), x, 'wn-job', 'WN job',
      encode(sha256(convert_to(x, 'UTF8')), 'hex'), p_at);
    if r ->> 'status' is distinct from 'ok' then return r::text; end if;
  end if;
  return screening_v2.partner_press_call_now(c,
    (select a.id from screening_v2.partner_assessments a where a.connection_id = c and a.external_candidate_id = x), p_at) ->> 'outcome';
end;
$$;
-- They ring our number while the line is full, hear the recording and press 1.
create function _wn.presses_1(p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, caller_valid, matched_candidate_id, matched_engagement_id,
                                                route, bot_fallback, created_at, updated_at)
  select gen_random_uuid()::text, 'open', screening_v2.sha256_hex(c.phone_e164), true, c.id, (_wn.newest(p_eng)).id, 'recorded', 'capacity', p_at, p_at
    from screening_v2.candidates c where c.id = _wn.cand_of(p_eng)
  returning id into v;
  return screening_v2.phone_callback_press(v, p_at);
end;
$$;
call _wn.count_rows();
do $$
declare s constant text := 'S41_other_ways'; e uuid; a uuid; d integer := 4600; n integer := 0; f text; k text; slot text; q text; r jsonb; x integer;
begin
  -- 1. the team's three rounds: a round their "Hello" opened gives the team no further one
  foreach x in array array[2, 3] loop
    d := d + 4; n := n + 1; f := 'rescreen/' || x; e := _wn.wrote_hello('wn-s41a' || n, '41' || (100 + n), d, x); r := _wn.now_is(e, _wn.at(d + 1, 11));
    perform _wn.ok(s, f || '/waiting', (r ->> 'cycle')::integer = x + 1 and (r ->> 'marked')::boolean and r ->> 'rings' <> 'ok' and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = x, r::text);
    q := _wn.team_round(e, 'wn-s41a-' || x, _wn.at(d + 1, 20)) ->> 'status'; r := _wn.now_is(e, _wn.at(d + 1, 21));
    perform _wn.ok(s, f, case when x = 2 then q = 'ok' and not (r ->> 'marked')::boolean and r ->> 'rings' = 'ok' and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 3
      else q = 'cycle_limit_reached' and (r ->> 'marked')::boolean and r ->> 'rings' <> 'ok' and not (r ->> 'due')::boolean end, q || r::text);
    if x = 3 then
      perform _wn.press(e, _wn.at(d + 1, 30)); perform _wn.send_all(_wn.at(d + 1, 30));
      perform _wn.ok(s, f || '/their_own_request_rings', _wn.rings(e, _wn.at(d + 1, 31)) = 'ok', _wn.now_is(e, _wn.at(d + 1, 31))::text);
    end if;
    perform _wn.quiet();
  end loop;

  -- 2. Call now in Ashby: the same limit; else the round is the team's from then on, and it rings
  foreach k in array array['two_used', 'three_used', 'our_reply_on_its_way'] loop
    d := d + 4; n := n + 1; f := 'call_now/' || k; e := _wn.wrote_hello('wn-s41b' || n, '41' || (100 + n), d, case when k = 'three_used' then 3 else 2 end, k <> 'our_reply_on_its_way',
                           case when k = 'our_reply_on_its_way' then 'ok' else 'Hello' end);
    if k = 'our_reply_on_its_way' then
      perform _wn.beat(_wn.at(d + 1, 11)); q := _wn.ta_calls(e, _wn.at(d + 1, 11));
      perform _wn.ok(s, f || '/first', q = 'waiting_not_dialable' and (_wn.newest(e)).inbound_only and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 2, q || _wn.now_is(e, _wn.at(d + 1, 11))::text);
      perform _wn.send_all(_wn.at(d + 1, 11));
    end if;
    perform _wn.beat(_wn.at(d + 1, 19));     -- the sender runs, so warm messages are in force: no notice is asked for here
    q := _wn.ta_calls(e, _wn.at(d + 1, 20)); r := _wn.now_is(e, _wn.at(d + 1, 20));
    perform _wn.ok(s, f, case when k = 'three_used' then q = 'refused_three_calls' and (r ->> 'marked')::boolean and r ->> 'rings' <> 'ok' and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 3
      else q = 'stamped' and not (r ->> 'marked')::boolean and r ->> 'rings' = 'ok' and screening_v2.phone_outbound_cycles(_wn.link_of(e)) = 3
        and exists (select 1 from screening_v2.list_phone_call_now_due(_wn.at(d + 1, 20), 5, 60, false) l where l.id = (_wn.newest(e)).id) end, q || r::text);
    perform _wn.quiet();
  end loop;

  -- a round of ours, "I'll call you" lost today: the dialler leaves it for today, the team's Call now does not wait
  d := d + 4; e := _wn.a_warm('wn-s41x1', '41951', d); perform _wn.say(e, 'ok', _wn.at(d + 1, 10)); perform _wn.beat(_wn.at(d + 1, 10)); perform _wn.settle_as(e, 'failed', 'other', _wn.at(d + 1, 10));
  r := _wn.now_is(e, _wn.at(d + 1, 20)); perform _wn.ok(s, 'call_now/lost_reply/left_today', r ->> 'rings' <> 'ok', r::text);
  q := _wn.ta_calls(e, _wn.at(d + 1, 20)); r := _wn.now_is(e, _wn.at(d + 1, 20));
  perform _wn.ok(s, 'call_now/lost_reply', q = 'stamped' and r ->> 'rings' = 'ok', q || r::text);
  perform _wn.quiet();

  -- 3. "press 1" on our phone line: they were told on the phone, no message belongs to it
  foreach k in array array['waiting', 'ordinary_after_a_lost_reply'] loop
    d := d + 4; n := n + 1; f := 'press_1/' || k;
    if k = 'waiting' then e := _wn.wrote_hello('wn-s41c' || n, '41' || (100 + n), d, 1);
    else
      e := _wn.a_warm('wn-s41c' || n, '41' || (100 + n), d); perform _wn.say(e, 'ok', _wn.at(d + 1, 10)); perform _wn.beat(_wn.at(d + 1, 10)); perform _wn.settle_as(e, 'failed', 'other', _wn.at(d + 1, 10));
    end if;
    q := _wn.presses_1(e, _wn.at(d + 1, 20)); r := _wn.now_is(e, _wn.at(d + 1, 20));
    perform _wn.ok(s, f, q = 'stamped' and r ->> 'rings' = 'ok' and not (r ->> 'marked')::boolean, q || r::text);
    perform _wn.quiet();
  end loop;

  -- 4. our reply was lost, then they ring us: what was agreed there stands; a mere call changes nothing
  foreach k in array array['agreed', 'agreed_and_a_later_reply_lost', 'nothing_agreed'] loop
    d := d + 4; n := n + 1; f := 'rang_after/' || k; e := _wn.wrote_hello('wn-s41d' || n, '41' || (100 + n), d, 1);
    perform _wn.press(e, _wn.at(d + 1, 20)); perform _wn.settle_as(e, 'failed', 'other', _wn.at(d + 1, 20)); perform screening_v2.whatsapp_reconcile(_wn.at(d + 1, 21), 50);
    perform _wn.ok(s, f || '/waits', (_wn.newest(e)).inbound_only, _wn.now_is(e, _wn.at(d + 1, 21))::text);
    a := _wn.attempt((_wn.newest(e)).id, _wn.at(d + 1, 40), 'ended', case when k = 'nothing_agreed' then 'disconnected' else 'callback_deferred' end, true);
    update screening_v2.phone_call_attempts set kind = 'inbound' where id = a;
    if k <> 'nothing_agreed' then
      perform screening_v2.phone_inbound_clear_marker((_wn.newest(e)).id, _wn.at(d + 1, 40), false);
      update screening_v2.phone_engagements set state_reason = 'callback_deferred_in_call', next_eligible_at = _wn.ist(d + 2, '10:00') where id = (_wn.newest(e)).id;
    end if;
    if k <> 'agreed' then
      q := screening_v2.whatsapp_queue_reply(_wn.tid(e), 'nat_ack', _wn.at(d + 1, 50))::text; perform _wn.ok(s, f || '/told', not (_wn.newest(e)).inbound_only, q);
      x := _wn.settle_as(e, 'failed', 'other', _wn.at(d + 1, 50)); perform _wn.ok(s, f || '/a_reply_failed', x = 1, x::text || coalesce(_wn.last_reply(e), '-'));
    end if;
    perform screening_v2.whatsapp_reconcile(_wn.at(d + 1, 60), 50); perform screening_v2.whatsapp_reconcile(_wn.at(d + 1, 61), 50); r := _wn.now_is(e, _wn.ist(d + 2, '10:05'));
    perform _wn.ok(s, f, case when k = 'nothing_agreed' then (r ->> 'marked')::boolean and r ->> 'rings' <> 'ok' else not (r ->> 'marked')::boolean and r ->> 'rings' = 'ok' end, r::text);
    perform _wn.quiet();
  end loop;

  -- they press, ring us and hang up while our reply is still on its way: the phone waits for that reply
  d := d + 4; e := _wn.wrote_hello('wn-s41x2', '41952', d, 1); perform _wn.press(e, _wn.at(d + 1, 20));
  a := _wn.attempt((_wn.newest(e)).id, _wn.at(d + 1, 20) + interval '20 seconds', 'ended', 'disconnected', true);
  update screening_v2.phone_call_attempts set kind = 'inbound' where id = a;
  r := _wn.now_is(e, _wn.at(d + 1, 21)); perform _wn.ok(s, 'rang_after/reply_on_its_way', r ->> 'rings' <> 'ok', r::text);
  perform _wn.send_all(_wn.at(d + 1, 21)); r := _wn.now_is(e, _wn.at(d + 1, 22));
  perform _wn.ok(s, 'rang_after/reply_out', r ->> 'rings' = 'ok' and r ->> 'last' = 'tap_calling', r::text);
  perform _wn.quiet();

  -- 5. a time cancelled while a call session is still bound: the round cannot wait, so it goes on tomorrow and says so
  d := d + 4; e := _wn.wrote_hello('wn-s41e', '41901', d, 1); perform _wn.press(e, _wn.at(d + 1, 20)); perform _wn.send_all(_wn.at(d + 1, 20));
  perform _wn.talked((_wn.newest(e)).id, _wn.at(d + 1, 21)); perform _wn.attempt((_wn.newest(e)).id, _wn.at(d + 1, 21), 'ended', 'disconnected', true);
  slot := _wn.s12(_wn.ist(d + 2, '17:00')); perform _wn.tap_btn(e, 'at', _wn.at(d + 1, 40), jsonb_build_object('book_slot', slot)); perform _wn.send_all(_wn.at(d + 1, 40));
  perform _wn.ok(s, 'cancel_bound/booked', _wn.last_reply(e) = 'bkok_' || slot, _wn.now_is(e, _wn.at(d + 1, 41))::text);
  perform _wn.tap_btn(e, 'unbook', _wn.at(d + 1, 50)); perform _wn.send_all(_wn.at(d + 1, 50)); r := _wn.now_is(e, _wn.at(d + 1, 51));
  perform _wn.ok(s, 'cancel_bound/true_word', r ->> 'last' = 'bkcancelled' and not (r ->> 'marked')::boolean and r ->> 'booked' is null and r ->> 'rings' <> 'ok', r::text);
  r := _wn.now_is(e, _wn.ist(d + 2, '11:30'));
  perform _wn.ok(s, 'cancel_bound/goes_on_tomorrow', r ->> 'rings' = 'ok', r::text);
  perform _wn.quiet();
end;
$$;

call _wn.count_rows();
do $$
declare n integer;
begin
  select count(*) into n from _wn.result;
  raise notice 'REPORT >> whatsapp natural: % checks passed', n;
end;
$$;

rollback;
