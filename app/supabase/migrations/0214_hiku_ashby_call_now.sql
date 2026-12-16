-- =====================================================================
-- 0214: Ashby partner API: "Call now (Christy)", a manual dial trigger.
--
-- WHY. Owner, 2026-12-16: "also please build a manual dial trigger option
-- as well in the ashby so that the TA can actually make christy trigger a
-- call right away for the candidates they need to get called right away."
-- A second phone assessment type on the HOME connection, "Call now
-- (Christy)". Starting it asks for Christy's call as soon as every existing
-- rule allows: it moves the application's waiting call to the front of the
-- queue. It never dials itself, never makes a fourth dial, never skips the
-- calling window, consent, do-not-call, a valid number, the 3 dials per
-- cycle, the 2 dials per IST day, Guard A or B, the cold / warm routing
-- verdict, the fleet cap or the halt: admit_phone_attempt stays the only
-- door, and every phone function stays byte-identical (N1).
--
-- DARK. Nothing here runs by itself. The API lists and starts the type only
-- with ASHBY_PARTNER_CALL_NOW_ENABLED (and the partner switch); off, no
-- function of this file is called and the due loop makes exactly today's
-- calls. No type has call_now = true until an operator adds one.
--
-- WHAT THIS FILE DOES:
--   1. phone_engagements.call_now_at (nullable, no default: a metadata-only
--      add): the stamp. partner_assessments: call_now, call_now_requested_at,
--      call_now_day (the IST day the request is for), call_now_outcome
--      (closed list). The type check 0213 reserved (`not call_now`) becomes
--      `not call_now or product = 'phone'`; 0213's unique index on
--      (connection_id, call_now) then allows one active ordinary phone type
--      and one active Call now type per connection.
--   2. Helpers: partner_call_now_day, partner_call_now_open,
--      partner_call_now_requests, partner_call_now_clear.
--   3. partner_press_call_now: decides one request. It answers `stamped`
--      (the newest cycle is eligible, calling hours are open, and
--      phone_due_row_dialable is true once next_eligible_at is taken as now:
--      call_now_at is set and next_eligible_at brought forward), a `waiting_*`
--      reason, a final `refused_*` reason, `called` (an attempt was created
--      after the request), `lapsed` (the IST day's calling hours ended with
--      no call) or `closed` (the assessment closed). A cycle waiting to retry
--      a missed call (`awaiting_retry`) that passes every check is first
--      brought forward to `eligible` (N15): the one state change this file
--      makes, the #27b edge apply_phone_event takes, with one ledger row.
--      It never creates an engagement, an appointment, a cycle or an attempt.
--   4. partner_reconcile_call_now: every 60 s (API, call-now switch on
--      only): presses every open request again, first requested first.
--   5. list_phone_call_now_due: the urgent read the due loop makes between
--      two dials: at most 5 eligible rows with an honoured stamp (30 min, the
--      partner row open, its request stamped and unanswered), each passing
--      phone_due_row_dialable AND not phone_due_sibling_blocked, ordered by
--      the partner row's call_now_requested_at, then its id (N4, N7).
--   6. Re-declared with marked hunks (`-- ▼ 0214 <tag>` ... `-- ▲ 0214
--      <tag>`); stripping them gives 0213's body byte for byte (pinned by
--      ashby-partner-call-now-migration.test.ts):
--        partner_start_phone_assessment (one request per application, the
--          100 a day cap, the request on the new row);
--        partner_stop_phone (a cancel stops Christy only when no other open
--          phone assessment of the application is left, N10);
--        partner_cancel_phone_assessment (a Call now cancel drops its request
--          and clears its stamp first, N10);
--        partner_assessment_view (the request, for the Ashby sentences).
--
-- LOCKS. As 0213: the partner row is always locked BEFORE any phone lock,
-- and no phone function locks a partner row. The press and the clear then
-- take the phone lane's order: advisory 'ashby_phone_engagement' on the
-- link, the link row, the newest engagement row. Before any phone lock the
-- press reads the newest engagement without locks, and a cycle in a call
-- answers `waiting_in_call` at once (never queued behind a live call).
--
-- THE STAMP AND THE TRIGGERS. Writing call_now_at / next_eligible_at with
-- the state unchanged (an eligible cycle): trg_phone_engagement_transition (BEFORE UPDATE, 0042)
-- returns the row unchanged for a same-state update and does not touch
-- updated_at; trg_candidate_list_dirty_upd (AFTER UPDATE, 0188) fires only
-- when candidate_id, cycle_number, created_at, state or state_reason
-- change, so it does not fire. updated_at and version are not written, so
-- the ordinary due order (updated_at ascending) is unchanged. A retry brought
-- forward (N15) is a real transition and is written as #27b writes it:
-- updated_at = now and version + 1, so the dirty trigger fires as it does
-- for the retry sweep.
--
-- Forward-only, re-runnable (if not exists / drop constraint if exists then
-- add not valid and validate / create or replace). No index dropped, no
-- `drop not null`, no trigger, no foreign key, no phone function replaced.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Columns and checks
-- ═══════════════════════════════════════════════════════════════════════

alter table screening_v2.phone_engagements
  add column if not exists call_now_at timestamptz;

