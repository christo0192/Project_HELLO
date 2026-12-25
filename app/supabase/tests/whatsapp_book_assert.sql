-- =====================================================================
-- 0246 "Book a call time" on WhatsApp (M063): behaviour on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every migration applied
-- (CI: scripts/test-whatsapp-book.sh, 0246 applied as a NON-superuser role, twice, after the six earlier
-- WhatsApp assert files; locally: the PGlite harness,
--   node run.mjs <repo> scripts/phone-canary/fixtures.sql app/supabase/tests/whatsapp_book_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wb FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- B00  posture: every 0246 function security definer, search_path only, service_role only; constants, grid,
--      the source CHECK, the switch ships off
-- B01  wb parity: schedule_phone_appointment for the three old sources and junk; the six re-declared
--      functions answer exactly as their hunk-stripped originals with no WhatsApp booking, the switch off and on
--      (whatsapp_plan's planned / skipped counts and notices on a mixed set of warm and cold rows included)
-- B02  wb X1 refusal writes nothing (full, full_day, not_yet, a forced schedule refusal)
-- B03  wb X1 success (cold: the booking, then the Yes and the deferral clear; the gate and the dial at the slot)
-- B04  wb X2 switch off (pk / at / times on an open cold question: no Yes, no tap, no call)
-- B05  wb X3 stop_maybe (cancelled at once; the reconcile closes the cycle; every entry answers confirm_stop)
-- B06  wb X3 stop and no (STOP on a warm booking, Not interested on a cold one: cancelled, cycle closed)
-- B07  wb X4 ask only (typed time and list row ask; only the Yes books)
-- B08  wb slot edges (08:45, 09:00, 20:45, 20:50, d3 20:45, d4 09:00, now + 10 min, past; the slot parser)
-- B09  wb two a day across jobs (the person, the line, a live booking elsewhere plus a dial)
-- B10  wb capacity (two live calls in one 15-minute slot)
-- B11  wb change and cancel (moved, the change cap, stale, again, cancel + deferral, kept)
-- B12  wb taken (a call-booked or staff-booked slot is never moved here)
-- B13  wb phone_parsing (closed with the dialler's hold, ok without)
-- B14  wb due read (at the start, not before, not at the end, not halted, not sibling-blocked, switch off)
-- B15  wb duplicate delivery (one booking, one reply)
-- B16  wb staff quiet, cap (a typed time while quiet; a tap books; the 9th reply of the day)
-- B17  wb switch and grants; the status read; the chat settle; the list mask; typed refusals; in_call
-- B18  wb stale cancel (review MINOR 1: an older Cancel delivered after a newer Yes changes nothing; an older
--      Yes delivered after a Cancel is stale)
-- B19  wb two calls a day at DIAL time (review M2): A books 17:00 at 08:30, B is dialled at 10:00 and 14:00, A's
--      booked dial is refused by the gate, the due read and admission; held, missed, the next call the next day;
--      the line; a call-booked slot keeps today's answer
-- B20  wb a slot that has ended is never dialled late (held through a halt); a call-booked one keeps today's answer
-- B21  wb a decline in words on a WARM thread HOLDS the booking until the candidate answers (review2 M2): a typed
--      warm no, then Not interested (cancelled, closed) or Call me (kept, dialled at its slot); a chat No on a cold
--      booking is today's buttons only (review3 B: nothing held; Not interested cancels); a chat Tomorrow keeps it
-- B21b wb review2 M2 continued: an unanswered No confirmation is never dialled at the booked time and the slot
--      expires as missed; a typed no on a cold booking is Not interested (review3 B: cancelled, closed, never
--      called the next morning); a bare "no" to the booking ask declines that time (the booked time stated again,
--      or the list; no confirmation, no hold); switch off: today's
-- B21c wb review3 A: every way of keeping the booking ends the hold (the same time typed again, its list row,
--      [Yes, call then] for it, a chat schedule turn); a "no" to a move ask while the hold is pending asks the
--      confirmation again and keeps the hold (never "your call is booked" while it would not be dialled)
-- B22  wb a WhatsApp booking that ended undialled (staff cancel, missed) defers the next ordinary call to 09:00
--      IST + the wait of the next day, as Call me tomorrow; a newer staff booking ends it; a missed call-booked
--      slot keeps today's answer
-- B23  wb review2 M1: "Call me now" after a WhatsApp booking ended ends that wait exactly as after Call me tomorrow
--      (staff cancel: stamped and dialled; missed, tapped at night: out of hours, dialled at 09:00); a tap while
--      still booked does not; a new WhatsApp booking ends it; a cold lead too
-- B24  wb review2 M3: a cycle held by the ended-booking wait is never in flight or stale for the warm planner and
--      gets no notice while held (other candidates' notices are queued, not skipped as queue_slow), in the plain
--      count and in the 0230 recount with a tap notice live
-- B25  wb review2 minor 1: an older typed no, Not interested or chat No turn never holds, cancels or closes a newer
--      booking
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wb;
create table _wb.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wb.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wb FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wb.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _wb.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
-- Day d of the run at an IST wall time.
create function _wb.ist(p_day integer, p_hhmm text)
returns timestamptz language sql stable as $$
  select ((date '2026-11-02' + p_day) + p_hhmm::time) at time zone 'Asia/Kolkata';
$$;
-- The 12-digit IST wall time of an instant (the slot code).
create function _wb.s12(p_at timestamptz)
returns text language sql stable as $$
  select to_char(p_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI');
$$;
create function _wb.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000ac'::uuid;
$$;

-- ── Fixtures (as whatsapp_tap_assert.sql) ────────────────────────────────
create function _wb.role(p_title text, p_bot text)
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

create table _wb.r (k text primary key, id uuid not null);
insert into _wb.r values
  ('legacy', _wb.role('wb legacy role', null)),
  ('cold',   _wb.role('wb cold agent', 'cold'));
create function _wb.r(p_k text) returns uuid language sql stable as $$ select id from _wb.r where k = p_k; $$;

create function _wb.mapping(p_tag text, p_role uuid, p_cold uuid default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, activation_at)
  values (p_tag || '-job', p_role, _wb.actor(), p_tag || '-hc', p_tag || '-ta',
          'enabled', 'manual', p_cold, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _wb.candidate(p_tag text, p_digits text, p_role uuid)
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

create function _wb.link(p_tag text, p_suffix text, p_map uuid, p_cand uuid, p_lane text default null)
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

create function _wb.eng(p_link uuid, p_state text default 'eligible', p_cycle integer default 1)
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
               then _wb.at(0) end, _wb.at(-1))
  returning id into v;
  return v;
end;
$$;

create function _wb.fx(p_tag text, p_digits text, p_lane text default null, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare m uuid; c uuid; l uuid; r uuid;
begin
  r := case when p_lane = 'cold' then _wb.r('cold') else _wb.r('legacy') end;
  m := _wb.mapping(p_tag, _wb.r('legacy'), case when p_lane = 'cold' then _wb.r('cold') end);
  c := _wb.candidate(p_tag, p_digits, r);
  l := _wb.link(p_tag, '', m, c, p_lane);
  return _wb.eng(l, p_state);
end;
$$;

create function _wb.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wb.cand_of(p_eng uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wb.digest_of(p_eng uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.phone_engagements e
    join screening_v2.candidates k on k.id = e.candidate_id where e.id = p_eng;
$$;
create function _wb.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wb.next_at(p_eng uuid) returns timestamptz language sql stable as $$
  select next_eligible_at from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wb.thread(p_eng uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select t.* from screening_v2.whatsapp_threads t where t.application_link_id = _wb.link_of(p_eng);
$$;
create function _wb.tid(p_eng uuid) returns uuid language sql stable as $$
  select t.id from screening_v2.whatsapp_threads t where t.application_link_id = _wb.link_of(p_eng);
$$;
create function _wb.gate(p_eng uuid, p_now timestamptz, p_kind text default 'initial') returns text language sql stable as $$
  select screening_v2.phone_whatsapp_gate(p_eng, p_kind, p_now);
$$;
create function _wb.replies(p_eng uuid, p_code text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.purpose = 'reply' and m.reply_code = p_code;
$$;
create function _wb.replies_like(p_eng uuid, p_prefix text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.purpose = 'reply' and m.reply_code like p_prefix || '%';
$$;
create function _wb.all_replies(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.purpose = 'reply';
$$;
create function _wb.last_reply(p_eng uuid) returns text language sql stable as $$
  select m.reply_code from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.purpose = 'reply'
   order by m.created_at desc, m.id desc limit 1;
$$;
-- The live appointment of the cycle (any source), and the count of live ones.
create function _wb.live(p_eng uuid) returns screening_v2.phone_appointments language sql stable as $$
  select ap.* from screening_v2.phone_appointments ap
   where ap.engagement_id = p_eng and ap.status in ('scheduled', 'confirmed') limit 1;
$$;
create function _wb.appts(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_appointments ap where ap.engagement_id = p_eng;
$$;
create function _wb.act(r jsonb, p_key text) returns integer language sql immutable as $$
  select coalesce((r -> 'actions' ->> p_key)::integer, 0);
$$;
create function _wb.check(p_eng uuid, p_slot timestamptz, p_now timestamptz, p_xpp boolean default false)
returns text language sql stable as $$
  select screening_v2.whatsapp_book_check(_wb.tid(p_eng), p_slot, p_xpp, p_now);
$$;
create function _wb.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_wa_book_due(p_now, 5, 30, false) d where d.id = p_eng);
$$;

-- One finished or live dial on p_eng.
create function _wb.attempt(p_eng uuid, p_at timestamptz, p_state text, p_outcome text, p_answered boolean,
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
          case when p_lease is not null then 'wb' end, p_lease, p_at)
  returning id into v;
  return v;
end;
$$;

-- A live appointment of another source on p_eng (as the phone lane books one), at p_start for 30 minutes.
create function _wb.booked(p_eng uuid, p_start timestamptz, p_source text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_start, p_start + interval '30 minutes', p_source,
                                                 case when p_source = 'hr_manual' then _wb.actor() end, null, p_now);
$$;

create function _wb.route(p_cold boolean, p_warm boolean) returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = p_cold, warm_on = p_warm,
         cold_on_at = case when p_cold then _wb.at(-30) end,
         warm_on_at = case when p_warm then _wb.at(-30) end,
         cold_first_on_at = case when p_cold then _wb.at(-30) end,
         warm_first_on_at = case when p_warm then _wb.at(-30) end,
         new_lead_ids = case when p_cold then '{wb-new-lead}'::text[] else '{}'::text[] end
   where control_key = 'default';
$$;
create function _wb.wa(p_warm boolean, p_cold boolean) returns void language sql as $$
  update screening_v2.whatsapp_control
     set warm_on = p_warm, cold_on = p_cold, tests_on = false,
         warm_first_on_at = case when p_warm then coalesce(warm_first_on_at, _wb.at(-30)) else warm_first_on_at end,
         cold_first_on_at = case when p_cold then coalesce(cold_first_on_at, _wb.at(-30)) else cold_first_on_at end,
         ever_on_at = case when p_warm or p_cold then coalesce(ever_on_at, _wb.at(-30)) else ever_on_at end,
         paused_at = null, pause_reason = null, updated_at = _wb.at(-30)
   where control_key = 'default';
$$;
create function _wb.book(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set book_on = p_on where control_key = 'default';
$$;
create function _wb.tap(p_on boolean) returns void language sql as $$
  update screening_v2.whatsapp_control set tap_on = p_on where control_key = 'default';
$$;
create function _wb.beat(p_now timestamptz) returns void language sql as $$
  select null::void from (select screening_v2.whatsapp_heartbeat(p_now)) x;
$$;
-- Every live booking and every waiting or booked cycle out of the next scenario's way.
create function _wb.quiet() returns void language sql as $$
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test', version = version + 1
   where status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _wb.at(0)
   where terminal_at is null and state in ('pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled');
$$;

create function _wb.send_all(p_now timestamptz)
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

-- A warm cycle with its notice sent at p_sent (the real planner and sender).
create function _wb.warm(p_tag text, p_digits text, p_sent timestamptz)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wb.quiet();
  perform _wb.route(false, false);
  perform _wb.wa(true, false);
  perform _wb.beat(p_sent);
  e := _wb.fx(p_tag, p_digits);
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wb.send_all(p_sent);
  if (select count(*) from screening_v2.whatsapp_messages m where m.engagement_id = e and m.status = 'sent') <> 1 then
    raise exception 'wb FAIL fixture/%: no warm notice sent', p_tag;
  end if;
  return e;
end;
$$;

-- A cold cycle with its question sent at p_sent.
create function _wb.cold(p_tag text, p_digits text, p_sent timestamptz)
returns uuid language plpgsql as $$
declare e uuid;
begin
  perform _wb.quiet();
  perform _wb.route(true, false);
  perform _wb.wa(false, true);
  perform _wb.beat(p_sent);
  e := _wb.fx(p_tag, p_digits, 'cold');
  perform screening_v2.whatsapp_plan(p_sent, 200, 15, 25);
  perform _wb.send_all(p_sent);
  if (_wb.thread(e)).question_sent_at is null then
    raise exception 'wb FAIL fixture/%: no cold question sent', p_tag;
  end if;
  return e;
end;
$$;

-- A warm thread written directly (no notice): for the ladder's own checks.
create function _wb.bare(p_eng uuid, p_at timestamptz, p_lane text default 'warm') returns uuid language sql as $$
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  values (_wb.link_of(p_eng), _wb.cand_of(p_eng), p_lane, _wb.digest_of(p_eng), p_at, p_at, p_at, p_at)
  returning id;
$$;

-- A booking button from the person behind p_eng (as the API reads it: no class, the 12 digits in book_slot,
-- the thread in thread_hint). p_mid repeats a delivery.
create function _wb.btn(p_eng uuid, p_choice text, p_slot text, p_at timestamptz, p_mid text default null,
                        p_xpp boolean default false)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex(coalesce(p_mid, 'in.' || gen_random_uuid()::text)),
    'from_sha', _wb.digest_of(p_eng),
    'kind', 'button', 'choice', p_choice, 'label', p_choice, 'book_slot', p_slot,
    'thread_hint', _wb.tid(p_eng)::text,
    'book_xpp', case when p_xpp then true end,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_at);
$$;
-- A typed message in reply to the newest message we sent, with the API's `book` item (or none).
create function _wb.typed(p_eng uuid, p_class text, p_text text, p_book jsonb, p_at timestamptz,
                          p_chat boolean default false)
returns jsonb language plpgsql as $$
declare v_ctx text;
begin
  select m.provider_sha256 into v_ctx from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
  return screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng),
    'context_sha', v_ctx,
    'thread_hint', case when v_ctx is null then _wb.tid(p_eng)::text end,
    'kind', 'text', 'class', p_class, 'text', p_text, 'book', p_book,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), p_chat, p_at);
end;
$$;
-- A today's-style button (yes / no / stop / tomorrow) in reply to the newest message we sent.
create function _wb.plain_btn(p_eng uuid, p_choice text, p_at timestamptz) returns jsonb language plpgsql as $$
declare v_ctx text;
begin
  select m.provider_sha256 into v_ctx from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
  return screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng),
    'context_sha', v_ctx,
    'thread_hint', case when v_ctx is null then _wb.tid(p_eng)::text end,
    'kind', 'button', 'choice', p_choice, 'label', p_choice,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_at);
end;
$$;

-- p_sql returns jsonb; run it and roll it back.
create function _wb.dry(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'WB001', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'WB001' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- ── The hunk-stripped originals, swapped in for one call ─────────────────
-- A 0246 hunk's `-- was: ` lines become the lines it replaced (the text after `-- was: `).
create function _wb.strip(p_src text) returns text language plpgsql immutable as $$
declare kept text[] := '{}'; ln text; inside boolean := false; m text[];
begin
  foreach ln in array string_to_array(p_src, E'\n') loop
    if ln ~ '^[ \t]*-- ▼ 0246 book ' then inside := true; continue; end if;
    if ln ~ '^[ \t]*-- ▲ 0246 book ' then inside := false; continue; end if;
    if inside then
      m := regexp_match(ln, '^[ \t]*-- was: (.*)$');
      if m is not null then kept := kept || m[1]; end if;
      continue;
    end if;
    kept := kept || ln;
  end loop;
  return array_to_string(kept, E'\n');
end;
$$;
create function _wb.swap() returns void language plpgsql as $$
declare f regprocedure; d text; s text;
begin
  foreach f in array array[
      'screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)'::regprocedure,
      'screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)'::regprocedure,
      'screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)'::regprocedure,
      'screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)'::regprocedure,
      'screening_v2.whatsapp_chat_settle(uuid,timestamptz,text,text,text,timestamptz)'::regprocedure,
      'screening_v2.whatsapp_plan(timestamptz,integer,integer,integer,boolean,text[])'::regprocedure] loop
    d := pg_get_functiondef(f);
    s := _wb.strip(d);
    if s = d then
      raise exception 'wb FAIL swap/%: no 0246 hunk in the live source', f;
    end if;
    execute s;
  end loop;
end;
$$;
create function _wb.run(p_sql text, p_strip boolean) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    if p_strip then perform _wb.swap(); end if;
    execute p_sql into r;
    raise exception using errcode = 'WB002', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'WB002' then
    return sqlerrm::jsonb;
  end;
end;
$$;
create function _wb.parity(p_s text, p_case text, p_sql text) returns jsonb language plpgsql as $$
declare a jsonb; b jsonb;
begin
  a := _wb.run(p_sql, false);
  b := _wb.run(p_sql, true);
  perform _wb.ok(p_s, p_case, a = b, format('live %s / original %s', a, b));
  return a;
end;
$$;
-- What an inbound did to one cycle: the answer, the cycle, the thread's answer fields, replies, appointments.
create function _wb.effect_sql(p_eng uuid, p_inbound text) returns text language sql immutable as $$
  select format($q$select jsonb_build_object(
      'answer', (%2$s) -> 'actions',
      'eng', (select jsonb_build_object('state', e.state, 'reason', e.state_reason, 'terminal', e.terminal_at,
                                        'next', e.next_eligible_at)
                from screening_v2.phone_engagements e where e.id = %1$L),
      'thr', (select jsonb_build_object('answer', t.answer, 'closed', t.closed_reason, 'opted', t.opted_out_at,
                                        'pending', t.pending_confirm, 'deferred', t.deferred_until, 'team', t.needs_team)
                from screening_v2.whatsapp_threads t where t.application_link_id = _wb.link_of(%1$L)),
      'replies', (select jsonb_agg(m.reply_code order by m.created_at, m.reply_code) from screening_v2.whatsapp_messages m
                   join screening_v2.whatsapp_threads t on t.id = m.thread_id
                  where t.application_link_id = _wb.link_of(%1$L) and m.purpose = 'reply'),
      'appts', (select jsonb_agg(jsonb_build_array(ap.source, ap.status, ap.cancel_reason) order by ap.created_at, ap.id)
                  from screening_v2.phone_appointments ap where ap.engagement_id = %1$L))$q$, p_eng, p_inbound);
$$;

-- One planner run, then (a later statement, so its rows are visible) the notices it wrote for p_engs, by position.
create function _wb.plan_effect(p_now timestamptz, p_engs uuid[]) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.whatsapp_plan(p_now, 200, 15, 25);
  return jsonb_build_object('plan', r, 'notices', (
    select jsonb_agg(jsonb_build_array(array_position(p_engs, m.engagement_id), m.purpose, m.status, m.failure_code)
                     order by array_position(p_engs, m.engagement_id), m.purpose, m.status, m.failure_code)
      from screening_v2.whatsapp_messages m
     where m.engagement_id = any (p_engs) and m.purpose in ('warm_notice', 'cold_question')));
end;
$$;
-- The "Call me now" button from the person behind p_eng (choice yes + tap), in reply to the newest message we sent.
create function _wb.tapnow(p_eng uuid, p_at timestamptz) returns jsonb language plpgsql as $$
declare v_ctx text;
begin
  select m.provider_sha256 into v_ctx from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wb.link_of(p_eng) and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
  return screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng), 'context_sha', v_ctx,
    'thread_hint', case when v_ctx is null then _wb.tid(p_eng)::text end,
    'kind', 'button', 'choice', 'yes', 'label', 'Call me now', 'tap', true,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_at);
end;
$$;
-- A typed message / a today's-style button whose Meta time p_at is older than its delivery p_now.
create function _wb.typed_late(p_eng uuid, p_class text, p_text text, p_at timestamptz, p_now timestamptz)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng), 'thread_hint', _wb.tid(p_eng)::text,
    'kind', 'text', 'class', p_class, 'text', p_text,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_now);
$$;
create function _wb.plain_late(p_eng uuid, p_choice text, p_at timestamptz, p_now timestamptz)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng), 'thread_hint', _wb.tid(p_eng)::text,
    'kind', 'button', 'choice', p_choice, 'label', p_choice,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_now);
$$;

insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan)
values ('wb-new-lead', 'New Lead', 'Lead', 0)
on conflict (stage_id) do nothing;

select _wb.route(false, false);
select _wb.tap(false);
select _wb.book(false);

-- ═══════════════════════════════════════════════════════════════════════
-- B00 posture.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B00_posture'; r record; n integer := 0; v jsonb;
begin
  perform _wb.ok(s, 'ships_off', (select not book_on from screening_v2.whatsapp_control where control_key = 'default'));
  perform _wb.ok(s, 'constants', screening_v2.whatsapp_book_daily_max() = 8 and screening_v2.whatsapp_book_slot_capacity() = 2
    and screening_v2.whatsapp_book_changes_max() = 3);
  perform _wb.ok(s, 'grid', screening_v2.whatsapp_book_grid()
    = array[time '09:30', time '11:00', time '12:30', time '14:00', time '15:30', time '17:00', time '18:30', time '20:00']);
  perform _wb.ok(s, 'window_9_to_21', screening_v2.phone_ist_window_open_at() = time '09:00'
    and screening_v2.phone_ist_window_close_at() = time '21:00');
  for r in select p.oid::regprocedure as f, p.prosecdef, p.proconfig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2'
              and (p.proname like 'whatsapp\_book\_%' or p.proname in ('whatsapp_chat_settle_book', 'set_whatsapp_book_switch',
                                                                      'list_phone_wa_book_due', 'schedule_phone_appointment',
                                                                      'whatsapp_apply_action', 'whatsapp_record_inbound',
                                                                      'phone_whatsapp_gate', 'whatsapp_chat_settle',
                                                                      'whatsapp_plan')) loop
    perform _wb.ok(s, 'definer ' || r.f, r.prosecdef);
    perform _wb.ok(s, 'search_path ' || r.f, r.proconfig = array['search_path=pg_catalog, screening_v2'], r.proconfig::text);
    perform _wb.ok(s, 'service_only ' || r.f,
      has_function_privilege('service_role', r.f, 'execute')
      and not has_function_privilege('anon', r.f, 'execute')
      and not has_function_privilege('authenticated', r.f, 'execute')
      and not has_function_privilege('public', r.f, 'execute'));
    n := n + 1;
  end loop;
  -- 19 whatsapp_book_* (the dial-time read included) + the chat settle, the switch, the due read + the six re-declared.
  perform _wb.ok(s, 'functions_counted', n = 28, n::text);
  -- the source CHECK: the three old sources and candidate_whatsapp; junk refused
  perform _wb.ok(s, 'source_check', pg_get_constraintdef((select oid from pg_constraint where conname = 'chk_phone_appointments_source'))
    like '%candidate_whatsapp%'
    and (select convalidated from pg_constraint where conname = 'chk_phone_appointments_source'));
  perform _wb.ok(s, 'switch_name_book', pg_get_constraintdef((select oid from pg_constraint where conname = 'chk_whatsapp_control_events_switch'))
    like '%''book''%' and pg_get_constraintdef((select oid from pg_constraint where conname = 'chk_whatsapp_control_events_switch'))
    like '%''staff_reply''%');
  perform _wb.ok(s, 'index', exists (select 1 from pg_indexes where schemaname = 'screening_v2'
                                       and indexname = 'idx_phone_appointments_whatsapp_live'));
  perform _wb.ok(s, 'thread_columns_default', not exists (select 1 from screening_v2.whatsapp_threads
                                                           where book_changes <> 0 or book_count_day <> 0
                                                              or book_tap_at is not null or book_cycle is not null));
  -- no SET clause but search_path on any function
  perform _wb.ok(s, 'no_custom_set_clause', not exists (
    select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace, unnest(p.proconfig) c
     where ns.nspname = 'screening_v2' and split_part(c, '=', 1) <> 'search_path'
       and (p.proname like 'whatsapp\_%' or p.proname in ('schedule_phone_appointment', 'list_phone_wa_book_due',
                                                         'set_whatsapp_book_switch'))));
  -- the slot parser
  perform _wb.ok(s, 'slot_parse', screening_v2.whatsapp_book_slot('202611031100') = _wb.ist(1, '11:00')
    and screening_v2.whatsapp_book_slot('202611032045') = _wb.ist(1, '20:45'));
  perform _wb.ok(s, 'slot_parse_refusals', screening_v2.whatsapp_book_slot('202611031110') is null
    and screening_v2.whatsapp_book_slot('202602301100') is null and screening_v2.whatsapp_book_slot('202613011100') is null
    and screening_v2.whatsapp_book_slot('202611032500') is null and screening_v2.whatsapp_book_slot('20261103110') is null
    and screening_v2.whatsapp_book_slot('2026110311000') is null and screening_v2.whatsapp_book_slot('abcdefghijkl') is null
    and screening_v2.whatsapp_book_slot(null) is null);
  v := screening_v2.whatsapp_book_switch_state();
  perform _wb.ok(s, 'switch_state', v->>'status' = 'ok' and v->>'book_on' = 'false' and (v->>'version') is not null, v::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B01 wb parity.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B01_parity'; e uuid; r jsonb; src text;
begin
  perform _wb.quiet();
  perform _wb.route(false, false);
  -- schedule_phone_appointment: the three old sources as today, junk refused, the new one accepted
  foreach src in array array['candidate_voice', 'hr_manual', 'system_deferral'] loop
    e := _wb.fx('wb-b01-' || src, case src when 'candidate_voice' then '00101' when 'hr_manual' then '00102' else '00103' end);
    r := _wb.booked(e, _wb.ist(1, '11:00'), src, _wb.at(1));
    perform _wb.ok(s, 'old_source_ok ' || src, r->>'status' = 'ok' and (_wb.live(e)).source = src, r::text);
  end loop;
  e := _wb.fx('wb-b01-junk', '00104');
  r := screening_v2.schedule_phone_appointment(e, _wb.ist(1, '11:00'), _wb.ist(1, '11:30'), 'whatsapp', null, null, _wb.at(1));
  perform _wb.ok(s, 'junk_source', r->>'status' = 'invalid_source', r::text);
  r := screening_v2.schedule_phone_appointment(e, _wb.ist(1, '11:00'), _wb.ist(1, '11:30'), null, null, null, _wb.at(1));
  perform _wb.ok(s, 'null_source', r->>'status' = 'invalid_source', r::text);
  begin
    insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
    values (e, _wb.ist(1, '12:00'), _wb.ist(1, '12:30'), screening_v2.phone_ist_date(_wb.ist(1, '12:00')), 'scheduled', 'nope');
    perform _wb.ok(s, 'junk_row_refused', false);
  exception when check_violation then
    perform _wb.ok(s, 'junk_row_refused', true);
  end;
  -- with no WhatsApp booking, the three re-declared functions answer as their hunk-stripped originals
  perform _wb.parity(s, 'schedule_old_source', format(
    $q$select screening_v2.schedule_phone_appointment(%L, %L, %L, 'candidate_voice', null, null, %L) - 'appointment_id'$q$,
    e, _wb.ist(1, '14:00'), _wb.ist(1, '14:30'), _wb.at(1)));
  perform _wb.parity(s, 'schedule_junk', format(
    $q$select screening_v2.schedule_phone_appointment(%L, %L, %L, 'bogus', null, null, %L)$q$,
    e, _wb.ist(1, '14:00'), _wb.ist(1, '14:30'), _wb.at(1)));
end;
$$;

do $$
declare s constant text := 'B01_parity_inbound'; w uuid; c uuid;
begin
  -- warm: a STOP phrase, a STOP, a typed time with the switch off (no book item read), a booking-free tomorrow
  w := _wb.warm('wb-b01w', '00111', _wb.at(2, 1));
  perform _wb.parity(s, 'warm_stop_maybe', _wb.effect_sql(w, format(
    $q$_wb.typed(%L, 'stop_maybe', 'stop calling me at 5 pm', null, %L)$q$, w, _wb.at(2, 3))));
  perform _wb.parity(s, 'warm_stop', _wb.effect_sql(w, format(
    $q$_wb.plain_btn(%L, 'stop', %L)$q$, w, _wb.at(2, 3))));
  perform _wb.parity(s, 'warm_tomorrow', _wb.effect_sql(w, format(
    $q$_wb.plain_btn(%L, 'tomorrow', %L)$q$, w, _wb.at(2, 3))));
  perform _wb.parity(s, 'warm_typed_time_switch_off', _wb.effect_sql(w, format(
    $q$_wb.typed(%L, 'other', 'tomorrow 11 am', jsonb_build_object('kind', 'at', 'slot', '202611051100'), %L, true)$q$,
    w, _wb.at(2, 3))));
  -- the typed warm no and a chat No confirmation with no booking: exactly as before
  perform _wb.parity(s, 'warm_typed_no', _wb.effect_sql(w, format(
    $q$_wb.typed(%L, 'no', 'no', null, %L)$q$, w, _wb.at(2, 3))));
  perform _wb.parity(s, 'warm_chat_confirm_no', _wb.effect_sql(w, format(
    $q$screening_v2.whatsapp_chat_settle(%L, %L, 'confirm', null, 'no', %L)$q$, _wb.tid(w), _wb.at(2, 2), _wb.at(2, 3))));
  perform _wb.parity(s, 'warm_chat_confirm_tomorrow', _wb.effect_sql(w, format(
    $q$screening_v2.whatsapp_chat_settle(%L, %L, 'confirm', null, 'tomorrow', %L)$q$, _wb.tid(w), _wb.at(2, 2), _wb.at(2, 3))));
  -- the gate with no WhatsApp booking, every kind, before and after the notice wait, and with a call-booked slot
  perform _wb.parity(s, 'gate_warm_initial_wait', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'initial', %L))$q$, w, _wb.at(2, 3)));
  perform _wb.parity(s, 'gate_warm_initial', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'initial', %L))$q$, w, _wb.at(2, 30)));
  perform _wb.parity(s, 'gate_warm_retry', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'no_answer_retry', %L))$q$, w, _wb.at(2, 30)));
  perform _wb.parity(s, 'gate_warm_scheduled', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'scheduled', %L))$q$, w, _wb.at(2, 30)));
  perform _wb.parity(s, 'gate_warm_reconnect', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'reconnect', %L))$q$, w, _wb.at(2, 30)));
  perform _wb.parity(s, 'gate_warm_voice_booked', format(
    $q$select jsonb_build_array(_wb.booked(%1$L, %2$L, 'candidate_voice', %3$L) ->> 'status',
                                screening_v2.phone_whatsapp_gate(%1$L, 'scheduled', %2$L),
                                screening_v2.phone_due_row_dialable(%1$L, %2$L))$q$,
    w, _wb.ist(3, '11:00'), _wb.at(2, 30)));
  -- cold: Not interested, the Yes button, a typed no
  c := _wb.cold('wb-b01c', '00112', _wb.at(3, 1));
  perform _wb.parity(s, 'cold_no_button', _wb.effect_sql(c, format(
    $q$_wb.plain_btn(%L, 'no', %L)$q$, c, _wb.at(3, 3))));
  perform _wb.parity(s, 'cold_yes_button', _wb.effect_sql(c, format(
    $q$_wb.plain_btn(%L, 'yes', %L)$q$, c, _wb.at(3, 3))));
  perform _wb.parity(s, 'cold_typed_no', _wb.effect_sql(c, format(
    $q$_wb.typed(%L, 'no', 'no', null, %L)$q$, c, _wb.at(3, 3))));
  perform _wb.parity(s, 'cold_stop', _wb.effect_sql(c, format(
    $q$_wb.plain_btn(%L, 'stop', %L)$q$, c, _wb.at(3, 3))));
  perform _wb.parity(s, 'cold_chat_confirm_no', _wb.effect_sql(c, format(
    $q$screening_v2.whatsapp_chat_settle(%L, %L, 'confirm', null, 'no', %L)$q$, _wb.tid(c), _wb.at(3, 2), _wb.at(3, 3))));
  perform _wb.parity(s, 'gate_cold_open', format(
    $q$select to_jsonb(screening_v2.phone_whatsapp_gate(%L, 'initial', %L))$q$, c, _wb.at(3, 3)));
  perform _wb.parity(s, 'gate_cold_yes', format(
    $q$select jsonb_build_array(_wb.plain_btn(%1$L, 'yes', %2$L) -> 'actions',
                                screening_v2.phone_whatsapp_gate(%1$L, 'initial', %2$L),
                                screening_v2.phone_due_row_dialable(%1$L, %2$L))$q$, c, _wb.at(3, 3)));
