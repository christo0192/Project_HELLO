-- 0234 (structured Lexy bots, release 1, slice S1): the transcript phases of a structured interview.
-- A structured interview runs in three new phases besides today's opening, wrapup and closing:
-- intro (warm-up questions), qualify (must-have checks) and core (the main interview). Their turns
-- must be stored under their own labels, never mislabelled as role-play, and a structured attempt
-- that reached the rated part must count like a role-play attempt that reached the brief.
--
--   §1 transcript_turns.phase CHECK (0116): the same list plus 'intro', 'qualify', 'core'. A strict
--      superset: every existing row (phone rows have phase null) already passes it.
--   §2 r1_settle_attempt: 0159 verbatim except ONE marked hunk (`-- ▼ 0234 structured phases` /
--      `-- ▲ 0234 structured phases`): a round with a pinned bot version (structured) counts only on
--      'qualify' and 'core'; every other round counts on 0159's list, unchanged, so the role-play
--      settles exactly as under 0159.
--
-- Nothing else: the usage ledger CHECK, r1_record_usage, the admission hold, r1_meet_bookings and the
-- Recall bot settings are untouched.
--
-- THE PHONE TABLE transcript_turns. It is written by every phone call. Dropping and re-adding its CHECK
-- takes an ACCESS EXCLUSIVE lock on transcript_turns from the DROP until this migration commits, and
-- the VALIDATE scan runs inside that lock: READS AND WRITES of transcript_turns (phone calls' included)
-- wait for the length of the scan. Acceptable because the table is small: measured read-only in
-- production on 2026-12-22, transcript_turns is 14 MB in total (heap 7.5 MB, about 27,500 rows), so
-- the scan takes a few milliseconds. One pass, no rewrite, no index build, no row changed (the 0114 and
-- 0116 precedent: drop, add `not valid`, validate, in one file). The lock timeout below makes a busy
-- table fail this deploy cleanly instead of stalling a live call, and the file merges only outside
-- 09:00 to 21:00 IST (design 2.7).
--
-- Forward-only and re-runnable: the CHECK is dropped `if exists`, added `not valid`, then validated;
-- `create or replace function` with its grants restated. No row is written. No custom SET clause.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. transcript_turns.phase: + intro, qualify, core
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.transcript_turns
  drop constraint if exists chk_transcript_turns_phase;
alter table screening_v2.transcript_turns
  add constraint chk_transcript_turns_phase check (phase in ('opening', 'icebreaker', 'transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing', 'intro', 'qualify', 'core')) not valid;
alter table screening_v2.transcript_turns
  validate constraint chk_transcript_turns_phase;

comment on constraint chk_transcript_turns_phase on screening_v2.transcript_turns is
  'The R1 phase of a turn (null on phone turns): the role-play phases of 0116, then intro, qualify and '
  'core of a structured Lexy interview (0234).';

-- ---------------------------------------------------------------------------------------------
-- §2. r1_settle_attempt (0159 + qualify, core)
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
           -- ▼ 0234 structured phases
           -- A role-play round (no pinned bot version) counts on 0159's phases, unchanged. A structured
           -- round counts only once it reached the rated part: a must-have check or the main interview
           -- (qualify, core). Its opening, intro, wrapup and closing (Lexy's goodbye is spoken in
           -- closing even when the candidate stops early) never count.
           and (
             (v_round.r1_bot_version_id is null
              and t.phase in ('transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing'))
             or (v_round.r1_bot_version_id is not null
                 and t.phase in ('qualify', 'core'))
           )
           -- ▲ 0234 structured phases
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

notify pgrst, 'reload schema';
