-- 0159 (Meet: microphone and camera required, R1_MEET_MEDIA_REQUIRED; 2026-12-04). When the
-- candidate's camera or microphone stays off for five minutes, Lexy says goodbye and ends the
-- interview. The worker then settles the attempt with the new closed outcome `media_off`, and the
-- `attempt_ended` job (the route's, a retry, or maintenance's re-drive, which carries ids only) reads
-- that durable settlement and ends the Meet call for good: the bot leaves and the booking ends
-- `failed/media_off`, counted or not, so the bridge is never re-armed and nothing starts again in
-- that call. Before this, such an attempt settled `candidate_left` and, when it did not count, the
-- call was re-armed with the candidate still sitting in it.
--
--   §1 r1_settle_attempt: 0126 verbatim except `media_off` is accepted and counted EXACTLY as
--      `candidate_left` (once the transition began), so no rule about attempts, the round, scoring or
--      retakes changes: a counted media_off attempt closes the round and is queued for scoring like a
--      counted candidate_left one.
--   §2 r1_meet_bookings: the closed reason list and the status/reason pairing gain `media_off`, a
--      `failed` reason (0143's lists otherwise unchanged).
--   §3 r1_meet_public_day_count: 0143 verbatim except a `failed/media_off` booking counts toward the
--      day's capacity like the other failures that used a bot (R1_MEET_CAP_REASONS, parity test).
--
-- Forward-only and re-runnable: `create or replace` functions with their grants restated, constraints
-- dropped `if exists` and added `not valid` then validated. No row changes, no new table.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_settle_attempt (0126 + media_off)
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.r1_settle_attempt(
  p_session_id uuid,
  p_outcome text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_round_id uuid;
  v_round screening_v2.interview_rounds%rowtype;
  v_attempt screening_v2.interview_round_attempts%rowtype;
  v_session_status text;
  v_session_mode text;
  v_session_round uuid;
  v_counted boolean := false;
begin
  if p_outcome is null or p_outcome not in (
    'complete', 'candidate_left', 'no_show', 'provider_error',
    'residency_timeout', 'shutdown_forced', 'configuration_failed', 'context_failed',
    'media_off'
  ) then
    return jsonb_build_object('status', 'invalid_outcome');
  end if;

  select a.round_id into v_round_id
    from screening_v2.interview_round_attempts a
   where a.session_id = p_session_id;
  if not found then
    return jsonb_build_object('status', 'attempt_not_found');
  end if;

  select * into v_round from screening_v2.interview_rounds where id = v_round_id for update;
  select * into v_attempt
    from screening_v2.interview_round_attempts
   where session_id = p_session_id
     for update;

  if v_attempt.outcome is not null then
    if v_attempt.outcome = p_outcome then
      return jsonb_build_object('status', 'duplicate', 'counted', v_attempt.counted);
    end if;
    return jsonb_build_object('status', 'outcome_conflict');
  end if;

  select s.status, s.mode, s.interview_round_id
    into v_session_status, v_session_mode, v_session_round
    from screening_v2.call_sessions s
   where s.id = p_session_id;
  if not found
     or v_session_mode is distinct from 'browser'
     or v_session_round is distinct from v_attempt.round_id
     or v_session_status not in ('completed', 'failed', 'cancelled', 'expired')
     or (p_outcome = 'complete' and v_session_status <> 'completed') then
    return jsonb_build_object('status', 'session_not_settled');
  end if;

  v_counted := p_outcome = 'complete'
    or (
      -- (0159) media_off counts exactly as candidate_left: the interviewer ended it for a camera or
      -- microphone left off, the candidate's choice in the same way as leaving.
      p_outcome in ('candidate_left', 'residency_timeout', 'media_off')
      and exists (
        select 1
          from screening_v2.transcript_turns t
         where t.session_id = p_session_id
           and t.phase in ('transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing')
      )
    );
  -- chk_interview_rounds_attempts: the count can never pass what was allowed.
  if v_counted and v_round.attempts_counted >= v_round.attempts_allowed then
    v_counted := false;
  end if;

  update screening_v2.interview_round_attempts
     set outcome = p_outcome, counted = v_counted
   where session_id = p_session_id;
  if v_counted then
    update screening_v2.interview_rounds
       set attempts_counted = attempts_counted + 1,
           status = case
             when status in ('invited', 'in_progress') then 'completed'
             else status
           end,
           version = version + 1,
           updated_at = p_now
     where id = v_round_id;
    -- (0126) A counted attempt whose session ended `failed` (the candidate left, the role-play
    -- silence ladder ran out, or the residency cap hit) is scored too. The 0116 trigger enqueues
    -- r1.assessment only when a session COMPLETES, so before this the attempt was counted, the
    -- round closed, and nothing was ever scored. Same queue name, dedup key and attempts as the
    -- trigger, in this very transaction, and only on the FIRST settlement (a replay returns
    -- `duplicate` above). A round whose consent was withdrawn is never scored: a withdrawal stops
    -- all processing of the interview, and that is exactly how a mid-role-play exit usually looks.
    if v_session_status = 'failed'
       and exists (
         select 1
           from screening_v2.interview_round_consents c
          where c.round_id = v_attempt.round_id
            and c.withdrawn_at is null
       ) then
      insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
      values ('r1.assessment', jsonb_build_object('session_id', p_session_id),
              'r1.assessment:' || p_session_id::text, 5)
      on conflict do nothing;
    end if;
  end if;

  return jsonb_build_object('status', 'ok', 'counted', v_counted);
end;
$$;

revoke all on function screening_v2.r1_settle_attempt(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_settle_attempt(uuid, text, timestamptz)
  to service_role;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_bookings: the reason media_off
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_meet_bookings
  drop constraint if exists chk_r1_meet_bookings_reason;
alter table screening_v2.r1_meet_bookings
  add constraint chk_r1_meet_bookings_reason check (reason in (
    'dex_absent', 'cancelled', 'in_past', 'not_scheduled', 'no_attester', 'no_meet_link', 'eligible',
    'application_unknown', 'application_terminal', 'scheduler_unmapped', 'created_by_unknown',
    'disabled', 'paused', 'candidate_ineligible', 'role_not_configured', 'round_active',
    'phone_engagement_active', 'phone_assessment_pending', 'capacity_exhausted',
    'consent_template_unavailable', 'slot_too_far',
    'bot_cap_reached', 'bot_create_failed', 'bot_fatal', 'event_removed', 'round_cancelled',
    'round_expired', 'no_show', 'admission_refused', 'multiple_humans', 'attempt_settled', 'flag_off',
    'candidate_cancelled', 'invite_undeliverable', 'media_off'
  )) not valid;
alter table screening_v2.r1_meet_bookings
  validate constraint chk_r1_meet_bookings_reason;

alter table screening_v2.r1_meet_bookings
  drop constraint if exists chk_r1_meet_bookings_status_reason;
alter table screening_v2.r1_meet_bookings
  add constraint chk_r1_meet_bookings_status_reason check (
    (status in ('pending', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')
      and reason in ('eligible'))
    or (status in ('unmatched_application')
      and reason in ('application_unknown', 'application_terminal'))
    or (status in ('unmapped_scheduler')
      and reason in ('scheduler_unmapped', 'created_by_unknown'))
    or (status in ('blocked')
      and reason in ('not_scheduled', 'no_attester', 'no_meet_link', 'disabled', 'paused',
                     'candidate_ineligible', 'role_not_configured', 'round_active',
                     'phone_engagement_active', 'phone_assessment_pending', 'capacity_exhausted',
                     'consent_template_unavailable', 'slot_too_far', 'bot_cap_reached'))
    or (status in ('completed')
      and reason in ('attempt_settled'))
    or (status in ('cancelled')
      and reason in ('cancelled', 'dex_absent', 'event_removed', 'round_cancelled',
                     'candidate_cancelled'))
    or (status in ('failed')
      and reason in ('in_past', 'bot_create_failed', 'bot_fatal', 'no_show', 'admission_refused',
                     'multiple_humans', 'round_expired', 'invite_undeliverable', 'media_off'))
    or (status in ('drained')
      and reason in ('flag_off'))
  ) not valid;
alter table screening_v2.r1_meet_bookings
  validate constraint chk_r1_meet_bookings_status_reason;

comment on constraint chk_r1_meet_bookings_reason on screening_v2.r1_meet_bookings is
  'Closed reason list: the 32 reasons of 0142, then candidate_cancelled and invite_undeliverable '
  '(M035), then media_off (0159: Lexy ended the call, the camera or microphone stayed off).';
comment on constraint chk_r1_meet_bookings_status_reason on screening_v2.r1_meet_bookings is
  'Ties each reason to its status family (0142). M035 adds cancelled/candidate_cancelled and '
  'failed/invite_undeliverable; 0159 adds failed/media_off.';

-- ---------------------------------------------------------------------------------------------
-- §3. r1_meet_public_day_count (0143 + media_off)
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.r1_meet_public_day_count(
  p_ist_date date,
  p_exclude_booking_id uuid
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_from timestamptz := p_ist_date::timestamp at time zone 'Asia/Kolkata';
  v_to timestamptz := (p_ist_date + 1)::timestamp at time zone 'Asia/Kolkata';
  v_total integer;
  v_public integer;
begin
  select count(*)::integer, (count(*) filter (where b.source = 'public_page'))::integer
    into v_total, v_public
    from screening_v2.r1_meet_bookings b
   where b.start_at >= v_from
     and b.start_at < v_to
     and b.id is distinct from p_exclude_booking_id
     and (b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')
          or (b.status in ('bot_scheduled', 'bot_joining', 'human_present', 'in_call', 'completed', 'failed')
              and b.reason in ('eligible', 'attempt_settled', 'bot_fatal', 'no_show', 'admission_refused', 'multiple_humans',
                               'media_off')));
  return jsonb_build_object('total', v_total, 'public', v_public);
end;
$$;

revoke all on function screening_v2.r1_meet_public_day_count(date, uuid)
  from public, anon, authenticated, service_role;
comment on function screening_v2.r1_meet_public_day_count(date, uuid) is
  'M035 internal: {total, public} of the bookings starting in one IST day that are live or used a '
  'bot (R1_MEET_CAP_STATUSES x R1_MEET_CAP_REASONS, media_off included since 0159), one booking left '
  'out on request. Stable, security invoker, no EXECUTE for any API role.';