end;
$$;

-- With the switch ON (booking offered) and no WhatsApp booking anywhere: every re-declared path a decline or the
-- planner takes answers exactly as its hunk-stripped original.
do $$
declare s constant text := 'B01_parity_book_on'; w uuid; c uuid; e0 uuid; e1 uuid; e2 uuid; e3 uuid; c1 uuid; c2 uuid;
begin
  w := _wb.warm('wb-b01bw', '00121', _wb.at(56, 1));
  perform _wb.book(true);
  perform _wb.parity(s, 'warm_typed_no_on', _wb.effect_sql(w, format(
    $q$_wb.typed(%L, 'no', 'no', null, %L)$q$, w, _wb.at(56, 3))));
  perform _wb.parity(s, 'warm_no_button_on', _wb.effect_sql(w, format(
    $q$_wb.plain_btn(%L, 'no', %L)$q$, w, _wb.at(56, 3))));
  perform _wb.parity(s, 'warm_chat_confirm_no_on', _wb.effect_sql(w, format(
    $q$screening_v2.whatsapp_chat_settle(%L, %L, 'confirm', null, 'no', %L)$q$, _wb.tid(w), _wb.at(56, 2), _wb.at(56, 3))));
  perform _wb.parity(s, 'warm_tap_on', _wb.effect_sql(w, format(
    $q$_wb.tapnow(%L, %L)$q$, w, _wb.at(56, 3))));
  c := _wb.cold('wb-b01bc', '00122', _wb.at(57, 1));
  perform _wb.book(true);
  perform _wb.parity(s, 'cold_typed_no_on', _wb.effect_sql(c, format(
    $q$_wb.typed(%L, 'no', 'no', null, %L)$q$, c, _wb.at(57, 3))));
  perform _wb.parity(s, 'cold_no_button_on', _wb.effect_sql(c, format(
    $q$_wb.plain_btn(%L, 'no', %L)$q$, c, _wb.at(57, 3))));
  perform _wb.parity(s, 'cold_chat_confirm_no_on', _wb.effect_sql(c, format(
    $q$screening_v2.whatsapp_chat_settle(%L, %L, 'confirm', null, 'no', %L)$q$, _wb.tid(c), _wb.at(57, 2), _wb.at(57, 3))));
  -- whatsapp_plan on a mixed set: warm and cold lanes on, one warm notice in flight and stale (sent 09:06, its row
  -- still undialled at 10:00), three new warm rows, two new cold rows; then the same with the stale row dialled
  perform _wb.quiet();
  perform _wb.route(true, false);
  perform _wb.wa(true, true);
  perform _wb.beat(_wb.at(58, 1));
  e0 := _wb.fx('wb-b01p0', '00130');
  perform screening_v2.whatsapp_plan(_wb.at(58, 1), 200, 15, 25);
  perform _wb.send_all(_wb.at(58, 1));
  perform _wb.ok(s, 'plan_fixture', (select count(*) from screening_v2.whatsapp_messages m
                                      where m.engagement_id = e0 and m.purpose = 'warm_notice' and m.status = 'sent') = 1);
  e1 := _wb.fx('wb-b01p1', '00131');
  e2 := _wb.fx('wb-b01p2', '00132');
  e3 := _wb.fx('wb-b01p3', '00133');
  c1 := _wb.fx('wb-b01p4', '00134', 'cold');
  c2 := _wb.fx('wb-b01p5', '00135', 'cold');
  perform _wb.beat(_wb.at(58, 55));
  perform _wb.ok(s, 'plan_stale_skips', (_wb.parity(s, 'plan_mixed_stale', format(
    $q$select _wb.plan_effect(%L, array[%L, %L, %L, %L, %L, %L]::uuid[])$q$,
    _wb.at(58, 55), e0, e1, e2, e3, c1, c2)) -> 'plan' ->> 'warm_skipped')::integer = 3);
  perform _wb.attempt(e0, _wb.at(58, 20), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'plan_fresh_queues', (_wb.parity(s, 'plan_mixed_fresh', format(
    $q$select _wb.plan_effect(%L, array[%L, %L, %L, %L, %L, %L]::uuid[])$q$,
    _wb.at(58, 55), e0, e1, e2, e3, c1, c2)) -> 'plan' ->> 'warm_queued')::integer = 3);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B02 wb X1 refusal writes nothing.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'B02_x1_refusal'; e uuid; o1 uuid; o2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
  slot timestamptz; nxt timestamptz; i integer; v jsonb;