comment on column screening_v2.phone_engagements.call_now_at is
  'Call now (0214): when a Call now request last stamped this cycle as ready to dial. Honoured by '
  'list_phone_call_now_due for 30 minutes while its partner request is open and unanswered. Never '
  'read by list_phone_due, phone_due_row_dialable or admit_phone_attempt.';

alter table screening_v2.partner_assessments
  add column if not exists call_now boolean not null default false,
  add column if not exists call_now_requested_at timestamptz,
  add column if not exists call_now_day date,
  add column if not exists call_now_outcome text;

alter table screening_v2.partner_assessments
  drop constraint if exists chk_partner_assessments_call_now;
alter table screening_v2.partner_assessments
  add constraint chk_partner_assessments_call_now check (
    case when call_now
         then product = 'phone' and channel = 'phone'
              and call_now_requested_at is not null and call_now_day is not null
         else call_now_requested_at is null and call_now_day is null and call_now_outcome is null
    end) not valid;
alter table screening_v2.partner_assessments
  validate constraint chk_partner_assessments_call_now;

alter table screening_v2.partner_assessments
  drop constraint if exists chk_partner_assessments_call_now_outcome;
alter table screening_v2.partner_assessments
  add constraint chk_partner_assessments_call_now_outcome check (
    call_now_outcome is null or call_now_outcome in (
      'stamped',
      'waiting_not_imported', 'waiting_stage', 'waiting_prereqs', 'waiting_window',
      'waiting_cold_off', 'waiting_warm_off', 'waiting_no_agent', 'waiting_job_paused',
      'waiting_in_call', 'waiting_retry', 'waiting_not_dialable',
      'refused_booked', 'refused_finished', 'refused_three_calls', 'refused_two_today',
      'refused_called_today', 'refused_do_not_call', 'refused_no_number', 'refused_closed',
      'refused_stage_conflict',
      'called', 'lapsed', 'cancelled', 'closed')) not valid;
alter table screening_v2.partner_assessments
  validate constraint chk_partner_assessments_call_now_outcome;

-- 0213 reserved the column with `not call_now`; a Call now type is a phone type.
alter table screening_v2.partner_assessment_types
  drop constraint if exists chk_partner_assessment_types_call_now;
alter table screening_v2.partner_assessment_types
  add constraint chk_partner_assessment_types_call_now check (not call_now or product = 'phone') not valid;
alter table screening_v2.partner_assessment_types
  validate constraint chk_partner_assessment_types_call_now;

-- The open requests, first requested first: the reconcile's scan and the urgent read's driver.
create index if not exists idx_partner_assessments_call_now_open
  on screening_v2.partner_assessments (call_now_requested_at, id)
  where call_now and (call_now_outcome is null or call_now_outcome = 'stamped' or call_now_outcome like 'waiting\_%');

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Helpers
-- ═══════════════════════════════════════════════════════════════════════

-- The IST day a request made at p_now is for: today while calling hours are open, else the day they
-- open next (before 09:00 that is today, after 21:00 tomorrow).
create or replace function screening_v2.partner_call_now_day(p_now timestamptz)
returns date
language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select case when screening_v2.phone_ist_window_open(p_now)
              then screening_v2.phone_ist_date(p_now)
              else screening_v2.phone_ist_date(screening_v2.phone_next_window_open(p_now)) end
$$;

-- An open request: not decided yet, stamped, or waiting. Every other outcome is final.
create or replace function screening_v2.partner_call_now_open(p_outcome text)
returns boolean
language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select p_outcome is null or p_outcome = 'stamped' or p_outcome like 'waiting\_%'
$$;

