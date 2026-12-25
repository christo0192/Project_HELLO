-- 0246_whatsapp_book_call.sql
--
-- CHRISTY BOOKS A CALL TIME ON WHATSAPP (M063, owner 2026-12-24): "hey can you make the whataspp bot be able
-- to schedule calls and call as per the candidate if they wanted to?" Owner's choices: both lanes (Hello
-- Christy and New Lead; on New Lead the booking itself is the Yes); today or the next 3 IST days, starts
-- 09:00 to 20:45 IST on the quarter hour; a typed time AND a pick list; Christy always asks before she books
-- ("Shall I call you on <day> at <time>?") and only the [Yes, call then] button books; change and cancel in
-- the chat. A booking is a real phone_appointments row (new source 'candidate_whatsapp') written only by
-- schedule_phone_appointment; the dialler dials it at its start (list_phone_wa_book_due) and admission still
-- decides every dial. Everything here ships OFF: whatsapp_control.book_on is false, and the API side needs
-- WHATSAPP_BOOK_ENABLED as well.
--
-- WHAT IT ADDS (nothing here writes a candidate, phone, Ashby or WhatsApp row at apply time):
--   §1 schema: 'candidate_whatsapp' in chk_phone_appointments_source; a partial index on the live WhatsApp
--      bookings; whatsapp_control.book_on; whatsapp_threads book_tap_at (stale guard), book_cycle,
--      book_changes, book_day, book_count_day; the control audit switch 'book'.
--   §2 constants: 8 booking replies per thread per IST day, 2 live calls per 15-minute slot, 3 changes per
--      cycle, the pick-list grid (eight times a day).
--   §3 reads: whatsapp_book_on, whatsapp_book_slot (12 digits -> instant), whatsapp_book_check (the slot
--      ladder, first match wins), whatsapp_book_status, whatsapp_book_switch_state, whatsapp_book_gate (the
--      booking rules at DIAL time, from phone_whatsapp_gate: two calls a day across jobs, never after the slot,
--      held while a decline in words awaits its button, and "Call me tomorrow" after a WhatsApp booking ended
--      undialled, which a later "Call me now" ends).
--   §4 writers: whatsapp_book_say (the day cap), whatsapp_book_answer (check code -> reply), whatsapp_book_list,
--      whatsapp_book_ask, whatsapp_book_take, whatsapp_book_cancel, whatsapp_book_drop / _drop_line,
--      whatsapp_book_apply (the dispatcher), whatsapp_chat_settle_book, set_whatsapp_book_switch.
--   §5 the dialler's read list_phone_wa_book_due (a booked cycle at its start).
--   §6 six earlier functions re-declared, each its NEWEST body byte for byte plus insert-only hunks marked
--      `-- ▼ 0246 book <tag>` / `-- ▲ 0246 book <tag>` (whatsapp-book-migration.test.ts strips them back; the
--      one changed line keeps its old text as `-- was: <line>`):
--        schedule_phone_appointment (0114) source: accepts 'candidate_whatsapp';
--        whatsapp_apply_action (0235) stop, stop_maybe, typed_no, no: STOP, a STOP phrase and Not interested
--          cancel the WhatsApp booking at once (X3); a typed warm "no" holds it until the candidate answers
--          (review2 M2; a cold lead's typed "no" stays Not interested, review3 B); an older "no" or Not interested
--          never acts on a newer booking (review2 minor 1);
--        whatsapp_record_inbound (0230) declare, map: a booking button, a typed whole-message time (the API's
--          item `book`) or a typed "no" to the open ask on a Christy thread is booking code's; switch off: a
--          booking button never writes a Yes and never calls (X2), a typed time or "no" takes today's path;
--        phone_whatsapp_gate (0230) declare, gate: whatsapp_book_gate after the STOP confirmation, so admission
--          (through phone_route_admit) and phone_due_row_dialable apply the dial-time rules (review M2, minor 7);
--        whatsapp_chat_settle (0216) chat_no: a chat No confirmation holds a warm WhatsApp booking until the
--          candidate answers (review2 M2), never one booked after the turn was claimed (review2 minor 1);
--        whatsapp_plan (0230) flight, stale, warm: a cycle the booking rules hold for an ordinary call is never
--          in flight or stale and gets no notice while held (review2 M3).
--      With no candidate_whatsapp row and the switch off every hunk answers exactly as before. The dial-time
--      rules and the cancels do not read the switch: a booking made while it was on keeps them after a switch-off.
--
-- RULINGS FOLDED IN (C:\tmp\m063-wa-schedule\rulings.md): X1 the slot check and the booking come FIRST, then
-- the cold Yes and the deferral clear, in one subtransaction; a refused slot writes nothing but the reply.
-- X2 a booking button with the switch off: one reply with no promise (bknone) and the team looks. X3 STOP,
-- stop_maybe and Not interested cancel a WhatsApp booking at once; nothing is booked while a STOP
-- confirmation is pending. X4 a list row or a typed time only asks; only the Yes button books. M1 cancel =
-- cancel plus today's "Call me tomorrow" deferral. M3 one no-promise refusal. M6 two calls a day for the
-- person (and the line) across jobs. M7 the phone_parsing hold exactly as the dialler applies it. R-4 two
-- live calls per 15-minute slot; a slot booked on a call or by staff is never moved here.
--
-- HARD RULES, where they hold: never a start outside 09:00-20:45 IST or later than the third IST day after
-- today (whatsapp_book_check, then schedule_phone_appointment's own window refusal); two calls a day
-- (full_day), three per round and the no-answer budget (closed), Guard A (in_call), halt and test gate
-- (none), consent, routing, do-not-call and a changed number (none / closed); admission still decides every
-- dial.
--
-- DEPLOY: additive. Nullable or constant-default columns, constraints added NOT VALID then validated,
-- function declarations; the source CHECK swap takes a short lock on phone_appointments, so lock_timeout is
-- set first and the merge goes in a call-free gap. No custom SET clause (the migration role is not a
-- superuser). Forward only, re-runnable. ROLLBACK: book_on off (no new bookings; booked calls still go ahead),
-- then unset the env arm. To take it out entirely, a forward migration re-declares the six functions from
-- their earlier bodies (each is this file's body with its hunks stripped) and drops the new objects.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Schema.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The three earlier sources plus the WhatsApp booking.
alter table screening_v2.phone_appointments drop constraint if exists chk_phone_appointments_source;
alter table screening_v2.phone_appointments
  add constraint chk_phone_appointments_source check (source in ('candidate_voice','hr_manual','system_deferral','candidate_whatsapp')) not valid;
alter table screening_v2.phone_appointments validate constraint chk_phone_appointments_source;

-- The live WhatsApp bookings (the dialler's read, the per-slot capacity, the cancel paths).
create index if not exists idx_phone_appointments_whatsapp_live
  on screening_v2.phone_appointments (starts_at)
  where source = 'candidate_whatsapp' and status in ('scheduled','confirmed');

alter table screening_v2.whatsapp_control
  add column if not exists book_on boolean not null default false;

alter table screening_v2.whatsapp_threads
  add column if not exists book_tap_at    timestamptz null,
  add column if not exists book_cycle     integer null,
  add column if not exists book_changes   integer not null default 0,
  add column if not exists book_day       date null,
  add column if not exists book_count_day integer not null default 0;

alter table screening_v2.whatsapp_threads drop constraint if exists chk_whatsapp_threads_book;
alter table screening_v2.whatsapp_threads
  add constraint chk_whatsapp_threads_book check (book_changes >= 0 and book_count_day >= 0) not valid;
alter table screening_v2.whatsapp_threads validate constraint chk_whatsapp_threads_book;

-- Every switch name the audit had after 0231, plus 'book'.
alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap',
    'staff_reply', 'book')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

comment on column screening_v2.whatsapp_control.book_on is
  '0246 "Book a call time": the owner''s runtime switch (the API needs WHATSAPP_BOOK_ENABLED too). Off = no '
  'new booking; calls already booked still go ahead.';
comment on column screening_v2.whatsapp_threads.book_tap_at is
  '0246: the Meta time of the tap that made the newest WhatsApp booking (an older tap is stale). Times only.';
comment on column screening_v2.whatsapp_threads.book_cycle is
  '0246: the cycle number of the newest WhatsApp booking; book_changes counts its changes in that cycle.';
comment on column screening_v2.whatsapp_threads.book_count_day is
  '0246: booking replies sent on the IST day book_day (at most whatsapp_book_daily_max()).';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Constants.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Booking replies per thread per IST day; past it nothing is sent and the team is asked to look.
create or replace function screening_v2.whatsapp_book_daily_max()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 8 $$;
-- R-4: live appointments of any source starting in one 15-minute slot.
create or replace function screening_v2.whatsapp_book_slot_capacity()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 2 $$;
-- Changes of the booked time per cycle; the next one gets no_more_deferrals and the team looks.
create or replace function screening_v2.whatsapp_book_changes_max()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 3 $$;
-- The pick-list times of each day (IST). The API's BOOK_GRID (book-time.ts) equals this list.
create or replace function screening_v2.whatsapp_book_grid()
returns time[] language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select array[time '09:30', time '11:00', time '12:30', time '14:00', time '15:30', time '17:00', time '18:30', time '20:00'] $$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Reads. Every one takes p_now; none reads the clock.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_book_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.book_on from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- A slot as the API writes it: 12 digits, the IST wall time YYYYMMDDHHMI, minute 00/15/30/45. Null for
-- anything else (not 12 digits, not a real date or time, any parse error).
create or replace function screening_v2.whatsapp_book_slot(p_slot text)
returns timestamptz
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v timestamptz;
begin
  if p_slot is null or p_slot !~ '^[0-9]{12}$' or substr(p_slot, 11, 2) not in ('00', '15', '30', '45') then
    return null;
  end if;
  begin
    v := (make_date(substr(p_slot, 1, 4)::integer, substr(p_slot, 5, 2)::integer, substr(p_slot, 7, 2)::integer)
          + make_time(substr(p_slot, 9, 2)::integer, substr(p_slot, 11, 2)::integer, 0))
         at time zone 'Asia/Kolkata';
  exception
    when others then
      return null;
  end;
  if to_char(v at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI') <> p_slot then
    return null;
  end if;
  return v;
end;
$$;

-- Can the thread's newest cycle be booked at p_slot? Read only (callers that write hold the locks). First
-- match wins; the API's strict reader (book-time.ts) checks past / too_soon / too_far / out_of_hours in the
-- same order.
--   invalid       an argument null, p_now not finite, p_slot not on an IST quarter hour
--   closed        no thread, not a Christy lane, opted out, closed, a cold No
--   stop_pending  a STOP confirmation is pending (X3)
--   past          p_slot <= p_now
--   too_soon      less than 15 minutes ahead
--   too_far       later than the third IST day after today
--   out_of_hours  starts before 09:00 or after 20:45 IST
--   closed        no live cycle; link closed; the number is not the candidate's (FX-6); do-not-call; no
--                 valid number; 3 dials reached or the no-answer budget used; a stage conflict; a held
--                 phone_parsing link (M7, the dialler's own hold)
--   in_call       the cycle dialling or in a call, or Guard A
--   taken         a live booking made on a call or by staff (R-4: never moved here)
--   have          the cycle's own WhatsApp booking starts exactly at p_slot
--   none          the cycle cannot be booked now: not waiting; mapping off; routing not ok; resume,
--                 consent or consent template missing; dialling halted or a test gate armed (M3)
--   full_day      2 counted dials of the cycle that day, or (M6) the person's or the line's dials that day
--                 plus their live bookings on other cycles that day reach 2
--   not_yet       before the cycle's own time gate (next_eligible_at)
--   full          whatsapp_book_slot_capacity() live bookings in that 15-minute slot (the own one not counted)
--   ok
create or replace function screening_v2.whatsapp_book_check(
  p_thread_id uuid, p_slot timestamptz, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_link  screening_v2.ashby_application_links%rowtype;
  v_cand  screening_v2.candidates%rowtype;
  v_own   screening_v2.phone_appointments%rowtype;
  v_local timestamp;
  v_day   date;
  v_max   integer;
  v_n     integer;
  v_gate  jsonb;
begin
  -- 1. invalid
  if p_thread_id is null or p_slot is null or p_exclude_phone_parsing is null or p_now is null
     or not isfinite(p_now) or not isfinite(p_slot) then
    return 'invalid';
  end if;
  v_local := p_slot at time zone 'Asia/Kolkata';
  if extract(second from v_local) <> 0 or extract(minute from v_local)::integer % 15 <> 0 then
    return 'invalid';
  end if;
  -- 2. closed (the thread)
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if not found or v_thr.lane is null or v_thr.lane not in ('warm', 'cold') or v_thr.opted_out_at is not null
     or v_thr.closed_reason is not null or (v_thr.lane = 'cold' and v_thr.answer = 'no') then
    return 'closed';
  end if;
  -- 3. stop_pending
  if v_thr.pending_confirm = 'stop' then
    return 'stop_pending';
  end if;
  -- 4-7. the time itself
  if p_slot <= p_now then
    return 'past';
  end if;
  if p_slot < p_now + interval '15 minutes' then
    return 'too_soon';
  end if;
  v_day := screening_v2.phone_ist_date(p_slot);
  if v_day > screening_v2.phone_ist_date(p_now) + 3 then
    return 'too_far';
  end if;
  if v_local::time < time '09:00' or v_local::time > time '20:45' then
    return 'out_of_hours';
  end if;
  -- 8. closed (the cycle; whatsapp_tap_press's predicates)
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_eng.id is null or v_eng.terminal_at is not null then
    return 'closed';
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if v_link.id is null or v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
    return 'closed';
  end if;
  select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
  if v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
    return 'closed';
  end if;
  if exists (select 1 from screening_v2.phone_suppressions s1
              where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
     or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
    return 'closed';
  end if;
  if not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    return 'closed';
  end if;
  v_max := screening_v2.phone_max_dials_per_cycle();
  if (v_max > 0 and v_eng.session_id is null
      and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
      and not screening_v2.phone_engagement_callback_owed(v_eng.id))
     or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
    return 'closed';
  end if;
  if screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) = 'stage_conflict' then
    return 'closed';
  end if;
  if coalesce(p_exclude_phone_parsing, false) and v_link.intake_type = 'phone_parsing' then
    return 'closed';
  end if;
  -- 9. in_call (the cycle, or Guard A: a live call on another cycle of the person or on the line)
  if v_eng.state in ('dialing', 'in_call', 'reconnecting')
     or exists (select 1 from screening_v2.phone_engagements e2
                  join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                 where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                   and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                   and a.lease_expires_at > p_now)
     or exists (select 1 from screening_v2.candidates c2
                  join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                  join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                 where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                   and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                   and a.lease_expires_at > p_now) then
    return 'in_call';
  end if;
  -- 10. taken (a slot booked on a call or by staff)
  if exists (select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
                and ap.source <> 'candidate_whatsapp') then
    return 'taken';
  end if;
  -- 11. have
  select ap.* into v_own from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  if v_own.id is not null and v_own.starts_at = p_slot then
    return 'have';
  end if;
  -- 12. none (M3: nothing that would be refused at the dial is promised)
  if not (v_eng.state in ('eligible', 'awaiting_retry') or (v_eng.state = 'scheduled' and v_own.id is not null)) then
    return 'none';
  end if;
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link.job_mapping_id and m.status = 'enabled') then
    return 'none';
  end if;
  if screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) <> 'ok' then
    return 'none';
  end if;
  if (v_link.intake_type is distinct from 'phone_parsing'
      and (v_link.external_resume_file_handle is null
           or (select r.state from screening_v2.ashby_resume_ingestions r
                where r.application_link_id = v_link.id) is distinct from 'ready'))
     or not coalesce((
          select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
            from screening_v2.consent_records cr
           where cr.candidate_id = v_eng.candidate_id
           order by cr.created_at desc, cr.id desc
           limit 1), false)
     or not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
     or not coalesce((
          select (select t.required_consents
                    from screening_v2.consent_templates t
                   where t.is_active
                   order by t.updated_at desc, t.id desc
                   limit 1) <@ cr.consents
            from screening_v2.consent_records cr
           where cr.candidate_id = v_eng.candidate_id
           order by cr.created_at desc, cr.id desc
           limit 1), false) then
    return 'none';
  end if;
  v_gate := screening_v2.phone_due_gate(p_now);
  if coalesce((v_gate -> 'admission' ->> 'halted')::boolean, true) or jsonb_typeof(v_gate -> 'test_gate') = 'object' then
    return 'none';
  end if;
  -- 13. full_day: (a) the cycle's own day count (0114 C5-b predicate) ...
  select coalesce(max(a.ist_day_seq), 0) into v_n
    from screening_v2.phone_call_attempts a
   where a.engagement_id = v_eng.id
     and a.ist_date = v_day
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  if v_n >= 2 then
    return 'full_day';
  end if;
  -- ... (b) M6: the person and the line, across jobs: their counted dials that day plus their live bookings
  -- on other cycles that day.
  select count(*) into v_n
    from screening_v2.phone_call_attempts a
   where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                              where e2.candidate_id = v_eng.candidate_id
                             union
                             select e2.id from screening_v2.candidates c2
                               join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                              where c2.phone_e164 = v_cand.phone_e164)
     and a.ist_date = v_day
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  select v_n + count(*) into v_n
    from screening_v2.phone_appointments ap
   where ap.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                               where e2.candidate_id = v_eng.candidate_id
                              union
                              select e2.id from screening_v2.candidates c2
                                join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                               where c2.phone_e164 = v_cand.phone_e164)
     and ap.engagement_id <> v_eng.id
     and ap.status in ('scheduled', 'confirmed')
     and ap.ist_date = v_day;
  if v_n >= 2 then
    return 'full_day';
  end if;
  -- 14. not_yet
  if v_eng.next_eligible_at is not null and p_slot < v_eng.next_eligible_at then
    return 'not_yet';
  end if;
  -- 15. full (R-4)
  select count(*) into v_n
    from screening_v2.phone_appointments ap
   where ap.status in ('scheduled', 'confirmed')
     and ap.starts_at >= p_slot and ap.starts_at < p_slot + interval '15 minutes'
     and not (ap.engagement_id = v_eng.id and ap.source = 'candidate_whatsapp');
  if v_n >= screening_v2.whatsapp_book_slot_capacity() then
    return 'full';
  end if;
  return 'ok';
end;
$$;

-- What the chat worker needs on each turn (codes and the slot only): may booking be offered, and is the
-- newest cycle booked on WhatsApp (whatever the switch), at which IST wall time.
create or replace function screening_v2.whatsapp_book_status(p_thread_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_eng screening_v2.phone_engagements%rowtype;
  v_own screening_v2.phone_appointments%rowtype;
begin
  if p_thread_id is null or p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_eng.id is not null then
    select ap.* into v_own from screening_v2.phone_appointments ap
     where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
     limit 1;
  end if;
  return jsonb_build_object(
    'status', 'ok',
    'offerable', screening_v2.whatsapp_book_on()
                 and coalesce(v_thr.lane in ('warm', 'cold'), false)
                 and v_thr.opted_out_at is null
                 and v_thr.closed_reason is null
                 and not (v_thr.lane = 'cold' and coalesce(v_thr.answer = 'no', false))
                 and v_thr.pending_confirm is distinct from 'stop'
                 and v_eng.id is not null
                 and v_eng.terminal_at is null,
    'booked', v_own.id is not null,
    'slot', case when v_own.id is not null
                 then to_char(v_own.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI') end);
end;
$$;

create or replace function screening_v2.whatsapp_book_switch_state()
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
  return jsonb_build_object('status', 'ok', 'book_on', coalesce(v_ctl.book_on, false), 'version', v_ctl.version);
end;
$$;

-- The WhatsApp booking rules at DIAL time, called by phone_whatsapp_gate's 0246 hunk (so by admission, through
-- phone_route_admit, and by phone_due_row_dialable, which the due read, the booked-call read and the sibling rule
-- use). Null = no booking rule applies and the gate goes on exactly as before. Read only; every lookup is by the
-- engagement (or the person and the line, only for a booked dial on a live WhatsApp booking).
--   kind scheduled, the cycle has a live candidate_whatsapp booking:
--     wa_book_passed    its slot has ended: a slot held through a halt is never dialled late; it expires as missed
--                       (expire_phone_appointments) and the rule below applies
--     wa_confirm        on a WARM thread a decline in words (a typed "no", a chat No) left the No confirmation
--                       pending (review2 M2): nothing changes until the candidate answers. [Not interested] cancels
--                       the booking (whatsapp_apply_action); anything that keeps the booking clears the confirmation
--                       and the dial goes ahead (review3 A: [Call me], a warm "yes", Call me now, the same time
--                       typed or picked again, [Yes, call then] for any slot, a chat schedule turn). The hold does
--                       not lapse, so an unanswered confirmation is never dialled at the booked time: the slot
--                       expires as missed and the rule below applies. A cold lead keeps today's meaning (review3
--                       B): a typed "no" is Not interested (cancel + close); a chat No sends the buttons and holds
--                       nothing, as for a cold lead's Yes before this feature
--     wa_book_day_full  the person or the line already has 2 counted call attempts this IST day across all their
--                       applications, this one included (admission's day-count predicate). The dial is not placed;
--                       the booking is held until it expires as missed, and the rule below applies (review M2)
--   kind initial / no_answer_retry (an ordinary call), the cycle's newest appointment (superseded ones skipped) is a
--   candidate_whatsapp booking that ended undialled (missed; cancelled by staff, by Cancel this time, Not
--   interested, a STOP phrase):
--     wa_deferred       until 09:00 IST of the day after it ended (the earlier of its end and its last change) plus
--                       whatsapp_wait_minutes(): exactly the deferral of "Call me tomorrow". A newer appointment of
--                       any source (a booking on a call, by staff, a new WhatsApp booking) ends it, and so does a
--                       "Call me now" press on the link after it ended (review2 M1: stamped, or answered soon / out
--                       of hours / tomorrow, as whatsapp_tap_apply clears a "Call me tomorrow" deferral before any
--                       of those answers; a press refused as closed, a changed number included, does not).
-- A booking made on a call or by staff, and every cycle with no WhatsApp booking, answers null.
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
-- §4. Writers.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- One booking reply (a code; the API renders the words): the IST day roll, then at most
-- whatsapp_book_daily_max() a day (past it nothing is sent and the team looks). Replies go out while
-- WhatsApp is paused, as today's replies do.
create or replace function screening_v2.whatsapp_book_say(p_thread_id uuid, p_code text, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_today date := screening_v2.phone_ist_date(p_now);
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or p_code is null then
    return false;
  end if;
  if v_thr.book_day is distinct from v_today then
    update screening_v2.whatsapp_threads set book_day = v_today, book_count_day = 0 where id = v_thr.id;
    v_thr.book_count_day := 0;
  end if;
  if v_thr.book_count_day >= screening_v2.whatsapp_book_daily_max() then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return false;
  end if;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, p_code, p_now);
  update screening_v2.whatsapp_threads
     set book_count_day = book_count_day + 1, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  return true;
end;
$$;

-- The reply for a check code (spec 3.5). p_mode: 'ask' (a typed time or a list row), 'take' (the Yes
-- button, a refused slot) or 'list' (a list with no bookable row answers with the state of its last slot).
--   ok (ask)                                    bkask_<slot>
--   have                                        bkhave_<slot>
--   invalid / past, too_soon, full, full_day,
--   not_yet / too_far / out_of_hours            ask: the list '', 'x', 'f', 'h'; take: 'g', 'g', 'f', 'h';
--                                               list: bknone + needs_team
--   taken                                       bktaken_<their slot> + needs_team
--   closed                                      tap_closed + needs_team
--   stop_pending                                confirm_stop + needs_team
--   in_call                                     nothing
--   none, anything else                         bknone + needs_team
create or replace function screening_v2.whatsapp_book_answer(
  p_thread_id uuid, p_code text, p_slot timestamptz, p_mode text, p_exclude_phone_parsing boolean, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_at   timestamptz;
  v_team boolean := true;
begin
  if p_code = 'in_call' then
    return;
  end if;
  if p_code = 'ok' and p_mode = 'ask' then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkask_' || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    return;
  end if;
  if p_code = 'have' and p_slot is not null then
    -- review3 A: the candidate named their booked time again (typed, or its list row): that keeps the booking, so
    -- a pending No confirmation ends and the booked call goes ahead.
    if p_mode = 'ask' then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
       where id = p_thread_id and pending_confirm = 'no';
    end if;
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkhave_' || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    return;
  end if;
  if p_mode in ('ask', 'take')
     and p_code in ('invalid', 'past', 'too_soon', 'full', 'full_day', 'not_yet', 'too_far', 'out_of_hours') then
    perform screening_v2.whatsapp_book_list(
      p_thread_id,
      case when p_code = 'too_far' then 'f'
           when p_code = 'out_of_hours' then 'h'
           when p_mode = 'take' then 'g'
           when p_code = 'invalid' then ''
           else 'x' end,
      p_exclude_phone_parsing, p_now);
    return;
  end if;
  if p_code = 'taken' then
    select ap.starts_at into v_at
      from screening_v2.whatsapp_threads t
      join lateral (select e.id from screening_v2.phone_engagements e
                     where e.application_link_id = t.application_link_id
                     order by e.cycle_number desc, e.created_at desc, e.id desc
                     limit 1) e on true
      join screening_v2.phone_appointments ap on ap.engagement_id = e.id
     where t.id = p_thread_id and ap.status in ('scheduled', 'confirmed') and ap.source <> 'candidate_whatsapp'
     limit 1;
  end if;
  if p_code = 'taken' and v_at is not null then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bktaken_' || to_char(v_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
  elsif p_code = 'closed' then
    perform screening_v2.whatsapp_book_say(p_thread_id, 'tap_closed', p_now);
  elsif p_code = 'stop_pending' then
    perform screening_v2.whatsapp_book_say(p_thread_id, 'confirm_stop', p_now);
  else
    perform screening_v2.whatsapp_book_say(p_thread_id, 'bknone', p_now);
  end if;
  if v_team then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  end if;
end;
$$;

-- The pick list: for today and the next 3 IST days (k 0..3) and the eight grid times (g 0..7), bit
-- k*8+g is set when whatsapp_book_check answers ok; at most the first 10 in time order. One reply
-- 'bklist<reason>_<IST date of today>_<8 hex digits of the mask>'; p_reason '' (plain), 'x' (that time is
-- not free), 'g' (no longer free), 'h' (outside hours), 'f' (too far); anything else is ''. No bookable row:
-- the state of the last slot of the third day (20:00), answered as whatsapp_book_answer's list mode.
create or replace function screening_v2.whatsapp_book_list(
  p_thread_id uuid, p_reason text, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_reason text := case when p_reason in ('', 'x', 'g', 'h', 'f') then p_reason else '' end;
  v_xpp    boolean := coalesce(p_exclude_phone_parsing, false);
  v_grid   time[] := screening_v2.whatsapp_book_grid();
  v_mask   bigint := 0;
  v_n      integer := 0;
  v_slot   timestamptz;
  v_code   text;
begin
  <<days>>
  for k in 0..3 loop
    for g in 0..7 loop
      exit days when v_n >= 10;
      v_slot := screening_v2.whatsapp_ist_at(p_now, k, v_grid[g + 1]);
      if screening_v2.whatsapp_book_check(p_thread_id, v_slot, v_xpp, p_now) = 'ok' then
        v_mask := v_mask | (1::bigint << (k * 8 + g));
        v_n := v_n + 1;
      end if;
    end loop;
  end loop;
  if v_n > 0 then
    perform screening_v2.whatsapp_book_say(
      p_thread_id,
      'bklist' || v_reason || '_' || to_char(screening_v2.phone_ist_date(p_now), 'YYYYMMDD') || '_'
        || lpad(to_hex(v_mask), 8, '0'),
      p_now);
    return 'book_list';
  end if;
  v_slot := screening_v2.whatsapp_ist_at(p_now, 3, v_grid[array_upper(v_grid, 1)]);
  v_code := screening_v2.whatsapp_book_check(p_thread_id, v_slot, v_xpp, p_now);
  perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, v_slot, 'list', v_xpp, p_now);
  return 'book_list_' || v_code;
end;
$$;

-- A typed time or a list row (X4): only the ask, never a booking. Writes nothing but the reply, the day
-- count and needs_team.
create or replace function screening_v2.whatsapp_book_ask(
  p_thread_id uuid, p_slot timestamptz, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_xpp  boolean := coalesce(p_exclude_phone_parsing, false);
  v_code text := screening_v2.whatsapp_book_check(p_thread_id, p_slot, v_xpp, p_now);
begin
  perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, p_slot, 'ask', v_xpp, p_now);
  return 'book_ask_' || v_code;
end;
$$;

-- The [Yes, call then] button: the ONLY path that books (X4). Order (X1):
--   1. the thread lock; a tap older than the newest answer or the newest booking tap is stale (nothing);
--   2. the phone lane's locks (advisory 'ashby_phone_engagement' on the link, the link, the newest cycle);
--   3. the check: have -> nothing (again); 3 changes this cycle -> no_more_deferrals + needs_team; any other
--      refusal -> the take column of whatsapp_book_answer, nothing written;
--   4. ONE subtransaction: schedule_phone_appointment ('candidate_whatsapp', superseding the cycle's own
--      WhatsApp booking by its version) FIRST; only when it answers ok: the cold Yes on an open question, the
--      pending yes / no / tomorrow confirmation and this cycle's deferral cleared, an honoured tap ended
--      (booked), the change count. Any other answer rolls all of it back: the list ('g') or bknone;
--   5. bkok_<slot> (new) or bkmoved_<slot> (the own booking moved).
create or replace function screening_v2.whatsapp_book_take(
  p_thread_id uuid, p_slot timestamptz, p_at timestamptz, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
  v_own  screening_v2.phone_appointments%rowtype;
  v_xpp  boolean := coalesce(p_exclude_phone_parsing, false);
  v_code text;
  v_r    jsonb;
  v_st   text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if (v_thr.answer_at is not null and p_at < v_thr.answer_at)
     or (v_thr.book_tap_at is not null and p_at < v_thr.book_tap_at) then
    return 'book_take_stale';
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
  perform 1 from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1
   for update;

  v_code := screening_v2.whatsapp_book_check(p_thread_id, p_slot, v_xpp, p_now);
  if v_code = 'have' then
    -- review3 A: [Yes, call then] for the time already booked keeps it: a pending No confirmation ends (as a
    -- booking of another slot clears it below).
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
     where id = v_thr.id and pending_confirm = 'no';
    return 'book_take_again';
  end if;
  if v_eng.id is not null then
    select ap.* into v_own from screening_v2.phone_appointments ap
     where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
     limit 1;
  end if;
  if v_own.id is not null and v_thr.book_cycle = v_eng.cycle_number
     and v_thr.book_changes >= screening_v2.whatsapp_book_changes_max() then
    perform screening_v2.whatsapp_book_say(p_thread_id, 'no_more_deferrals', p_now);
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'book_take_no_more';
  end if;
  if v_code <> 'ok' then
    perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, p_slot, 'take', v_xpp, p_now);
    return 'book_take_' || v_code;
  end if;

  begin
    v_r := screening_v2.schedule_phone_appointment(
      v_eng.id, p_slot,
      least(p_slot + interval '30 minutes', screening_v2.whatsapp_ist_at(p_slot, 0, time '21:00')),
      'candidate_whatsapp', null, v_own.version, p_now);
    v_st := v_r ->> 'status';
    if v_st is distinct from 'ok' then
      raise exception using errcode = 'PWB02', message = 'book: the slot was refused';
    end if;
    update screening_v2.whatsapp_threads
       set answer = case when lane = 'cold' and answer is null then 'yes' else answer end,
           answer_at = case when lane = 'cold' and answer is null then coalesce(p_at, p_now) else answer_at end,
           answer_source = case when lane = 'cold' and answer is null then 'button' else answer_source end,
           pending_confirm = case when pending_confirm in ('yes', 'no', 'tomorrow') then null else pending_confirm end,
           pending_confirm_at = case when pending_confirm in ('yes', 'no', 'tomorrow') then null else pending_confirm_at end,
           deferred_until = case when deferral_cycle = v_eng.cycle_number then null else deferred_until end,
           tap_outcome = case when tap_outcome = 'stamped' then 'booked' else tap_outcome end,
           tap_outcome_at = case when tap_outcome = 'stamped' then p_now else tap_outcome_at end,
           book_changes = case when v_own.id is not null and book_cycle = v_eng.cycle_number then book_changes + 1
                               when book_cycle = v_eng.cycle_number then book_changes
                               else 0 end,
           book_cycle = v_eng.cycle_number,
           book_tap_at = coalesce(p_at, p_now),
           last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
  exception
    when sqlstate 'PWB02' then
      if v_st = 'attempt_in_flight' then
        return 'book_take_in_call';
      end if;
      if v_st in ('appointment_exists', 'version_conflict', 'slot_not_yet_eligible', 'daily_attempt_exists',
                  'window_closed', 'slot_in_past') then
        perform screening_v2.whatsapp_book_list(p_thread_id, 'g', v_xpp, p_now);
      else
        perform screening_v2.whatsapp_book_say(p_thread_id, 'bknone', p_now);
        update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
      end if;
      return 'book_take_refused';
  end;

  perform screening_v2.whatsapp_book_say(
    p_thread_id,
    case when v_own.id is null then 'bkok_' else 'bkmoved_' end
      || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'),
    p_now);
  return case when v_own.id is null then 'book_take_ok' else 'book_take_moved' end;
end;
$$;

-- [Cancel this time] (M1): cancel the cycle's own WhatsApp booking, then EXACTLY the deferral of
-- whatsapp_apply_action's "Call me tomorrow" (never an immediate call). With this cycle's two deferrals
-- used, the booking is kept and the team looks. A booking made on a call or by staff is never cancelled here.
-- Stale guard (as whatsapp_book_take): a Cancel whose Meta time p_at is older than the tap that made the newest
-- booking answers book_cancel_stale and changes nothing (the candidate's newest word was that booking). A
-- Cancel that cancels stamps book_tap_at, so an older Yes delivered after it is stale in whatsapp_book_take.
create or replace function screening_v2.whatsapp_book_cancel(p_thread_id uuid, p_at timestamptz, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_eng screening_v2.phone_engagements%rowtype;
  v_own screening_v2.phone_appointments%rowtype;
  v_r   jsonb;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if p_at is not null and v_thr.book_tap_at is not null and p_at < v_thr.book_tap_at then
    return 'book_cancel_stale';
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
  perform 1 from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1
   for update;
  if v_eng.id is null then
    return 'book_cancel_none';
  end if;
  if v_eng.state in ('dialing', 'in_call', 'reconnecting') then
    return 'book_cancel_in_call';
  end if;
  select ap.* into v_own from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  if v_own.id is null then
    if exists (select 1 from screening_v2.phone_appointments ap
                where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
                  and ap.source <> 'candidate_whatsapp') then
      perform screening_v2.whatsapp_book_answer(p_thread_id, 'taken', null, 'take', false, p_now);
      return 'book_cancel_taken';
    end if;
    return 'book_cancel_none';
  end if;
  if v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2 then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkhave_' || to_char(v_own.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'book_cancel_kept';
  end if;
  v_r := screening_v2.cancel_phone_appointment(v_own.id, 'candidate_request', null, v_own.version, p_now);
  if v_r ->> 'status' is distinct from 'ok' then
    return 'book_cancel_none';
  end if;
  update screening_v2.whatsapp_threads
     set deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                          + make_interval(mins => screening_v2.whatsapp_wait_minutes()),
         deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals + 1 else 1 end,
         deferral_cycle = v_eng.cycle_number,
         book_tap_at = coalesce(p_at, p_now),
         pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  perform screening_v2.whatsapp_book_say(p_thread_id, 'bkcancelled', p_now);
  return 'book_cancel_ok';
end;
$$;

-- X3: cancel every live WhatsApp booking on the cycles of the thread's link (cancel_phone_appointment,
-- 'candidate_request'); the count of cancelled ones. No reply, no deferral, no switch read (works with the env
-- unset). With no such booking it reads one index and writes nothing. Locks in the phone lane's order.
create or replace function screening_v2.whatsapp_book_drop(p_thread_id uuid, p_now timestamptz)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link uuid;
  v_ap   uuid;
  v_n    integer := 0;
begin
  select t.application_link_id into v_link from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  if v_link is null or not exists (
       select 1 from screening_v2.phone_appointments ap
         join screening_v2.phone_engagements e on e.id = ap.engagement_id
        where e.application_link_id = v_link and ap.source = 'candidate_whatsapp'
          and ap.status in ('scheduled', 'confirmed')) then
    return 0;
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link::text));
  perform 1 from screening_v2.ashby_application_links where id = v_link for update;
  for v_ap in select ap.id from screening_v2.phone_appointments ap
                join screening_v2.phone_engagements e on e.id = ap.engagement_id
               where e.application_link_id = v_link and ap.source = 'candidate_whatsapp'
                 and ap.status in ('scheduled', 'confirmed')
               order by ap.id loop
    if screening_v2.cancel_phone_appointment(v_ap, 'candidate_request', null, null, p_now) ->> 'status' = 'ok' then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end;
$$;

-- X3 for a STOP: whatsapp_book_drop for every thread of the number; the sum.
create or replace function screening_v2.whatsapp_book_drop_line(p_recipient_sha256 text, p_now timestamptz)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr uuid;
  v_n   integer := 0;
begin
  for v_thr in select t.id from screening_v2.whatsapp_threads t
                where t.recipient_sha256 = p_recipient_sha256 order by t.id loop
    v_n := v_n + screening_v2.whatsapp_book_drop(v_thr, p_now);
  end loop;
  return v_n;
end;
$$;

-- One booking entry from whatsapp_record_inbound's 0246 map (the key it counts in `actions`):
--   p_kind book_ask (a typed time, p_arg the slot), book_refused (a typed time the reader refused, p_arg
--   past / too_soon / too_far / out_of_hours), book_pick (a list row), book_times ([Other times] / [Change
--   time]), book_take ([Yes, call then]), book_unbook ([Cancel this time]), book_off (a booking button with
--   the switch off: bknone + needs_team, never a Yes, never a call, X2), book_decline (a whole-message "no"
--   that answers the open ask "Shall I call you on <day> at <time>?", review2 M2: it declines that time, not
--   the role. With a WhatsApp booking on the newest cycle the booked time stands and is stated again
--   (bkhave_<slot>); without one, the pick list (bklist_). No confirmation, no hold, nothing cancelled).
-- Opted out: nothing (the team looks). A typed time or a typed "no" to the ask while a TA holds the thread
-- quiet (0231): no reply, the team looks; buttons still act.
create or replace function screening_v2.whatsapp_book_apply(
  p_thread_id uuid, p_kind text, p_arg text, p_source text, p_at timestamptz, p_exclude_phone_parsing boolean,
  p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_xpp boolean := coalesce(p_exclude_phone_parsing, false);
  v_at  timestamptz;
begin
  if p_now is null or not isfinite(p_now) then
    return 'book_invalid';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if v_thr.opted_out_at is not null then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'opted_out';
  end if;
  if v_thr.lane is null or v_thr.lane not in ('warm', 'cold') then
    return 'book_not_christy';
  end if;
  if p_kind = 'book_off' then
    perform screening_v2.whatsapp_book_say(v_thr.id, 'bknone', p_now);
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'book_off';
  end if;
  if p_kind in ('book_ask', 'book_refused', 'book_decline')
     and v_thr.staff_quiet_until is not null and v_thr.staff_quiet_until > p_now then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'book_quiet';
  end if;
  if p_kind = 'book_decline' then
    select ap.starts_at into v_at
      from screening_v2.phone_engagements e
      join screening_v2.phone_appointments ap on ap.engagement_id = e.id
     where e.id = (select e2.id from screening_v2.phone_engagements e2
                    where e2.application_link_id = v_thr.application_link_id
                    order by e2.cycle_number desc, e2.created_at desc, e2.id desc
                    limit 1)
       and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
     limit 1;
    if v_at is not null and v_thr.lane = 'warm' and v_thr.pending_confirm = 'no' then
      -- review3 A: a "no" is no acceptance: a pending decline-of-the-role confirmation stands (the call stays held),
      -- so its two buttons go again rather than a "your call is booked" that would not be kept.
      perform screening_v2.whatsapp_book_say(v_thr.id, 'confirm_no', p_now);
      return 'book_decline_confirm';
    end if;
    if v_at is not null then
      perform screening_v2.whatsapp_book_say(
        v_thr.id, 'bkhave_' || to_char(v_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
      return 'book_decline_have';
    end if;
    perform screening_v2.whatsapp_book_list(v_thr.id, '', v_xpp, p_now);
    return 'book_decline_list';
  end if;
  return case p_kind
    when 'book_ask' then screening_v2.whatsapp_book_ask(v_thr.id, screening_v2.whatsapp_book_slot(p_arg), v_xpp, p_now)
    when 'book_refused' then screening_v2.whatsapp_book_list(
                               v_thr.id,
                               case p_arg when 'out_of_hours' then 'h' when 'too_far' then 'f' else 'x' end,
                               v_xpp, p_now)
    when 'book_pick' then screening_v2.whatsapp_book_ask(v_thr.id, screening_v2.whatsapp_book_slot(p_arg), v_xpp, p_now)
    when 'book_times' then screening_v2.whatsapp_book_list(v_thr.id, '', v_xpp, p_now)
    when 'book_take' then screening_v2.whatsapp_book_take(v_thr.id, screening_v2.whatsapp_book_slot(p_arg), p_at,
                                                          v_xpp, p_now)
    when 'book_unbook' then screening_v2.whatsapp_book_cancel(v_thr.id, p_at, p_now)
    else 'book_invalid' end;
end;
$$;

-- The chat's `schedule` turn (the model's words are dropped): the API ran the strict reader over the
-- trailing candidate messages; p_kind at (p_arg the slot), refused (p_arg why), none. Releases the chat claim
-- exactly as whatsapp_chat_settle does, then answers with the ask, the list, or the booked time.
create or replace function screening_v2.whatsapp_chat_settle_book(
  p_thread_id uuid, p_claimed_at timestamptz, p_kind text, p_arg text, p_exclude_phone_parsing boolean,
  p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_eng screening_v2.phone_engagements%rowtype;
  v_own screening_v2.phone_appointments%rowtype;
  v_xpp boolean := coalesce(p_exclude_phone_parsing, false);
  v_out text;
begin
  if p_kind is null or p_kind not in ('at', 'refused', 'none')
     or p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.whatsapp_threads
     set chat_lease_until = null,
         chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
         last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  if v_thr.opted_out_at is not null then
    return jsonb_build_object('status', 'ok', 'action', 'opted_out');
  end if;
  if not screening_v2.whatsapp_book_on() then
    perform screening_v2.whatsapp_book_say(v_thr.id, 'bknone', p_now);
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return jsonb_build_object('status', 'ok', 'action', 'book_off');
  end if;
  if p_kind = 'at' then
    v_out := screening_v2.whatsapp_book_ask(v_thr.id, screening_v2.whatsapp_book_slot(p_arg), v_xpp, p_now);
  elsif p_kind = 'refused' then
    v_out := screening_v2.whatsapp_book_list(
               v_thr.id, case p_arg when 'out_of_hours' then 'h' when 'too_far' then 'f' else 'x' end, v_xpp, p_now);
  else
    select e.* into v_eng from screening_v2.phone_engagements e
     where e.application_link_id = v_thr.application_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_eng.id is not null then
      select ap.* into v_own from screening_v2.phone_appointments ap
       where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
       limit 1;
    end if;
    if v_own.id is not null then
      -- review3 A: a chat schedule turn is the candidate asking for the call: a pending No confirmation ends.
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
       where id = v_thr.id and pending_confirm = 'no';
      perform screening_v2.whatsapp_book_say(
        v_thr.id, 'bkhave_' || to_char(v_own.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
      v_out := 'book_have';
    else
      v_out := screening_v2.whatsapp_book_list(v_thr.id, '', v_xpp, p_now);
    end if;
  end if;
  return jsonb_build_object('status', 'ok', 'action', v_out);
end;
$$;

-- The owner's switch, as set_whatsapp_tap_switch without the wait: compare-and-set on version, one audit row
-- 'book'. Turning it on stamps ever_on_at (global, never cleared).
create or replace function screening_v2.set_whatsapp_book_switch(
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
     set book_on = p_on,
         ever_on_at = case when p_on then coalesce(ever_on_at, p_now) else ever_on_at end,
         version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'book', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The dialler's read for booked calls.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- At most 5 cycles booked on WhatsApp whose slot has started and not ended, calling hours open, dialling not
-- halted (phone_due_gate; a missing control row reads halted), the phone_parsing hold as list_phone_due applies it, passing phone_due_row_dialable AND not
-- phone_due_sibling_blocked; earliest start first. list_phone_due's columns. It does NOT read book_on (a
-- booked promise is kept after a switch-off).
create or replace function screening_v2.list_phone_wa_book_due(
  p_now                       timestamptz,
  p_limit                     integer,
  p_reconnect_backoff_seconds integer,
  p_exclude_phone_parsing     boolean default false
)
returns table (
  id                 uuid,
  state              text,
  candidate_id       uuid,
  role_id            uuid,
  session_id         uuid,
  next_eligible_at   timestamptz,
  no_answer_attempts integer,
  updated_at         timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select e.id, e.state, e.candidate_id, e.role_id, e.session_id, e.next_eligible_at,
         e.no_answer_attempts, e.updated_at
    from screening_v2.phone_appointments ap
    join screening_v2.phone_engagements e on e.id = ap.engagement_id
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where ap.source = 'candidate_whatsapp'
     and ap.status in ('scheduled', 'confirmed')
     and ap.starts_at <= p_now and p_now < ap.ends_at
     and screening_v2.phone_ist_window_open(p_now)
     and not coalesce((screening_v2.phone_due_gate(p_now) -> 'admission' ->> 'halted')::boolean, true)
     and e.terminal_at is null
     and e.state = 'scheduled'
     and (coalesce(p_exclude_phone_parsing, false) is false or l.intake_type <> 'phone_parsing')
     and screening_v2.phone_due_row_dialable(e.id, p_now)
     and not screening_v2.phone_due_sibling_blocked(e.id, p_now, p_reconnect_backoff_seconds,
                                                    p_exclude_phone_parsing)
   order by ap.starts_at, e.id
   limit greatest(1, least(coalesce(p_limit, 5), 5));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. Re-declared functions: the newest earlier body byte for byte plus marked 0246 hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- schedule_phone_appointment: 0114, byte for byte, plus one 0246 hunk (source).
create or replace function screening_v2.schedule_phone_appointment(
  p_engagement_id    uuid,
  p_starts_at        timestamptz,
  p_ends_at          timestamptz,
  p_source           text,
  p_actor_id         uuid        default null,
  p_expected_version integer     default null,
  p_now              timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng     screening_v2.phone_engagements%rowtype;
  v_live    screening_v2.phone_appointments%rowtype;
  v_new_id   uuid;
  v_version  integer;
  v_promoted boolean := false;
  -- ▼ 0114 C5-b declare
  v_dials_on_day integer;
  -- ▲ 0114 C5-b declare
begin
  -- ▼ 0246 book source
  -- was:   if p_source is null or p_source not in ('candidate_voice','hr_manual','system_deferral') then
  if p_source is null or p_source not in ('candidate_voice','hr_manual','system_deferral','candidate_whatsapp') then
  -- ▲ 0246 book source
    return jsonb_build_object('status', 'invalid_source');
  end if;
  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    return jsonb_build_object('status', 'invalid_slot');
  end if;
  if extract(epoch from (p_ends_at - p_starts_at)) not between 900 and 3600 then
    return jsonb_build_object('status', 'slot_duration_invalid');
  end if;
  if p_starts_at < p_now then
    return jsonb_build_object('status', 'slot_in_past');
  end if;
  -- The window governs the START. How long a slot admitted at 20:55 may
  -- then run is the voice layer's maximum call duration, not a schema
  -- rule, and no constraint here pretends otherwise.
  if not screening_v2.phone_ist_window_open(p_starts_at) then
    return jsonb_build_object('status', 'window_closed');
  end if;
  if screening_v2.phone_ist_date(p_starts_at) <> screening_v2.phone_ist_date(p_ends_at) then
    return jsonb_build_object('status', 'slot_straddles_ist_midnight');
  end if;

  select * into v_eng from screening_v2.phone_engagements
   where id = p_engagement_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state = 'dialing' then
    -- A live dial owns the engagement; rescheduling under it would put
    -- the calendar and the wire into disagreement.
    return jsonb_build_object('status', 'attempt_in_flight');
  end if;
  -- ▼ 0114 C5-b booking refusals

  -- A booking is a promise that a dial will happen at p_starts_at. Two
  -- admission gates would refuse that dial, so the booking is refused here
  -- instead of being accepted and then silently missed. Both run under the
  -- engagement row lock and BEFORE any supersede below, so a refused HR
  -- reschedule leaves the existing live slot exactly as it was. No override:
  -- an hr_manual booking is refused the same way (the conservative choice).
  --
  -- (1) Mirrors admission's `not_yet_eligible` (0095:455-458): a slot that
  --     starts before the engagement's own time gate (a no-answer spacing,
  --     a next-IST-day defer, PR-A's reclaim hold) could never be admitted.
  if v_eng.next_eligible_at is not null and p_starts_at < v_eng.next_eligible_at then
    return jsonb_build_object('status', 'slot_not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;
  -- (2) Mirrors admission's per-IST-day ledger (0095:510-531), evaluated on
  --     the SLOT's IST date. The WHERE clause is the exact 0095:513-519
  --     predicate (the same rows the per-day unique index covers, NULL-safe on
  --     abandon_reason so a lease-reclaimed row still charges the day and only
  --     an infra_deferred abandonment is exempt), and max(ist_day_seq) is the
  --     same aggregate admission uses, so the two can never disagree.
  select coalesce(max(a.ist_day_seq), 0) into v_dials_on_day
    from screening_v2.phone_call_attempts a
   where a.engagement_id = p_engagement_id
     and a.ist_date = screening_v2.phone_ist_date(p_starts_at)
     and a.kind = any (array['initial','no_answer_retry','scheduled'])
     and (a.state <> 'abandoned'
          or a.abandon_reason is distinct from 'infra_deferred');
  -- The literal 2 is admission's per-IST-day cap: `v_day_seq > 2` and
  -- 'max_per_day', 2 at 0095:522-529. Admission refuses dial N+1 when N >= 2
  -- dials already hold the day, so a slot on such a day is undialable.
  if v_dials_on_day >= 2 then
    return jsonb_build_object('status', 'daily_attempt_exists',
                              'ist_date', screening_v2.phone_ist_date(p_starts_at),
                              'dials_today', v_dials_on_day,
                              'max_per_day', 2);
  end if;
  -- ▲ 0114 C5-b booking refusals

  select * into v_live from screening_v2.phone_appointments
   where engagement_id = p_engagement_id
     and status in ('scheduled','confirmed')
   for update;

  if found then
    -- Optimistic concurrency: a stale write is refused rather than
    -- silently overwriting the slot a recruiter is looking at.
    if p_expected_version is null then
      return jsonb_build_object('status', 'appointment_exists',
                                'appointment_id', v_live.id,
                                'version', v_live.version);
    end if;
    if p_expected_version <> v_live.version then
      return jsonb_build_object('status', 'version_conflict',
                                'appointment_id', v_live.id,
                                'version', v_live.version);
    end if;
    update screening_v2.phone_appointments
       set status        = 'superseded',
           version       = version + 1,
           cancel_reason = 'superseded',
           updated_at    = p_now
     where id = v_live.id;
  end if;

  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source,
     created_by, created_at, updated_at)
  values
    (p_engagement_id, p_starts_at, p_ends_at,
     screening_v2.phone_ist_date(p_starts_at), 'scheduled', p_source,
     coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid), p_now, p_now)
  returning id, version into v_new_id, v_version;

  if v_eng.state in ('eligible','in_call','reconnecting','awaiting_retry') then
    update screening_v2.phone_engagements
       set state      = 'scheduled',
           version    = version + 1,
           updated_at = p_now
     where id = p_engagement_id;
    v_promoted := true;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    -- An operator/candidate-negotiated slot is attributable: `recruiter`
    -- with the admin identity in actor_id, matching 0035/0040/0041. A
    -- system deferral falls back to the system sentinel.
    (coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid),
     case when p_actor_id is null then 'system' else 'recruiter' end,
     'phone_appointment_scheduled', 'phone_appointment', v_new_id::text, 'success',
     jsonb_build_object('engagement_id', p_engagement_id,
                        'source', p_source,
                        'ist_date', screening_v2.phone_ist_date(p_starts_at),
                        'superseded', v_live.id is not null));

  -- A booking against an engagement whose prerequisites are still unmet
  -- is REAL — the slot exists and HR can see it — but it is not
  -- dialable, because `pending_prereqs` has no edge to `scheduled` and
  -- admission would refuse it anyway. Returning a plain `ok` would let a
  -- caller believe a call is now going to happen at that time. The
  -- distinct status says what was and was not done.
  return jsonb_build_object('status',
                            case when v_promoted or v_eng.state = 'scheduled'
                                 then 'ok' else 'ok_prereqs_pending' end,
                            'appointment_id', v_new_id,
                            'version', v_version,
                            'engagement_state',
                            case when v_promoted then 'scheduled' else v_eng.state end,
                            'superseded_appointment_id', v_live.id);
end;
$$;
revoke all on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz)
  to service_role;

comment on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) is
  'Books or reschedules the ONE live internal appointment for an engagement, under the engagement row lock, '
  'with optimistic-version concurrency (a stale write is refused with version_conflict). Enforces the approved '
  'IST START window, the 15-60 minute slot envelope and the no-IST-midnight-straddle rule, and refuses a slot in '
  'the past, a terminal engagement and an engagement with a dial in flight; before any supersede it also '
  'refuses slot_not_yet_eligible and daily_attempt_exists (0114 C5). Booking against unmet prerequisites returns '
  'ok_prereqs_pending. 0246: the source candidate_whatsapp (a time the candidate booked on WhatsApp, written by '
  'whatsapp_book_take) is accepted. Service-role-only.';

-- whatsapp_apply_action: 0235, byte for byte, plus four 0246 hunks (stop, stop_maybe, typed_no, no).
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
    -- ▼ 0246 book stop
    -- X3: a STOP cancels every WhatsApp-booked call on the line first, so whatsapp_close_cycle closes the cycle.
    perform screening_v2.whatsapp_book_drop_line(v_thr.recipient_sha256, p_now);
    -- ▲ 0246 book stop
    for v_link in select t.application_link_id from screening_v2.whatsapp_threads t
                   where t.recipient_sha256 = v_thr.recipient_sha256 loop
      perform screening_v2.whatsapp_close_cycle(v_link, 'whatsapp_opt_out', p_now);
    end loop;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'stop', p_now);
    return 'stop';
  end if;

  if v_action = 'stop_maybe' then
    -- ▼ 0246 book stop_maybe
    -- X3: a STOP phrase in a longer message cancels this thread's WhatsApp-booked call at once.
    perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);
    -- ▲ 0246 book stop_maybe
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
    -- ▼ 0246 book typed_no
    -- review2 M2 / review3 B: a typed "no" on a WARM thread while the link has a live WhatsApp booking is a decline
    -- in words: nothing changes until the candidate answers (F6). The booking is HELD, not cancelled: the No
    -- confirmation is stored (whatsapp_book_gate answers wa_confirm for the booked dial while it is pending) and the
    -- two buttons go. [Not interested] cancels it and closes the cycle (below); keeping it clears the hold. A cold
    -- lead's typed "no" keeps today's meaning: Not interested (the `no` hunk cancels the booking, the cycle closes).
    -- Stale guard (review2 minor 1): a "no" older than the tap that made the newest booking never holds it (today's
    -- buttons follow with nothing stored).
    if v_thr.lane <> 'cold' and p_source is distinct from 'button'
       and (v_thr.book_tap_at is null or p_at is null or p_at >= v_thr.book_tap_at)
       and exists (
         select 1 from screening_v2.phone_appointments ap
           join screening_v2.phone_engagements e on e.id = ap.engagement_id
          where e.application_link_id = v_thr.application_link_id and ap.source = 'candidate_whatsapp'
            and ap.status in ('scheduled', 'confirmed')) then
      update screening_v2.whatsapp_threads
         set pending_confirm = 'no', pending_confirm_at = p_now, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);
      return 'confirm_no';
    end if;
    -- ▲ 0246 book typed_no
    -- A typed "no" on a warm notice may not mean "do not call me" (F6): the two confirmation buttons,
    -- and nothing changes until the tap. The tapped button acts at once.
    if v_thr.lane <> 'cold' and p_source is distinct from 'button' then
      update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);   -- replies go out while paused too
      return 'confirm_no';
    end if;
    -- ▼ 0246 book no
    -- X3: Not interested cancels this thread's WhatsApp-booked call before the cycle is closed. Stale guard
    -- (review2 minor 1): a Not interested older than the tap that made the newest booking is stale while that
    -- booking is live (the newest word was the booking; nothing is cancelled or closed).
    if v_thr.book_tap_at is not null and p_at is not null and p_at < v_thr.book_tap_at and exists (
         select 1 from screening_v2.phone_appointments ap
           join screening_v2.phone_engagements e on e.id = ap.engagement_id
          where e.application_link_id = v_thr.application_link_id and ap.source = 'candidate_whatsapp'
            and ap.status in ('scheduled', 'confirmed')) then
      return 'stale';
    end if;
    perform screening_v2.whatsapp_book_drop(v_thr.id, p_now);
    -- ▲ 0246 book no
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
  -- ▼ 0235 sim limit quiet
  -- Simulation 2026-12-22 (problem 1): the chat limit was reached today and its one line went (the claim
  -- above): a typed message gets nothing more today, never the fixed fallback again and again; the team sees
  -- the thread. Buttons, STOP, Yes / No, tomorrow and "Call me now" acted above, as before.
  if v_action = 'other' and coalesce(p_chat_enabled, false) and v_thr.chat_limited_day = v_today then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    return 'quiet';
  end if;
  -- ▲ 0235 sim limit quiet
  perform screening_v2.whatsapp_queue_reply(
    v_thr.id, case when v_open and v_action <> 'ambiguous' then 'fallback_buttons' else 'fallback' end, p_now);
  return 'fallback';
end;
$$;
-- whatsapp_record_inbound: 0230, byte for byte, plus two 0246 hunks (declare, map).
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
      v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
      continue;
    end if;
    -- ▲ 0246 book map
    v_done := screening_v2.whatsapp_apply_action(
      v_thr, v_action, case when v_kind = 'button' then 'button' else 'text' end,
      v_at, v_paused, p_chat_enabled, p_now);
    v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
  end loop;
  return jsonb_build_object('status', 'ok', 'received', v_received, 'duplicates', v_dupes,
                            'matched', v_matched, 'actions', v_actions);
end;
$$;

-- phone_whatsapp_gate: 0230, byte for byte, plus two 0246 hunks (declare, gate): whatsapp_book_gate first, after the
-- STOP confirmation. With no WhatsApp booking on the cycle every answer is exactly 0230's.
create or replace function screening_v2.phone_whatsapp_gate(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl  screening_v2.whatsapp_control%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_msg  screening_v2.whatsapp_messages%rowtype;
  -- ▼ 0230 tap declare
  v_tap  text;
  -- ▲ 0230 tap declare
  -- ▼ 0246 book declare
  v_book text;
  -- ▲ 0246 book declare
begin
  -- A reconnect has a person who already consented on the line: never gated.
  if p_kind = 'reconnect' then
    return 'ok';
  end if;
  if coalesce(current_setting('hiku.whatsapp_gate', true), '') = 'bypass' then
    return 'ok';
  end if;
  -- NEVER ON: one primary-key read, then today's behaviour. ever_on_at is set the first time any
  -- lane or the test mode is switched on and is never cleared (the cold_rule reset clears only the
  -- cold and test marks, so threads keep their promise after it).
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if not found or v_ctl.ever_on_at is null then
    return 'ok';
  end if;
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id;
  if not found then
    return 'ok';            -- admission's own checks answer for a missing row
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if not found then
    return 'ok';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where application_link_id = v_link.id;

  -- A STOP phrase inside a longer message holds the application until the candidate taps one of
  -- the two confirmation buttons, at most 48 hours (then the reconcile closes it, W11).
  if v_thr.id is not null and v_thr.pending_confirm = 'stop'
     and v_thr.pending_confirm_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
    return 'wa_confirm';
  end if;
  -- ▼ 0246 book gate
  -- A WhatsApp booking at DIAL time (0246, whatsapp_book_gate): a booked dial is not placed once the person or the
  -- line has two counted call attempts that IST day across their applications, nor after its slot ended; an
  -- ordinary call waits like "Call me tomorrow" after a WhatsApp booking ended undialled. Null (no WhatsApp
  -- booking on the cycle): the rules below, exactly as before.
  v_book := screening_v2.whatsapp_book_gate(v_eng.id, p_kind, p_now);
  if v_book is not null then
    return v_book;
  end if;
  -- ▲ 0246 book gate
  -- The candidate's own deferral wins on both lanes, over a Yes and over Call now (W13, F1), for every
  -- kind but reconnect. Once it has passed: a warm cycle is dialled with no new notice (W12); a cold
  -- one goes back to its rule (a Yes calls). A slot the candidate booked on a call is their later word
  -- (a booked cycle refuses "tomorrow"), so it is kept; a slot booked by staff waits like Call now.
  if v_thr.id is not null and v_thr.deferred_until is not null and v_thr.deferral_cycle = v_eng.cycle_number then
    if v_thr.deferred_until > p_now
       and not (p_kind = 'scheduled' and exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.source = 'candidate_voice'
                and ap.status in ('scheduled', 'confirmed'))) then
      return 'wa_deferred';
    end if;
    if v_link.call_lane is distinct from 'cold' then
      return 'ok';
    end if;
  end if;

  if v_link.call_lane = 'cold' then
    -- THE COLD RULE (W1): every kind but reconnect.
    if v_thr.id is null or screening_v2.whatsapp_never_asked(v_thr.id) then
      if not screening_v2.whatsapp_cold_in_force(v_link.id, p_now) then
        return 'ok';        -- cold WhatsApp not in force for this link: today's cold calling
      end if;
      if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
        return 'ok';        -- a call already happened in this cycle (m12)
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.opted_out_at is not null or v_thr.closed_reason = 'whatsapp_opt_out' or v_thr.answer = 'no' then
      return 'wa_declined';
    end if;
    if v_thr.answer = 'yes' then
      return 'ok';
    end if;
    if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
      return 'ok';
    end if;
    if v_thr.closed_reason = 'whatsapp_undeliverable' then
      return 'wa_undeliverable';
    end if;
    if v_thr.closed_reason = 'whatsapp_no_reply' then
      return 'wa_no_reply';
    end if;
    if v_thr.question_sent_at is null then
      if exists (select 1 from screening_v2.whatsapp_messages m
                  where m.thread_id = v_thr.id and m.purpose = 'cold_question'
                    and m.status in ('queued', 'sending')) then
        return 'wa_sending';
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.needs_team
       or v_thr.question_sent_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
      return 'wa_awaiting_yes';
    end if;
    return 'wa_no_reply';
  end if;

  -- THE WARM RULE (W2): only the first dial of a cycle is announced; booked callbacks never wait.
  if p_kind not in ('initial', 'no_answer_retry') then
    return 'ok';
  end if;
  if not screening_v2.whatsapp_warm_in_force(v_link.id, p_now) then
    return 'ok';
  end if;
  -- One notice per cycle: once the cycle was dialled, or its notice went out on an earlier day, the
  -- next dials (retries, another day) go without a new one.
  if screening_v2.whatsapp_cycle_announced(v_eng.id, p_now) then
    return 'ok';
  end if;
  if screening_v2.whatsapp_call_now_honoured(v_eng.id, p_now) then
    return 'ok';            -- Call now skips the 10-minute wait
  end if;
  -- ▼ 0230 tap warm
  -- "Call me now" (0230): an honoured tap skips the wait; a notice sent with the tap template waits
  -- until its automatic call (whatsapp_tap_auto_at), whatever the switch. Null: the rule below decides.
  v_tap := screening_v2.whatsapp_tap_gate(v_eng.id, p_now);
  if v_tap is not null then
    return v_tap;
  end if;
  -- ▲ 0230 tap warm
  v_msg := screening_v2.whatsapp_governing_notice(v_eng.id, p_now);
  if v_msg.id is not null then
    if v_msg.status in ('sent', 'delivered', 'read') then
      if v_msg.sent_at <= p_now - make_interval(mins => screening_v2.whatsapp_wait_minutes()) then
        return 'ok';
      end if;
      return 'wa_wait';
    end if;
    if v_msg.status in ('failed', 'skipped', 'unknown') then
      return 'ok';
    end if;
    -- queued or sending: held only while the sender is alive.
    if screening_v2.whatsapp_sender_healthy(p_now) then
      return 'wa_sending';
    end if;
    return 'ok';
  end if;
  -- wa_unsent only when the planner could plan this row now (F5): the sender runs, the dialler can
  -- call (not halted, no test gate armed, calling hours open, fleet cap not reached) and it is not
  -- past the notice cut-off.
  if screening_v2.whatsapp_sender_healthy(p_now)
     and p_now <= screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at()) - interval '30 minutes'
     and not screening_v2.whatsapp_warm_hold(p_now) then
    return 'wa_unsent';
  end if;
  return 'ok';              -- no notice can be planned now: call without a message
end;
$$;

-- whatsapp_chat_settle: 0216, byte for byte, plus one 0246 hunk (chat_no): a chat No confirmation holds the thread's
-- WhatsApp booking until a button (0216 stores the confirmation; whatsapp_book_gate reads it); a turn claimed before
-- the newest booking tap stores none. With no WhatsApp booking tap every answer and write is exactly 0216's.
create or replace function screening_v2.whatsapp_chat_settle(
  p_thread_id  uuid,
  p_claimed_at timestamptz,
  p_kind       text,
  p_text       text,
  p_action     text,
  p_now        timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_msg  uuid;
  v_kind text := p_kind;
  v_open boolean;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now)
     or p_kind is null or p_kind not in ('reply', 'confirm', 'handoff', 'fallback')
     or (p_kind = 'reply' and (p_text is null or btrim(p_text) = '' or length(p_text) > 1000))
     or (p_kind = 'confirm' and (p_action is null or p_action not in ('yes', 'no', 'stop', 'tomorrow'))) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.whatsapp_threads
     set chat_lease_until = null,
         chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
         last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  if v_thr.opted_out_at is not null then
    return jsonb_build_object('status', 'ok', 'sent', 'none');
  end if;
  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null;
  -- A proposal that does not fit the thread becomes the fixed reply.
  if v_kind = 'confirm' and ((p_action = 'yes' and not v_open)
                             or (p_action = 'tomorrow' and v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes')) then
    v_kind := 'fallback';
  end if;
  if v_kind = 'reply' then
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
    values (v_thr.id, 'out', 'text', p_text, p_now)
    returning id into v_msg;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'chat', p_now, v_msg);
    return jsonb_build_object('status', 'ok', 'sent', 'chat');
  end if;
  if v_kind = 'confirm' then
    -- A model-proposed STOP sends the two buttons and nothing else (F2): no hold, no expiry, no
    -- state. Either tap acts as it does for the code's own confirmation.
    -- ▼ 0246 book chat_no
    -- A decline in words that the chat turns into the No confirmation HOLDS a warm thread's WhatsApp-booked call
    -- (review2 M2): the confirmation stored below makes whatsapp_book_gate answer wa_confirm for the booked dial
    -- until the candidate answers; [Not interested] cancels it, keeping it clears the hold. On a cold thread it is
    -- today's two buttons and holds nothing (review3 B). Stale guard (review2 minor 1): a turn
    -- claimed before the tap that made the newest booking sends today's two buttons but stores no confirmation,
    -- so it never holds that newer booking.
    if p_action = 'no' and v_thr.book_tap_at is not null and v_thr.book_tap_at > p_claimed_at then
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);
      return jsonb_build_object('status', 'ok', 'sent', 'confirm_no');
    end if;
    -- ▲ 0246 book chat_no
    if p_action <> 'stop' then
      update screening_v2.whatsapp_threads
         set pending_confirm = p_action, pending_confirm_at = p_now
       where id = v_thr.id;
    end if;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_' || p_action, p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'confirm_' || p_action);
  end if;
  update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  if v_kind = 'handoff' then
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'handoff', p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'handoff');
  end if;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, case when v_open then 'fallback_buttons' else 'fallback' end, p_now);
  return jsonb_build_object('status', 'ok', 'sent', 'fallback');
end;
$$;
-- whatsapp_plan: 0230, byte for byte, plus three 0246 hunks (flight, stale, warm), review2 M3: a cycle the WhatsApp
-- booking rules hold for an ordinary call (whatsapp_book_gate: a WhatsApp booking ended undialled, so no call before
-- the next morning) is never counted in flight or stale and is planned no notice while held, as a thread deferred by
-- "Call me tomorrow" already is. With no WhatsApp booking whatsapp_book_gate answers null and every count is 0230's.
create or replace function screening_v2.whatsapp_plan(
  p_now                   timestamptz,
  p_daily_cap             integer,
  p_in_flight_max         integer,
  p_limit                 integer,
  p_exclude_phone_parsing boolean default false,
  p_dial_allowlist        text[] default null)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl        screening_v2.whatsapp_control%rowtype;
  v_today      date;
  v_cap        integer := greatest(0, least(coalesce(p_daily_cap, 200), 100000));
  v_flight_max integer := greatest(0, least(coalesce(p_in_flight_max, 15), 1000));
  v_lim        integer := greatest(1, least(coalesce(p_limit, 25), 200));
  v_total      integer := 0;
  v_cold       integer := 0;
  v_close      timestamptz;
  v_hold       boolean;
  v_excl       boolean := coalesce(p_exclude_phone_parsing, false);
  v_flight     integer := 0;
  v_stale      boolean := false;
  v_cutoff     boolean;
  v_since      timestamptz;
  v_code       text;
  v_digest     text;
  v_thr        uuid;
  v_rows       integer;
  v_cold_q     integer := 0;
  v_warm_q     integer := 0;
  v_warm_s     integer := 0;
  r            record;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if v_ctl.paused_at is not null then
    return jsonb_build_object('status', 'ok', 'paused', true, 'cold_queued', 0, 'warm_queued', 0, 'warm_skipped', 0);
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  select count(*), count(*) filter (where m.purpose = 'cold_question')
    into v_total, v_cold
    from screening_v2.whatsapp_messages m
   where m.ist_date = v_today
     and m.purpose in ('warm_notice', 'cold_question')
     and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');
  v_close := screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at());

  -- ── Cold questions ──────────────────────────────────────────────────────────────────────
  if (v_ctl.cold_on or v_ctl.tests_on) and screening_v2.phone_ist_window_open(p_now)
     and p_now <= v_close - interval '60 minutes' then
    for r in
      select e.id as eng_id, e.cycle_number, e.candidate_id, l.id as link_id, c.phone_e164
        from screening_v2.phone_engagements e
        join screening_v2.ashby_application_links l on l.id = e.application_link_id
        join screening_v2.candidates c on c.id = e.candidate_id
       where e.state = 'eligible'
         and e.terminal_at is null
         and l.call_lane = 'cold'
         and l.terminal_state is null
         and l.lifecycle not in ('completed', 'cancelled')
         and (v_ctl.cold_on or (v_ctl.tests_on and screening_v2.whatsapp_link_pass(l.id, 'cold', p_now, true)))
         and (not v_excl or l.intake_type is distinct from 'phone_parsing')
         and coalesce(c.phone_valid, false)
         and c.phone_e164 is not null
         and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
         and (p_dial_allowlist is null or screening_v2.sha256_hex(c.phone_e164) = any (p_dial_allowlist))
         -- Asked again only after a try that did not reach the person (F7, F11): at most one try per
         -- IST day, three tries in all; never while a question may be live, after any reply or close.
         and not exists (
               select 1 from screening_v2.whatsapp_threads t
                where t.application_link_id = l.id
                  and (t.answer is not null or t.closed_reason is not null or t.opted_out_at is not null
                       or t.last_inbound_at is not null
                       or exists (select 1 from screening_v2.whatsapp_messages m
                                   where m.thread_id = t.id and m.purpose = 'cold_question'
                                     and (m.ist_date = v_today
                                          or m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
                                          or (m.status = 'unknown'
                                              and coalesce(m.claimed_at, m.status_at) > p_now - interval '24 hours')))
                       or (select count(*) from screening_v2.whatsapp_messages m
                            where m.thread_id = t.id and m.purpose = 'cold_question' and m.attempts > 0) >= 3))
         and not exists (select 1 from screening_v2.whatsapp_threads t2
                          where t2.recipient_sha256 = screening_v2.sha256_hex(c.phone_e164)
                            and t2.opted_out_at is not null)
         and not exists (select 1 from screening_v2.phone_suppressions s1
                          where s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
         and not exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = e.candidate_id)
         and screening_v2.phone_engagement_reached_dials(e.id) = 0
         and screening_v2.phone_route_verdict(e.id, 'initial', p_now) = 'ok'
       order by e.updated_at, e.id
       limit v_lim
    loop
      exit when v_cold >= v_cap / 2 or v_total >= v_cap;
      v_digest := screening_v2.sha256_hex(r.phone_e164);
      continue when exists (
        select 1 from screening_v2.whatsapp_messages m
         where m.recipient_sha256 = v_digest and m.ist_date = v_today
           and m.purpose in ('warm_notice', 'cold_question')
           and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown'));
      insert into screening_v2.whatsapp_threads
        (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
      values (r.link_id, r.candidate_id, 'cold', v_digest, p_now, p_now, p_now)
      on conflict (application_link_id) do update
        set recipient_sha256 = excluded.recipient_sha256, updated_at = excluded.updated_at
      returning id into v_thr;
      insert into screening_v2.whatsapp_messages
        (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256, ist_date, created_at, status_at)
      values (v_thr, r.eng_id, r.cycle_number, 'cold_question', 'queued', v_digest, v_today, p_now, p_now)
      on conflict do nothing;
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        v_cold_q := v_cold_q + 1;
        v_cold := v_cold + 1;
        v_total := v_total + 1;
      end if;
    end loop;
  end if;

  -- ── Warm notices ────────────────────────────────────────────────────────────────────────
  if v_ctl.warm_on or v_ctl.tests_on then
    v_hold := screening_v2.whatsapp_warm_hold(p_now);
    if v_hold then
      -- The dialler cannot call now: nothing is promised. The pacing clock restarts when it can.
      update screening_v2.whatsapp_control set warm_held_at = p_now where control_key = 'default';
    else
      v_cutoff := p_now > v_close - interval '30 minutes';
      select count(*),
             coalesce(bool_or(coalesce(m.sent_at, m.created_at) < p_now - interval '30 minutes'), false)
        into v_flight, v_stale
        from screening_v2.whatsapp_messages m
        join screening_v2.phone_engagements e on e.id = m.engagement_id
       where m.purpose = 'warm_notice'
         and m.ist_date = v_today
         and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
         -- ▼ 0230 tap flight
         -- a tap notice is "in flight" only in its last 10 minutes before the automatic call (or after it)
         and (m.variant is distinct from 'tap'
              or p_now >= screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at)) - interval '10 minutes')
         -- ▲ 0230 tap flight
         and e.state = 'eligible'
         and e.terminal_at is null
         and not exists (select 1 from screening_v2.phone_call_attempts a
                          where a.engagement_id = e.id and a.created_at >= m.created_at)
         and not exists (select 1 from screening_v2.whatsapp_threads t
                          where t.id = m.thread_id and t.deferral_cycle = e.cycle_number
                            and t.deferred_until is not null)
         -- only a notice whose row can still be dialled today counts (F15)
         and (e.next_eligible_at is null or e.next_eligible_at <= v_close - interval '30 minutes')
         -- ▼ 0246 book flight
         -- review2 M3: a row the WhatsApp booking rules hold (a WhatsApp booking ended undialled: no ordinary
         -- call before the next morning, whatsapp_book_gate) is never in flight nor stale, as a deferred thread
         and screening_v2.whatsapp_book_gate(e.id, 'initial', greatest(p_now, coalesce(e.next_eligible_at, p_now))) is null
         -- ▲ 0246 book flight
         and screening_v2.whatsapp_row_ready(e.id, greatest(p_now, coalesce(e.next_eligible_at, p_now)), v_excl);
      -- ▼ 0230 tap stale
      -- A tap notice counts from 10 minutes before its automatic call (the flight hunk), so it is stale
      -- 30 minutes after THAT moment, not 30 minutes after it was sent (else every tap notice in its last
      -- 10 minutes would pause the planner as stale). Recomputed only when the plain rule found a stale
      -- notice and a tap notice is live today: with no tap notice v_stale is 0216's.
      if v_stale and exists (select 1 from screening_v2.whatsapp_messages m
                              where m.purpose = 'warm_notice' and m.ist_date = v_today and m.variant = 'tap'
                                and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')) then
        select coalesce(bool_or(case when m.variant = 'tap'
                                     then screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at))
                                          - interval '10 minutes'
                                     else coalesce(m.sent_at, m.created_at) end < p_now - interval '30 minutes'), false)
          into v_stale
          from screening_v2.whatsapp_messages m
          join screening_v2.phone_engagements e on e.id = m.engagement_id
         where m.purpose = 'warm_notice'
           and m.ist_date = v_today
           and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
           and (m.variant is distinct from 'tap'
                or p_now >= screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at)) - interval '10 minutes')
           and e.state = 'eligible'
           and e.terminal_at is null
           and not exists (select 1 from screening_v2.phone_call_attempts a
                            where a.engagement_id = e.id and a.created_at >= m.created_at)
           and not exists (select 1 from screening_v2.whatsapp_threads t
                            where t.id = m.thread_id and t.deferral_cycle = e.cycle_number
                              and t.deferred_until is not null)
           and (e.next_eligible_at is null or e.next_eligible_at <= v_close - interval '30 minutes')
           -- ▼ 0246 book stale
           and screening_v2.whatsapp_book_gate(e.id, 'initial', greatest(p_now, coalesce(e.next_eligible_at, p_now))) is null
           -- ▲ 0246 book stale
           and screening_v2.whatsapp_row_ready(e.id, greatest(p_now, coalesce(e.next_eligible_at, p_now)), v_excl);
      end if;
      -- ▲ 0230 tap stale
      for r in
        select e.id as eng_id, e.cycle_number, e.candidate_id, e.updated_at, e.next_eligible_at,
               l.id as link_id, c.phone_e164
          from screening_v2.phone_engagements e
          join screening_v2.ashby_application_links l on l.id = e.application_link_id
          join screening_v2.candidates c on c.id = e.candidate_id
         where e.state = 'eligible'
           and e.terminal_at is null
           and l.call_lane is distinct from 'cold'
           and (e.next_eligible_at is null or e.next_eligible_at <= p_now)
           and (not v_excl or l.intake_type is distinct from 'phone_parsing')
           and (p_dial_allowlist is null or screening_v2.sha256_hex(c.phone_e164) = any (p_dial_allowlist))
           and screening_v2.whatsapp_warm_in_force(l.id, p_now)
           and not exists (select 1 from screening_v2.whatsapp_messages m
                            where m.engagement_id = e.id and m.purpose = 'warm_notice' and m.ist_date = v_today)
           and not exists (select 1 from screening_v2.whatsapp_threads t
                            where t.application_link_id = l.id
                              and ((t.deferral_cycle = e.cycle_number and t.deferred_until is not null)
                                   or t.pending_confirm = 'stop'))
           and not screening_v2.whatsapp_cycle_announced(e.id, p_now)
           and not screening_v2.whatsapp_call_now_honoured(e.id, p_now)
           -- ▼ 0246 book warm
           -- review2 M3: and no new notice for a row the WhatsApp booking rules hold
           and screening_v2.whatsapp_book_gate(e.id, 'initial', p_now) is null
           -- ▲ 0246 book warm
           and screening_v2.whatsapp_row_ready(e.id, p_now, v_excl)
         order by e.updated_at, e.id
         limit v_lim
      loop
        v_digest := screening_v2.sha256_hex(r.phone_e164);
        v_code := null;
        if v_cutoff then
          v_code := 'cutoff';
        elsif exists (select 1 from screening_v2.whatsapp_threads t
                       where t.recipient_sha256 = v_digest and t.opted_out_at is not null) then
          v_code := 'opted_out';
        elsif exists (select 1 from screening_v2.whatsapp_messages m
                       where m.recipient_sha256 = v_digest and m.ist_date = v_today
                         and m.purpose in ('warm_notice', 'cold_question')
                         and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')) then
          v_code := 'person_day';
        elsif v_total >= v_cap then
          v_code := 'daily_cap';
        elsif v_flight >= v_flight_max or v_stale then
          -- Pacing holds it, but never for ever (W6): 30 minutes after it became ready, call without.
          v_since := greatest(coalesce(r.next_eligible_at, r.updated_at), r.updated_at,
                              screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_open_at()),
                              coalesce(v_ctl.warm_held_at, '-infinity'::timestamptz), v_ctl.updated_at);
          if v_since > p_now - interval '30 minutes' then
            continue;
          end if;
          v_code := 'queue_slow';
        end if;
        insert into screening_v2.whatsapp_threads
          (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
        values (r.link_id, r.candidate_id, 'warm', v_digest, p_now, p_now, p_now)
        on conflict (application_link_id) do update
          set recipient_sha256 = excluded.recipient_sha256, updated_at = excluded.updated_at
        returning id into v_thr;
        insert into screening_v2.whatsapp_messages
          (thread_id, engagement_id, cycle_number, purpose, status, failure_code, recipient_sha256,
           ist_date, created_at, status_at)
        values (v_thr, r.eng_id, r.cycle_number, 'warm_notice',
                case when v_code is null then 'queued' else 'skipped' end, v_code, v_digest,
                v_today, p_now, p_now)
        on conflict do nothing;
        get diagnostics v_rows = row_count;
        if v_rows = 1 and v_code is null then
          v_warm_q := v_warm_q + 1;
          v_total := v_total + 1;
          v_flight := v_flight + 1;
        elsif v_rows = 1 then
          v_warm_s := v_warm_s + 1;
        end if;
      end loop;
    end if;
  end if;
  return jsonb_build_object('status', 'ok', 'paused', false, 'cold_queued', v_cold_q,
                            'warm_queued', v_warm_q, 'warm_skipped', v_warm_s);
end;
$$;
comment on function screening_v2.whatsapp_book_daily_max() is
  '0246 "Book a call time": booking replies per thread per IST day (8).';
comment on function screening_v2.whatsapp_book_slot_capacity() is
  '0246 "Book a call time": live appointments of any source starting in one 15-minute slot (2).';
comment on function screening_v2.whatsapp_book_changes_max() is
  '0246 "Book a call time": changes of the booked time per cycle (3).';
comment on function screening_v2.whatsapp_book_grid() is
  '0246 "Book a call time": the pick-list times of each IST day; the API''s BOOK_GRID equals it.';
comment on function screening_v2.whatsapp_book_on() is
  '0246 "Book a call time": the database switch (whatsapp_control.book_on).';
comment on function screening_v2.whatsapp_book_slot(text) is
  '0246 "Book a call time": 12 digits (IST wall time YYYYMMDDHHMI, a quarter hour) to an instant; null otherwise.';
comment on function screening_v2.whatsapp_book_check(uuid, timestamptz, boolean, timestamptz) is
  '0246 "Book a call time": the slot ladder for the thread''s newest cycle, first match wins: invalid, closed, '
  'stop_pending, past, too_soon, too_far, out_of_hours, closed, in_call, taken, have, none, full_day, not_yet, '
  'full, ok. Read only. Codes only.';
comment on function screening_v2.whatsapp_book_status(uuid, timestamptz) is
  '0246 "Book a call time": offerable (switch on, Christy lane, open, no STOP pending, a live cycle), booked '
  '(a live WhatsApp booking on the newest cycle) and its IST slot. No name, no number.';
comment on function screening_v2.whatsapp_book_switch_state() is
  '0246 "Book a call time": the switch and the control version.';
comment on function screening_v2.whatsapp_book_gate(uuid, text, timestamptz) is
  '0246 "Book a call time": the booking rules at dial time, from phone_whatsapp_gate. A booked dial: '
  'wa_book_passed after its slot, wa_confirm while a decline in words awaits its button, wa_book_day_full at 2 '
  'counted attempts that IST day for the person or the line; an ordinary call after a WhatsApp booking ended '
  'undialled: wa_deferred until 09:00 IST the next day plus the wait (Call me tomorrow), ended by a newer '
  'appointment or a later Call me now press. Null otherwise. Read only; codes only.';
comment on function screening_v2.whatsapp_book_say(uuid, text, timestamptz) is
  '0246 "Book a call time": one booking reply code, at most whatsapp_book_daily_max() a thread a day; past it '
  'needs_team and nothing sent.';
comment on function screening_v2.whatsapp_book_answer(uuid, text, timestamptz, text, boolean, timestamptz) is
  '0246 "Book a call time": the reply for a check code in ask, take or list mode (the ask, the list, the booked '
  'time, tap_closed, confirm_stop or the one no-promise refusal bknone). Codes only.';
comment on function screening_v2.whatsapp_book_list(uuid, text, boolean, timestamptz) is
  '0246 "Book a call time": the pick list (at most 10 bookable grid times of today and the next 3 IST days) as '
  'one reply code bklist<reason>_<date>_<mask>; with no row, the state of the last slot.';
comment on function screening_v2.whatsapp_book_ask(uuid, timestamptz, boolean, timestamptz) is
  '0246 "Book a call time" (X4): a typed time or a list row only asks ("Shall I call you on ..."); never books.';
comment on function screening_v2.whatsapp_book_take(uuid, timestamptz, timestamptz, boolean, timestamptz) is
  '0246 "Book a call time": the Yes, call then button, the only path that books. X1: the slot check and '
  'schedule_phone_appointment first; only on ok, in the same subtransaction, the cold Yes and the deferral clear. '
  'A refused slot writes nothing but the reply.';
comment on function screening_v2.whatsapp_book_cancel(uuid, timestamptz, timestamptz) is
  '0246 "Book a call time" (M1): cancels the cycle''s own WhatsApp booking, then today''s Call me tomorrow '
  'deferral; with both deferrals used the booking is kept and the team looks. A tap older than the newest '
  'booking tap is stale and changes nothing.';
comment on function screening_v2.whatsapp_book_drop(uuid, timestamptz) is
  '0246 "Book a call time" (X3): cancels every live WhatsApp booking on the thread''s link; the count. No reply.';
comment on function screening_v2.whatsapp_book_drop_line(text, timestamptz) is
  '0246 "Book a call time" (X3): whatsapp_book_drop for every thread of the number (a STOP); the sum.';
comment on function screening_v2.whatsapp_book_apply(uuid, text, text, text, timestamptz, boolean, timestamptz) is
  '0246 "Book a call time": one booking entry from whatsapp_record_inbound (ask, refused, pick, times, take, '
  'unbook, off, decline: a typed no to the open ask states the booked time or sends the list). Answers the key '
  'counted in actions. Codes only.';
comment on function screening_v2.whatsapp_chat_settle_book(uuid, timestamptz, text, text, boolean, timestamptz) is
  '0246 "Book a call time": the chat''s schedule turn (the model''s words dropped): releases the claim as '
  'whatsapp_chat_settle, then the ask, the list or the booked time.';
comment on function screening_v2.set_whatsapp_book_switch(boolean, integer, uuid, timestamptz) is
  '0246 "Book a call time": the owner''s switch; version checked, audited as ''book''. The API env flag '
  'WHATSAPP_BOOK_ENABLED is the deploy arm; the staff route refuses to turn this on while it is unset.';
comment on function screening_v2.list_phone_wa_book_due(timestamptz, integer, integer, boolean) is
  '0246 "Book a call time": at most 5 cycles booked on WhatsApp whose slot has started and not ended, dialling '
  'not halted, that the due read would offer (phone_due_row_dialable, not sibling-blocked), earliest start first. Read only; '
  'list_phone_due''s columns; no number. Does not read book_on.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: 0235's loop, extended to the names outside the whatsapp_ prefix, so every WhatsApp function
-- (the new ones included) is revoked from public, anon and authenticated and executable by service_role only.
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
                                                          'list_phone_wa_book_due'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