begin
  for i in 1..4 loop
    e := _wb.cold('wb-b02-' || i, '0020' || i, _wb.at(4 + i, 1));
    perform _wb.book(true);
    -- an older pending confirmation and a deferral of this cycle, so a refusal can be seen to keep them
    update screening_v2.whatsapp_threads
       set pending_confirm = 'tomorrow', pending_confirm_at = _wb.at(4 + i, 2),
           deferred_until = _wb.at(4 + i, 600), deferrals = 1, deferral_cycle = 1
     where id = _wb.tid(e);
    slot := _wb.ist(4 + i, '17:00');
    if i = 1 then
      -- full: two live calls of other people in the slot
      o1 := _wb.fx('wb-b02-o1', '00291'); o2 := _wb.fx('wb-b02-o2', '00292');
      perform _wb.booked(o1, slot, 'hr_manual', _wb.at(4 + i, 3));
      perform _wb.booked(o2, slot + interval '10 minutes', 'candidate_voice', _wb.at(4 + i, 3));
      perform _wb.ok(s, 'is_full', _wb.check(e, slot, _wb.at(4 + i, 5)) = 'full');
    elsif i = 2 then
      -- full_day: two counted dials of the cycle today
      perform _wb.attempt(e, _wb.at(4 + i, 3), 'ended', 'no_answer', false);
      perform _wb.attempt(e, _wb.at(4 + i, 4), 'ended', 'no_answer', false);
      perform _wb.ok(s, 'is_full_day', _wb.check(e, slot, _wb.at(4 + i, 5)) = 'full_day');
    elsif i = 3 then
      -- not_yet: the cycle's own time gate is tomorrow
      update screening_v2.phone_engagements set next_eligible_at = _wb.ist(5 + i, '12:00') where id = e;
      perform _wb.ok(s, 'is_not_yet', _wb.check(e, slot, _wb.at(4 + i, 5)) = 'not_yet');
    end if;
    nxt := _wb.next_at(e);
    if i < 4 then
      r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(4 + i, 5));
      perform _wb.ok(s, 'refused_' || i, _wb.act(r, 'book_take_' || case i when 1 then 'full' when 2 then 'full_day' else 'not_yet' end) = 1, r::text);
    else
      -- a forced refusal by schedule_phone_appointment itself (the slot check said ok)
      perform _wb.ok(s, 'is_ok', _wb.check(e, slot, _wb.at(4 + i, 5)) = 'ok');
      -- swap in a schedule that writes a booking and then refuses, take, read the thread, roll back
      begin
        execute $f$create or replace function screening_v2.schedule_phone_appointment(
          p_engagement_id uuid, p_starts_at timestamptz, p_ends_at timestamptz, p_source text,
          p_actor_id uuid default null, p_expected_version integer default null, p_now timestamptz default now())
          returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $b$
          begin
            update screening_v2.phone_engagements set state = 'scheduled', version = version + 1 where id = p_engagement_id;
            insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
            values (p_engagement_id, p_starts_at, p_ends_at, screening_v2.phone_ist_date(p_starts_at), 'scheduled', p_source);
            return jsonb_build_object('status', 'version_conflict');
          end $b$ $f$;
        r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(4 + i, 5));
        t := _wb.thread(e);
        v := jsonb_build_object('r', r, 'answer', t.answer, 'pending', t.pending_confirm, 'deferred', t.deferred_until,
                                'appts', _wb.appts(e), 'state', _wb.state(e), 'next', _wb.next_at(e),
                                'replies', _wb.all_replies(e), 'list', _wb.replies_like(e, 'bklistg_'),
                                'count', t.book_count_day, 'changes', t.book_changes, 'cycle', t.book_cycle,
                                'tap_at', t.book_tap_at);
        raise exception using errcode = 'WB003', message = v::text;
      exception when sqlstate 'WB003' then
        v := sqlerrm::jsonb;
      end;
      perform _wb.ok(s, 'forced_refused', _wb.act(v->'r', 'book_take_refused') = 1, v::text);
      perform _wb.ok(s, 'forced_nothing_written', v->>'answer' is null and v->>'pending' = 'tomorrow'
        and (v->>'deferred')::timestamptz = _wb.at(4 + i, 600) and (v->>'appts')::integer = 0 and v->>'state' = 'eligible/-'
        and v->>'next' is null and v->>'changes' = '0' and v->>'cycle' is null and v->>'tap_at' is null, v::text);
      perform _wb.ok(s, 'forced_only_the_list', (v->>'replies')::integer = 1 and (v->>'list')::integer = 1
        and (v->>'count')::integer = 1, v::text);
      perform _wb.ok(s, 'schedule_restored', (_wb.booked(_wb.fx('wb-b02-chk', '00299'), _wb.ist(4 + i, '18:00'), 'hr_manual', _wb.at(4 + i, 6)))->>'status' = 'ok');
      continue;
    end if;
    t := _wb.thread(e);
    perform _wb.ok(s, 'no_yes_' || i, t.answer is null and t.answer_at is null);
    perform _wb.ok(s, 'kept_confirm_and_deferral_' || i, t.pending_confirm = 'tomorrow'
      and t.deferred_until = _wb.at(4 + i, 600) and t.deferrals = 1);
    perform _wb.ok(s, 'no_appointment_' || i, (_wb.live(e)).id is null and _wb.state(e) = 'eligible/-');
    perform _wb.ok(s, 'next_unchanged_' || i, _wb.next_at(e) is not distinct from nxt);
    perform _wb.ok(s, 'only_the_reply_' || i, _wb.all_replies(e) = 1 and _wb.replies_like(e, 'bklistg_') = 1
      and t.book_count_day = 1 and t.book_tap_at is null and t.book_cycle is null and t.tap_at is null, _wb.last_reply(e));
    perform _wb.ok(s, 'gate_still_holds_' || i, _wb.gate(e, slot, 'scheduled') <> 'ok' or i = 2, _wb.gate(e, slot, 'scheduled'));
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B03 wb X1 success.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B03_x1_success'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
  ap screening_v2.phone_appointments%rowtype; slot timestamptz;
begin
  e := _wb.cold('wb-b03', '00301', _wb.at(10, 1));
  perform _wb.book(true);
  update screening_v2.whatsapp_threads
     set pending_confirm = 'tomorrow', pending_confirm_at = _wb.at(10, 2),
         deferred_until = _wb.at(11, 60), deferrals = 1, deferral_cycle = 1
   where id = _wb.tid(e);
  slot := _wb.ist(11, '17:00');
  perform _wb.ok(s, 'held_before', _wb.gate(e, slot, 'scheduled') <> 'ok', _wb.gate(e, slot, 'scheduled'));
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(10, 5));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  perform _wb.ok(s, 'appointment', ap.source = 'candidate_whatsapp' and ap.starts_at = slot
    and ap.ends_at = slot + interval '30 minutes' and ap.status = 'scheduled');
  perform _wb.ok(s, 'engagement_scheduled', _wb.state(e) like 'scheduled/%');
  t := _wb.thread(e);
  perform _wb.ok(s, 'cold_yes', t.answer = 'yes' and t.answer_source = 'button' and t.answer_at = _wb.at(10, 5));
  perform _wb.ok(s, 'cleared', t.pending_confirm is null and t.deferred_until is null);
  perform _wb.ok(s, 'book_fields', t.book_cycle = 1 and t.book_changes = 0 and t.book_tap_at = _wb.at(10, 5));
  perform _wb.ok(s, 'reply', _wb.replies(e, 'bkok_' || _wb.s12(slot)) = 1 and _wb.all_replies(e) = 1);
  perform _wb.ok(s, 'gate_ok_at_slot', _wb.gate(e, slot, 'scheduled') = 'ok', _wb.gate(e, slot, 'scheduled'));
  perform _wb.ok(s, 'not_dialable_before', not screening_v2.phone_due_row_dialable(e, slot - interval '1 minute'));
  perform _wb.ok(s, 'dialable_at_slot', screening_v2.phone_due_row_dialable(e, slot));
  perform _wb.ok(s, 'listed_at_slot', _wb.listed(e, slot) and not _wb.listed(e, slot - interval '1 minute'));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'wb', 5, slot + interval '1 minute');
  perform _wb.ok(s, 'admitted_at_slot', r->>'status' = 'ok', r::text);
  -- a booking at 20:45 ends at 21:00
  e := _wb.warm('wb-b03b', '00302', _wb.at(12, 1));
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(13, '20:45')), _wb.at(12, 5));
  perform _wb.ok(s, 'late_slot_booked', _wb.act(r, 'book_take_ok') = 1 and (_wb.live(e)).ends_at = _wb.ist(13, '21:00'), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B04 wb X2 switch off.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B04_x2_switch_off'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype; slot text;
begin
  e := _wb.cold('wb-b04', '00401', _wb.at(14, 1));
  perform _wb.book(false);
  perform _wb.tap(true);           -- the cold Yes fast lane is on: a booking tap must never reach it
  slot := _wb.s12(_wb.ist(14, '17:00'));
  r := _wb.btn(e, 'pick', slot, _wb.at(14, 3));
  perform _wb.ok(s, 'pick_off', _wb.act(r, 'book_off') = 1, r::text);
  r := _wb.btn(e, 'at', slot, _wb.at(14, 4));
  perform _wb.ok(s, 'at_off', _wb.act(r, 'book_off') = 1, r::text);
  r := _wb.btn(e, 'times', null, _wb.at(14, 5));
  perform _wb.ok(s, 'times_off', _wb.act(r, 'book_off') = 1, r::text);
  t := _wb.thread(e);
  perform _wb.ok(s, 'no_yes', t.answer is null and t.answer_at is null);
  perform _wb.ok(s, 'no_tap', t.tap_at is null and t.tap_outcome is null);
  perform _wb.ok(s, 'no_appointment', _wb.appts(e) = 0 and _wb.state(e) = 'eligible/-');
  perform _wb.ok(s, 'no_call', not screening_v2.phone_due_row_dialable(e, _wb.at(14, 6))
    and not exists (select 1 from screening_v2.list_phone_wa_tap_due(_wb.at(14, 6), 5, 30, false) d where d.id = e)
    and not _wb.listed(e, _wb.at(14, 6)));
  perform _wb.ok(s, 'bknone_team', _wb.replies(e, 'bknone') = 3 and _wb.all_replies(e) = 3 and t.needs_team);
  -- a typed time with the switch off takes today's path (chat off: kept for the team, the fixed reply)
  r := _wb.typed(e, 'other', 'today 5 pm', jsonb_build_object('kind', 'at', 'slot', slot), _wb.at(14, 7));
  perform _wb.ok(s, 'typed_today', _wb.act(r, 'fallback') = 1 and _wb.replies(e, 'bkask_' || slot) = 0, r::text);
  -- Cancel this time acts whatever the switch (nothing booked: nothing to cancel, no reply)
  r := _wb.btn(e, 'unbook', null, _wb.at(14, 8));
  perform _wb.ok(s, 'unbook_none', _wb.act(r, 'book_cancel_none') = 1, r::text);
  perform _wb.tap(false);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B05 wb X3 stop_maybe.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B05_x3_stop_maybe'; e uuid; r jsonb; slot timestamptz; ap screening_v2.phone_appointments%rowtype;
begin
  -- Thursday (day 17 = 2026-11-19), booked for Sunday 11:00
  e := _wb.warm('wb-b05', '00501', _wb.at(17, 1));
  perform _wb.book(true);
  slot := _wb.ist(20, '11:00');
  perform _wb.ok(s, 'sunday', extract(isodow from slot at time zone 'Asia/Kolkata') = 7
    and extract(isodow from _wb.at(17) at time zone 'Asia/Kolkata') = 4);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(17, 5));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := _wb.typed(e, 'stop_maybe', 'pls stop calling me', null, _wb.at(17, 10));
  perform _wb.ok(s, 'stop_maybe', _wb.act(r, 'stop_maybe') = 1, r::text);
  perform _wb.ok(s, 'cancelled_at_once', (_wb.live(e)).id is null and (select status = 'cancelled' and cancel_reason = 'candidate_request'
    from screening_v2.phone_appointments where id = ap.id) and _wb.state(e) = 'eligible/-');
  perform _wb.ok(s, 'held', _wb.gate(e, _wb.at(17, 11), 'scheduled') = 'wa_confirm' and _wb.gate(e, _wb.at(17, 11)) = 'wa_confirm'
    and not _wb.listed(e, slot));
  -- every booking entry while the confirmation is pending books nothing and repeats the confirmation
  r := _wb.typed(e, 'other', 'sunday 11 am', jsonb_build_object('kind', 'at', 'slot', _wb.s12(slot)), _wb.at(17, 11));
  perform _wb.ok(s, 'typed_confirm', _wb.act(r, 'book_ask_stop_pending') = 1, r::text);
  r := _wb.btn(e, 'pick', _wb.s12(slot), _wb.at(17, 12));
  perform _wb.ok(s, 'pick_confirm', _wb.act(r, 'book_ask_stop_pending') = 1, r::text);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(17, 13));
  perform _wb.ok(s, 'at_confirm', _wb.act(r, 'book_take_stop_pending') = 1, r::text);
  r := _wb.btn(e, 'times', null, _wb.at(17, 14));
  perform _wb.ok(s, 'times_confirm', _wb.act(r, 'book_list_stop_pending') = 1, r::text);
  perform _wb.ok(s, 'confirm_stop_each', _wb.replies(e, 'confirm_stop') = 5 and (_wb.live(e)).id is null
    and (_wb.thread(e)).needs_team, _wb.replies(e, 'confirm_stop')::text);
  -- 48 hours later the reconcile closes the cycle (no booking left, so not busy)
  perform screening_v2.whatsapp_reconcile(_wb.at(19, 15), 1000);
  perform _wb.ok(s, 'cycle_closed', _wb.state(e) = 'cancelled/whatsapp_opt_out'
    and (select terminal_at is not null from screening_v2.phone_engagements where id = e), _wb.state(e));
  perform _wb.ok(s, 'never_dialled_sunday', not _wb.listed(e, slot)
    and (screening_v2.admit_phone_attempt(e, 'initial', 'wb', 5, slot)) ->> 'status' <> 'ok');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B06 wb X3 stop and no.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B06_x3_stop_and_no'; e uuid; r jsonb; slot timestamptz; ap uuid;