-- Requests made on this connection on p_now's IST day (a re-armed request counts once).
create or replace function screening_v2.partner_call_now_requests(p_connection_id uuid, p_now timestamptz)
returns integer
language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select count(*)::integer
    from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.call_now
     and a.call_now_requested_at >= (date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
$$;

-- Clears the stamp of every cycle of one application that is not in a call, in the phone lane's lock
-- order (advisory, link, engagements). The caller holds its partner row lock already. A cycle in a
-- call keeps its stamp: the urgent read never returns it (not eligible, and an attempt now follows the
-- request). Returns how many cycles were cleared.
create or replace function screening_v2.partner_call_now_clear(p_external_application_id text)
returns integer
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_link_id uuid;
  v_rows    integer := 0;
begin
  select l.id into v_link_id from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_external_application_id;
  if v_link_id is null or not exists (select 1 from screening_v2.phone_engagements e
                                       where e.application_link_id = v_link_id and e.call_now_at is not null) then
    return 0;
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text));
  perform 1 from screening_v2.ashby_application_links where id = v_link_id for update;
  update screening_v2.phone_engagements
     set call_now_at = null
   where application_link_id = v_link_id
     and call_now_at is not null
     and state not in ('dialing', 'in_call', 'reconnecting');
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_press_call_now: decide one Call now request
-- ═══════════════════════════════════════════════════════════════════════
-- Locks: the partner row; then, unless the newest cycle is in a call (read without locks), the phone
-- lane's order. First match:
--   not a Call now phone row of this connection                   -> not_found
--   the request already decided (final outcome)                   -> {status: final, outcome}
--   an attempt created at or after the request                    -> called
--   the assessment closed                                         -> closed
--   the request's IST day is over (calling hours ended)           -> lapsed
--   not imported                                                  -> waiting_not_imported
--   the newest cycle in a call (unlocked read, then locked)       -> waiting_in_call
--   no cycle (not in Hello Christy or New Lead)                    -> waiting_stage
--   the application closed                                        -> refused_closed
--   the newest cycle ended                                        -> refused_three_calls (no answer) |
--                                                                    refused_do_not_call (declined) |
--                                                                    refused_no_number (wrong number) |
--                                                                    refused_finished
--   a booked call (scheduled, or a live appointment)              -> refused_booked
--   pending_prereqs                                               -> waiting_prereqs
--   eligible or awaiting_retry (N15):
--             do-not-call (line or person)                        -> refused_do_not_call
--             no valid number                                     -> refused_no_number
--             3 dials reached (0199) or no-answer budget used     -> refused_three_calls
--             job mapping not enabled                             -> waiting_job_paused
--             routing verdict: stage_conflict                     -> refused_stage_conflict
--                              lane_off                           -> waiting_cold_off | waiting_warm_off
--                              lane_no_agent, lane_agent_type     -> waiting_no_agent
--             import not ready, consent, consent template         -> waiting_prereqs
--             calling hours closed                                -> waiting_window
--             2 dials today on this cycle                         -> refused_two_today
--             a call in progress for this person or line          -> waiting_in_call
--             a cold dial today on another application (Guard B)  -> refused_called_today
--             else, for an awaiting_retry cycle only (N15): the retry is brought forward. One
--             guarded update (awaiting_retry -> eligible, the edge the transition guard allows and
--             apply_phone_event takes on #27b) writing exactly what #27b writes: state, state_reason
--             ('call_now'), version + 1, updated_at (no session detach, next_eligible_at kept, no
--             budget); and ONE applied ledger row, written as partner_stop_phone writes its own
--             (source internal, 'call_now:<engagement>:<latest attempt>', engagement.call_now_retry).
--             Then, for both states, STAMP: call_now_at = p_now (kept when under 10 minutes old),
--             next_eligible_at brought forward to p_now when later; then phone_due_row_dialable must
--             be true, else the stamp, the move and the ledger row are undone
--                                                                 -> stamped | waiting_not_dialable
--                                                                    (waiting_retry for a retry)
--             A sweep that runs after a move finds no awaiting_retry row; a press after a sweep's
--             move finds an eligible row. admit_phone_attempt still refuses a third dial in a day
--             and a fourth in a cycle.
-- Any outcome but stamped clears the application's stamp (partner_call_now_clear). A changed
-- outcome is stored and queues ONE ashby-partner-update job. {status: ok, outcome, changed}.

create or replace function screening_v2.partner_press_call_now(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link_id uuid;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
  v_cand    screening_v2.candidates%rowtype;
  v_out     text;
  v_verdict text;
  v_max     integer;
  v_changed boolean;
  v_retry   boolean;
  v_last    uuid;
  v_ledger  uuid;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' or not v_a.call_now then
    return jsonb_build_object('status', 'not_found');
  end if;
  if not screening_v2.partner_call_now_open(v_a.call_now_outcome) then
    return jsonb_build_object('status', 'final', 'outcome', v_a.call_now_outcome);
  end if;

  -- Unlocked read: the link id only; its row is locked after the advisory lock, in the lane's order.
  select l.id into v_link_id from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;

  if v_link_id is not null and exists (
       select 1 from screening_v2.phone_engagements e
         join screening_v2.phone_call_attempts x on x.engagement_id = e.id
        where e.application_link_id = v_link_id
          and x.created_at >= v_a.call_now_requested_at) then
    v_out := 'called';
  elsif v_a.state not in ('starting', 'active') then
    v_out := 'closed';
  elsif screening_v2.partner_call_now_day(p_now) > v_a.call_now_day then
    v_out := 'lapsed';
  elsif v_link_id is null then
    v_out := 'waiting_not_imported';
  else
    select e.* into v_peek from screening_v2.phone_engagements e
     where e.application_link_id = v_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_peek.id is not null and v_peek.terminal_at is null
       and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
      v_out := 'waiting_in_call';
    else
      perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text));
      select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
      select * into v_eng from screening_v2.phone_engagements e
       where e.application_link_id = v_link_id
       order by e.cycle_number desc, e.created_at desc, e.id desc
       limit 1
       for update;
      if v_eng.id is not null then
        select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
      end if;
      v_max := screening_v2.phone_max_dials_per_cycle();

      if v_eng.id is null then
        v_out := 'waiting_stage';
      elsif v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
        v_out := 'refused_closed';
      elsif v_eng.terminal_at is not null then
        v_out := case v_eng.state when 'abandoned_no_answer' then 'refused_three_calls'
                                  when 'opted_out' then 'refused_do_not_call'
                                  when 'wrong_number' then 'refused_no_number'
                                  else 'refused_finished' end;
      elsif v_eng.state in ('dialing', 'in_call', 'reconnecting') then
        v_out := 'waiting_in_call';
      elsif v_eng.state = 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments ap
               where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')) then
        v_out := 'refused_booked';
      elsif v_eng.state not in ('eligible', 'awaiting_retry') then
        v_out := 'waiting_prereqs';
      elsif exists (select 1 from screening_v2.phone_suppressions s1
                     where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
         or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
        v_out := 'refused_do_not_call';
      elsif not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 is null
         or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
        v_out := 'refused_no_number';
      elsif (v_max is not null and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
             and not screening_v2.phone_engagement_callback_owed(v_eng.id))
         or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
        v_out := 'refused_three_calls';
      elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                         where m.id = v_link.job_mapping_id and m.status = 'enabled') then
        v_out := 'waiting_job_paused';
      else
        v_verdict := screening_v2.phone_route_verdict(v_eng.id, 'initial', p_now);
        if v_verdict = 'stage_conflict' then
          v_out := 'refused_stage_conflict';
        elsif v_verdict = 'lane_off' then
          v_out := case screening_v2.phone_route_link_lane(v_link.id, p_now)
                     when 'cold' then 'waiting_cold_off' else 'waiting_warm_off' end;
        elsif v_verdict <> 'ok' then
          v_out := 'waiting_no_agent';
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
          v_out := 'waiting_prereqs';
        elsif not screening_v2.phone_ist_window_open(p_now) then
          v_out := 'waiting_window';
        elsif (select count(*) from screening_v2.phone_call_attempts a
                where a.engagement_id = v_eng.id
                  and a.ist_date = screening_v2.phone_ist_date(p_now)
                  and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                  and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) >= 2 then
          v_out := 'refused_two_today';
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
          v_out := 'waiting_in_call';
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
          v_out := 'refused_called_today';
        else
          -- The stamp, then the due read's own test on the stamped row. A row the due read would
          -- not offer is never stamped: the subtransaction is undone (with the retry's move).
          v_retry := v_eng.state = 'awaiting_retry';
          begin
            if v_retry then
              -- N15: bring the no-answer retry forward, exactly as apply_phone_event's #27b moves it.
              select a.id into v_last from screening_v2.phone_call_attempts a
               where a.engagement_id = v_eng.id
               order by a.admitted_at desc, a.attempt_seq desc
               limit 1;
              insert into screening_v2.phone_call_events
                (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
                 received_at, applied, ignored_reason, metadata, created_at)
              values
                ('internal', 'call_now:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'call_now', 'site', 'partner_call_now'),
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                raise exception using errcode = 'PCN01', message = 'call now: retry already brought forward once';
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                raise exception using errcode = 'PCN01', message = 'call now: the retry moved meanwhile';
              end if;
            end if;
            update screening_v2.phone_engagements
               set call_now_at = case when call_now_at is not null and call_now_at <= p_now
                                           and call_now_at > p_now - interval '10 minutes'
                                      then call_now_at else p_now end,
                   next_eligible_at = case when next_eligible_at > p_now then p_now else next_eligible_at end
             where id = v_eng.id
               -- Written only when something changes (a fresh stamp, a renewal, a later try).
               and (call_now_at is null or call_now_at > p_now
                    or call_now_at <= p_now - interval '10 minutes' or next_eligible_at > p_now);
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              raise exception using errcode = 'PCN01', message = 'call now: not dialable';
            end if;
            v_out := 'stamped';
          exception
            when sqlstate 'PCN01' then
              v_out := case when v_retry then 'waiting_retry' else 'waiting_not_dialable' end;
          end;
        end if;
      end if;
    end if;
  end if;

  if v_out <> 'stamped' and v_out <> 'waiting_in_call' and v_link_id is not null then
    perform screening_v2.partner_call_now_clear(v_a.external_application_id);
  end if;

  v_changed := v_a.call_now_outcome is distinct from v_out;
  if v_changed then
    update screening_v2.partner_assessments set call_now_outcome = v_out, updated_at = p_now where id = v_a.id;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_a.id),
            'ashby-partner:update:' || v_a.id::text, 8)
    on conflict do nothing;
  end if;
  return jsonb_build_object('status', 'ok', 'outcome', v_out, 'changed', v_changed);
