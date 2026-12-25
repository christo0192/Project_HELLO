-- =====================================================================
-- 0253 phone call-back line (M064 WP-B, the database half)
--
-- WHY (owner, 2026-12-25). Our caller numbers are marked as spam, so many candidates do not pick up
-- and some call the number back. A call-back now hears a recorded message in Christy's voice that says
-- who called and why: press 1 = the normal dialler calls the person back (every admission rule still
-- applies); press 9, then 9 again = stop calls to that number. No AI agent is on the inbound call and
-- the bot's script does not change.
--
-- WHAT THIS FILE ADDS (functions only; the table phone_inbound_calls and the ttl constant are 0250's):
--   phone_inbound_retention   clears the caller digest and the candidate id of rows older than 30 days,
--                             at most 50 rows per call (called by answer and hangup). Internal.
--   phone_callback_answer     /answer: one row per call (replay-safe), the called line, the greeting
--                             (open / closed / limited) and the press-1 match. A caller is kept only as
--                             a digest, and only when matched; caller_valid is a flag.
--   phone_callback_digits     /digits: one key per step under the row lock. 1 = the ladder below;
--                             9 = confirm; 9 again = suppress_candidate_phone (0094) for every candidate
--                             on that number, all or nothing.
--   phone_callback_press      the press-1 ladder: a copy of whatsapp_tap_press (0230) with marked
--                             changes (-- ▼ 0253 callback <tag> / -- ▲ 0253 callback <tag>; each changed
--                             line keeps its 0230 text in a "-- was: " line). Internal.
--   phone_callback_honoured   a press-1 stamp on this cycle within the ttl and no counted attempt since.
--   list_phone_callback_due   the urgent read of honoured stamps (list_phone_wa_tap_due's shape).
--   phone_callback_hangup     /hangup: end time, clamped bill seconds, the closing outcome.
--   phone_callback_report     counts per IST day and line label; no identifier.
-- No column, argument-stored value or log line holds a phone number: the caller's number is an
-- argument only, compared with candidates.phone_e164 and hashed with sha256_hex.
--
-- INERT AS SHIPPED. Nothing calls these functions until the API's PLIVO_CALLBACK_ENABLED switch is on
-- (routes 503 with no database work while off; no third urgent half). No row is written at apply time.
-- Re-declares no existing function. No body reads the clock: p_now is the only clock. No body has a
-- catch-all exception handler (the 9-then-9 branch is all or nothing: a raise aborts the RPC).
--
-- DEPLOY. Functions only, so no table lock; the lock_timeout below is the M064 house first line. Every
-- function sets search_path only (no other SET clause, no owner change): the migration role is not a
-- superuser. Idempotent: every statement can run twice.
--
-- PRIVILEGES. Every function is revoked from public, anon and authenticated. service_role may execute
-- the six the API calls; phone_callback_press and phone_inbound_retention are internal helpers, called
-- only from the security-definer functions above, so they are revoked from service_role too (0001's
-- default privileges would otherwise hand them to it).
--
-- ROLLBACK. Leave PLIVO_CALLBACK_ENABLED off: nothing calls these functions.
-- =====================================================================

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Retention: identifiers of rows older than 30 days, at most 50 a call.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_inbound_retention(p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_now is null or not isfinite(p_now) then
    return;
  end if;
  update screening_v2.phone_inbound_calls
     set caller_sha256 = null, matched_candidate_id = null, identifiers_cleared_at = p_now, updated_at = p_now
   where id in (select i.id from screening_v2.phone_inbound_calls i
                 where i.created_at < p_now - interval '30 days'
                   and i.identifiers_cleared_at is null
                   and (i.caller_sha256 is not null or i.matched_candidate_id is not null)
                 order by i.created_at
                 limit 50);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. An honoured press-1 stamp on a cycle.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A row stamped for this cycle within phone_callback_ttl_minutes() before p_now, and no attempt
-- created on the cycle since the stamp (an infra_deferred attempt never went out and does not count).
create or replace function screening_v2.phone_callback_honoured(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_inbound_calls i
     where i.callback_engagement_id = p_engagement_id
       and i.outcome = 'stamped'
       and i.callback_at <= p_now
       and i.callback_at > p_now - make_interval(mins => screening_v2.phone_callback_ttl_minutes())
       and not exists (select 1 from screening_v2.phone_call_attempts x
                        where x.engagement_id = p_engagement_id and x.created_at >= i.callback_at
                          and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The press-1 ladder.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- whatsapp_tap_press (0230) keyed on the inbound row instead of the thread. The caller
-- (phone_callback_digits) holds the row lock; then the phone lane's order (advisory
-- 'ashby_phone_engagement' on the link of the engagement matched at /answer, the link, the newest
-- engagement). First match, as 0230:
--   an honoured stamp on the same cycle                                      -> again (nothing written)
--   the newest cycle in a call (unlocked peek)                               -> in_call (nothing written)
--   no cycle; link closed; cycle ended; the caller's digest is not the
--   candidate's number now; do-not-call (line or person); no valid number;
--   3 dials reached or the no-answer budget used                             -> closed
--   the cycle in a call (locked), or a live call on the person or line       -> in_call
--   a booked call                                                            -> booked
--   pending_prereqs; mapping; routing; import; consent                       -> soon
--   calling hours closed                                                     -> out_of_hours
--   2 dials today on this cycle; Guard B                                     -> tomorrow
--   halted, a test gate armed, the fleet's daily cap                         -> soon
--   an eligible cycle held, unless the hold is the WhatsApp gate's own park,
--   a call_now move, or (0253) the hang-up / first-decline hold written
--   today (v_shape); the questions grace (v_grace) always keeps it           -> soon
--   a bound session that is no longer live                                  -> soon
--   else, in one subtransaction: an awaiting_retry cycle is brought forward
--   (one ledger row 'callback:<engagement>:<last attempt>', next_eligible_at
--   = p_now); a park / call_now / v_shape hold is brought to p_now; the row
--   is stamped; then phone_due_row_dialable must hold, else all of it is
--   undone                                                                   -> stamped | soon
-- Every non-stamped outcome writes only phone_inbound_calls.outcome (again and in_call included, by
-- the caller). Press 1 acts only on the cycle of the link of the engagement matched at /answer.
create or replace function screening_v2.phone_callback_press(p_inbound_id uuid, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  -- ▼ 0253 callback row-declare
  -- was:   v_thr     screening_v2.whatsapp_threads%rowtype;
  v_in      screening_v2.phone_inbound_calls%rowtype;
  -- ▲ 0253 callback row-declare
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
  -- ▼ 0253 callback shape-declare
  v_shape   boolean;
  -- ▲ 0253 callback shape-declare
  v_last    uuid;
  v_ledger  uuid;
begin
  -- ▼ 0253 callback input
  -- was:   if p_thread_id is null or p_now is null or not isfinite(p_now) then
  if p_inbound_id is null or p_now is null or not isfinite(p_now) then
  -- ▲ 0253 callback input
    return 'soon';
  end if;
  -- ▼ 0253 callback row
  -- was:   select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  -- was:   if not found or v_thr.lane not in ('warm', 'cold') then
  -- The caller holds this row's lock; the thread lane check has no counterpart here.
  select * into v_in from screening_v2.phone_inbound_calls where id = p_inbound_id;
  if not found then
  -- ▲ 0253 callback row
    return 'closed';
  end if;
  select e.* into v_peek from screening_v2.phone_engagements e
  -- ▼ 0253 callback link-peek
  -- was:    where e.application_link_id = v_thr.application_link_id
   where e.application_link_id = (select ie.application_link_id from screening_v2.phone_engagements ie
                                   where ie.id = v_in.matched_engagement_id)
  -- ▲ 0253 callback link-peek
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  -- ▼ 0253 callback again
  -- was:   if v_peek.id is not null and v_thr.tap_outcome = 'stamped' and v_thr.tap_engagement_id = v_peek.id
  -- was:      and screening_v2.whatsapp_tap_honoured(v_peek.id, p_now) then
  -- An honoured press-1 stamp on this cycle, from any call (each call is its own row, so the thread's
  -- "my own stamp" test is the cycle's stamp here).
  if v_peek.id is not null
     and screening_v2.phone_callback_honoured(v_peek.id, p_now) then
  -- ▲ 0253 callback again
    return 'again';
  end if;
  if v_peek.id is not null and v_peek.terminal_at is null
     and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
    return 'in_call';
  end if;

  if v_peek.id is null then
    v_out := 'closed';
  else
    -- ▼ 0253 callback link-lock
    -- was:     perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
    -- was:     select * into v_link from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'),
                                  hashtext((select ie.application_link_id from screening_v2.phone_engagements ie
                                             where ie.id = v_in.matched_engagement_id)::text));
    select * into v_link from screening_v2.ashby_application_links
     where id = (select ie.application_link_id from screening_v2.phone_engagements ie
                  where ie.id = v_in.matched_engagement_id) for update;
    -- ▲ 0253 callback link-lock
    select e.* into v_eng from screening_v2.phone_engagements e
    -- ▼ 0253 callback link-eng
    -- was:      where e.application_link_id = v_thr.application_link_id
     where e.application_link_id = (select ie.application_link_id from screening_v2.phone_engagements ie
                                     where ie.id = v_in.matched_engagement_id)
    -- ▲ 0253 callback link-eng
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
    -- ▼ 0253 callback fx6
    -- was:     elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
    elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) is distinct from v_in.caller_sha256 then
    -- ▲ 0253 callback fx6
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
        -- ▼ 0253 callback shape
        -- The hold written TODAY by 0195's pre-disclosure deferral or 0252's first-decline deferral (both
        -- next_eligible_at = tomorrow's window opening) after the cycle's newest counted attempt, made
        -- today, ended pre-disclosure or was marked a rejection; never while an infra backoff of the last
        -- hour stands. A callback_deferred_in_call hold never has a matching attempt.
        v_shape := v_eng.state = 'eligible'
          and v_eng.next_eligible_at = screening_v2.phone_next_window_open(
                (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata')
          and exists (select 1 from screening_v2.phone_call_attempts a
                       where a.id = (select a2.id from screening_v2.phone_call_attempts a2
                                      where a2.engagement_id = v_eng.id
                                        and (a2.state <> 'abandoned'
                                             or a2.abandon_reason is distinct from 'infra_deferred')
                                      order by a2.admitted_at desc, a2.attempt_seq desc limit 1)
                         and a.ist_date = screening_v2.phone_ist_date(p_now)
                         and (a.outcome_class = 'abandoned_pre_disclosure' or a.rejection is not null))
          and not exists (select 1 from screening_v2.phone_call_attempts a
                           where a.engagement_id = v_eng.id and a.abandon_reason = 'infra_deferred'
                             and coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');
        -- ▲ 0253 callback shape
        if v_eng.state = 'eligible' and v_eng.next_eligible_at > p_now
        -- ▼ 0253 callback soon
        -- was:            and ((v_eng.state_reason is distinct from 'call_now' and not v_park) or v_grace) then
           and ((v_eng.state_reason is distinct from 'call_now' and not v_park and not v_shape) or v_grace) then
        -- ▲ 0253 callback soon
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
                -- ▼ 0253 callback ledger
                -- was:                 ('internal', 'wa_tap:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                -- was:                  null, null, 'engagement.call_now_retry', p_now, true, null,
                -- was:                  jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'whatsapp_tap', 'site', 'whatsapp_tap'),
                ('internal', 'callback:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'callback_line', 'site', 'callback_line'),
                -- ▲ 0253 callback ledger
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                -- ▼ 0253 callback raise-once
                -- was:                 raise exception using errcode = 'PWT01', message = 'tap: retry already brought forward once';
                raise exception using errcode = 'PCB01', message = 'callback: retry already brought forward once';
                -- ▲ 0253 callback raise-once
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', next_eligible_at = p_now,
                     version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                -- ▼ 0253 callback raise-moved
                -- was:                 raise exception using errcode = 'PWT01', message = 'tap: the retry moved meanwhile';
                raise exception using errcode = 'PCB01', message = 'callback: the retry moved meanwhile';
                -- ▲ 0253 callback raise-moved
              end if;
            -- ▼ 0253 callback shorten
            -- was:             elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now') then
            elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now' or v_shape) then
            -- ▲ 0253 callback shorten
              update screening_v2.phone_engagements
                 set next_eligible_at = p_now, updated_at = p_now
               where id = v_eng.id;
            end if;
            -- ▼ 0253 callback stamp
            -- was:             update screening_v2.whatsapp_threads
            -- was:                set tap_at = p_now, tap_engagement_id = v_eng.id, tap_outcome = 'stamped', tap_outcome_at = p_now,
            -- was:                    tap_followup_at = null, updated_at = p_now
            -- was:              where id = v_thr.id;
            update screening_v2.phone_inbound_calls
               set callback_at = p_now, callback_engagement_id = v_eng.id, outcome = 'stamped', updated_at = p_now
             where id = p_inbound_id;
            -- ▲ 0253 callback stamp
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              -- ▼ 0253 callback raise-dialable
              -- was:               raise exception using errcode = 'PWT01', message = 'tap: not dialable';
              raise exception using errcode = 'PCB01', message = 'callback: not dialable';
              -- ▲ 0253 callback raise-dialable
            end if;
            v_out := 'stamped';
          exception
            -- ▼ 0253 callback handler
            -- was:             when sqlstate 'PWT01' then
            when sqlstate 'PCB01' then
            -- ▲ 0253 callback handler
              v_out := 'soon';
          end;
        end if;
      end if;
    end if;
  end if;

  -- ▼ 0253 callback write
  -- was:   if v_out not in ('stamped', 'again', 'in_call') then
  -- was:     update screening_v2.whatsapp_threads
  -- was:        set tap_outcome = v_out, tap_outcome_at = p_now, updated_at = p_now
  -- was:      where id = v_thr.id;
  if v_out not in ('stamped') then
    update screening_v2.phone_inbound_calls
       set outcome = v_out, updated_at = p_now
     where id = p_inbound_id;
  -- ▲ 0253 callback write
  end if;
  return v_out;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. /answer.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Answers {"status":"invalid"} | {"status":"ok","greeting":"open|closed|limited","replay":bool}.
-- One row per CallUUID: a replay answers the stored greeting and writes nothing. The called line is
-- recorded when its digest matches an active or retired line. Greeting: limited at 120 calls in the
-- last hour (all callers), else closed outside calling hours, else open; a matched caller is also
-- limited at 6 calls in 24 hours. The press-1 match (only for a caller number of the strict form):
-- the engagement of the newest counted attempt within 7 days on any candidate with that number; only
-- then is the caller's digest kept. caller_valid is a flag; the number itself is never stored.
create or replace function screening_v2.phone_callback_answer(
  p_call_uuid text,
  p_from      text,
  p_to        text,
  p_now       timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_greeting text;
  v_line     uuid;
  v_valid    boolean;
  v_cand     uuid;
  v_eng      uuid;
  v_sha      text;
  v_id       uuid;
begin
  if p_call_uuid is null
     or p_call_uuid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid');
  end if;

  select i.greeting into v_greeting from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = p_call_uuid;
  if found then
    return jsonb_build_object('status', 'ok', 'greeting', v_greeting, 'replay', true);
  end if;

  perform screening_v2.phone_inbound_retention(p_now);

  if p_to is not null and p_to ~ '^\+91[0-9]{10}$' then
    v_line := (select l.id from screening_v2.phone_caller_lines l
                where l.number_sha256 = screening_v2.sha256_hex(p_to) and l.state in ('active', 'retired'));
  end if;

  if (select count(*) from screening_v2.phone_inbound_calls i
       where i.created_at > p_now - interval '1 hour') >= 120 then
    v_greeting := 'limited';
  elsif not screening_v2.phone_ist_window_open(p_now) then
    v_greeting := 'closed';
  else
    v_greeting := 'open';
  end if;

  v_valid := p_from is not null and p_from ~ '^\+91[6-9][0-9]{9}$';
  if v_valid then
    select c.id, e.id into v_cand, v_eng
      from screening_v2.candidates c
      join screening_v2.phone_engagements e on e.candidate_id = c.id
      join screening_v2.phone_call_attempts a on a.engagement_id = e.id
     where c.phone_e164 = p_from
       and a.created_at > p_now - interval '7 days'
       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
     order by a.created_at desc, a.id desc
     limit 1;
    if v_eng is not null then
      v_sha := screening_v2.sha256_hex(p_from);
      if (select count(*) from screening_v2.phone_inbound_calls i
           where i.caller_sha256 = v_sha and i.created_at > p_now - interval '24 hours') >= 6 then
        v_greeting := 'limited';
      end if;
    end if;
  end if;

  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, caller_line_id, greeting, caller_sha256, caller_valid, matched_candidate_id,
     matched_engagement_id, step, outcome, created_at, updated_at)
  values
    (p_call_uuid, v_line, v_greeting, v_sha, coalesce(v_valid, false), v_cand, v_eng,
     case when v_greeting = 'limited' then 'done' else 'greeted' end,
     case when v_greeting = 'limited' then 'rate_limited' end,
     p_now, p_now)
  on conflict (plivo_call_uuid) do nothing
  returning id into v_id;
  if v_id is null then
    -- Lost a race with the same CallUUID: the stored row answers, as a replay.
    select i.greeting into v_greeting from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = p_call_uuid;
    return jsonb_build_object('status', 'ok', 'greeting', v_greeting, 'replay', true);
  end if;
  return jsonb_build_object('status', 'ok', 'greeting', v_greeting, 'replay', false);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. /digits.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Answers {"status":"ok","say":"press1|confirm9|optout_done|goodbye","outcome":<the row's outcome after
-- the call, null while step = confirm_9>} | {"status":"stale"}. One key per step: the row lock and the
-- step decide; a row older than 180 seconds, a finished row or no row is stale and nothing is written.
--   greeted:   1 on an open greeting -> the ladder (unmatched: no engagement write); say press1 always
--              9 -> confirm_9; say confirm9
--              anything else (1 on a closed greeting too) -> no_key; say goodbye
--   confirm_9: 9 -> suppress_candidate_phone for every candidate on the caller's number (at most 50),
--              all or nothing: opted_out (every answer ok), opt_out_no_candidate (none), opt_out_failed
--              (a non-ok answer, or no caller number of the strict form); say optout_done for the first
--              two, goodbye for opt_out_failed. A raise inside aborts the whole call (no handler).
--              anything else -> opt_out_cancelled; say goodbye
-- No audit row is written here: each suppress_candidate_phone call writes its own.
create or replace function screening_v2.phone_callback_digits(
  p_call_uuid text,
  p_digits    text,
  p_from      text,
  p_now       timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_in  screening_v2.phone_inbound_calls%rowtype;
  v_d   text;
  v_out text;
  v_say text;
  v_cid uuid;
  v_res jsonb;
  v_n   integer;
  v_bad integer;
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'stale');
  end if;
  select * into v_in from screening_v2.phone_inbound_calls where plivo_call_uuid = p_call_uuid for update;
  if not found or v_in.created_at <= p_now - interval '180 seconds' or v_in.step = 'done' then
    return jsonb_build_object('status', 'stale');
  end if;

  v_d := case when p_digits ~ '^[0-9*#]$' then p_digits else 'other' end;

  if v_in.step = 'greeted' then
    if v_d = '1' and v_in.greeting = 'open' then
      update screening_v2.phone_inbound_calls
         set key_pressed = '1', step = 'done', updated_at = p_now
       where id = v_in.id;
      if v_in.matched_engagement_id is null then
        v_out := 'unmatched';
      else
        v_out := screening_v2.phone_callback_press(v_in.id, p_now);
      end if;
      update screening_v2.phone_inbound_calls
         set outcome = v_out, updated_at = p_now
       where id = v_in.id;
      v_say := 'press1';
    elsif v_d = '9' then
      update screening_v2.phone_inbound_calls
         set key_pressed = '9', step = 'confirm_9', updated_at = p_now
       where id = v_in.id;
      v_out := null;
      v_say := 'confirm9';
    else
      update screening_v2.phone_inbound_calls
         set key_pressed = 'other', step = 'done', outcome = 'no_key', updated_at = p_now
       where id = v_in.id;
      v_out := 'no_key';
      v_say := 'goodbye';
    end if;
  else
    -- step = 'confirm_9'
    if v_d = '9' then
      v_n := 0;
      v_bad := 0;
      if p_from is null or p_from !~ '^\+91[6-9][0-9]{9}$' then
        v_out := 'opt_out_failed';
      else
        for v_cid in select c.id from screening_v2.candidates c
                      where c.phone_e164 = p_from order by c.id limit 50 loop
          v_n := v_n + 1;
          v_res := screening_v2.suppress_candidate_phone(v_cid, 'candidate_opt_out', 'candidate', null, p_now);
          if v_res ->> 'status' is distinct from 'ok' then
            v_bad := v_bad + 1;
          end if;
        end loop;
        v_out := case when v_n = 0 then 'opt_out_no_candidate'
                      when v_bad > 0 then 'opt_out_failed'
                      else 'opted_out' end;
      end if;
      update screening_v2.phone_inbound_calls
         set step = 'done', outcome = v_out, updated_at = p_now
       where id = v_in.id;
      v_say := case when v_out in ('opted_out', 'opt_out_no_candidate') then 'optout_done' else 'goodbye' end;
    else
      update screening_v2.phone_inbound_calls
         set step = 'done', outcome = 'opt_out_cancelled', updated_at = p_now
       where id = v_in.id;
      v_out := 'opt_out_cancelled';
      v_say := 'goodbye';
    end if;
  end if;

  return jsonb_build_object('status', 'ok', 'say', v_say, 'outcome', v_out);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. The urgent read.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- list_phone_wa_tap_due (0230) with the thread join replaced by the press-1 stamp: at most 5 eligible
-- cycles with an honoured stamp, due by the clock, calling hours open, the phone_parsing hold as
-- list_phone_due applies it, passing phone_due_row_dialable AND not phone_due_sibling_blocked. First
-- stamped first.
create or replace function screening_v2.list_phone_callback_due(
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
    from screening_v2.phone_inbound_calls i
    join screening_v2.phone_engagements e on e.id = i.callback_engagement_id
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where i.outcome = 'stamped'
     and i.callback_at > p_now - make_interval(mins => screening_v2.phone_callback_ttl_minutes())
     and screening_v2.phone_ist_window_open(p_now)
     and e.terminal_at is null
     and e.state = 'eligible'
     and (e.next_eligible_at is null or e.next_eligible_at <= p_now)
     and (coalesce(p_exclude_phone_parsing, false) is false or l.intake_type <> 'phone_parsing')
     and screening_v2.phone_callback_honoured(e.id, p_now)
     and screening_v2.phone_due_row_dialable(e.id, p_now)
     and not screening_v2.phone_due_sibling_blocked(e.id, p_now, p_reconnect_backoff_seconds,
                                                    p_exclude_phone_parsing)
   order by i.callback_at, i.id
   limit greatest(1, least(coalesce(p_limit, 5), 5));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. /hangup.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Answers 'ok' (the row was closed) or 'unknown'. The first hang-up wins for ended_at and
-- bill_seconds (clamped to 0..86400; a missing duration stays null); an open row closes as
-- opt_out_cancelled from confirm_9, else no_key; an outcome already written is kept.
create or replace function screening_v2.phone_callback_hangup(
  p_call_uuid    text,
  p_bill_seconds integer,
  p_now          timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now) then
    return 'unknown';
  end if;
  perform screening_v2.phone_inbound_retention(p_now);
  update screening_v2.phone_inbound_calls
     set ended_at = coalesce(ended_at, p_now),
         bill_seconds = coalesce(bill_seconds,
                                 case when p_bill_seconds is null then null
                                      else greatest(0, least(p_bill_seconds, 86400)) end),
         outcome = coalesce(outcome, case step when 'confirm_9' then 'opt_out_cancelled' else 'no_key' end),
         step = 'done',
         updated_at = p_now
   where plivo_call_uuid = p_call_uuid;
  return case when found then 'ok' else 'unknown' end;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8. The report: counts only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- {"from":d,"to":d,"days":[{"ist_date":d,"line":"<label>"|null,"calls":n,
--   "greeting":{"open":n,"closed":n,"limited":n},"key_1":n,"key_9_confirmed":n,
--   "outcomes":{<every code of chk_phone_inbound_outcome>:n},"matched":n,"unmatched":n,
--   "bill_seconds":n}, ...]} for the IST days p_from..p_to (inclusive), one entry per day and called
-- line (null line = a number we do not know). key_9_confirmed = 9 pressed twice (opted_out,
-- opt_out_no_candidate, opt_out_failed). No identifier of any kind.
create or replace function screening_v2.phone_callback_report(p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'days', coalesce((
      select jsonb_agg(d.entry order by d.ist_date, d.line nulls last)
        from (
          select screening_v2.phone_ist_date(i.created_at) as ist_date,
                 l.label as line,
                 jsonb_build_object(
                   'ist_date', screening_v2.phone_ist_date(i.created_at),
                   'line', l.label,
                   'calls', count(*),
                   'greeting', jsonb_build_object(
                     'open', count(*) filter (where i.greeting = 'open'),
                     'closed', count(*) filter (where i.greeting = 'closed'),
                     'limited', count(*) filter (where i.greeting = 'limited')),
                   'key_1', count(*) filter (where i.key_pressed = '1'),
                   'key_9_confirmed', count(*) filter (where i.outcome in ('opted_out', 'opt_out_no_candidate',
                                                                          'opt_out_failed')),
                   'outcomes', jsonb_build_object(
                     'stamped', count(*) filter (where i.outcome = 'stamped'),
                     'again', count(*) filter (where i.outcome = 'again'),
                     'in_call', count(*) filter (where i.outcome = 'in_call'),
                     'closed', count(*) filter (where i.outcome = 'closed'),
                     'booked', count(*) filter (where i.outcome = 'booked'),
                     'soon', count(*) filter (where i.outcome = 'soon'),
                     'out_of_hours', count(*) filter (where i.outcome = 'out_of_hours'),
                     'tomorrow', count(*) filter (where i.outcome = 'tomorrow'),
                     'unmatched', count(*) filter (where i.outcome = 'unmatched'),
                     'opted_out', count(*) filter (where i.outcome = 'opted_out'),
                     'opt_out_no_candidate', count(*) filter (where i.outcome = 'opt_out_no_candidate'),
                     'opt_out_failed', count(*) filter (where i.outcome = 'opt_out_failed'),
                     'opt_out_cancelled', count(*) filter (where i.outcome = 'opt_out_cancelled'),
                     'no_key', count(*) filter (where i.outcome = 'no_key'),
                     'rate_limited', count(*) filter (where i.outcome = 'rate_limited')),
                   'matched', count(*) filter (where i.matched_engagement_id is not null),
                   'unmatched', count(*) filter (where i.matched_engagement_id is null),
                   'bill_seconds', coalesce(sum(i.bill_seconds), 0)) as entry
            from screening_v2.phone_inbound_calls i
            left join screening_v2.phone_caller_lines l on l.id = i.caller_line_id
           where screening_v2.phone_ist_date(i.created_at) between p_from and p_to
           group by screening_v2.phone_ist_date(i.created_at), l.label
        ) d), '[]'::jsonb));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Comments and privileges.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
comment on function screening_v2.phone_inbound_retention(timestamptz) is
  '0253 (M064): clears caller_sha256 and matched_candidate_id of call-back rows older than 30 days, at '
  'most 50 per call, oldest first. Internal (answer and hangup call it); no API grant.';
comment on function screening_v2.phone_callback_honoured(uuid, timestamptz) is
  '0253 (M064): a press-1 stamp on this cycle within phone_callback_ttl_minutes() and no counted '
  'attempt since. service_role only.';
comment on function screening_v2.phone_callback_press(uuid, timestamptz) is
  '0253 (M064): the press-1 ladder, a copy of whatsapp_tap_press (0230) keyed on the inbound row, with '
  'marked changes. Internal (phone_callback_digits calls it with the row locked); no API grant.';
comment on function screening_v2.phone_callback_answer(text, text, text, timestamptz) is
  '0253 (M064): the call-back /answer step: one row per CallUUID, the greeting (open/closed/limited), '
  'the called line and the press-1 match. Stores no phone number. service_role only.';
comment on function screening_v2.phone_callback_digits(text, text, text, timestamptz) is
  '0253 (M064): the call-back /digits step: press 1 = the ladder, 9 then 9 = suppress every candidate '
  'on the caller''s number (all or nothing). Answers status/say/outcome or stale. service_role only.';
comment on function screening_v2.list_phone_callback_due(timestamptz, integer, integer, boolean) is
  '0253 (M064): the call-back urgent read: at most 5 eligible cycles with an honoured press-1 stamp, '
  'due, in calling hours, dialable and not sibling-blocked; first stamped first. service_role only.';
comment on function screening_v2.phone_callback_hangup(text, integer, timestamptz) is
  '0253 (M064): the call-back /hangup step: end time, clamped bill seconds, closing outcome. Answers '
  'ok or unknown. service_role only.';
comment on function screening_v2.phone_callback_report(date, date) is
  '0253 (M064): call-back counts per IST day and line label (greetings, keys, every outcome code, '
  'matched, bill seconds). No identifier. service_role only.';

revoke all on function screening_v2.phone_inbound_retention(timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_callback_press(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_callback_honoured(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_callback_answer(text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_callback_digits(text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.list_phone_callback_due(timestamptz, integer, integer, boolean) from public, anon, authenticated;
revoke all on function screening_v2.phone_callback_hangup(text, integer, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_callback_report(date, date) from public, anon, authenticated;
grant execute on function screening_v2.phone_callback_honoured(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_callback_answer(text, text, text, timestamptz) to service_role;
grant execute on function screening_v2.phone_callback_digits(text, text, text, timestamptz) to service_role;
grant execute on function screening_v2.list_phone_callback_due(timestamptz, integer, integer, boolean) to service_role;
grant execute on function screening_v2.phone_callback_hangup(text, integer, timestamptz) to service_role;
grant execute on function screening_v2.phone_callback_report(date, date) to service_role;

notify pgrst, 'reload schema';