begin
  -- warm: STOP with a booking
  e := _wb.warm('wb-b06w', '00601', _wb.at(21, 1));
  perform _wb.book(true);
  slot := _wb.ist(22, '11:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(21, 5));
  perform _wb.ok(s, 'warm_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := (_wb.live(e)).id;
  r := _wb.plain_btn(e, 'stop', _wb.at(21, 10));
  perform _wb.ok(s, 'stop', _wb.act(r, 'stop') = 1, r::text);
  perform _wb.ok(s, 'stop_cancelled', (select status = 'cancelled' and cancel_reason = 'candidate_request'
    from screening_v2.phone_appointments where id = ap));
  perform _wb.ok(s, 'stop_cycle_closed', _wb.state(e) = 'cancelled/whatsapp_opt_out', _wb.state(e));
  perform _wb.ok(s, 'stop_never_dialled', not _wb.listed(e, slot));
  -- after the STOP every booking entry is refused (opted out)
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(21, 11));
  perform _wb.ok(s, 'after_stop', _wb.act(r, 'opted_out') = 1 and (_wb.live(e)).id is null, r::text);
  -- cold: a booking (which was the Yes), then Not interested
  e := _wb.cold('wb-b06c', '00602', _wb.at(23, 1));
  perform _wb.book(true);
  slot := _wb.ist(24, '12:30');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(23, 5));
  perform _wb.ok(s, 'cold_booked', _wb.act(r, 'book_take_ok') = 1 and (_wb.thread(e)).answer = 'yes', r::text);
  ap := (_wb.live(e)).id;
  r := _wb.plain_btn(e, 'no', _wb.at(23, 10));
  perform _wb.ok(s, 'no', _wb.act(r, 'no') = 1, r::text);
  perform _wb.ok(s, 'no_cancelled', (select status = 'cancelled' and cancel_reason = 'candidate_request'
    from screening_v2.phone_appointments where id = ap));
  perform _wb.ok(s, 'no_cycle_closed', _wb.state(e) = 'cancelled/whatsapp_not_interested'
    and not (_wb.thread(e)).needs_team and _wb.replies(e, 'not_interested') = 1, _wb.state(e));
  -- a closed question: any booking entry gets tap_closed and the team looks
  r := _wb.btn(e, 'pick', _wb.s12(slot), _wb.at(23, 11));
  perform _wb.ok(s, 'closed_after_no', _wb.act(r, 'book_ask_closed') = 1 and _wb.replies(e, 'tap_closed') = 1
    and (_wb.thread(e)).needs_team, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B07 wb X4 ask only.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B07_x4_ask_only'; e uuid; r jsonb; slot timestamptz; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wb.cold('wb-b07', '00701', _wb.at(25, 1));
  perform _wb.book(true);
  slot := _wb.ist(26, '11:00');
  r := _wb.typed(e, 'other', 'tomorrow 11 am', jsonb_build_object('kind', 'at', 'slot', _wb.s12(slot)), _wb.at(25, 3));
  perform _wb.ok(s, 'typed_asks', _wb.act(r, 'book_ask_ok') = 1 and _wb.replies(e, 'bkask_' || _wb.s12(slot)) = 1, r::text);
  t := _wb.thread(e);
  perform _wb.ok(s, 'typed_no_booking', _wb.appts(e) = 0 and t.answer is null and t.book_count_day = 1);
  -- a typed "yes" with a time also only asks (C3: no Yes)
  r := _wb.typed(e, 'yes', 'yes 11 am tomorrow', jsonb_build_object('kind', 'at', 'slot', _wb.s12(slot)), _wb.at(25, 4));
  perform _wb.ok(s, 'typed_yes_asks', _wb.act(r, 'book_ask_ok') = 1 and (_wb.thread(e)).answer is null, r::text);
  r := _wb.btn(e, 'pick', _wb.s12(slot), _wb.at(25, 5));
  perform _wb.ok(s, 'row_asks', _wb.act(r, 'book_ask_ok') = 1 and _wb.replies(e, 'bkask_' || _wb.s12(slot)) = 3
    and _wb.appts(e) = 0 and (_wb.thread(e)).answer is null, r::text);
  r := _wb.btn(e, 'times', null, _wb.at(25, 6));
  perform _wb.ok(s, 'times_lists', _wb.act(r, 'book_list') = 1 and _wb.replies_like(e, 'bklist_') = 1 and _wb.appts(e) = 0, r::text);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(25, 7));
  perform _wb.ok(s, 'yes_books', _wb.act(r, 'book_take_ok') = 1 and (_wb.live(e)).starts_at = slot
    and (_wb.thread(e)).answer = 'yes', r::text);
  -- the ask for the time already held answers with the booked time
  r := _wb.btn(e, 'pick', _wb.s12(slot), _wb.at(25, 8));
  perform _wb.ok(s, 'have', _wb.act(r, 'book_ask_have') = 1 and _wb.replies(e, 'bkhave_' || _wb.s12(slot)) = 1, r::text);
  -- a bad slot in a row: the plain list
  r := _wb.btn(e, 'pick', '202611271110', _wb.at(25, 9));
  perform _wb.ok(s, 'bad_row_lists', _wb.act(r, 'book_ask_invalid') = 1 and _wb.replies_like(e, 'bklist_') = 2, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B08 wb slot edges.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B08_slot_edges'; e uuid; n timestamptz := _wb.at(27);   -- 09:05 IST
begin
  perform _wb.quiet();
  perform _wb.route(false, false);
  perform _wb.wa(true, false);
  e := _wb.fx('wb-b08', '00801');
  perform _wb.bare(e, _wb.at(27, -10));
  perform _wb.ok(s, '0845', _wb.check(e, _wb.ist(28, '08:45'), n) = 'out_of_hours');
  perform _wb.ok(s, '0900', _wb.check(e, _wb.ist(28, '09:00'), n) = 'ok');
  perform _wb.ok(s, '2045', _wb.check(e, _wb.ist(28, '20:45'), n) = 'ok');
  perform _wb.ok(s, '2050', _wb.check(e, _wb.ist(28, '20:50'), n) = 'invalid');
  perform _wb.ok(s, '2100', _wb.check(e, _wb.ist(28, '21:00'), n) = 'out_of_hours');
  perform _wb.ok(s, 'd3_2045', _wb.check(e, _wb.ist(30, '20:45'), n) = 'ok');
  perform _wb.ok(s, 'd3_2359', _wb.check(e, _wb.ist(30, '23:45'), n) = 'out_of_hours');
  perform _wb.ok(s, 'd4_0000', _wb.check(e, _wb.ist(31, '00:00'), n) = 'too_far');
  perform _wb.ok(s, 'd4_0900', _wb.check(e, _wb.ist(31, '09:00'), n) = 'too_far');
  perform _wb.ok(s, 'now_plus_10', _wb.check(e, _wb.ist(27, '09:15'), n) = 'too_soon');
  perform _wb.ok(s, 'now_plus_25', _wb.check(e, _wb.ist(27, '09:30'), n) = 'ok');
  perform _wb.ok(s, 'past', _wb.check(e, _wb.ist(27, '09:00'), n) = 'past');
  perform _wb.ok(s, 'seconds', _wb.check(e, _wb.ist(28, '11:00') + interval '1 second', n) = 'invalid');
  perform _wb.ok(s, 'nulls', screening_v2.whatsapp_book_check(null, _wb.ist(28, '11:00'), false, n) = 'invalid'
    and _wb.check(e, null, n) = 'invalid' and _wb.check(e, _wb.ist(28, '11:00'), null) = 'invalid'
    and screening_v2.whatsapp_book_check(_wb.tid(e), _wb.ist(28, '11:00'), null, n) = 'invalid'
    and _wb.check(e, _wb.ist(28, '11:00'), 'infinity'::timestamptz) = 'invalid');
  perform _wb.ok(s, 'no_thread', screening_v2.whatsapp_book_check(gen_random_uuid(), _wb.ist(28, '11:00'), false, n) = 'closed');
  -- a Lexy thread is not Christy's
  update screening_v2.whatsapp_threads set lane = 'lexy' where id = _wb.tid(e);
  perform _wb.ok(s, 'lexy_closed', _wb.check(e, _wb.ist(28, '11:00'), n) = 'closed');
  update screening_v2.whatsapp_threads set lane = 'warm' where id = _wb.tid(e);
  -- halt and a test gate: none (M3)
  update screening_v2.phone_control set halted_at = n, halt_reason = 'operator_pause', halt_actor_id = _wb.actor()
   where control_key = 'default';
  perform _wb.ok(s, 'halted_none', _wb.check(e, _wb.ist(28, '11:00'), n) = 'none');
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
  values (_wb.cand_of(e), e, _wb.actor(), 'wb-b08-gate', n, n + interval '1 hour');
  perform _wb.ok(s, 'test_gate_none', _wb.check(e, _wb.ist(28, '11:00'), n) = 'none');
  update screening_v2.phone_test_gates set consumed_at = n where request_id = 'wb-b08-gate';
  perform _wb.ok(s, 'ok_again', _wb.check(e, _wb.ist(28, '11:00'), n) = 'ok');
  -- a changed number (the thread is the old one's): closed, never the new number (FX-6)
  update screening_v2.candidates set phone_e164 = '+919999480899' where id = _wb.cand_of(e);
  perform _wb.ok(s, 'changed_number_closed', _wb.check(e, _wb.ist(28, '11:00'), n) = 'closed');
  update screening_v2.candidates set phone_e164 = '+9199994' || '00801' where id = _wb.cand_of(e);
  perform _wb.ok(s, 'number_back_ok', _wb.check(e, _wb.ist(28, '11:00'), n) = 'ok');
  -- a suppressed number: closed
  perform screening_v2.suppress_candidate_phone(_wb.cand_of(e), 'candidate_opt_out', 'candidate', null, n);
  perform _wb.ok(s, 'suppressed_closed', _wb.check(e, _wb.ist(28, '11:00'), n) = 'closed');
  delete from screening_v2.phone_suppressions where candidate_id = _wb.cand_of(e);
  -- three reached dials this cycle: closed
  perform _wb.attempt(e, _wb.at(20), 'ended', 'disconnected', true);
  perform _wb.attempt(e, _wb.at(21), 'ended', 'disconnected', true);
  perform _wb.attempt(e, _wb.at(22), 'ended', 'disconnected', true);
  perform _wb.ok(s, 'three_dials_closed', _wb.check(e, _wb.ist(28, '11:00'), n) = 'closed');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B09 wb two a day across jobs.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B09_two_a_day'; mm uuid; c uuid; c2 uuid; a uuid; b uuid; y uuid; n timestamptz := _wb.at(32, 55);
  slot timestamptz := _wb.ist(32, '17:00'); r jsonb;
begin
  perform _wb.quiet();
  perform _wb.route(false, false);
  perform _wb.wa(true, false);
  perform _wb.book(true);
  -- the person: two applications; two counted dials on A today
  mm := _wb.mapping('wb-b09', _wb.r('legacy'));
  c := _wb.candidate('wb-b09', '00901', _wb.r('legacy'));
  a := _wb.eng(_wb.link('wb-b09', '-a', mm, c));
  b := _wb.eng(_wb.link('wb-b09', '-b', mm, c));
  perform _wb.bare(b, _wb.at(32, -10));
  perform _wb.ok(s, 'ok_before', _wb.check(b, slot, n) = 'ok');
  perform _wb.attempt(a, _wb.at(32, 10), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'one_dial_ok', _wb.check(b, slot, n) = 'ok');
  perform _wb.attempt(a, _wb.at(32, 20), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'person_full_day', _wb.check(b, slot, n) = 'full_day');
  perform _wb.ok(s, 'tomorrow_ok', _wb.check(b, _wb.ist(33, '17:00'), n) = 'ok');
  r := _wb.btn(b, 'at', _wb.s12(slot), n);
  perform _wb.ok(s, 'take_refused', _wb.act(r, 'book_take_full_day') = 1 and _wb.appts(b) = 0, r::text);
  -- the line: another person with the same number, two dials today on their cycle
  perform _wb.quiet();
  mm := _wb.mapping('wb-b09l', _wb.r('legacy'));
  c := _wb.candidate('wb-b09l', '00902', _wb.r('legacy'));
  c2 := _wb.candidate('wb-b09m', '00903', _wb.r('legacy'));
  update screening_v2.candidates set phone_e164 = (select phone_e164 from screening_v2.candidates where id = c) where id = c2;
  b := _wb.eng(_wb.link('wb-b09l', '', mm, c));
  y := _wb.eng(_wb.link('wb-b09m', '', mm, c2));
  perform _wb.bare(b, _wb.at(32, -10));
  perform _wb.attempt(y, _wb.at(32, 10), 'ended', 'no_answer', false);
  perform _wb.attempt(y, _wb.at(32, 20), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'line_full_day', _wb.check(b, slot, n) = 'full_day');
  -- a live booking on A plus one dial that day
  perform _wb.quiet();
  mm := _wb.mapping('wb-b09p', _wb.r('legacy'));
  c := _wb.candidate('wb-b09p', '00904', _wb.r('legacy'));
  a := _wb.eng(_wb.link('wb-b09p', '-a', mm, c));
  b := _wb.eng(_wb.link('wb-b09p', '-b', mm, c));
  perform _wb.bare(b, _wb.at(32, -10));
  perform _wb.ok(s, 'booking_elsewhere', (_wb.booked(a, _wb.ist(32, '19:00'), 'candidate_voice', n))->>'status' = 'ok');
  perform _wb.ok(s, 'one_booking_ok', _wb.check(b, slot, n) = 'ok');
  perform _wb.attempt(b, _wb.at(32, 30), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'booking_plus_dial_full_day', _wb.check(b, slot, n) = 'full_day');
  perform _wb.ok(s, 'other_day_ok', _wb.check(b, _wb.ist(33, '17:00'), n) = 'ok');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B10 wb capacity.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B10_capacity'; e uuid; o1 uuid; o2 uuid; o3 uuid; n timestamptz := _wb.at(34, 55);
  slot timestamptz := _wb.ist(34, '17:00'); r jsonb;
begin
  e := _wb.warm('wb-b10', '01001', _wb.at(34, 1));
  perform _wb.book(true);
  o1 := _wb.fx('wb-b10-o1', '01091'); o2 := _wb.fx('wb-b10-o2', '01092'); o3 := _wb.fx('wb-b10-o3', '01093');
  perform _wb.booked(o3, slot + interval '15 minutes', 'hr_manual', n);    -- the next slot: not counted
  perform _wb.booked(o1, slot, 'hr_manual', n);
  perform _wb.ok(s, 'one_ok', _wb.check(e, slot, n) = 'ok');
  perform _wb.booked(o2, slot + interval '14 minutes', 'candidate_voice', n);
  perform _wb.ok(s, 'two_full', _wb.check(e, slot, n) = 'full');
  perform _wb.ok(s, 'next_slot_ok', _wb.check(e, slot + interval '30 minutes', n) = 'ok');
  r := _wb.btn(e, 'pick', _wb.s12(slot), n);
  perform _wb.ok(s, 'ask_lists_x', _wb.act(r, 'book_ask_full') = 1 and _wb.replies_like(e, 'bklistx_') = 1, r::text);
  r := _wb.btn(e, 'at', _wb.s12(slot), n);
  perform _wb.ok(s, 'take_lists_g', _wb.act(r, 'book_take_full') = 1 and _wb.replies_like(e, 'bklistg_') = 1
    and _wb.appts(e) = 0, r::text);
  -- the own booking in the slot is not counted against a move inside it
  r := _wb.btn(e, 'at', _wb.s12(slot + interval '30 minutes'), n);
  perform _wb.ok(s, 'booked_next', _wb.act(r, 'book_take_ok') = 1, r::text);
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where engagement_id = o2;
  perform _wb.booked(o2, slot + interval '30 minutes', 'candidate_voice', n);
  perform _wb.ok(s, 'own_not_counted', _wb.check(e, slot + interval '30 minutes', n) = 'have'
    and _wb.check(e, slot, n) = 'ok');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B11 wb change and cancel.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B11_change_and_cancel'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype; old uuid;
  d integer := 35;
begin
  e := _wb.warm('wb-b11', '01101', _wb.at(d, 1));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '09:30')), _wb.at(d, 5));
  perform _wb.ok(s, 'first', _wb.act(r, 'book_take_ok') = 1, r::text);
  old := (_wb.live(e)).id;
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '11:00')), _wb.at(d, 6));
  perform _wb.ok(s, 'moved', _wb.act(r, 'book_take_moved') = 1 and _wb.replies(e, 'bkmoved_' || _wb.s12(_wb.ist(d + 1, '11:00'))) = 1, r::text);
  t := _wb.thread(e);
  perform _wb.ok(s, 'superseded', (select status from screening_v2.phone_appointments where id = old) = 'superseded'
    and (_wb.live(e)).starts_at = _wb.ist(d + 1, '11:00') and t.book_changes = 1 and t.book_cycle = 1);
  -- an older tap (Meta time before the newest booking tap): stale, nothing
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '14:00')), _wb.at(d, 4));
  perform _wb.ok(s, 'stale', _wb.act(r, 'book_take_stale') = 1 and (_wb.live(e)).starts_at = _wb.ist(d + 1, '11:00')
    and _wb.all_replies(e) = 2, r::text);
  -- the time already held: again, nothing
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '11:00')), _wb.at(d, 7));
  perform _wb.ok(s, 'again', _wb.act(r, 'book_take_again') = 1 and _wb.all_replies(e) = 2, r::text);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '12:30')), _wb.at(d, 8));
  perform _wb.ok(s, 'moved_2', _wb.act(r, 'book_take_moved') = 1, r::text);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '14:00')), _wb.at(d, 9));
  perform _wb.ok(s, 'moved_3', _wb.act(r, 'book_take_moved') = 1 and (_wb.thread(e)).book_changes = 3, r::text);
  -- the 4th change: no_more_deferrals, the team looks, the booking kept
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '15:30')), _wb.at(d, 10));
  perform _wb.ok(s, 'no_more', _wb.act(r, 'book_take_no_more') = 1 and _wb.replies(e, 'no_more_deferrals') = 1
    and (_wb.thread(e)).needs_team and (_wb.live(e)).starts_at = _wb.ist(d + 1, '14:00'), r::text);
  -- Cancel this time (the next day, 08:05 IST): cancelled, the tomorrow deferral (the day after, 09:10), bkcancelled
  r := _wb.btn(e, 'unbook', null, _wb.at(d + 1, -60));
  perform _wb.ok(s, 'cancel', _wb.act(r, 'book_cancel_ok') = 1 and _wb.replies(e, 'bkcancelled') = 1, r::text);
  t := _wb.thread(e);
  perform _wb.ok(s, 'cancelled_row', (_wb.live(e)).id is null and exists (select 1 from screening_v2.phone_appointments
    where engagement_id = e and status = 'cancelled' and cancel_reason = 'candidate_request') and _wb.state(e) = 'eligible/-');
  perform _wb.ok(s, 'deferred_tomorrow', t.deferred_until = _wb.ist(d + 2, '09:10') and t.deferrals = 1
    and t.deferral_cycle = 1, t.deferred_until::text);
  perform _wb.ok(s, 'held_by_deferral', _wb.gate(e, _wb.at(d + 1, -50)) = 'wa_deferred');
  -- nothing to cancel any more
  r := _wb.btn(e, 'unbook', null, _wb.at(d + 1, -40));
  perform _wb.ok(s, 'cancel_none', _wb.act(r, 'book_cancel_none') = 1, r::text);
  -- with both deferrals of the cycle used, Cancel keeps the booking
  update screening_v2.whatsapp_threads set book_changes = 0 where id = _wb.tid(e);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 2, '17:00')), _wb.at(d + 1, -30));
  perform _wb.ok(s, 'rebooked', _wb.act(r, 'book_take_ok') = 1 and (_wb.thread(e)).deferred_until is null, r::text);
  update screening_v2.whatsapp_threads set deferrals = 2 where id = _wb.tid(e);
  r := _wb.btn(e, 'unbook', null, _wb.at(d + 1, -20));
  perform _wb.ok(s, 'kept', _wb.act(r, 'book_cancel_kept') = 1 and _wb.replies(e, 'bkhave_' || _wb.s12(_wb.ist(d + 2, '17:00'))) = 1
    and (_wb.live(e)).starts_at = _wb.ist(d + 2, '17:00') and (_wb.thread(e)).needs_team, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B12 wb taken.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B12_taken'; e uuid; r jsonb; src text; i integer := 0; ap screening_v2.phone_appointments%rowtype;
  n timestamptz;
begin
  foreach src in array array['candidate_voice', 'hr_manual'] loop
    i := i + 1;
    n := _wb.at(38 + i, 55);
    e := _wb.warm('wb-b12-' || i, '0120' || i, _wb.at(38 + i, 1));
    perform _wb.book(true);
    perform _wb.ok(s, 'their_booking ' || src, (_wb.booked(e, _wb.ist(39 + i, '10:00'), src, n))->>'status' = 'ok');
    ap := _wb.live(e);
    r := _wb.typed(e, 'other', 'tomorrow 5 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(39 + i, '17:00'))), n);
    perform _wb.ok(s, 'typed ' || src, _wb.act(r, 'book_ask_taken') = 1, r::text);
    r := _wb.btn(e, 'at', _wb.s12(_wb.ist(39 + i, '17:00')), n + interval '1 minute');
    perform _wb.ok(s, 'take ' || src, _wb.act(r, 'book_take_taken') = 1, r::text);
    r := _wb.btn(e, 'unbook', null, n + interval '2 minutes');
    perform _wb.ok(s, 'unbook ' || src, _wb.act(r, 'book_cancel_taken') = 1, r::text);
    r := _wb.btn(e, 'times', null, n + interval '3 minutes');
    perform _wb.ok(s, 'times ' || src, _wb.act(r, 'book_list_taken') = 1, r::text);
    perform _wb.ok(s, 'bktaken ' || src, _wb.replies(e, 'bktaken_' || _wb.s12(_wb.ist(39 + i, '10:00'))) = 4
      and (_wb.thread(e)).needs_team);
    perform _wb.ok(s, 'untouched ' || src, (_wb.live(e)).id = ap.id and (_wb.live(e)).version = ap.version
      and (_wb.live(e)).source = src and _wb.appts(e) = 1);
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B13 wb phone_parsing.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B13_phone_parsing'; e uuid; n timestamptz := _wb.at(42, 55); r jsonb;
begin
  e := _wb.warm('wb-b13', '01301', _wb.at(42, 1));
  perform _wb.book(true);
  update screening_v2.ashby_application_links set intake_type = 'phone_parsing' where id = _wb.link_of(e);
  perform _wb.ok(s, 'held_closed', _wb.check(e, _wb.ist(43, '11:00'), n, true) = 'closed');
  perform _wb.ok(s, 'not_held_ok', _wb.check(e, _wb.ist(43, '11:00'), n, false) = 'ok');
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(43, '11:00')), n, null, true);
  perform _wb.ok(s, 'take_held', _wb.act(r, 'book_take_closed') = 1 and _wb.appts(e) = 0
    and _wb.replies(e, 'tap_closed') = 1, r::text);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(43, '11:00')), n + interval '1 minute', null, false);
  perform _wb.ok(s, 'take_not_held', _wb.act(r, 'book_take_ok') = 1, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B14 wb due read.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B14_due_read'; e uuid; a uuid; r jsonb; slot timestamptz := _wb.ist(45, '15:30');
  ap screening_v2.phone_appointments%rowtype; d record;
begin
  e := _wb.warm('wb-b14', '01401', _wb.at(44, 1));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(44, 5));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  perform _wb.ok(s, 'not_before', not _wb.listed(e, slot - interval '1 minute'));
  perform _wb.ok(s, 'at_start', _wb.listed(e, slot));
  perform _wb.ok(s, 'inside', _wb.listed(e, ap.ends_at - interval '1 minute'));
  perform _wb.ok(s, 'not_at_end', not _wb.listed(e, ap.ends_at));
  select * into d from screening_v2.list_phone_wa_book_due(slot, 5, 30, false) x where x.id = e;
  perform _wb.ok(s, 'columns', d.state = 'scheduled' and d.candidate_id = _wb.cand_of(e) and d.no_answer_attempts = 0);
  -- the switch off: a booked promise is kept
  perform _wb.book(false);
  perform _wb.ok(s, 'switch_off_kept', _wb.listed(e, slot));
  perform _wb.book(true);
  -- halted: nothing listed
  update screening_v2.phone_control set halted_at = slot, halt_reason = 'operator_pause', halt_actor_id = _wb.actor()
   where control_key = 'default';
  perform _wb.ok(s, 'not_halted', not _wb.listed(e, slot));
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  -- outside calling hours: nothing listed (a booked start is never later than 20:45)
  perform _wb.ok(s, 'hours', not exists (select 1 from screening_v2.list_phone_wa_book_due(_wb.ist(45, '21:05'), 5, 30, false)));
  -- the phone_parsing hold
  update screening_v2.ashby_application_links set intake_type = 'phone_parsing' where id = _wb.link_of(e);
  perform _wb.ok(s, 'phone_parsing_held', not exists (select 1 from screening_v2.list_phone_wa_book_due(slot, 5, 30, true) x where x.id = e)
    and _wb.listed(e, slot));
  update screening_v2.ashby_application_links set intake_type = 'resume_parsing' where id = _wb.link_of(e);
  -- sibling-blocked: an older due cycle of the same person that the read drops
  a := _wb.eng(_wb.link('wb-b14', '-sib', (select job_mapping_id from screening_v2.ashby_application_links where id = _wb.link_of(e)),
                        _wb.cand_of(e)));
  update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit, updated_at = _wb.at(40) where id = a;
  perform _wb.ok(s, 'sibling_blocked', screening_v2.phone_due_sibling_blocked(e, slot, 30, false) and not _wb.listed(e, slot));
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wb.at(44) where id = a;
  perform _wb.ok(s, 'unblocked', _wb.listed(e, slot));
  -- a cancelled booking is not listed
  perform screening_v2.cancel_phone_appointment(ap.id, 'candidate_request', null, null, _wb.at(45));
  perform _wb.ok(s, 'cancelled_gone', not _wb.listed(e, slot));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B15 wb duplicate delivery.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B15_duplicate'; e uuid; r jsonb; slot timestamptz := _wb.ist(47, '12:30');