end;
$$;

comment on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz) is
  'Ashby partner API, Call now (0214): decides one request. Stamps the application''s eligible '
  'cycle only while the due read would offer it, bringing an awaiting_retry cycle forward to eligible '
  'first (N15: the #27b edge, one ledger row); never a dial, a cycle or an appointment. Or answers why '
  'not. Partner row, then the phone lane''s lock order. Codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_reconcile_call_now: every 60 s (call-now switch on only)
-- ═══════════════════════════════════════════════════════════════════════
-- Every open request, first requested first, rows another session holds skipped: pressed again
-- (renews a stamp, marks called / lapsed / closed, or says what it waits for). Counts only.

create or replace function screening_v2.partner_reconcile_call_now(
  p_now   timestamptz default now(),
  p_limit integer default 200
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       record;
  v_r       jsonb;
  v_scanned integer := 0;
  v_stamped integer := 0;
  v_changed integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_a in
    select a.id, a.connection_id
      from screening_v2.partner_assessments a
     where a.call_now
       and (a.call_now_outcome is null or a.call_now_outcome = 'stamped' or a.call_now_outcome like 'waiting\_%')
     order by a.call_now_requested_at, a.id
     limit p_limit
     for update skip locked
  loop
    v_scanned := v_scanned + 1;
    v_r := screening_v2.partner_press_call_now(v_a.connection_id, v_a.id, p_now);
    if v_r ->> 'outcome' = 'stamped' then v_stamped := v_stamped + 1; end if;
    if (v_r ->> 'changed')::boolean is true then v_changed := v_changed + 1; end if;
  end loop;
  return jsonb_build_object('status', 'ok', 'scanned', v_scanned, 'stamped', v_stamped, 'changed', v_changed);
end;
$$;

comment on function screening_v2.partner_reconcile_call_now(timestamptz, integer) is
  'Ashby partner API, Call now (0214): presses every open request again, first requested first, '
  'skipping rows another session holds. Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 5. list_phone_call_now_due: the urgent read (due loop, between two dials)
-- ═══════════════════════════════════════════════════════════════════════
-- list_phone_due's columns. At most 5 rows (whatever p_limit), only `eligible` cycles whose stamp is
-- honoured: under 30 minutes old, its Call now assessment open with its request `stamped` and no
-- attempt created since the request; due by the clock; the phone_parsing hold as list_phone_due
-- applies it; calling hours open; passing phone_due_row_dialable AND not phone_due_sibling_blocked
-- (the same arguments as the due read). An undialable row is never returned, so it never holds a
-- place. First requested first (N4).

create or replace function screening_v2.list_phone_call_now_due(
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
    from screening_v2.partner_assessments a
    join screening_v2.ashby_application_links l
      on l.provider = 'ashby' and l.external_application_id = a.external_application_id
    join screening_v2.phone_engagements e on e.application_link_id = l.id
   where a.call_now
     and a.call_now_outcome = 'stamped'
     and a.state in ('starting', 'active')
     and screening_v2.phone_ist_window_open(p_now)
     and e.terminal_at is null
     and e.state = 'eligible'
     and e.call_now_at is not null
     and e.call_now_at <= p_now
     and e.call_now_at > p_now - interval '30 minutes'
     and (e.next_eligible_at is null or e.next_eligible_at <= p_now)
     and (coalesce(p_exclude_phone_parsing, false) is false or l.intake_type <> 'phone_parsing')
     and not exists (select 1 from screening_v2.phone_call_attempts x
                      where x.engagement_id = e.id and x.created_at >= a.call_now_requested_at)
     and screening_v2.phone_due_row_dialable(e.id, p_now)
     and not screening_v2.phone_due_sibling_blocked(e.id, p_now, p_reconnect_backoff_seconds,
                                                    p_exclude_phone_parsing)
   order by a.call_now_requested_at, a.id
   limit greatest(1, least(coalesce(p_limit, 5), 5));
$$;

comment on function screening_v2.list_phone_call_now_due(timestamptz, integer, integer, boolean) is
  'Call now (0214): at most 5 eligible cycles with an honoured stamp that the due read would offer '
  '(phone_due_row_dialable, not sibling-blocked), first requested first. Read only; list_phone_due''s '
  'columns; no number.';

-- ═══════════════════════════════════════════════════════════════════════
-- 6. Re-declared partner functions (0213 + marked 0214 hunks)
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.partner_start_phone_assessment(
  p_connection_id            uuid,
  p_assessment_type_id       uuid,
  p_external_application_id  text,
  p_external_candidate_id    text,
  p_external_job_id          text,
  p_job_name                 text,
  p_request_digest           text,
  p_now                      timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_conn       screening_v2.partner_connections%rowtype;
  v_type       screening_v2.partner_assessment_types%rowtype;
  v_live       screening_v2.partner_assessments%rowtype;
  v_link       screening_v2.ashby_application_links%rowtype;
  v_day_start  timestamptz;
  v_started    integer;
  v_assessment uuid := gen_random_uuid();
begin
  if p_connection_id is null or p_assessment_type_id is null or p_now is null or not isfinite(p_now)
     or p_external_application_id is null or length(p_external_application_id) not between 1 and 256
     or p_external_candidate_id is null or length(p_external_candidate_id) not between 1 and 256
     or p_external_job_id is null or length(p_external_job_id) not between 1 and 256
     or (p_job_name is not null and length(p_job_name) > 200)
     or p_request_digest is null or p_request_digest !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_conn from screening_v2.partner_connections where id = p_connection_id for update;
  if not found or v_conn.status not in ('sandbox', 'active') then
    return jsonb_build_object('status', 'connection_inactive');
  end if;
  select * into v_type from screening_v2.partner_assessment_types
   where id = p_assessment_type_id and connection_id = p_connection_id;
  if not found or not v_conn.is_home or not v_type.active or v_type.product <> 'phone'
     or not ('phone' = any(v_conn.products)) then
    return jsonb_build_object('status', 'type_unavailable');
  end if;

  select * into v_link from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_external_application_id;

  select * into v_live from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.external_application_id = p_external_application_id
     and a.assessment_type_id = p_assessment_type_id
     and a.state in ('starting', 'active');
  if found then
    -- ▼ 0214 call now repeat
    -- N11: a Call now type keeps ONE request per application. A repeated start answers with the live
    -- row: an open request keeps the time of the first press; an ended one (called, lapsed, refused)
    -- is asked again from now, within the 100 requests a day.
    if v_type.call_now then
      if not screening_v2.partner_call_now_open(v_live.call_now_outcome) then
        if screening_v2.partner_call_now_requests(p_connection_id, p_now) >= 100 then
          return jsonb_build_object('status', 'call_now_cap_reached');
        end if;
        update screening_v2.partner_assessments
           set call_now_requested_at = p_now, call_now_day = screening_v2.partner_call_now_day(p_now),
               call_now_outcome = null, updated_at = p_now
         where id = v_live.id;
      end if;
      return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id,
                                'attached', v_link.id is not null);
    end if;
    -- ▲ 0214 call now repeat
    if v_live.request_digest = p_request_digest and v_live.created_at > p_now - interval '10 minutes' then
      return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id,
                                'attached', v_link.id is not null);
    end if;
    return jsonb_build_object('status', 'already_assessing');
  end if;

  if v_link.id is null then
    if not exists (select 1 from screening_v2.ashby_job_mappings m
                    where m.provider = 'ashby' and m.external_job_id = p_external_job_id
                      and m.mapping_kind = 'screening' and m.screening_mode = 'phone_primary'
                      and m.status = 'enabled' and m.archived_at is null) then
      return jsonb_build_object('status', 'phone_job_not_set_up');
    end if;
  elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                     where m.id = v_link.job_mapping_id and m.mapping_kind = 'screening'
                       and ((m.screening_mode = 'phone_primary' and m.status = 'enabled' and m.archived_at is null)
                            or exists (select 1 from screening_v2.phone_engagements e
                                        where e.application_link_id = v_link.id))) then
    return jsonb_build_object('status', 'phone_job_not_set_up');
  end if;

  if v_link.candidate_id is not null and exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = v_link.candidate_id
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')) then
    return jsonb_build_object('status', 'dsar_hold');
  end if;

  v_day_start := date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  select count(*) into v_started from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id and a.created_at >= v_day_start and a.product = 'phone';
  if v_started >= 2000 then
    return jsonb_build_object('status', 'daily_cap_reached');
  end if;
  -- ▼ 0214 call now cap
  -- N11: at most 100 Call now requests per connection per IST day.
  if v_type.call_now and screening_v2.partner_call_now_requests(p_connection_id, p_now) >= 100 then
    return jsonb_build_object('status', 'call_now_cap_reached');
  end if;
  -- ▲ 0214 call now cap

  begin
    insert into screening_v2.partner_assessments (
      id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id,
      external_job_id, job_name, request_digest, candidate_id, application_link_id, state, channel,
      origin, created_at, updated_at)
    values (
      v_assessment, p_connection_id, p_assessment_type_id, 'phone', p_external_application_id,
      p_external_candidate_id, p_external_job_id, p_job_name, p_request_digest, v_link.candidate_id,
      v_link.id, 'active', 'phone', 'home_link', p_now, p_now);
  exception
    when unique_violation then
      -- Defensive: the connection lock and the live read above make this unreachable.
      return jsonb_build_object('status', 'already_assessing');
  end;

  -- ▼ 0214 call now request
  -- A Call now row carries its request: pressed now, for the IST day whose calling hours are open
  -- now or open next. partner_press_call_now (called by the API right after this answer, then by
  -- partner_reconcile_call_now) decides what happens to it.
  if v_type.call_now then
    update screening_v2.partner_assessments
       set call_now = true, call_now_requested_at = p_now, call_now_day = screening_v2.partner_call_now_day(p_now)
     where id = v_assessment;
  end if;
  -- ▲ 0214 call now request
  update screening_v2.partner_assessments
     set reconcile_digest = encode(sha256(convert_to(
           screening_v2.partner_phone_facts(v_assessment, p_now)::text, 'UTF8')), 'hex')
   where id = v_assessment;

  update screening_v2.partner_assessments
     set phone_stop_pending = false
   where connection_id = p_connection_id
     and external_application_id = p_external_application_id
     and phone_stop_pending
     and id <> v_assessment;

  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_assessment),
          'ashby-partner:update:' || v_assessment::text, 8)
  on conflict do nothing;

  return jsonb_build_object('status', 'ok', 'assessment_id', v_assessment, 'attached', v_link.id is not null);
