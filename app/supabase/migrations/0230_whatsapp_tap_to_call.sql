-- 0230_whatsapp_tap_to_call.sql
--
-- CHRISTY "CALL ME NOW" ON WHATSAPP (M053, owner 2026-12-22): "the christy calling bot should also be
-- capable of taking an asychronous calls ... upon clicking that link the bot should be able to call
-- them in like next 1 minute". Option A: a "Call me now" reply button (no link, no page). A tap (or a
-- typed "call me now") STAMPS the cycle on its WhatsApp thread; the due pass's urgent read
-- (list_phone_wa_tap_due) offers it first; admission still decides every dial. Everything here ships
-- OFF: whatsapp_control.tap_on is false, and the API side needs WHATSAPP_TAP_ENABLED as well.
--
-- WHAT IT ADDS (nothing here writes a candidate, phone, Ashby or WhatsApp row at apply time):
--   §1 columns: whatsapp_control (tap_on, tap_first_on_at, tap_wait_minutes 120), whatsapp_threads (the
--      newest stamped tap: tap_at, tap_engagement_id, tap_outcome, tap_outcome_at, tap_followup_at; a
--      per-IST-day tap count; FX-12 the warm ask: tap_asked_at, tap_asked_engagement_id), whatsapp_messages.variant ('tap' on a warm notice sent with the tap
--      template); the control audit switch 'tap'; three partial indexes.
--   §2 constants: ttl 10 minutes, 6 tap replies a day, offer gap 30 minutes (R-1).
--   §3 reads: whatsapp_tap_on, whatsapp_tap_auto_at, whatsapp_tap_honoured, whatsapp_tap_gate,
--      whatsapp_tap_takes, whatsapp_tap_offerable.
--   §4 the tap: whatsapp_tap_press (0214's ladder without partner rows), whatsapp_tap_apply.
--   §5 the urgent read list_phone_wa_tap_due (a copy of 0214's list_phone_call_now_due, keyed on the
--      thread's stamp), the follow-ups ("Sorry I missed you" / "couldn't call you just now"), the chat
--      offer (whatsapp_chat_settle_tap), the template choice, the switch and the overview.
--   §6 five earlier functions re-declared byte for byte plus hunks marked `-- ▼ 0230 tap <tag>` /
--      `-- ▲ 0230 tap <tag>` (whatsapp-tap-migration.test.ts strips them back):
--        whatsapp_apply_action (0222) dispatch: a tap action on a Christy thread goes to tap code,
--          after the opted-out and Lexy branches;
--        whatsapp_record_inbound (0222) map: an item flagged `tap` (the "Call me now" button, a typed
--          "call me now") becomes the action `now` while the switch is on;
--        phone_whatsapp_gate (0216) declare + warm: an honoured tap skips the notice wait; a tap-variant
--          notice waits whatsapp_tap_auto_at (2 hours) instead of 10 minutes;
--        whatsapp_plan (0216) flight + stale (challenge X2): a tap notice counts as in flight only in
--          its last 10 minutes before the automatic call, and is stale 30 minutes after that;
--        whatsapp_wait_until (0216) wait (challenge X3): a tap notice's wait ends at its automatic call.
--      Every hunk only inserts lines; with no tap rows and the switch off each answers as before.
--
-- RULINGS FOLDED IN (C:\tmp\m053-tap-to-call\rulings.md): R-1 a chat reply stays plain; the button
-- only on the fixed offer, at most one offer per 30 minutes per thread. R-2: X2 (flight hunk; plus a
-- stale hunk, because the flight hunk alone makes every tap notice in its last 10 minutes "stale" and
-- pauses the planner), X3 (wait_until + press shortens only the gate's own park on a never-dialled
-- cycle), X4 (a moved retry gets next_eligible_at = p_now), X5 (grants), M1 (every cold tap on an
-- open question writes today's Yes), M2 (a tap clears a pending confirmation and this cycle's
-- deferral first), M3 (no pre-warm: no whatsapp_tap_stamped_at), M5 (index on tap_engagement_id, the
-- tap gate in plpgsql reading the notice once).
--
-- HARD RULES, where they hold: opted out -> whatsapp_apply_action answers opted_out before any tap
-- code; suppression, link or cycle closed, 3 dials, no-answer budget -> closed; a call live on the
-- person or line (Guard A) -> in_call; out of hours -> out_of_hours; 2 dials today or Guard B ->
-- tomorrow; halt, test gate, fleet cap -> soon; nothing is stamped then. admit_phone_attempt still
-- decides every dial: the stamp only orders the queue.
--
-- HALF ON (FX-8): WHATSAPP_TAP_ENABLED (API env) is the deploy arm; whatsapp_control.tap_on the runtime
-- switch. Roll out env first, switch second; roll back switch first. tap_on true with the env unset
-- stamps taps the gate honours but no urgent read or follow-up runs: the sender tick logs the code
-- whatsapp_tap_half_on (once per process), and the staff switch route (next PR) refuses tap_on then.
-- FIX ROUND 1: FX-1 the press shortens only a hold shaped like the gate's own park (never 0104's
-- questions grace, never an infra backoff); FX-4 "missed" only after a call that rang; FX-5 a lapsed
-- tap outside hours / under a hold gets the out-of-hours / soon text; FX-6 a tap from a number that is
-- no longer the candidate's never stamps, writes no Yes, closes (team looks); FX-7 a warm "Call me now"
-- button tapped after the switch went off gets today's Yes acknowledgement (yes_soon / yes_out_of_hours).
-- FIX ROUND 2: FX-11 no chat offer while the call is on its way (an honoured tap, a live attempt, the
-- cycle dialling): whatsapp_tap_offerable is false and whatsapp_chat_settle_tap answers `calling`
-- (nothing queued); FX-12 a warm ask answered soon / out_of_hours / tomorrow is recorded on the thread
-- (tap_asked_at, tap_asked_engagement_id) and ends that cycle's notice wait in whatsapp_tap_gate, nothing
-- else: no stamp, no hold moved, every hard rule unchanged.
--
-- DEPLOY: additive. Nullable or constant-default columns, constraints added NOT VALID then validated,
-- function declarations. No custom SET clause (the migration role is not a superuser). Forward only,
-- re-runnable. ROLLBACK: tap_on off (taps act as today's Yes / ack; a delivered tap notice keeps its
-- 2-hour wait, as promised). To take it out entirely, a forward migration re-declares the five
-- functions from their earlier bodies (each is this file's body with its hunks stripped, pinned by
-- whatsapp-tap-migration.test.ts) and drops the new objects.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Columns, constraints, indexes.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_control
  add column if not exists tap_on           boolean not null default false,
  add column if not exists tap_first_on_at  timestamptz null,
  add column if not exists tap_wait_minutes integer not null default 120;

alter table screening_v2.whatsapp_control drop constraint if exists chk_whatsapp_control_tap;
alter table screening_v2.whatsapp_control
  add constraint chk_whatsapp_control_tap check (tap_wait_minutes between 10 and 480) not valid;
alter table screening_v2.whatsapp_control validate constraint chk_whatsapp_control_tap;

alter table screening_v2.whatsapp_threads
  add column if not exists tap_at            timestamptz null,
  add column if not exists tap_engagement_id uuid null,
  add column if not exists tap_outcome       text null,
  add column if not exists tap_outcome_at    timestamptz null,
  add column if not exists tap_followup_at   timestamptz null,
  add column if not exists tap_day           date null,
  add column if not exists tap_count_day     integer not null default 0,
  add column if not exists tap_asked_at            timestamptz null,
  add column if not exists tap_asked_engagement_id uuid null;

alter table screening_v2.whatsapp_threads drop constraint if exists chk_whatsapp_threads_tap;
alter table screening_v2.whatsapp_threads
  add constraint chk_whatsapp_threads_tap check (
    tap_count_day >= 0
    and (tap_outcome is null or tap_outcome in (
      'stamped', 'again', 'in_call', 'soon', 'out_of_hours', 'tomorrow', 'booked', 'closed'))
    and ((tap_at is null) = (tap_engagement_id is null))
    and ((tap_asked_at is null) = (tap_asked_engagement_id is null))) not valid;
alter table screening_v2.whatsapp_threads validate constraint chk_whatsapp_threads_tap;

alter table screening_v2.whatsapp_messages add column if not exists variant text null;

alter table screening_v2.whatsapp_messages drop constraint if exists chk_whatsapp_messages_variant;
alter table screening_v2.whatsapp_messages
  add constraint chk_whatsapp_messages_variant check (
    variant is null or (variant = 'tap' and purpose = 'warm_notice')) not valid;
alter table screening_v2.whatsapp_messages validate constraint chk_whatsapp_messages_variant;

-- Every switch name the audit had after 0222, plus 'tap'.
alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers', 'tap')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

-- The follow-up scan (stamped taps not yet followed up).
create index if not exists idx_whatsapp_threads_tap_open
  on screening_v2.whatsapp_threads (tap_at) where tap_at is not null and tap_followup_at is null;
-- whatsapp_tap_honoured runs inside the gate for every warm row of every due pass (M5).
create index if not exists idx_whatsapp_threads_tap_engagement
  on screening_v2.whatsapp_threads (tap_engagement_id) where tap_engagement_id is not null;
-- FX-12: whatsapp_tap_gate reads the warm ask by engagement for every warm row of every due pass.
create index if not exists idx_whatsapp_threads_tap_asked_engagement
  on screening_v2.whatsapp_threads (tap_asked_engagement_id) where tap_asked_engagement_id is not null;

comment on column screening_v2.whatsapp_control.tap_on is
  '0230 "Call me now": the owner''s runtime switch (the API needs WHATSAPP_TAP_ENABLED too). Off = today.';
comment on column screening_v2.whatsapp_control.tap_wait_minutes is
  '0230: how long a warm candidate who got the tap notice and never tapped waits for the automatic call '
  '(owner: 2 hours). After 21:00 IST the cycle is called from 09:00 the next day.';
comment on column screening_v2.whatsapp_threads.tap_at is
  '0230: the newest STAMPED tap (honoured for whatsapp_tap_ttl_minutes()); tap_outcome is the newest '
  'tap''s outcome code. Codes and times only.';
comment on column screening_v2.whatsapp_threads.tap_asked_at is
  '0230 FX-12: a warm candidate asked for the call (button or typed phrase) on cycle tap_asked_engagement_id '
  'and could not be served at once (soon / out_of_hours / tomorrow): from then on the notice wait of that '
  'cycle is over (whatsapp_tap_gate ok); every other rule still decides the dial. First ask per cycle kept.';
comment on column screening_v2.whatsapp_messages.variant is
  '0230: ''tap'' when a warm notice went out with the "Call me now" template (set at claim time).';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Constants.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A stamped tap is honoured this long; with no dial by then the follow-up apologises (OPEN-5).
create or replace function screening_v2.whatsapp_tap_ttl_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 10 $$;
-- Tap replies per thread per IST day; past it no reply and the team is asked to look.
create or replace function screening_v2.whatsapp_tap_daily_max()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 6 $$;
-- R-1: at most one chat offer with the button per thread in this many minutes.
create or replace function screening_v2.whatsapp_tap_offer_gap_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 30 $$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Reads.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_tap_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.tap_on from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- The automatic call after a tap notice nobody tapped: sent_at + tap_wait_minutes (never under 0216's
-- 10 minutes). No capping: after 21:00 IST the window is closed, and on the next IST day the cycle
-- counts as announced (whatsapp_cycle_announced), so it is dialled from 09:00 in the normal order.
create or replace function screening_v2.whatsapp_tap_auto_at(p_sent_at timestamptz)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_sent_at + make_interval(mins => greatest(
           coalesce((select c.tap_wait_minutes from screening_v2.whatsapp_control c where c.control_key = 'default'), 120),
           screening_v2.whatsapp_wait_minutes()));
$$;

-- An honoured tap on this cycle: the switch on, a thread stamped for it within the ttl, and no attempt
-- created since the tap (an infra_deferred attempt never went out and does not count).
create or replace function screening_v2.whatsapp_tap_honoured(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and exists (
    select 1 from screening_v2.whatsapp_threads t
     where t.tap_engagement_id = p_engagement_id
       and t.tap_outcome = 'stamped'
       and t.tap_at <= p_now
       and t.tap_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())
       and not exists (select 1 from screening_v2.phone_call_attempts x
                        where x.engagement_id = p_engagement_id and x.created_at >= t.tap_at
                          and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')));
$$;

-- The warm rule's tap answer (called by phone_whatsapp_gate after the Call now check): 'ok' for an
-- honoured tap; 'ok' once the candidate asked for the call on this cycle and could not be served at once
-- (FX-12, tap_asked_engagement_id: the notice wait is theirs and they ended it; whatever the switch, as a
-- delivered promise; only the wait ends: calling hours, halt, the dial limits, Guards A and B, consent,
-- routing and admission still decide, and nothing here moves next_eligible_at or stamps the urgent read);
-- for a governing notice sent with the tap template, 'ok' from its automatic call on and 'wa_wait'
-- before (whatever the switch: a delivered promise holds); else null = 0216's rule decides.
create or replace function screening_v2.whatsapp_tap_gate(p_engagement_id uuid, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_msg screening_v2.whatsapp_messages%rowtype;
begin
  if screening_v2.whatsapp_tap_on() and screening_v2.whatsapp_tap_honoured(p_engagement_id, p_now) then
    return 'ok';
  end if;
  if exists (select 1 from screening_v2.whatsapp_threads t
              where t.tap_asked_engagement_id = p_engagement_id and t.tap_asked_at <= p_now) then
    return 'ok';
  end if;
  v_msg := screening_v2.whatsapp_governing_notice(p_engagement_id, p_now);
  if v_msg.id is not null and v_msg.variant = 'tap' and v_msg.status in ('sent', 'delivered', 'read') then
    if p_now >= screening_v2.whatsapp_tap_auto_at(v_msg.sent_at) then
      return 'ok';
    end if;
    return 'wa_wait';
  end if;
  return null;
end;
$$;

-- Does tap code take this action on this thread? The switch on, a Christy thread, and either `now`
-- (the button or a typed "call me now"), or the cold Yes BUTTON on an open question (the fast lane).
create or replace function screening_v2.whatsapp_tap_takes(
  p_thread_id uuid, p_action text, p_source text, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and exists (
    select 1 from screening_v2.whatsapp_threads t
     where t.id = p_thread_id
       and t.lane in ('warm', 'cold')
       and (p_action = 'now'
            or (p_action = 'yes' and p_source = 'button' and t.lane = 'cold'
                and t.closed_reason is null and t.answer is distinct from 'no'
                and coalesce((select e.terminal_at is null from screening_v2.phone_engagements e
                               where e.application_link_id = t.application_link_id
                               order by e.cycle_number desc, e.created_at desc, e.id desc
                               limit 1), false))));
$$;

-- May a message offer "Call me now" on this thread now: the switch on, not opted out, inside Meta's
-- 24-hour window, a warm thread or a cold one that said Yes, the newest cycle waiting (not terminal,
-- pending_prereqs / eligible / awaiting_retry) with no live booking, and (FX-11) no call already on its
-- way: no honoured tap on the cycle and no live attempt on it (Guard A's states and lease).
create or replace function screening_v2.whatsapp_tap_offerable(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and coalesce((
    select t.opted_out_at is null
       and t.closed_reason is null
       and t.last_inbound_at > p_now - interval '24 hours'
       and (t.lane = 'warm' or (t.lane = 'cold' and t.answer = 'yes'))
       and coalesce((
             select e.terminal_at is null
                and e.state in ('pending_prereqs', 'eligible', 'awaiting_retry')
                and not exists (select 1 from screening_v2.phone_appointments ap
                                 where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed'))
                and not screening_v2.whatsapp_tap_honoured(e.id, p_now)
                and not exists (select 1 from screening_v2.phone_call_attempts a
                                 where a.engagement_id = e.id
                                   and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                                   and a.lease_expires_at > p_now)
               from screening_v2.phone_engagements e
              where e.application_link_id = t.application_link_id
              order by e.cycle_number desc, e.created_at desc, e.id desc
              limit 1), false)
      from screening_v2.whatsapp_threads t
     where t.id = p_thread_id), false);
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The tap.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- whatsapp_tap_press: partner_press_call_now's checks (0214), without partner rows, keyed on the
-- thread. The caller holds the thread lock; then the phone lane's order (advisory
-- 'ashby_phone_engagement' on the link, the link, the newest engagement), as whatsapp_close_cycle.
-- First match:
--   an honoured stamp on the same cycle                                      -> again (nothing written)
--   the newest cycle in a call (unlocked peek)                               -> in_call (nothing written)
--   no cycle; link closed; cycle ended; do-not-call (line or person); no
--   valid number; 3 dials reached (0199) or the no-answer budget used        -> closed
--   the cycle in a call (locked), or a live call on the person or line
--   (Guard A)                                                                -> in_call (nothing written)
--   a booked call (scheduled, or a live appointment)                         -> booked
--   pending_prereqs; job mapping not enabled; routing verdict not ok;
--   import not ready, consent, consent template                              -> soon
--   calling hours closed                                                     -> out_of_hours
--   2 dials today on this cycle; a dial today on another cycle of the
--   person or line (Guard B)                                                 -> tomorrow
--   halted, a test gate armed, the fleet's daily cap (whatsapp_warm_hold)    -> soon
--   an eligible cycle held (next_eligible_at later), unless the hold is the
--   WhatsApp gate's own park on a cycle never dialled (X3) or a move this
--   lane / 0214 made (state_reason 'call_now', N18)                          -> soon
--   a bound session that is no longer live                                  -> soon
--   else, in one subtransaction: an awaiting_retry cycle is brought forward
--   (0214's #27b edge, one ledger row 'wa_tap:<engagement>:<last attempt>',
--   next_eligible_at = p_now, X4); a gate park / call_now hold is brought
--   to p_now; the thread is stamped; then phone_due_row_dialable must hold,
--   else all of it is undone                                                 -> stamped | soon
-- A non-stamped outcome (but again / in_call) writes only tap_outcome and tap_outcome_at, so an older
-- stamp stops being honoured. No restore of a moved retry when a stamp lapses (the candidate asked;
-- the cycle is dialled in the normal order within the rules).
create or replace function screening_v2.whatsapp_tap_press(p_thread_id uuid, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_cand    screening_v2.candidates%rowtype;
  v_out     text;
  v_verdict text;
  v_max     integer;
  v_retry   boolean;
  v_park    boolean;
  v_grace   boolean;
  v_last    uuid;
  v_ledger  uuid;
begin
  if p_thread_id is null or p_now is null or not isfinite(p_now) then
    return 'soon';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.lane not in ('warm', 'cold') then
    return 'closed';
  end if;
  select e.* into v_peek from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_peek.id is not null and v_thr.tap_outcome = 'stamped' and v_thr.tap_engagement_id = v_peek.id
     and screening_v2.whatsapp_tap_honoured(v_peek.id, p_now) then
    return 'again';
  end if;
  if v_peek.id is not null and v_peek.terminal_at is null
     and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
    return 'in_call';
  end if;

  if v_peek.id is null then
    v_out := 'closed';
  else
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
    select * into v_link from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
    select e.* into v_eng from screening_v2.phone_engagements e
     where e.application_link_id = v_thr.application_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1
     for update;
    if v_eng.id is not null then
      select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
    end if;
    v_max := screening_v2.phone_max_dials_per_cycle();

    if v_link.id is null or v_eng.id is null then
      v_out := 'closed';
    elsif v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
      v_out := 'closed';
    elsif v_eng.terminal_at is not null then
      v_out := 'closed';
    elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
      -- FX-6: the tap came from a number that is no longer the candidate's (the reply claim's
      -- number_changed test): never stamp, never dial the new number; the team looks.
      v_out := 'closed';
    elsif v_eng.state in ('dialing', 'in_call', 'reconnecting') then
      v_out := 'in_call';
    elsif exists (select 1 from screening_v2.phone_suppressions s1
                   where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
       or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
      v_out := 'closed';
    elsif not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 is null
       or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
      v_out := 'closed';
    elsif (v_max > 0 and v_eng.session_id is null
           and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
           and not screening_v2.phone_engagement_callback_owed(v_eng.id))
       or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
      v_out := 'closed';
    elsif exists (select 1 from screening_v2.phone_engagements e2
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
      v_out := 'in_call';
    elsif v_eng.state = 'scheduled' or exists (
            select 1 from screening_v2.phone_appointments ap
             where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')) then
      v_out := 'booked';
    elsif v_eng.state not in ('eligible', 'awaiting_retry') then
      v_out := 'soon';
    elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                       where m.id = v_link.job_mapping_id and m.status = 'enabled') then
      v_out := 'soon';
    else
      v_verdict := screening_v2.phone_route_verdict(v_eng.id, 'initial', p_now);
      if v_verdict <> 'ok' then
        v_out := 'soon';
      elsif (v_link.intake_type is distinct from 'phone_parsing'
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
        v_out := 'soon';
      elsif not screening_v2.phone_ist_window_open(p_now) then
        v_out := 'out_of_hours';
      elsif (select count(*) from screening_v2.phone_call_attempts a
              where a.engagement_id = v_eng.id
                and a.ist_date = screening_v2.phone_ist_date(p_now)
                and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) >= 2 then
        v_out := 'tomorrow';
      elsif exists (select 1 from screening_v2.phone_engagements e2
                      join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                     where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                       and a.ist_date = screening_v2.phone_ist_date(p_now)
                       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))
         or exists (select 1 from screening_v2.candidates c2
                      join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                      join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                     where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                       and a.ist_date = screening_v2.phone_ist_date(p_now)
                       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) then
        v_out := 'tomorrow';
      elsif screening_v2.whatsapp_warm_hold(p_now) then
        v_out := 'soon';
      else
        -- X3: the WhatsApp gate's own park (admission parks a gated row until the notice wait ends, else
        -- 15 minutes) on a cycle never dialled is the candidate's own wait: a tap ends it. Callback,
        -- pacing and lease holds all follow an attempt, so they are never shortened.
        -- FX-1: ONLY a hold provably written by that park. The park (0216 gate hunk) writes updated_at =
        -- its own now and next_eligible_at = that now + 15 minutes or the notice's wait end, so the hold
        -- must carry one of those two shapes. 0104's candidate-questions grace never writes updated_at
        -- (so its hold never has the shape); an infra backoff (0083) writes updated_at + 60..3600 s, so
        -- any cycle with an infra_deferred attempt in the last hour is never shortened. Anything else
        -- (or a hold whose writer cannot be told) is kept: the tap answers soon.
        v_park := v_eng.state = 'eligible'
                  and v_eng.next_eligible_at is not null
                  and not screening_v2.whatsapp_cycle_announced(v_eng.id, p_now)
                  and v_eng.next_eligible_at <= greatest(p_now + interval '15 minutes',
                                                         coalesce(screening_v2.whatsapp_wait_until(v_eng.id, p_now), p_now))
                  and (v_eng.next_eligible_at = v_eng.updated_at + interval '15 minutes'
                       or v_eng.next_eligible_at = screening_v2.whatsapp_wait_until(v_eng.id, p_now))
                  and not exists (select 1 from screening_v2.phone_call_attempts a
                                   where a.engagement_id = v_eng.id
                                     and a.abandon_reason = 'infra_deferred'
                                     and coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');
        -- FX-17a: 0104's candidate-questions grace can hide behind a park or a call_now hold (it moves
        -- next_eligible_at only later and writes no updated_at, so a later hold leaves it "unchanged").
        -- Its own condition: the generation it waits for (0103's 'candidate.questions' job for this link,
        -- enqueued just before the push) was enqueued within 0104's largest grace (600 s) and the cycle
        -- has no finished set yet (ready or failed). While that holds, no hold is shortened: soon.
        v_grace := exists (select 1 from screening_v2.job_queue j
                            where j.name = 'candidate.questions'
                              and j.dedup_key = 'candidate-questions:' || v_link.id::text
                              and j.created_at > p_now - interval '600 seconds')
                   and not exists (select 1 from screening_v2.candidate_screening_questions q
                                    where q.engagement_id = v_eng.id and q.status in ('ready', 'failed'));
        if v_eng.state = 'eligible' and v_eng.next_eligible_at > p_now
           and ((v_eng.state_reason is distinct from 'call_now' and not v_park) or v_grace) then
          v_out := 'soon';          -- N18: any other hold is kept
        elsif v_eng.session_id is not null and not exists (
                select 1 from screening_v2.call_sessions s
                 where s.id = v_eng.session_id and s.mode = 'live'
                   and s.status in ('created', 'waiting', 'in_progress')) then
          v_out := 'soon';
        else
          v_retry := v_eng.state = 'awaiting_retry';
          begin
            if v_retry then
              -- 0214 N15: bring the no-answer retry forward, exactly as apply_phone_event's #27b moves it,
              -- and (X4) due now, so the urgent read lists it.
              select a.id into v_last from screening_v2.phone_call_attempts a
               where a.engagement_id = v_eng.id
               order by a.admitted_at desc, a.attempt_seq desc
               limit 1;
              insert into screening_v2.phone_call_events
                (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
                 received_at, applied, ignored_reason, metadata, created_at)
              values
                ('internal', 'wa_tap:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'whatsapp_tap', 'site', 'whatsapp_tap'),
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                raise exception using errcode = 'PWT01', message = 'tap: retry already brought forward once';
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', next_eligible_at = p_now,
                     version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                raise exception using errcode = 'PWT01', message = 'tap: the retry moved meanwhile';
              end if;
            elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now') then
              update screening_v2.phone_engagements
                 set next_eligible_at = p_now, updated_at = p_now
               where id = v_eng.id;
            end if;
            update screening_v2.whatsapp_threads
               set tap_at = p_now, tap_engagement_id = v_eng.id, tap_outcome = 'stamped', tap_outcome_at = p_now,
                   tap_followup_at = null, updated_at = p_now
             where id = v_thr.id;
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              raise exception using errcode = 'PWT01', message = 'tap: not dialable';
            end if;
            v_out := 'stamped';
          exception
            when sqlstate 'PWT01' then
              v_out := 'soon';
          end;
        end if;
      end if;
    end if;
  end if;

  if v_out not in ('stamped', 'again', 'in_call') then
    update screening_v2.whatsapp_threads
       set tap_outcome = v_out, tap_outcome_at = p_now, updated_at = p_now
     where id = v_thr.id;
  end if;
  return v_out;
end;
$$;

-- One tap (called by whatsapp_apply_action's dispatch hunk, in the webhook's transaction). Answers
-- 'tap_' || outcome (record_inbound's summary then carries e.g. {"tap_stamped": 1}), 'stale', or what
-- today's Yes path answers for a "now" on a closed cold question (a late yes).
--   1. the thread lock; an older message never overrides a newer answer (F10): 'stale';
--   2. a cold question that is closed, declined or has no waiting cycle: today's Yes path (late_yes);
--   3. the IST day roll of the tap count;
--   4. M1: a cold question with no answer gets today's Yes (answer, time, source);
--   5. M2: the newest word wins: a pending confirmation and this cycle's deferral are cleared (FX-17b:
--      never by a tap from a number that is no longer the candidate's);
--   6. the press; the reply (2.6) unless this is past the day's 6th tap (then none, needs_team);
--      closed also asks the team to look. Replies go out while WhatsApp is paused, as today's do.
create or replace function screening_v2.whatsapp_tap_apply(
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
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_today date := screening_v2.phone_ist_date(p_now);
  v_out   text;
  v_code  text;
  v_same  boolean;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if v_thr.answer_at is not null and p_at is not null and p_at < v_thr.answer_at then
    return 'stale';
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_thr.lane = 'cold' and (v_thr.closed_reason is not null or v_thr.answer = 'no'
                              or v_eng.id is null or v_eng.terminal_at is not null) then
    -- whatsapp_tap_takes never takes a 'yes' here, so this runs today's Yes path once.
    return screening_v2.whatsapp_apply_action(p_thread_id, 'yes', p_source, p_at, p_paused, p_chat_enabled, p_now);
  end if;
  if v_thr.tap_day is distinct from v_today then
    update screening_v2.whatsapp_threads set tap_day = v_today, tap_count_day = 0 where id = v_thr.id;
    v_thr.tap_count_day := 0;
  end if;
  -- FX-6: a tap from a number that is no longer the candidate's writes no Yes (the press answers closed).
  -- FX-17b: and clears nothing either (a "Call me tomorrow" or a STOP confirmation stands): the number is
  -- checked before any write.
  v_same := exists (select 1 from screening_v2.candidates c
                     where c.id = v_eng.candidate_id and c.phone_e164 is not null
                       and screening_v2.sha256_hex(c.phone_e164) = v_thr.recipient_sha256);
  if v_thr.lane = 'cold' and v_thr.answer is null and v_same then
    update screening_v2.whatsapp_threads
       set answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_source
     where id = v_thr.id;
  end if;
  if v_same or v_eng.id is null then
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null,
           deferred_until = case when deferral_cycle = v_eng.cycle_number then null else deferred_until end
     where id = v_thr.id;
  end if;

  v_out := screening_v2.whatsapp_tap_press(p_thread_id, p_now);

  -- FX-12: a warm ask that could not be served at once ends this cycle's notice wait (whatsapp_tap_gate).
  -- FX-15: a stamped ask too, so a stamp that lapses (a halt, the fleet cap, no capacity) after "Calling
  -- you now" / "as soon as I can" never falls back to the notice wait; while the stamp lives the gate
  -- answers from it first. Only the thread is written: no hold moved. The first ask of the cycle is kept;
  -- keyed by the cycle's engagement id, so a later cycle starts with no ask.
  if v_thr.lane = 'warm' and v_eng.id is not null and v_out in ('stamped', 'soon', 'out_of_hours', 'tomorrow') then
    update screening_v2.whatsapp_threads
       set tap_asked_at = case when tap_asked_engagement_id = v_eng.id then tap_asked_at else p_now end,
           tap_asked_engagement_id = v_eng.id
     where id = v_thr.id;
  end if;

  v_code := case v_out when 'stamped' then 'tap_calling'
                       when 'soon' then 'tap_soon'
                       when 'out_of_hours' then 'tap_out_of_hours'
                       when 'tomorrow' then 'tap_tomorrow'
                       when 'booked' then 'tap_booked'
                       when 'closed' then 'tap_closed' end;
  if v_code is not null then
    if v_thr.tap_count_day >= screening_v2.whatsapp_tap_daily_max() then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    else
      perform screening_v2.whatsapp_queue_reply(v_thr.id, v_code, p_now);
      if v_out = 'closed' then
        update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      end if;
    end if;
  end if;
  update screening_v2.whatsapp_threads
     set tap_count_day = tap_count_day + 1, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  return 'tap_' || v_out;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The urgent read, follow-ups, the chat offer, the template choice, the switch, the overview.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- list_phone_call_now_due (0214) with the partner join replaced by the thread's stamp: at most 5
-- eligible cycles with an honoured tap (whatsapp_tap_honoured, which is false while the switch is
-- off), due by the clock, calling hours open, the phone_parsing hold as list_phone_due applies it,
-- passing phone_due_row_dialable AND not phone_due_sibling_blocked. First tapped first.
create or replace function screening_v2.list_phone_wa_tap_due(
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
    from screening_v2.whatsapp_threads t
    join screening_v2.phone_engagements e on e.id = t.tap_engagement_id
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where t.tap_at is not null
     and t.tap_followup_at is null
     and t.tap_outcome = 'stamped'
     and t.tap_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())
     and screening_v2.phone_ist_window_open(p_now)
     and e.terminal_at is null
     and e.state = 'eligible'
     and (e.next_eligible_at is null or e.next_eligible_at <= p_now)
     and (coalesce(p_exclude_phone_parsing, false) is false or l.intake_type <> 'phone_parsing')
     and screening_v2.whatsapp_tap_honoured(e.id, p_now)
     and screening_v2.phone_due_row_dialable(e.id, p_now)
     and not screening_v2.phone_due_sibling_blocked(e.id, p_now, p_reconnect_backoff_seconds,
                                                    p_exclude_phone_parsing)
   order by t.tap_at, t.id
   limit greatest(1, least(coalesce(p_limit, 5), 5));
$$;

-- Follow-ups, once per stamped tap (called by the sender tick, WHATSAPP_TAP_ENABLED only). Up to
-- least(p_limit, 50) threads stamped in the last 6 hours and not followed up, oldest first, skip locked:
--   a call live on the cycle                                -> wait (not marked)
--   a call since the tap reached the person                 -> reached: no message, marked
--   a call since the tap that did not (no answer, busy,
--   voicemail, declined, unanswered)                        -> missed: tap_missed (with the button)
--   no call that rang since the tap and the ttl is over    -> lapsed: tap_lapsed (with the button);
--                                                              hours closed: tap_out_of_hours; dialler
--                                                              halted or held: tap_soon (FX-5)
--   no call yet, within the ttl                              -> wait
-- A message only when whatsapp_tap_offerable (switch on, 24-hour window, not opted out, the cycle still
-- waiting); either way tap_followup_at = p_now. A cycle closed as opted_out / wrong_number gets nothing.
create or replace function screening_v2.whatsapp_tap_followups(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim     integer := greatest(1, least(coalesce(p_limit, 20), 50));
  v_missed  integer := 0;
  v_lapsed  integer := 0;
  v_reached integer := 0;
  v_code    text;
  v_state   text;
  r         screening_v2.whatsapp_threads%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for r in
    select t.* from screening_v2.whatsapp_threads t
     where t.tap_at is not null
       and t.tap_followup_at is null
       and t.tap_outcome = 'stamped'
       and t.tap_at > p_now - interval '6 hours'
       and t.tap_at <= p_now
     order by t.tap_at, t.id
     limit v_lim
     for update skip locked
  loop
    v_code := null;
    continue when exists (select 1 from screening_v2.phone_call_attempts a
                           where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                             and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine'));
    if exists (select 1 from screening_v2.phone_call_attempts a
                where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                  and a.answered_at is not null
                  and a.outcome_class is distinct from 'voicemail'
                  and a.outcome_class is distinct from 'no_answer'
                  and a.outcome_class is distinct from 'busy'
                  and a.outcome_class is distinct from 'declined') then
      v_reached := v_reached + 1;
    elsif exists (select 1 from screening_v2.phone_call_attempts a
                   where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                     and a.state in ('ended', 'abandoned')
                     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
                     -- FX-4: "Sorry I missed you" only when the phone actually rang; an attempt that never
                     -- rang (provider_error, window_closed, cancelled, infra) is treated like lapsed.
                     and a.outcome_class in ('no_answer', 'busy', 'voicemail', 'declined')) then
      v_missed := v_missed + 1;
      v_code := 'tap_missed';
    elsif r.tap_at <= p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes()) then
      v_lapsed := v_lapsed + 1;
      -- FX-5: no "tap again" invitation while no call can be placed: calling hours closed -> the
      -- out-of-hours text; dialling halted or held (test gate, fleet cap) -> the soon text.
      v_code := case when not screening_v2.phone_ist_window_open(p_now) then 'tap_out_of_hours'
                     when screening_v2.whatsapp_warm_hold(p_now) then 'tap_soon'
                     else 'tap_lapsed' end;
    else
      continue;
    end if;
    select e.state into v_state from screening_v2.phone_engagements e where e.id = r.tap_engagement_id;
    if v_code is not null and v_state is distinct from 'opted_out' and v_state is distinct from 'wrong_number'
       and screening_v2.whatsapp_tap_offerable(r.id, p_now) then
      perform screening_v2.whatsapp_queue_reply(r.id, v_code, p_now);
    end if;
    update screening_v2.whatsapp_threads set tap_followup_at = p_now, updated_at = p_now where id = r.id;
  end loop;
  return jsonb_build_object('status', 'ok', 'missed', v_missed, 'lapsed', v_lapsed, 'reached', v_reached);
end;
$$;

-- The chat's "Call me now" offer (R-1). Settles one chat turn exactly as whatsapp_chat_settle (same
-- arguments, same answer) and, when that queued a plain chat reply, the thread can be offered a call
-- (whatsapp_tap_offerable) and no 'chat_tap' offer went to the thread in the last
-- whatsapp_tap_offer_gap_minutes() (the newest whatsapp_messages row of the thread with reply_code
-- 'chat_tap'), turns that reply into 'chat_tap' (the same words with the Call me now button). One
-- transaction: the sender never sees the plain row. The answer gains `tap` (true when the button went).
-- The API calls this only for the model's `now` proposal, with the fixed offer text; a normal chat
-- reply goes through whatsapp_chat_settle and stays plain. FX-2: a reply whose button cannot go is not
-- settled here (no_offer); the API then settles other words through whatsapp_chat_settle.
-- FX-11: when the call is already on its way (the newest cycle dialling or in a call, an honoured tap on
-- it, or a live attempt) nothing is queued: the turn's claim is released exactly as whatsapp_chat_settle
-- releases it and the answer is `calling`; the API then sends the model's own checked words, or nothing
-- ("Calling you now" already went). Never the offer, never the gap line.
create or replace function screening_v2.whatsapp_chat_settle_tap(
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
  v_res jsonb;
  v_msg uuid;
  v_eng screening_v2.phone_engagements%rowtype;
begin
  -- FX-2: the offer text names the button, so it never goes without it. When the button cannot go (the
  -- thread cannot be offered a call, or an offer went within the gap) nothing is settled: the answer is
  -- no_offer (reason off / gap) and the API settles the model's own words or the gap line instead.
  if p_kind = 'reply' and p_text is not null and btrim(p_text) <> ''
     and p_thread_id is not null and p_claimed_at is not null and p_now is not null and isfinite(p_now) then
    perform 1 from screening_v2.whatsapp_threads where id = p_thread_id for update;
    select e.* into v_eng from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
     where t.id = p_thread_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_eng.id is not null and v_eng.terminal_at is null
       and (v_eng.state in ('dialing', 'in_call', 'reconnecting')
            or screening_v2.whatsapp_tap_honoured(v_eng.id, p_now)
            or exists (select 1 from screening_v2.phone_call_attempts a
                        where a.engagement_id = v_eng.id
                          and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                          and a.lease_expires_at > p_now)) then
      update screening_v2.whatsapp_threads
         set chat_lease_until = null,
             chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
             last_activity_at = p_now, updated_at = p_now
       where id = p_thread_id;
      return jsonb_build_object('status', 'calling', 'tap', false);
    end if;
    if not screening_v2.whatsapp_tap_offerable(p_thread_id, p_now) then
      return jsonb_build_object('status', 'no_offer', 'reason', 'off', 'tap', false);
    end if;
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat_tap'
                  and m.created_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())) then
      return jsonb_build_object('status', 'no_offer', 'reason', 'gap', 'tap', false);
    end if;
  end if;
  v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, p_kind, p_text, p_action, p_now);
  if v_res ->> 'status' = 'ok' and v_res ->> 'sent' = 'chat'
     and screening_v2.whatsapp_tap_offerable(p_thread_id, p_now)
     and not exists (select 1 from screening_v2.whatsapp_messages m
                      where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat_tap'
                        and m.created_at > p_now - make_interval(mins => screening_v2.whatsapp_tap_offer_gap_minutes())) then
    select m.id into v_msg from screening_v2.whatsapp_messages m
     where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'chat'
       and m.status = 'queued' and m.created_at = p_now
     order by m.id
     limit 1;
    if v_msg is not null then
      update screening_v2.whatsapp_messages set reply_code = 'chat_tap' where id = v_msg;
      return v_res || jsonb_build_object('tap', true);
    end if;
  end if;
  return v_res || jsonb_build_object('tap', false);
end;
$$;

-- For a claimed (`sending`) warm notice: may it go with the tap template? With p_template_ready and the
-- switch on, it is marked variant 'tap' (idempotent) -> 'tap'. A row already marked answers 'tap'
-- whatever the switch (the decision was taken; the template may be on its way). Else 'plain'.
create or replace function screening_v2.whatsapp_tap_choose(
  p_message_id uuid, p_template_ready boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_m screening_v2.whatsapp_messages%rowtype;
begin
  select * into v_m from screening_v2.whatsapp_messages where id = p_message_id for update;
  if not found or v_m.purpose <> 'warm_notice' then
    return 'not_found';
  end if;
  if v_m.variant = 'tap' then
    return 'tap';
  end if;
  if v_m.status = 'sending' and coalesce(p_template_ready, false) and screening_v2.whatsapp_tap_on() then
    update screening_v2.whatsapp_messages set variant = 'tap' where id = v_m.id;
    return 'tap';
  end if;
  return 'plain';
end;
$$;

-- The owner's switch, as set_whatsapp_lexy_switch: compare-and-set on version, one audit row 'tap'.
-- p_wait_minutes null keeps the wait; outside 10..480 -> invalid_request. Turning it on stamps
-- tap_first_on_at and ever_on_at (N5: global and never cleared, so the gate's never-on shortcut cannot
-- hide a tap; it only matters on a database where WhatsApp was never switched on).
create or replace function screening_v2.set_whatsapp_tap_switch(
  p_on boolean, p_wait_minutes integer, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_on is null or p_now is null or not isfinite(p_now)
     or (p_wait_minutes is not null and p_wait_minutes not between 10 and 480) then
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
     set tap_on = p_on,
         tap_wait_minutes = coalesce(p_wait_minutes, tap_wait_minutes),
         tap_first_on_at = case when p_on then coalesce(tap_first_on_at, p_now) else tap_first_on_at end,
         ever_on_at = case when p_on then coalesce(ever_on_at, p_now) else ever_on_at end,
         version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'tap', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- The switch and today's counts (codes and numbers only). taps: every tap of the IST day;
-- dialled_2min: threads whose newest stamped tap of the day was followed by an attempt within 120 s
-- (attempt creation = admission; ring time is not stored); missed / lapsed: the follow-ups sent today.
create or replace function screening_v2.whatsapp_tap_overview(p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl   screening_v2.whatsapp_control%rowtype;
  v_today date;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  return jsonb_build_object(
    'status', 'ok',
    'tap_on', coalesce(v_ctl.tap_on, false),
    'tap_wait_minutes', coalesce(v_ctl.tap_wait_minutes, 120),
    'version', v_ctl.version,
    'today', jsonb_build_object(
      'taps', coalesce((select sum(t.tap_count_day) from screening_v2.whatsapp_threads t
                         where t.tap_day = v_today), 0),
      'dialled_2min', (select count(*) from screening_v2.whatsapp_threads t
                        where t.tap_at is not null
                          and screening_v2.phone_ist_date(t.tap_at) = v_today
                          and exists (select 1 from screening_v2.phone_call_attempts a
                                       where a.engagement_id = t.tap_engagement_id
                                         and a.created_at >= t.tap_at
                                         and a.created_at <= t.tap_at + interval '120 seconds')),
      'missed', (select count(*) from screening_v2.whatsapp_messages m
                  where m.ist_date = v_today and m.purpose = 'reply' and m.reply_code = 'tap_missed'),
      'lapsed', (select count(*) from screening_v2.whatsapp_messages m
                  where m.ist_date = v_today and m.purpose = 'reply' and m.reply_code = 'tap_lapsed')));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. Re-declared functions: the newest earlier body byte for byte plus marked 0230 hunks.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- whatsapp_wait_until: 0216, byte for byte, plus one 0230 hunk (wait).
create or replace function screening_v2.whatsapp_wait_until(p_engagement_id uuid, p_now timestamptz)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case when (n).status in ('sent', 'delivered', 'read')
              -- ▼ 0230 tap wait
              -- a notice sent with the tap template waits until its automatic call (challenge X3)
                   and (n).variant = 'tap'
              then screening_v2.whatsapp_tap_auto_at((n).sent_at)
              when (n).status in ('sent', 'delivered', 'read')
              -- ▲ 0230 tap wait
              then (n).sent_at + make_interval(mins => screening_v2.whatsapp_wait_minutes()) end
    from (select screening_v2.whatsapp_governing_notice(p_engagement_id, p_now) as n) x;
$$;

-- phone_whatsapp_gate: 0216, byte for byte, plus two 0230 hunks (declare, warm).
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

-- whatsapp_plan: 0216, byte for byte, plus two 0230 hunks (flight, stale).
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

-- whatsapp_apply_action: 0222, byte for byte, plus one 0230 hunk (dispatch).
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
  perform screening_v2.whatsapp_queue_reply(
    v_thr.id, case when v_open and v_action <> 'ambiguous' then 'fallback_buttons' else 'fallback' end, p_now);
  return 'fallback';
end;
$$;

-- whatsapp_record_inbound: 0222, byte for byte, plus one 0230 hunk (map).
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
    v_done := screening_v2.whatsapp_apply_action(
      v_thr, v_action, case when v_kind = 'button' then 'button' else 'text' end,
      v_at, v_paused, p_chat_enabled, p_now);
    v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
  end loop;
  return jsonb_build_object('status', 'ok', 'received', v_received, 'duplicates', v_dupes,
                            'matched', v_matched, 'actions', v_actions);
end;
$$;

comment on function screening_v2.whatsapp_tap_press(uuid, timestamptz) is
  '0230 "Call me now": decides one tap with 0214''s Call now ladder, keyed on the WhatsApp thread: '
  'stamps the newest cycle only while the due read would offer it (moving an awaiting_retry cycle '
  'forward first, one ledger row), else answers why not. Thread, then the phone lane''s lock order. Codes only.';
comment on function screening_v2.whatsapp_tap_apply(uuid, text, text, timestamptz, boolean, boolean, timestamptz) is
  '0230 "Call me now": one tap from whatsapp_apply_action (switch on only): today''s Yes on an open cold '
  'question, the newest word clears a confirmation or deferral, the press, one reply code. Codes only.';
comment on function screening_v2.list_phone_wa_tap_due(timestamptz, integer, integer, boolean) is
  '0230 "Call me now": at most 5 eligible cycles with an honoured tap that the due read would offer '
  '(phone_due_row_dialable, not sibling-blocked), first tapped first. Read only; list_phone_due''s '
  'columns; no number.';
comment on function screening_v2.whatsapp_tap_followups(timestamptz, integer) is
  '0230 "Call me now": once per stamped tap, "Sorry I missed you" or "couldn''t call you just now" with '
  'the button (inside the 24-hour window), or nothing when the call reached the person.';
comment on function screening_v2.whatsapp_chat_settle_tap(uuid, timestamptz, text, text, text, timestamptz) is
  '0230 "Call me now" (R-1): the chat''s offer; whatsapp_chat_settle plus the button at most once per '
  'whatsapp_tap_offer_gap_minutes() per thread.';
comment on function screening_v2.set_whatsapp_tap_switch(boolean, integer, integer, uuid, timestamptz) is
  '0230 "Call me now": the owner''s switch and the no-tap wait (10..480 minutes); version checked, audited. '
  'FX-8: the API env flag WHATSAPP_TAP_ENABLED is the deploy arm, this switch the runtime switch. Turn the '
  'env on first and this on second; turn this off first. tap_on true with the env unset is half on (taps '
  'stamped, no urgent read, no follow-ups): the sender logs whatsapp_tap_half_on, and the staff switch '
  'route (next PR) refuses to set it while the API is not armed.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges (X5): 0222's loop, extended to the two 0230 functions outside the whatsapp_ prefix, so
-- every WhatsApp function (the new ones included) is revoked from public, anon and authenticated and
-- executable by service_role only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch',
                                                          'set_whatsapp_lexy_switch', 'set_whatsapp_tap_switch',
                                                          'list_phone_wa_tap_due'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