begin
  e := _wb.warm('wb-b15', '01501', _wb.at(46, 1));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(46, 5), 'wb-b15-one');
  perform _wb.ok(s, 'first', _wb.act(r, 'book_take_ok') = 1 and r->>'duplicates' = '0', r::text);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(46, 5), 'wb-b15-one');
  perform _wb.ok(s, 'second_deduped', r->>'duplicates' = '1' and r->>'received' = '0' and r->'actions' = '{}'::jsonb, r::text);
  perform _wb.ok(s, 'one_appointment_one_reply', _wb.appts(e) = 1 and _wb.all_replies(e) = 1
    and _wb.replies(e, 'bkok_' || _wb.s12(slot)) = 1);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B16 wb staff quiet, cap.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B16_quiet_and_cap'; e uuid; r jsonb; i integer; slot timestamptz := _wb.ist(49, '11:00');
begin
  e := _wb.warm('wb-b16', '01601', _wb.at(48, 1));
  perform _wb.book(true);
  update screening_v2.whatsapp_threads set staff_quiet_until = _wb.at(48, 120), needs_team = false where id = _wb.tid(e);
  r := _wb.typed(e, 'other', 'tomorrow 11 am', jsonb_build_object('kind', 'at', 'slot', _wb.s12(slot)), _wb.at(48, 5));
  perform _wb.ok(s, 'quiet_typed', _wb.act(r, 'book_quiet') = 1 and _wb.all_replies(e) = 0 and (_wb.thread(e)).needs_team, r::text);
  r := _wb.typed(e, 'other', 'at 10 pm', jsonb_build_object('kind', 'refused', 'why', 'out_of_hours'), _wb.at(48, 6));
  perform _wb.ok(s, 'quiet_refused', _wb.act(r, 'book_quiet') = 1 and _wb.all_replies(e) = 0, r::text);
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(48, 7));
  perform _wb.ok(s, 'quiet_tap_books', _wb.act(r, 'book_take_ok') = 1 and _wb.appts(e) = 1, r::text);
  -- the cap: 8 booking replies today (1 so far), then nothing and the team looks
  update screening_v2.whatsapp_threads set staff_quiet_until = null, needs_team = false where id = _wb.tid(e);
  for i in 1..7 loop
    r := _wb.btn(e, 'pick', _wb.s12(_wb.ist(49, '17:00')), _wb.at(48, 7 + i));
    perform _wb.ok(s, 'ask_' || i, _wb.act(r, 'book_ask_ok') = 1, r::text);
  end loop;
  perform _wb.ok(s, 'eight', _wb.all_replies(e) = 8 and (_wb.thread(e)).book_count_day = 8 and not (_wb.thread(e)).needs_team);
  r := _wb.btn(e, 'pick', _wb.s12(_wb.ist(49, '17:00')), _wb.at(48, 20));
  perform _wb.ok(s, 'ninth_silent', _wb.act(r, 'book_ask_ok') = 1 and _wb.all_replies(e) = 8 and (_wb.thread(e)).needs_team, r::text);
  -- the next IST day starts fresh
  r := _wb.btn(e, 'pick', _wb.s12(_wb.ist(50, '17:00')), _wb.at(49, -60));
  perform _wb.ok(s, 'next_day', _wb.all_replies(e) = 9 and (_wb.thread(e)).book_count_day = 1, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B17 the switch, grants, the status read, the chat settle, the list, typed refusals, in_call.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B17_switch'; v jsonb; ver integer;
begin
  select version into ver from screening_v2.whatsapp_control where control_key = 'default';
  v := screening_v2.set_whatsapp_book_switch(true, ver + 5, _wb.actor(), _wb.at(51));
  perform _wb.ok(s, 'version_conflict', v->>'status' = 'version_conflict' and (v->>'version')::integer = ver, v::text);
  v := screening_v2.set_whatsapp_book_switch(null, ver, _wb.actor(), _wb.at(51));
  perform _wb.ok(s, 'invalid', v->>'status' = 'invalid_request', v::text);
  v := screening_v2.set_whatsapp_book_switch(true, ver, _wb.actor(), _wb.at(51));
  perform _wb.ok(s, 'on', v->>'status' = 'ok' and (v->>'version')::integer = ver + 1 and screening_v2.whatsapp_book_on(), v::text);
  perform _wb.ok(s, 'audit', exists (select 1 from screening_v2.whatsapp_control_events
                                      where switch_name = 'book' and turned_on and version = ver + 1 and actor_id = _wb.actor()));
  v := screening_v2.whatsapp_book_switch_state();
  perform _wb.ok(s, 'state', v->>'book_on' = 'true' and (v->>'version')::integer = ver + 1, v::text);
  v := screening_v2.set_whatsapp_book_switch(false, ver + 1, _wb.actor(), _wb.at(51, 1));
  perform _wb.ok(s, 'off', v->>'status' = 'ok' and not screening_v2.whatsapp_book_on()
    and exists (select 1 from screening_v2.whatsapp_control_events where switch_name = 'book' and not turned_on), v::text);
  perform _wb.ok(s, 'service_only', has_function_privilege('service_role', 'screening_v2.set_whatsapp_book_switch(boolean,integer,uuid,timestamptz)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.set_whatsapp_book_switch(boolean,integer,uuid,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.list_phone_wa_book_due(timestamptz,integer,integer,boolean)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.whatsapp_book_take(uuid,timestamptz,timestamptz,boolean,timestamptz)', 'execute'));
end;
$$;

do $$
declare s constant text := 'B17_status_settle_list'; e uuid; c uuid; v jsonb; t uuid; r jsonb; n timestamptz;
begin
  -- the status read
  e := _wb.warm('wb-b17', '01701', _wb.at(52, 1));
  t := _wb.tid(e);
  perform _wb.book(false);
  v := screening_v2.whatsapp_book_status(t, _wb.at(52, 5));
  perform _wb.ok(s, 'status_off', v = '{"status":"ok","offerable":false,"booked":false,"slot":null}'::jsonb, v::text);
  perform _wb.book(true);
  v := screening_v2.whatsapp_book_status(t, _wb.at(52, 5));
  perform _wb.ok(s, 'status_on', v = '{"status":"ok","offerable":true,"booked":false,"slot":null}'::jsonb, v::text);
  perform _wb.ok(s, 'status_refusals', screening_v2.whatsapp_book_status(null, _wb.at(52, 5)) = '{"status":"invalid_request"}'::jsonb
    and screening_v2.whatsapp_book_status(gen_random_uuid(), _wb.at(52, 5)) = '{"status":"not_found"}'::jsonb);
  -- the list mask at 14:10 IST: today 15:30, 17:00, 18:30, 20:00 and tomorrow's first six (10 rows)
  n := _wb.ist(52, '14:10');
  v := screening_v2.whatsapp_chat_settle_book(t, n, 'none', null, false, n);
  perform _wb.ok(s, 'settle_none_list', v = '{"status":"ok","action":"book_list"}'::jsonb
    and _wb.last_reply(e) = 'bklist_' || to_char(date '2026-11-02' + 52, 'YYYYMMDD') || '_00003ff0', v::text || ' ' || _wb.last_reply(e));
  -- the chat claim is released exactly as whatsapp_chat_settle releases it
  update screening_v2.whatsapp_threads set chat_pending_at = n - interval '1 minute', chat_lease_until = n + interval '2 minutes' where id = t;
  v := screening_v2.whatsapp_chat_settle_book(t, n, 'at', _wb.s12(_wb.ist(53, '11:00')), false, n + interval '1 minute');
  perform _wb.ok(s, 'settle_at_asks', v = '{"status":"ok","action":"book_ask_ok"}'::jsonb
    and _wb.last_reply(e) = 'bkask_' || _wb.s12(_wb.ist(53, '11:00'))
    and (_wb.thread(e)).chat_pending_at is null and (_wb.thread(e)).chat_lease_until is null and _wb.appts(e) = 0, v::text);
  update screening_v2.whatsapp_threads set chat_pending_at = n + interval '1 minute' where id = t;
  v := screening_v2.whatsapp_chat_settle_book(t, n, 'refused', 'too_far', false, n + interval '2 minutes');
  perform _wb.ok(s, 'settle_refused_far', v = '{"status":"ok","action":"book_list"}'::jsonb and _wb.last_reply(e) like 'bklistf_%'
    and (_wb.thread(e)).chat_pending_at = n + interval '1 minute', v::text);
  perform _wb.ok(s, 'settle_invalid', screening_v2.whatsapp_chat_settle_book(t, n, 'book', null, false, n) = '{"status":"invalid_request"}'::jsonb
    and screening_v2.whatsapp_chat_settle_book(gen_random_uuid(), n, 'none', null, false, n) = '{"status":"not_found"}'::jsonb);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(53, '11:00')), n + interval '3 minutes');
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  v := screening_v2.whatsapp_book_status(t, n + interval '3 minutes');
  perform _wb.ok(s, 'status_booked', v = jsonb_build_object('status', 'ok', 'offerable', true, 'booked', true,
                                                            'slot', _wb.s12(_wb.ist(53, '11:00'))), v::text);
  v := screening_v2.whatsapp_chat_settle_book(t, n, 'none', null, false, n + interval '4 minutes');
  perform _wb.ok(s, 'settle_none_have', v = '{"status":"ok","action":"book_have"}'::jsonb
    and _wb.last_reply(e) = 'bkhave_' || _wb.s12(_wb.ist(53, '11:00')), v::text);
  perform _wb.book(false);
  v := screening_v2.whatsapp_book_status(t, n);
  perform _wb.ok(s, 'status_booked_switch_off', v->>'offerable' = 'false' and v->>'booked' = 'true', v::text);
  v := screening_v2.whatsapp_chat_settle_book(t, n, 'at', _wb.s12(_wb.ist(53, '12:30')), false, n + interval '5 minutes');
  perform _wb.ok(s, 'settle_off', v = '{"status":"ok","action":"book_off"}'::jsonb and _wb.last_reply(e) = 'bknone'
    and (_wb.thread(e)).needs_team, v::text);
  perform _wb.book(true);
  -- typed refusals from the API's strict reader: the list with its reason
  r := _wb.typed(e, 'other', 'at 10 pm', jsonb_build_object('kind', 'refused', 'why', 'out_of_hours'), n + interval '6 minutes');
  perform _wb.ok(s, 'typed_hours', _wb.act(r, 'book_list') = 1 and _wb.last_reply(e) like 'bklisth_%', r::text);
  r := _wb.typed(e, 'other', 'today 1 pm', jsonb_build_object('kind', 'refused', 'why', 'past'), n + interval '7 minutes');
  perform _wb.ok(s, 'typed_past', _wb.act(r, 'book_list') = 1 and _wb.last_reply(e) like 'bklistx_%', r::text);
  -- the Lexy lane never takes a booking entry
  update screening_v2.whatsapp_threads set lane = 'lexy' where id = t;
  v := to_jsonb(screening_v2.whatsapp_book_apply(t, 'book_take', _wb.s12(_wb.ist(53, '12:30')), 'button', n, false, n));
  perform _wb.ok(s, 'not_christy', v = '"book_not_christy"'::jsonb, v::text);
  update screening_v2.whatsapp_threads set lane = 'warm' where id = t;
  perform _wb.ok(s, 'apply_invalid', screening_v2.whatsapp_book_apply(t, 'book_bogus', null, 'button', n, false, n) = 'book_invalid');
  -- in_call: a dial on the line answers nothing
  c := _wb.warm('wb-b17c', '01702', _wb.at(54, 1));
  perform _wb.attempt(c, _wb.at(54, 3), 'ringing', null, false, _wb.at(54, 20));
  update screening_v2.phone_engagements set state = 'dialing' where id = c;
  r := _wb.btn(c, 'at', _wb.s12(_wb.ist(55, '11:00')), _wb.at(54, 4));
  perform _wb.ok(s, 'in_call_nothing', _wb.act(r, 'book_take_in_call') = 1 and _wb.all_replies(c) = 0 and _wb.appts(c) = 0, r::text);
  r := _wb.btn(c, 'unbook', null, _wb.at(54, 5));
  perform _wb.ok(s, 'cancel_in_call', _wb.act(r, 'book_cancel_in_call') = 1 and _wb.all_replies(c) = 0, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B18 wb stale cancel.
-- ═══════════════════════════════════════════════════════════════════════
-- A booking button whose Meta time p_at is older than its delivery p_now (out of order, or a Meta retry).
create function _wb.btn_late(p_eng uuid, p_choice text, p_slot text, p_at timestamptz, p_now timestamptz)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wb.digest_of(p_eng),
    'kind', 'button', 'choice', p_choice, 'label', p_choice, 'book_slot', p_slot,
    'thread_hint', _wb.tid(p_eng)::text,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_now);