end;
$$;

comment on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz) is
  'Ashby partner API assessment.start for Christy''s phone screening (home connection only): the '
  'guards under the connection row lock, then the assessment row and one update job. A Call now type '
  '(0214) also records its request (one per application, 100 a day). Never dials, imports or changes '
  'a phone row. Ids and codes only.';

create or replace function screening_v2.partner_stop_phone(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link_id uuid;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' then
    return jsonb_build_object('status', 'not_found');
  end if;
  if not v_a.phone_stop_pending then
    return jsonb_build_object('status', 'nothing_to_stop');
  end if;
  -- ▼ 0214 other open row
  -- N10: two phone types share one engagement. While ANOTHER open phone assessment of the same
  -- application still reports on Christy (the other type), a cancel does not stop her calls: the stop
  -- is dropped, before any phone lock.
  if exists (select 1 from screening_v2.partner_assessments o
              where o.connection_id = v_a.connection_id
                and o.external_application_id = v_a.external_application_id
                and o.product = 'phone'
                and o.id <> v_a.id
                and o.state in ('starting', 'active')) then
    update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
    return jsonb_build_object('status', 'nothing_to_stop');
  end if;
  -- ▲ 0214 other open row

  -- Unlocked read: the link id only; its row is locked after the advisory lock, in the lane's order.
  v_link_id := v_a.application_link_id;
  if v_link_id is null then
    select l.id into v_link_id from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;
  end if;
  if v_link_id is not null then
    -- Unlocked read: a cycle in a call answers pending without waiting on its locks (the same
    -- answer as the locked path below; the reconcile asks again next pass).
    select e.* into v_peek from screening_v2.phone_engagements e
     where e.application_link_id = v_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_peek.id is not null and v_peek.terminal_at is null
       and not (v_peek.cycle_number > 1 and v_peek.created_at > v_a.phone_stop_requested_at)
       and v_peek.state not in ('pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry') then
      return jsonb_build_object('status', 'pending', 'engagement_id', v_peek.id);
    end if;
    -- No 'phone_admission' lock here, on purpose. It is safe only because admission locks this same
    -- link row FOR UPDATE before it admits a call, so a stop and an admission cannot interleave. If
    -- admission ever stops locking the link, this function must take the admission lock as well.
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text));
    select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
    if v_link.id is not null then
      select * into v_eng from screening_v2.phone_engagements e
       where e.application_link_id = v_link.id
       order by e.cycle_number desc, e.created_at desc, e.id desc
       limit 1
       for update;
    end if;
  end if;

  if v_eng.id is null then
    if v_a.phone_stop_requested_at <= p_now - interval '7 days' then
      update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
      return jsonb_build_object('status', 'nothing_to_stop');
    end if;
    return jsonb_build_object('status', 'pending');
  end if;

  if v_eng.terminal_at is not null
     or (v_eng.cycle_number > 1 and v_eng.created_at > v_a.phone_stop_requested_at) then
    update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
    return jsonb_build_object('status', 'nothing_to_stop', 'engagement_id', v_eng.id);
  end if;

  if v_eng.state not in ('pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry') then
    return jsonb_build_object('status', 'pending', 'engagement_id', v_eng.id);
  end if;

  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'cancelled_in_ashby',
         version = version + 1, updated_at = p_now
   where engagement_id = v_eng.id
     and status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'cancelled_in_ashby', terminal_at = p_now,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'partner_stop:' || v_eng.id::text, v_eng.id, null, null,
     'engagement.partner_stopped', p_now, true, null,
     jsonb_build_object('prior_state', v_eng.state, 'reason', 'cancelled_in_ashby', 'site', 'partner_stop'),
     p_now)
  on conflict (source, provider_event_id) do nothing;
  update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
  return jsonb_build_object('status', 'stopped', 'engagement_id', v_eng.id);