$$;

do $$
declare s constant text := 'B18_stale_cancel'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype; n integer;
  d integer := 60;
begin
  e := _wb.warm('wb-b18', '01801', _wb.at(d, 1));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '10:00')), _wb.at(d, 5));
  perform _wb.ok(s, 'first', _wb.act(r, 'book_take_ok') = 1, r::text);
  -- the newest word: a Yes for 12:30, tapped at +8
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '12:30')), _wb.at(d, 8));
  perform _wb.ok(s, 'moved', _wb.act(r, 'book_take_moved') = 1, r::text);
  n := _wb.all_replies(e);
  -- a Cancel tapped at +6 (before that Yes) delivered at +9: stale, the 12:30 booking stays, no reply, no deferral
  r := _wb.btn_late(e, 'unbook', null, _wb.at(d, 6), _wb.at(d, 9));
  t := _wb.thread(e);
  perform _wb.ok(s, 'cancel_stale', _wb.act(r, 'book_cancel_stale') = 1 and (_wb.live(e)).starts_at = _wb.ist(d + 1, '12:30')
    and _wb.all_replies(e) = n and _wb.replies(e, 'bkcancelled') = 0 and t.deferred_until is null and coalesce(t.deferrals, 0) = 0
    and t.book_tap_at = _wb.at(d, 8), r::text);
  -- a Cancel tapped at +10: cancelled, and its tap time is kept as the newest
  r := _wb.btn(e, 'unbook', null, _wb.at(d, 10));
  t := _wb.thread(e);
  perform _wb.ok(s, 'cancel_ok', _wb.act(r, 'book_cancel_ok') = 1 and (_wb.live(e)).id is null
    and t.book_tap_at = _wb.at(d, 10), r::text);
  n := _wb.all_replies(e);
  -- a Yes tapped at +9 (before the Cancel) delivered at +11: stale, nothing booked, no reply
  r := _wb.btn_late(e, 'at', _wb.s12(_wb.ist(d + 1, '15:00')), _wb.at(d, 9), _wb.at(d, 11));
  perform _wb.ok(s, 'yes_after_cancel_stale', _wb.act(r, 'book_take_stale') = 1 and (_wb.live(e)).id is null
    and _wb.all_replies(e) = n, r::text);
  -- a Cancel with no Meta time is never stale (as the take): nothing to cancel
  r := to_jsonb(screening_v2.whatsapp_book_cancel(_wb.tid(e), null, _wb.at(d, 12)));
  perform _wb.ok(s, 'no_time_not_stale', r = '"book_cancel_none"'::jsonb, r::text);
  -- a new Yes tapped after the Cancel books
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '15:00')), _wb.at(d, 13));
  perform _wb.ok(s, 'yes_after_cancel', _wb.act(r, 'book_take_ok') = 1 and (_wb.live(e)).starts_at = _wb.ist(d + 1, '15:00'), r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B19 wb two calls a day at DIAL time (review M2).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B19_dial_two_a_day'; d integer := 64; mm uuid; c uuid; c2 uuid; a uuid; b uuid; y uuid;
  p uuid; q uuid; slot timestamptz; r jsonb; ap screening_v2.phone_appointments%rowtype;
begin
  perform _wb.quiet();
  perform _wb.route(false, false);
  perform _wb.wa(true, false);
  perform _wb.book(true);
  slot := _wb.ist(d, '17:00');
  -- the review's sequence: one person, applications A and B; A books 17:00 at 08:30
  mm := _wb.mapping('wb-b19', _wb.r('legacy'));
  c := _wb.candidate('wb-b19', '01901', _wb.r('legacy'));
  a := _wb.eng(_wb.link('wb-b19', '-a', mm, c));
  b := _wb.eng(_wb.link('wb-b19', '-b', mm, c));
  perform _wb.bare(a, _wb.ist(d, '08:00'));
  r := _wb.btn(a, 'at', _wb.s12(slot), _wb.ist(d, '08:30'));
  perform _wb.ok(s, 'a_booked_0830', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(a);
  perform _wb.ok(s, 'a_booking', ap.source = 'candidate_whatsapp' and ap.starts_at = slot);
  -- B dialled at 10:00: one call today, the booked dial still goes ahead at its slot
  perform _wb.attempt(b, _wb.ist(d, '10:00'), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'one_call_gate_ok', _wb.gate(a, slot, 'scheduled') = 'ok', _wb.gate(a, slot, 'scheduled'));
  perform _wb.ok(s, 'one_call_dialable', screening_v2.phone_due_row_dialable(a, slot)
    and screening_v2.whatsapp_book_gate(a, 'scheduled', slot) is null);
  -- B dialled again at 14:00: two calls today; A's booked dial at 17:00 would be the third
  perform _wb.attempt(b, _wb.ist(d, '14:00'), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'gate_refuses', _wb.gate(a, slot, 'scheduled') = 'wa_book_day_full', _wb.gate(a, slot, 'scheduled'));
  perform _wb.ok(s, 'due_read_refuses', not screening_v2.phone_due_row_dialable(a, slot)
    and not _wb.listed(a, slot) and not _wb.listed(a, slot + interval '10 minutes'));
  r := screening_v2.admit_phone_attempt(a, 'scheduled', 'wb', 5, slot + interval '1 minute');
  perform _wb.ok(s, 'admission_refuses', r->>'status' = 'mapping_not_enabled' and r->>'mapping_status' = 'wa_book_day_full'
    and not exists (select 1 from screening_v2.phone_call_attempts x where x.engagement_id = a), r::text);
  -- the booking is held, not moved, not cancelled, no reply (no new text)
  perform _wb.ok(s, 'held', (_wb.live(a)).id = ap.id and _wb.state(a) like 'scheduled/%' and _wb.all_replies(a) = 1);
  -- it expires as missed at the day's close; the next ordinary call waits for 09:10 IST the next day
  perform screening_v2.expire_phone_appointments(900, 50, _wb.ist(d, '21:05'));
  perform _wb.ok(s, 'missed', (select status from screening_v2.phone_appointments where id = ap.id) = 'missed'
    and _wb.state(a) like 'eligible/%', _wb.state(a));
  perform _wb.ok(s, 'deferred_tonight', _wb.gate(a, _wb.ist(d, '21:06')) = 'wa_deferred');
  perform _wb.ok(s, 'deferred_next_0909', _wb.gate(a, _wb.ist(d + 1, '09:09')) = 'wa_deferred'
    and _wb.gate(a, _wb.ist(d + 1, '09:09'), 'no_answer_retry') = 'wa_deferred'
    and not screening_v2.phone_due_row_dialable(a, _wb.ist(d + 1, '09:09')));
  perform _wb.ok(s, 'free_next_0910', screening_v2.whatsapp_book_gate(a, 'initial', _wb.ist(d + 1, '09:10')) is null
    and _wb.gate(a, _wb.ist(d + 1, '09:10')) <> 'wa_deferred', _wb.gate(a, _wb.ist(d + 1, '09:10')));
  -- the line: another person on the same number dialled twice today
  perform _wb.quiet();
  mm := _wb.mapping('wb-b19l', _wb.r('legacy'));
  c := _wb.candidate('wb-b19l', '01902', _wb.r('legacy'));
  c2 := _wb.candidate('wb-b19m', '01903', _wb.r('legacy'));
  update screening_v2.candidates set phone_e164 = (select phone_e164 from screening_v2.candidates where id = c) where id = c2;
  a := _wb.eng(_wb.link('wb-b19l', '', mm, c));
  y := _wb.eng(_wb.link('wb-b19m', '', mm, c2));
  perform _wb.bare(a, _wb.ist(d + 1, '08:00'));
  r := _wb.btn(a, 'at', _wb.s12(_wb.ist(d + 1, '17:00')), _wb.ist(d + 1, '08:30'));
  perform _wb.ok(s, 'line_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  perform _wb.attempt(y, _wb.ist(d + 1, '10:00'), 'ended', 'no_answer', false);
  perform _wb.attempt(y, _wb.ist(d + 1, '14:00'), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'line_refused', _wb.gate(a, _wb.ist(d + 1, '17:00'), 'scheduled') = 'wa_book_day_full'
    and not screening_v2.phone_due_row_dialable(a, _wb.ist(d + 1, '17:00')));
  -- a slot booked on a call keeps today's answer (booked dials are exempt from the person's day count)
  perform _wb.quiet();
  mm := _wb.mapping('wb-b19v', _wb.r('legacy'));
  c := _wb.candidate('wb-b19v', '01904', _wb.r('legacy'));
  p := _wb.eng(_wb.link('wb-b19v', '-p', mm, c));
  q := _wb.eng(_wb.link('wb-b19v', '-q', mm, c));
  perform _wb.ok(s, 'voice_booked', (_wb.booked(q, _wb.ist(d + 2, '17:00'), 'candidate_voice', _wb.ist(d + 2, '08:30')))->>'status' = 'ok');
  perform _wb.attempt(p, _wb.ist(d + 2, '10:00'), 'ended', 'no_answer', false);
  perform _wb.attempt(p, _wb.ist(d + 2, '14:00'), 'ended', 'no_answer', false);
  perform _wb.ok(s, 'voice_unchanged', screening_v2.whatsapp_book_gate(q, 'scheduled', _wb.ist(d + 2, '17:00')) is null
    and _wb.gate(q, _wb.ist(d + 2, '17:00'), 'scheduled') = 'ok'
    and screening_v2.phone_due_row_dialable(q, _wb.ist(d + 2, '17:00')));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B20 wb a slot that has ended is never dialled late.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B20_slot_passed'; d integer := 67; e uuid; o uuid; r jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype;
begin
  e := _wb.warm('wb-b20', '02001', _wb.at(d, 1));
  perform _wb.book(true);
  slot := _wb.ist(d, '15:30');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d, 5));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  perform _wb.ok(s, 'inside_ok', _wb.gate(e, ap.ends_at - interval '1 minute', 'scheduled') = 'ok'
    and screening_v2.phone_due_row_dialable(e, ap.ends_at - interval '1 minute'));
  -- the slot was held through a halt (still live after its end): never dialled late, by any path
  perform _wb.ok(s, 'passed_refused', _wb.gate(e, ap.ends_at, 'scheduled') = 'wa_book_passed'
    and not screening_v2.phone_due_row_dialable(e, ap.ends_at + interval '5 minutes')
    and not _wb.listed(e, ap.ends_at + interval '5 minutes'));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'wb', 5, ap.ends_at + interval '5 minutes');
  perform _wb.ok(s, 'admission_refuses', r->>'status' = 'mapping_not_enabled' and r->>'mapping_status' = 'wa_book_passed', r::text);
  -- a slot booked on a call keeps today's answer after its end
  o := _wb.fx('wb-b20-v', '02002');
  perform _wb.ok(s, 'voice_booked', (_wb.booked(o, slot, 'candidate_voice', _wb.at(d, 5)))->>'status' = 'ok');
  perform _wb.ok(s, 'voice_unchanged', screening_v2.whatsapp_book_gate(o, 'scheduled', ap.ends_at + interval '5 minutes') is null
    and _wb.gate(o, ap.ends_at + interval '5 minutes', 'scheduled') = 'ok'
    and screening_v2.phone_due_row_dialable(o, ap.ends_at + interval '5 minutes'));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B21 wb a decline in words holds the booking until a button (review2 M2).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B21_decline_in_words'; d integer := 69; e uuid; r jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype; t screening_v2.whatsapp_threads%rowtype;
begin
  -- warm: a typed "no" holds the booked call (the confirmation stored, the two buttons); Not interested cancels it
  e := _wb.warm('wb-b21', '02101', _wb.at(d, 1));
  perform _wb.book(true);
  slot := _wb.ist(d, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d, 5));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d, 10));
  t := _wb.thread(e);
  perform _wb.ok(s, 'typed_no_confirms', _wb.act(r, 'confirm_no') = 1 and _wb.replies(e, 'confirm_no') = 1
    and t.pending_confirm = 'no' and t.pending_confirm_at = _wb.at(d, 10), r::text);
  perform _wb.ok(s, 'typed_no_keeps_booking', (_wb.live(e)).id = ap.id and _wb.appts(e) = 1
    and _wb.state(e) like 'scheduled/%', _wb.state(e));
  perform _wb.ok(s, 'held_at_slot', _wb.gate(e, slot, 'scheduled') = 'wa_confirm'
    and screening_v2.whatsapp_book_gate(e, 'scheduled', slot) = 'wa_confirm'
    and not _wb.listed(e, slot) and not screening_v2.phone_due_row_dialable(e, slot), _wb.gate(e, slot, 'scheduled'));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'wb', 5, slot + interval '1 minute');
  perform _wb.ok(s, 'held_admission', r->>'status' = 'mapping_not_enabled' and r->>'mapping_status' = 'wa_confirm'
    and not exists (select 1 from screening_v2.phone_call_attempts x where x.engagement_id = e), r::text);
  r := _wb.plain_btn(e, 'no', _wb.at(d, 12));
  perform _wb.ok(s, 'not_interested_cancels', _wb.act(r, 'no') = 1 and (_wb.live(e)).id is null
    and (select status = 'cancelled' and cancel_reason = 'candidate_request' from screening_v2.phone_appointments where id = ap.id)
    and (select terminal_at is not null from screening_v2.phone_engagements where id = e), r::text);
  -- warm: a typed "no", then Call me on the confirmation: the booking stands as it was and is dialled at its slot
  e := _wb.warm('wb-b21k', '02102', _wb.at(d + 1, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 1, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 1, 5));
  perform _wb.ok(s, 'keep_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 1, 10));
  perform _wb.ok(s, 'keep_held_first', _wb.act(r, 'confirm_no') = 1 and _wb.gate(e, slot, 'scheduled') = 'wa_confirm', r::text);
  r := _wb.plain_btn(e, 'keep', _wb.at(d + 1, 12));
  perform _wb.ok(s, 'keep_keeps_booking', _wb.act(r, 'keep') = 1 and (_wb.live(e)).id = ap.id
    and (_wb.live(e)).starts_at = slot and _wb.appts(e) = 1 and (_wb.thread(e)).pending_confirm is null, r::text);
  perform _wb.ok(s, 'keep_dialled_at_slot', _wb.gate(e, slot, 'scheduled') = 'ok' and _wb.listed(e, slot)
    and screening_v2.phone_due_row_dialable(e, slot), _wb.gate(e, slot, 'scheduled'));
  -- cold: the chat turns a decline into the No confirmation: today's buttons, nothing held (review3 B); Not
  -- interested cancels
  e := _wb.cold('wb-b21c', '02103', _wb.at(d + 2, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 2, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 2, 5));
  perform _wb.ok(s, 'cold_booked', _wb.act(r, 'book_take_ok') = 1 and (_wb.thread(e)).answer = 'yes', r::text);
  ap := _wb.live(e);
  r := screening_v2.whatsapp_chat_settle(_wb.tid(e), _wb.at(d + 2, 9), 'confirm', null, 'no', _wb.at(d + 2, 10));
  t := _wb.thread(e);
  perform _wb.ok(s, 'chat_no_confirms', r->>'sent' = 'confirm_no' and t.pending_confirm = 'no'
    and _wb.replies(e, 'confirm_no') = 1, r::text);
  perform _wb.ok(s, 'cold_chat_no_holds_nothing', (_wb.live(e)).id = ap.id and _wb.state(e) like 'scheduled/%'
    and _wb.gate(e, slot, 'scheduled') = 'ok' and _wb.listed(e, slot), _wb.gate(e, slot, 'scheduled'));
  r := _wb.plain_btn(e, 'no', _wb.at(d + 2, 12));
  perform _wb.ok(s, 'chat_no_then_not_interested', _wb.act(r, 'no') = 1 and (_wb.live(e)).id is null
    and (_wb.thread(e)).answer = 'no'
    and (select terminal_at is not null from screening_v2.phone_engagements where id = e), r::text);
  -- a chat Tomorrow confirmation keeps the booking and holds nothing (only a No holds)
  e := _wb.cold('wb-b21t', '02104', _wb.at(d + 3, 1));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 3, '17:00')), _wb.at(d + 3, 5));
  r := screening_v2.whatsapp_chat_settle(_wb.tid(e), _wb.at(d + 3, 9), 'confirm', null, 'tomorrow', _wb.at(d + 3, 10));
  perform _wb.ok(s, 'chat_tomorrow_keeps', (_wb.live(e)).starts_at = _wb.ist(d + 3, '17:00')
    and _wb.gate(e, _wb.ist(d + 3, '17:00'), 'scheduled') = 'ok', r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B22 wb a WhatsApp booking that ended undialled defers the next ordinary call.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B22_ended_defers'; d integer := 74; e uuid; o uuid; r jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype;
begin
  -- cold, cancelled by staff: the cold Yes was written only by the booking; no call at a time nobody chose
  e := _wb.cold('wb-b22c', '02201', _wb.at(d, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 1, '11:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d, 5));
  perform _wb.ok(s, 'cold_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d, '12:00'));
  perform _wb.ok(s, 'staff_cancelled', r->>'status' = 'ok' and _wb.state(e) like 'eligible/%', r::text);
  perform _wb.ok(s, 'staff_deferred', _wb.gate(e, _wb.ist(d, '12:01')) = 'wa_deferred'
    and not screening_v2.phone_due_row_dialable(e, _wb.ist(d, '12:01')));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'wb', 5, _wb.ist(d, '12:02'));
  perform _wb.ok(s, 'admission_parks', r->>'status' = 'mapping_not_enabled' and r->>'mapping_status' = 'wa_deferred'
    and _wb.next_at(e) >= _wb.ist(d, '12:17'), r::text);
  perform _wb.ok(s, 'still_0909', _wb.gate(e, _wb.ist(d + 1, '09:09')) = 'wa_deferred');
  perform _wb.ok(s, 'free_0910', _wb.gate(e, _wb.ist(d + 1, '09:10')) = 'ok', _wb.gate(e, _wb.ist(d + 1, '09:10')));
  -- a newer staff booking ends it (that booking is dialled as today)
  perform _wb.ok(s, 'staff_rebooked', (_wb.booked(e, _wb.ist(d, '18:00'), 'hr_manual', _wb.ist(d, '12:30')))->>'status' = 'ok');
  perform _wb.ok(s, 'rebook_ends_it', screening_v2.whatsapp_book_gate(e, 'initial', _wb.ist(d, '12:31')) is null
    and _wb.gate(e, _wb.ist(d, '18:00'), 'scheduled') = 'ok');
  -- warm, missed (its slot passed undialled)
  e := _wb.warm('wb-b22m', '02202', _wb.at(d + 2, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 2, '15:30');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 2, 5));
  perform _wb.ok(s, 'warm_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  -- and a missed slot booked on a call, for comparison
  o := _wb.fx('wb-b22v', '02203');
  perform _wb.ok(s, 'voice_booked', (_wb.booked(o, _wb.ist(d + 2, '16:00'), 'candidate_voice', _wb.at(d + 2, 5)))->>'status' = 'ok');
  perform screening_v2.expire_phone_appointments(900, 50, _wb.ist(d + 2, '21:05'));
  perform _wb.ok(s, 'missed', (select status from screening_v2.phone_appointments where id = ap.id) = 'missed'
    and _wb.state(e) like 'eligible/%' and _wb.state(o) like 'eligible/%');
  perform _wb.ok(s, 'missed_deferred', _wb.gate(e, _wb.ist(d + 2, '21:06')) = 'wa_deferred'
    and _wb.gate(e, _wb.ist(d + 3, '09:09')) = 'wa_deferred');
  perform _wb.ok(s, 'missed_free_0910', _wb.gate(e, _wb.ist(d + 3, '09:10')) = 'ok', _wb.gate(e, _wb.ist(d + 3, '09:10')));
  perform _wb.ok(s, 'voice_unchanged', screening_v2.whatsapp_book_gate(o, 'initial', _wb.ist(d + 2, '21:06')) is null
    and _wb.gate(o, _wb.ist(d + 3, '09:00')) <> 'wa_deferred');
  -- the thread's own fields are untouched (no deferral count spent, no text)
  perform _wb.ok(s, 'thread_untouched', (_wb.thread(e)).deferred_until is null and coalesce((_wb.thread(e)).deferrals, 0) = 0
    and _wb.all_replies(e) = 1);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B21b wb review2 M2 continued: the lapse, a cold typed no, a "no" to the ask.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B21b_decline_more'; d integer := 80; e uuid; r jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype; t screening_v2.whatsapp_threads%rowtype;
begin
  -- the No confirmation is never answered: the booked call is not placed at its time (whatever the delay), the slot
  -- expires as missed (nothing stays booked), and the next ordinary call waits for the next morning
  e := _wb.warm('wb-b21l', '02105', _wb.at(d, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 3, '11:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d, 5));
  perform _wb.ok(s, 'lapse_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d, 10));
  perform _wb.ok(s, 'lapse_held', _wb.act(r, 'confirm_no') = 1 and (_wb.live(e)).id = ap.id, r::text);
  perform _wb.ok(s, 'lapse_never_dialled', _wb.gate(e, slot, 'scheduled') = 'wa_confirm'
    and _wb.gate(e, ap.ends_at - interval '1 minute', 'scheduled') = 'wa_confirm'
    and not _wb.listed(e, slot) and not _wb.listed(e, ap.ends_at - interval '1 minute'));
  perform screening_v2.expire_phone_appointments(900, 50, ap.ends_at + interval '20 minutes');
  perform _wb.ok(s, 'lapse_missed', (select status from screening_v2.phone_appointments where id = ap.id) = 'missed'
    and (_wb.live(e)).id is null and _wb.state(e) like 'eligible/%', _wb.state(e));
  perform _wb.ok(s, 'lapse_next_morning', _wb.gate(e, _wb.ist(d + 3, '12:00')) = 'wa_deferred'
    and _wb.gate(e, _wb.ist(d + 4, '09:09')) = 'wa_deferred'
    and _wb.gate(e, _wb.ist(d + 4, '09:10')) = 'ok', _wb.gate(e, _wb.ist(d + 4, '09:10')));
  -- cold (review3 B): a typed "no" on a booked cold lead keeps today's meaning, Not interested: the booking is
  -- cancelled and the cycle closed; nothing is dialled at the slot or the next morning
  e := _wb.cold('wb-b21n', '02106', _wb.at(d + 5, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 5, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 5, 5));
  ap := _wb.live(e);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 5, 10));
  t := _wb.thread(e);
  perform _wb.ok(s, 'cold_typed_no_closes', _wb.act(r, 'no') = 1 and t.answer = 'no'
    and t.closed_reason = 'whatsapp_not_interested' and t.pending_confirm is null and _wb.replies(e, 'confirm_no') = 0
    and (select status = 'cancelled' and cancel_reason = 'candidate_request' from screening_v2.phone_appointments where id = ap.id)
    and (select terminal_at is not null from screening_v2.phone_engagements where id = e), r::text);
  perform _wb.ok(s, 'cold_typed_no_never_called', not _wb.listed(e, slot)
    and not screening_v2.phone_due_row_dialable(e, slot)
    and not screening_v2.phone_due_row_dialable(e, _wb.ist(d + 6, '09:10'))
    and not screening_v2.phone_due_row_dialable(e, _wb.ist(d + 6, '12:00')));
  -- warm, booked 17:00: the candidate types "6 pm", Christy asks, the candidate types "no": the 17:00 booking stands
  -- and is stated again; no confirmation, nothing held, nothing cancelled
  e := _wb.warm('wb-b21a', '02107', _wb.at(d + 6, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 6, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 6, 5));
  ap := _wb.live(e);
  r := _wb.typed(e, 'other', '6 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(d + 6, '18:00'))), _wb.at(d + 6, 10));
  perform _wb.ok(s, 'move_ask', _wb.act(r, 'book_ask_ok') = 1 and _wb.last_reply(e) = 'bkask_' || _wb.s12(_wb.ist(d + 6, '18:00')), r::text);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 6, 11));
  t := _wb.thread(e);
  perform _wb.ok(s, 'ask_no_keeps_time', _wb.act(r, 'book_decline_have') = 1
    and _wb.last_reply(e) = 'bkhave_' || _wb.s12(slot) and _wb.replies(e, 'confirm_no') = 0
    and t.pending_confirm is null and (_wb.live(e)).id = ap.id and (_wb.live(e)).starts_at = slot
    and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
  -- warm, not booked: a typed time, the ask, "no": the pick list again, never "are you not interested?"
  e := _wb.warm('wb-b21u', '02108', _wb.at(d + 7, 1));
  perform _wb.book(true);
  r := _wb.typed(e, 'other', 'today 5 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(d + 7, '17:00'))), _wb.at(d + 7, 10));
  perform _wb.ok(s, 'unbooked_ask', _wb.act(r, 'book_ask_ok') = 1, r::text);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 7, 11));
  perform _wb.ok(s, 'unbooked_ask_no_lists', _wb.act(r, 'book_decline_list') = 1 and _wb.last_reply(e) like 'bklist\_%'
    and _wb.replies(e, 'confirm_no') = 0 and (_wb.thread(e)).pending_confirm is null and _wb.appts(e) = 0, r::text);
  -- with the switch off the same "no" takes today's path (the two confirmation buttons)
  r := _wb.typed(e, 'other', 'today 6 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(d + 7, '18:00'))), _wb.at(d + 7, 12));
  perform _wb.book(false);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 7, 13));
  perform _wb.ok(s, 'switch_off_today', _wb.act(r, 'confirm_no') = 1 and _wb.last_reply(e) = 'confirm_no', r::text);
  perform _wb.book(true);
  -- cold, the question still open: a typed time, the ask, "no": the list; the cycle is NOT closed as not interested
  e := _wb.cold('wb-b21o', '02109', _wb.at(d + 8, 1));
  perform _wb.book(true);
  r := _wb.typed(e, 'other', 'today 5 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(d + 8, '17:00'))), _wb.at(d + 8, 10));
  perform _wb.ok(s, 'cold_open_ask', _wb.act(r, 'book_ask_ok') = 1, r::text);
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 8, 11));
  t := _wb.thread(e);
  perform _wb.ok(s, 'cold_open_ask_no_lists', _wb.act(r, 'book_decline_list') = 1 and _wb.last_reply(e) like 'bklist\_%'
    and t.answer is null and t.closed_reason is null
    and (select terminal_at is null from screening_v2.phone_engagements where id = e), r::text);
  -- a "no" when the newest message from us is not the ask: today's path
  r := _wb.typed(e, 'no', 'no', null, _wb.at(d + 8, 12));
  perform _wb.ok(s, 'cold_no_after_list_today', _wb.act(r, 'no') = 1 and (_wb.thread(e)).answer = 'no', r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B21c wb review3 A: keeping the booking ends the hold.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B21c_keep_releases'; d integer := 89; e uuid; r jsonb; v jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype; t screening_v2.whatsapp_threads%rowtype; n integer;
begin
  e := _wb.warm('wb-b21r', '02110', _wb.ist(d, '09:00'));
  perform _wb.book(true);
  slot := _wb.ist(d, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.ist(d, '09:10'));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  -- held, then the candidate types the same time again: "Your call is booked for ... 5 PM", and it is dialled
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '09:15'));
  perform _wb.ok(s, 'held_1', (_wb.thread(e)).pending_confirm = 'no' and _wb.gate(e, slot, 'scheduled') = 'wa_confirm');
  r := _wb.typed(e, 'other', '5 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(slot)), _wb.ist(d, '09:17'));
  perform _wb.ok(s, 'same_time_typed_releases', _wb.act(r, 'book_ask_have') = 1 and _wb.last_reply(e) = 'bkhave_' || _wb.s12(slot)
    and (_wb.thread(e)).pending_confirm is null and _wb.gate(e, slot, 'scheduled') = 'ok' and _wb.listed(e, slot),
    r::text || ' ' || _wb.gate(e, slot, 'scheduled'));
  -- held, then [Yes, call then] for the same 17:00
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '09:20'));
  perform _wb.ok(s, 'held_2', _wb.gate(e, slot, 'scheduled') = 'wa_confirm');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.ist(d, '09:22'));
  perform _wb.ok(s, 'same_slot_yes_releases', _wb.act(r, 'book_take_again') = 1 and (_wb.live(e)).id = ap.id
    and (_wb.thread(e)).pending_confirm is null and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
  -- held, then a chat schedule turn naming no time: the booked time stated, and it is dialled
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '09:25'));
  perform _wb.ok(s, 'held_3', _wb.gate(e, slot, 'scheduled') = 'wa_confirm');
  v := screening_v2.whatsapp_chat_settle_book(_wb.tid(e), _wb.ist(d, '09:26'), 'none', null, false, _wb.ist(d, '09:27'));
  perform _wb.ok(s, 'chat_schedule_releases', v->>'action' = 'book_have' and _wb.last_reply(e) = 'bkhave_' || _wb.s12(slot)
    and (_wb.thread(e)).pending_confirm is null and _wb.gate(e, slot, 'scheduled') = 'ok', v::text);
  -- held, then its list row
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '09:30'));
  perform _wb.ok(s, 'held_4', _wb.gate(e, slot, 'scheduled') = 'wa_confirm');
  r := _wb.btn(e, 'pick', _wb.s12(slot), _wb.ist(d, '09:32'));
  perform _wb.ok(s, 'list_row_releases', _wb.act(r, 'book_ask_have') = 1 and (_wb.thread(e)).pending_confirm is null
    and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
  -- the "other reason" bkhave: held, the candidate types "6 pm", Christy asks, the candidate types "no". The "no" is
  -- no acceptance: the hold stays and the confirmation is asked again (no "your call is booked")
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '10:00'));
  r := _wb.typed(e, 'other', '6 pm', jsonb_build_object('kind', 'at', 'slot', _wb.s12(_wb.ist(d, '18:00'))), _wb.ist(d, '10:02'));
  perform _wb.ok(s, 'held_move_ask', _wb.act(r, 'book_ask_ok') = 1 and (_wb.thread(e)).pending_confirm = 'no', r::text);
  n := _wb.replies_like(e, 'bkhave_');
  r := _wb.typed(e, 'no', 'no', null, _wb.ist(d, '10:03'));
  t := _wb.thread(e);
  perform _wb.ok(s, 'held_ask_no_reasks', _wb.act(r, 'book_decline_confirm') = 1 and _wb.last_reply(e) = 'confirm_no'
    and _wb.replies_like(e, 'bkhave_') = n and t.pending_confirm = 'no' and (_wb.live(e)).starts_at = slot
    and _wb.gate(e, slot, 'scheduled') = 'wa_confirm', r::text);
  -- and [Call me] on that confirmation keeps 17:00
  r := _wb.plain_btn(e, 'keep', _wb.ist(d, '10:05'));
  perform _wb.ok(s, 'call_me_after_reask', _wb.act(r, 'keep') = 1 and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B23 wb review2 M1: "Call me now" ends the wait after a WhatsApp booking ended.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B23_tap_ends_wait'; d integer := 90; e uuid; r jsonb; ap screening_v2.phone_appointments%rowtype;
begin
  -- warm, booked 17:00 at 09:20, cancelled by staff at 12:00, Call me now at 12:05: called at once
  e := _wb.warm('wb-b23', '02301', _wb.ist(d, '09:10'));
  perform _wb.book(true);
  perform _wb.tap(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d, '17:00')), _wb.ist(d, '09:20'));
  perform _wb.ok(s, 'booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e);
  r := screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d, '12:00'));
  perform _wb.ok(s, 'staff_cancelled', r->>'status' = 'ok' and _wb.gate(e, _wb.ist(d, '12:04')) = 'wa_deferred', r::text);
  perform _wb.beat(_wb.ist(d, '12:05'));
  r := _wb.tapnow(e, _wb.ist(d, '12:05'));
  perform _wb.ok(s, 'tap_stamped', _wb.act(r, 'tap_stamped') = 1 and _wb.last_reply(e) = 'tap_calling', r::text);
  perform _wb.ok(s, 'tap_dialled', screening_v2.whatsapp_book_gate(e, 'initial', _wb.ist(d, '12:06')) is null
    and _wb.gate(e, _wb.ist(d, '12:06')) = 'ok' and screening_v2.phone_due_row_dialable(e, _wb.ist(d, '12:06')),
    _wb.gate(e, _wb.ist(d, '12:06')));
  -- warm, missed (expired at 21:05), Call me now at 21:30: out of hours; called from 09:00, not held to 09:10
  e := _wb.warm('wb-b23m', '02302', _wb.ist(d + 1, '09:10'));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '15:30')), _wb.ist(d + 1, '09:20'));
  ap := _wb.live(e);
  perform screening_v2.expire_phone_appointments(900, 50, _wb.ist(d + 1, '21:05'));
  perform _wb.ok(s, 'missed', (select status from screening_v2.phone_appointments where id = ap.id) = 'missed'
    and _wb.gate(e, _wb.ist(d + 2, '09:00')) = 'wa_deferred');
  perform _wb.beat(_wb.ist(d + 1, '21:30'));
  r := _wb.tapnow(e, _wb.ist(d + 1, '21:30'));
  perform _wb.ok(s, 'night_tap', _wb.act(r, 'tap_out_of_hours') = 1, r::text);
  perform _wb.ok(s, 'night_tap_ends_wait', screening_v2.whatsapp_book_gate(e, 'initial', _wb.ist(d + 2, '09:00')) is null
    and _wb.gate(e, _wb.ist(d + 2, '09:00')) = 'ok', _wb.gate(e, _wb.ist(d + 2, '09:00')));
  -- a tap while still booked (tap_booked) does not end the wait that follows a later staff cancel
  e := _wb.warm('wb-b23b', '02303', _wb.ist(d + 2, '09:10'));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 2, '17:00')), _wb.ist(d + 2, '09:20'));
  ap := _wb.live(e);
  perform _wb.beat(_wb.ist(d + 2, '10:00'));
  r := _wb.tapnow(e, _wb.ist(d + 2, '10:00'));
  perform _wb.ok(s, 'tap_while_booked', _wb.act(r, 'tap_booked') = 1, r::text);
  perform screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d + 2, '12:00'));
  perform _wb.ok(s, 'earlier_tap_keeps_wait', _wb.gate(e, _wb.ist(d + 2, '12:05')) = 'wa_deferred');
  -- a new WhatsApp booking ends it too (that booking is dialled at its slot)
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 2, '18:00')), _wb.ist(d + 2, '12:10'));
  perform _wb.ok(s, 'rebooked', _wb.act(r, 'book_take_ok') = 1
    and screening_v2.whatsapp_book_gate(e, 'initial', _wb.ist(d + 2, '12:11')) is null
    and _wb.gate(e, _wb.ist(d + 2, '18:00'), 'scheduled') = 'ok', r::text);
  -- cold: booked (the Yes), cancelled by staff, Call me now: called at once
  e := _wb.cold('wb-b23c', '02304', _wb.ist(d + 3, '09:10'));
  perform _wb.book(true);
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 3, '17:00')), _wb.ist(d + 3, '09:20'));
  ap := _wb.live(e);
  perform screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d + 3, '12:00'));
  perform _wb.ok(s, 'cold_deferred', _wb.gate(e, _wb.ist(d + 3, '12:04')) = 'wa_deferred');
  perform _wb.beat(_wb.ist(d + 3, '12:05'));
  r := _wb.tapnow(e, _wb.ist(d + 3, '12:05'));
  perform _wb.ok(s, 'cold_tap_stamped', _wb.act(r, 'tap_stamped') = 1
    and _wb.gate(e, _wb.ist(d + 3, '12:06')) = 'ok', r::text);
  perform _wb.tap(false);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B24 wb review2 M3: the warm planner never counts a cycle the ended-booking wait holds.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B24_planner'; d integer := 95; e1 uuid; e2 uuid; e3 uuid; e4 uuid; e5 uuid; e6 uuid;
  e7 uuid; tw integer; r jsonb;
  ap screening_v2.phone_appointments%rowtype;