end;
$$;

comment on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz) is
  'Ashby partner API, phone: works a pending stop (Ashby cancelled). Dropped while another open phone '
  'assessment of the application is left (0214). A waiting cycle is cancelled (cancelled_in_ashby, live '
  'appointments cancelled, one ledger row); a call in progress is never cut; a re-screen made after '
  'the cancel is never stopped. Phone lane lock order. Ids and codes only.';

create or replace function screening_v2.partner_cancel_phone_assessment(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a    screening_v2.partner_assessments%rowtype;
  v_stop jsonb;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_a.state = 'cancelled' then
    return jsonb_build_object('status', 'cancelled');
  end if;
  if v_a.state in ('completed', 'failed')
     or jsonb_typeof(screening_v2.partner_phone_facts(v_a.id, p_now) -> 'result') = 'object' then
    return jsonb_build_object('status', 'finished');
  end if;

  update screening_v2.partner_assessments
     set state = 'cancelled', cancel_code = 'cancelled_in_ashby',
         phone_stop_pending = true, phone_stop_requested_at = p_now, updated_at = p_now
   where id = v_a.id;
  -- ▼ 0214 call now drop
  -- N10: cancelling a Call now row drops its request and clears its stamp FIRST (partner row already
  -- locked above, then the phone lane's order inside partner_call_now_clear).
  if v_a.call_now then
    if screening_v2.partner_call_now_open(v_a.call_now_outcome) then
      update screening_v2.partner_assessments set call_now_outcome = 'cancelled' where id = v_a.id;
    end if;
    perform screening_v2.partner_call_now_clear(v_a.external_application_id);
  end if;
  -- ▲ 0214 call now drop
  v_stop := screening_v2.partner_stop_phone(p_connection_id, v_a.id, p_now);
  return jsonb_build_object('status', 'cancelled', 'stop', v_stop ->> 'status');
end;
$$;

comment on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz) is
  'Ashby partner API assessment.cancel for phone: settles the assessment cancelled_in_ashby, drops a '
  'Call now request and its stamp (0214), and stops Christy for the application (partner_stop_phone) '
  'in one transaction. Codes only.';

create or replace function screening_v2.partner_assessment_view(
  p_connection_id uuid,
  p_assessment_id uuid
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_conn    screening_v2.partner_connections%rowtype;
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round   screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_mail    jsonb;
  v_verdict jsonb;
  v_blocked timestamptz;
begin
  if p_connection_id is null or p_assessment_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_conn from screening_v2.partner_connections where id = v_a.connection_id;

  select jsonb_build_object('seq', o.seq, 'purpose', o.purpose, 'status', o.status,
                            'failure_code', o.failure_code, 'delivery_event', o.delivery_event,
                            'sent_at', o.sent_at)
    into v_mail
    from screening_v2.partner_mail_outbox o
   where o.assessment_id = v_a.id
   order by o.seq desc limit 1;

  if v_a.channel = 'book' then
    select b.* into v_booking
      from screening_v2.r1_meet_bookings b
     where b.candidate_id = v_a.candidate_id
       and lower(b.ashby_application_id) = lower(v_a.external_application_id)
       and b.created_at >= v_a.created_at
     order by b.created_at desc, b.id desc
     limit 1;
  end if;
  v_round_id := coalesce(v_booking.round_id, v_a.interview_round_id);
  if v_round_id is not null then
    select r.* into v_round from screening_v2.interview_rounds r where r.id = v_round_id;
  end if;
  if v_round.assessment_id is not null then
    select jsonb_build_object(
             'id', s.id, 'recommendation', s.recommendation, 'overall_score', s.overall_score,
             'r1_outcome', s.raw -> 'r1' ->> 'outcome',
             'r1_scored_recommendation', s.raw -> 'r1' ->> 'scored_recommendation',
             'r1_valid', s.raw -> 'r1' -> 'valid',
             'r1_gate_failures', s.raw -> 'r1' -> 'gate' -> 'failures',
             'r1_runs_agree', s.raw -> 'r1' -> 'agreement' -> 'runs_agree',
             'r1_qualifying_turns', s.raw -> 'r1' -> 'administration_quality' -> 'counts' -> 'qualifyingTurns')
      into v_verdict
      from screening_v2.assessments s where s.id = v_round.assessment_id;
  end if;
  select c.decision_use_blocked_at into v_blocked from screening_v2.candidates c where c.id = v_a.candidate_id;

  return jsonb_build_object(
    'status', 'ok',
    'assessment', jsonb_build_object(
      'id', v_a.id, 'state', v_a.state, 'cancel_code', v_a.cancel_code, 'product', v_a.product,
      'channel', v_a.channel, 'origin', v_a.origin, 'candidate_id', v_a.candidate_id,
      'invite_generation', v_a.invite_generation, 'invite_expires_at', v_a.invite_expires_at,
      'interview_round_id', v_round_id, 'booking_id', v_booking.id,
      'ashby_view_code', v_a.ashby_view_code, 'ashby_view_digest', v_a.ashby_view_digest,
      'ashby_sent_at', v_a.ashby_sent_at, 'ashby_failed_at', v_a.ashby_failed_at,
      -- ▼ 0211 view assessment mode
      'created_at', v_a.created_at, 'updated_at', v_a.updated_at, 'invite_mail_by', v_a.invite_mail_by),
      -- ▲ 0211 view assessment mode
    'connection', jsonb_build_object(
      'id', v_conn.id, 'status', v_conn.status, 'is_home', v_conn.is_home,
      'ashby_key_source', v_conn.ashby_key_source, 'ashby_key_status', v_conn.ashby_key_status,
      -- ▼ 0211 view connection mode
      'updates_paused', v_conn.updates_paused, 'invite_mail_by', v_conn.invite_mail_by),
      -- ▲ 0211 view connection mode
    'mail', v_mail,
    'booking', case when v_booking.id is null then null else jsonb_build_object(
      'id', v_booking.id, 'status', v_booking.status, 'reason', v_booking.reason,
      'start_at', v_booking.start_at, 'end_at', v_booking.end_at) end,
    'round', case when v_round.id is null then null else jsonb_build_object(
      'id', v_round.id, 'status', v_round.status, 'attempts_counted', v_round.attempts_counted,
      'attempts_allowed', v_round.attempts_allowed, 'assessment_id', v_round.assessment_id,
      'expires_at', v_round.expires_at) end,
    'verdict', v_verdict,
    -- ▼ 0213 phone facts
    -- A phone row: what the phone lane is doing for it (partner_phone_facts); else null.
    'decision_use_blocked_at', v_blocked,
    -- ▼ 0214 call now
    -- A Call now row: its request (times, outcome), the start of a live booked call of the
    -- application's open cycle, and when calling hours open next; else null. Instants and codes only.
    'call_now', case when v_a.call_now then jsonb_build_object(
      'requested_at', v_a.call_now_requested_at,
      'day', v_a.call_now_day,
      'outcome', v_a.call_now_outcome,
      'call_at', (select min(ap.starts_at)
                    from screening_v2.ashby_application_links l
                    join screening_v2.phone_engagements e on e.application_link_id = l.id
                    join screening_v2.phone_appointments ap on ap.engagement_id = e.id
                   where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id
                     and e.terminal_at is null
                     and ap.status in ('scheduled', 'confirmed')),
      'opens_at', screening_v2.phone_next_window_open(now())) end,
    -- ▲ 0214 call now
    'phone', case when v_a.product = 'phone' then screening_v2.partner_phone_facts(v_a.id, now()) end);
    -- ▲ 0213 phone facts
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 7. Grants: service_role only
-- ═══════════════════════════════════════════════════════════════════════

revoke all on function screening_v2.partner_call_now_day(timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_call_now_day(timestamptz)
  to service_role;
revoke all on function screening_v2.partner_call_now_open(text)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_call_now_open(text)
  to service_role;
revoke all on function screening_v2.partner_call_now_requests(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_call_now_requests(uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_call_now_clear(text)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_call_now_clear(text)
  to service_role;
revoke all on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_reconcile_call_now(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_reconcile_call_now(timestamptz, integer)
  to service_role;
revoke all on function screening_v2.list_phone_call_now_due(timestamptz, integer, integer, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.list_phone_call_now_due(timestamptz, integer, integer, boolean)
  to service_role;
revoke all on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_assessment_view(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_assessment_view(uuid, uuid)
  to service_role;