begin
  -- the review's sequence: E1's notice at 10:00, E1 books 17:00 at 10:05, staff cancel it at 10:30
  e1 := _wb.warm('wb-b24a', '02401', _wb.ist(d, '10:00'));
  perform _wb.book(true);
  r := _wb.btn(e1, 'at', _wb.s12(_wb.ist(d, '17:00')), _wb.ist(d, '10:05'));
  ap := _wb.live(e1);
  perform screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d, '10:30'));
  perform _wb.ok(s, 'e1_held', _wb.gate(e1, _wb.ist(d, '11:00')) = 'wa_deferred'
    and screening_v2.whatsapp_row_ready(e1, _wb.ist(d, '11:00'), false));
  -- E2 at 11:00 and E3 at 16:00 get their notice, not skipped as queue_slow
  e2 := _wb.fx('wb-b24b', '02402');
  perform _wb.beat(_wb.ist(d, '11:00'));
  r := screening_v2.whatsapp_plan(_wb.ist(d, '11:00'), 200, 15, 25);
  perform _wb.ok(s, 'e2_queued', (r->>'warm_queued')::integer = 1 and (r->>'warm_skipped')::integer = 0
    and (select jsonb_agg(jsonb_build_array(status, failure_code)) from screening_v2.whatsapp_messages where engagement_id = e2)
        = '[["queued", null]]'::jsonb, r::text);
  perform _wb.send_all(_wb.ist(d, '11:00'));
  perform _wb.attempt(e2, _wb.ist(d, '11:15'), 'ended', 'no_answer', false);
  e3 := _wb.fx('wb-b24c', '02403');
  perform _wb.beat(_wb.ist(d, '16:00'));
  r := screening_v2.whatsapp_plan(_wb.ist(d, '16:00'), 200, 15, 25);
  perform _wb.ok(s, 'e3_queued', (select jsonb_agg(jsonb_build_array(status, failure_code)) from screening_v2.whatsapp_messages
                                   where engagement_id = e3) = '[["queued", null]]'::jsonb, r::text);
  -- a held cycle that never had a notice gets none while held (a booking made on a bare thread, cancelled by staff)
  perform _wb.quiet();
  e4 := _wb.fx('wb-b24d', '02404');
  perform _wb.bare(e4, _wb.ist(d + 1, '09:00'));
  r := _wb.btn(e4, 'at', _wb.s12(_wb.ist(d + 1, '17:00')), _wb.ist(d + 1, '09:05'));
  perform _wb.ok(s, 'e4_booked', _wb.act(r, 'book_take_ok') = 1, r::text);
  ap := _wb.live(e4);
  perform screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d + 1, '09:30'));
  perform _wb.beat(_wb.ist(d + 1, '10:00'));
  r := screening_v2.whatsapp_plan(_wb.ist(d + 1, '10:00'), 200, 15, 25);
  perform _wb.ok(s, 'e4_no_notice_while_held', not exists (select 1 from screening_v2.whatsapp_messages m
                                                            where m.engagement_id = e4 and m.purpose = 'warm_notice'), r::text);
  -- once the wait ends (09:10 the next morning) the planner treats it as any other cycle
  perform _wb.beat(_wb.ist(d + 2, '09:15'));
  r := screening_v2.whatsapp_plan(_wb.ist(d + 2, '09:15'), 200, 15, 25);
  perform _wb.ok(s, 'e4_notice_after_wait', exists (select 1 from screening_v2.whatsapp_messages m
                                                     where m.engagement_id = e4 and m.purpose = 'warm_notice'), r::text);
  -- the 0230 stale recount (a tap notice live today): E5's tap notice sent 10:00, automatic call 11:00, in flight from
  -- 10:50 and stale by the plain rule, so the planner recounts; E6's plain notice (10:05) is held by the ended-booking
  -- wait and must not make the recount stale. E7 at 10:52 is queued, not skipped as queue_slow.
  perform _wb.quiet();
  select tap_wait_minutes into tw from screening_v2.whatsapp_control where control_key = 'default';
  update screening_v2.whatsapp_control set tap_wait_minutes = 60 where control_key = 'default';
  perform _wb.beat(_wb.ist(d + 2, '10:00'));
  e5 := _wb.fx('wb-b24e', '02405');
  perform screening_v2.whatsapp_plan(_wb.ist(d + 2, '10:00'), 200, 15, 25);
  perform _wb.send_all(_wb.ist(d + 2, '10:00'));
  update screening_v2.whatsapp_messages set variant = 'tap' where engagement_id = e5 and purpose = 'warm_notice';
  perform _wb.beat(_wb.ist(d + 2, '10:05'));
  e6 := _wb.fx('wb-b24f', '02406');
  perform screening_v2.whatsapp_plan(_wb.ist(d + 2, '10:05'), 200, 15, 25);
  perform _wb.send_all(_wb.ist(d + 2, '10:05'));
  r := _wb.btn(e6, 'at', _wb.s12(_wb.ist(d + 2, '17:00')), _wb.ist(d + 2, '10:10'));
  ap := _wb.live(e6);
  perform screening_v2.cancel_phone_appointment(ap.id, 'hr_cancelled', _wb.actor(), null, _wb.ist(d + 2, '10:20'));
  perform _wb.ok(s, 'stale_fixture', _wb.gate(e6, _wb.ist(d + 2, '10:52')) = 'wa_deferred'
    and (select count(*) from screening_v2.whatsapp_messages m where m.engagement_id in (e5, e6)
          and m.purpose = 'warm_notice' and m.status = 'sent') = 2);
  e7 := _wb.fx('wb-b24g', '02407');
  perform _wb.beat(_wb.ist(d + 2, '10:52'));
  r := screening_v2.whatsapp_plan(_wb.ist(d + 2, '10:52'), 200, 15, 25);
  perform _wb.ok(s, 'stale_recount_e7_queued', (select jsonb_agg(jsonb_build_array(status, failure_code))
                                                 from screening_v2.whatsapp_messages where engagement_id = e7)
    = '[["queued", null]]'::jsonb, r::text);
  update screening_v2.whatsapp_control set tap_wait_minutes = tw where control_key = 'default';
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B25 wb review2 minor 1: an older decline never acts on a newer booking.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'B25_stale_decline'; d integer := 98; e uuid; r jsonb; slot timestamptz;
  ap screening_v2.phone_appointments%rowtype; t screening_v2.whatsapp_threads%rowtype;
begin
  -- warm: a "no" typed at +6, delivered at +9 after a Yes at +8: today's buttons, nothing stored, the booking dialled
  e := _wb.warm('wb-b25', '02501', _wb.at(d, 1));
  perform _wb.book(true);
  slot := _wb.ist(d, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d, 8));
  ap := _wb.live(e);
  r := _wb.typed_late(e, 'no', 'no', _wb.at(d, 6), _wb.at(d, 9));
  t := _wb.thread(e);
  perform _wb.ok(s, 'warm_old_no', _wb.act(r, 'confirm_no') = 1 and t.pending_confirm is null
    and (_wb.live(e)).id = ap.id and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
  -- warm: a Not interested tapped at +7, delivered at +10: stale, nothing cancelled or closed
  r := _wb.plain_late(e, 'no', _wb.at(d, 7), _wb.at(d, 10));
  perform _wb.ok(s, 'warm_old_not_interested', _wb.act(r, 'stale') = 1 and (_wb.live(e)).id = ap.id
    and (_wb.thread(e)).answer is null
    and (select terminal_at is null from screening_v2.phone_engagements where id = e), r::text);
  -- a chat No turn claimed at +7 and settled at +11: the buttons, nothing stored, the booking dialled
  r := screening_v2.whatsapp_chat_settle(_wb.tid(e), _wb.at(d, 7), 'confirm', null, 'no', _wb.at(d, 11));
  perform _wb.ok(s, 'chat_old_no', r->>'sent' = 'confirm_no' and (_wb.thread(e)).pending_confirm is null
    and (_wb.live(e)).id = ap.id and _wb.gate(e, slot, 'scheduled') = 'ok', r::text);
  -- a newer Not interested still cancels and closes
  r := _wb.plain_btn(e, 'no', _wb.at(d, 12));
  perform _wb.ok(s, 'warm_new_not_interested', _wb.act(r, 'no') = 1 and (_wb.live(e)).id is null, r::text);
  -- cold: a "no" typed before the Yes that booked it is stale; the cold lead is not closed
  e := _wb.cold('wb-b25c', '02502', _wb.at(d + 1, 1));
  perform _wb.book(true);
  slot := _wb.ist(d + 1, '17:00');
  r := _wb.btn(e, 'at', _wb.s12(_wb.ist(d + 1, '16:00')), _wb.at(d + 1, 5));
  r := _wb.btn(e, 'at', _wb.s12(slot), _wb.at(d + 1, 8));
  ap := _wb.live(e);
  r := _wb.typed_late(e, 'no', 'no', _wb.at(d + 1, 6), _wb.at(d + 1, 9));
  t := _wb.thread(e);
  perform _wb.ok(s, 'cold_old_no', _wb.act(r, 'stale') = 1 and t.answer = 'yes' and t.closed_reason is null
    and t.pending_confirm is null and (_wb.live(e)).id = ap.id and (_wb.live(e)).starts_at = slot, r::text);
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wb.result;
  raise notice 'REPORT >> whatsapp book: % checks passed', n;
end;
$$;

rollback;
