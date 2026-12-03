-- 0156 (R1 own status; owner 2026-12-03). R1 gets its OWN status, stored on the interview round,
-- and never on the candidate's screening (TA) status. The owner's words: "Build a separate R1 status,
-- then turn the setting on. R1 would get its own "Selected / Reject pending 24 h / Rejected" stored on
-- the interview, never on the TA status", and "Just make this as its own pipeline and doesn't mess up
-- with it."
--
-- Before this file, with `r1_settings.auto_status_enabled` on, 0122 wrote `candidates.status` (the one
-- column the TA phone pipeline, the Logsheet and the Dashboard share): `advanced` on an R1 Select, and
-- `rejected` when a 24 h pending reject closed, through a compare-and-set on
-- `interview_rounds.candidate_status_at_send`. TA writes could drop or block those R1 writes, and a TA
-- write after an executed R1 reject counted as an HR override of R1 and could switch auto-status off.
--
-- After this file:
--   * the R1 status IS `interview_rounds.status_write` (its 0122 vocabulary, unchanged CHECK):
--       advanced                  R1 Selected (written at once on an R1 Select)
--       pending_reject            R1 Reject pending until `pending_reject_until` (24 h, HR can cancel)
--       rejected                  R1 Rejected (the 24 h window closed)
--       pending_reject_cancelled  HR cancelled the pending R1 reject
--       hold_flag                 R1 Borderline (a flag, as before)
--       flag_off | human_review | round_not_final | decision_blocked | pending_reject_dropped
--                                 recorded, not applied (as before); `cas_lost` stays a legal historic
--                                 value and is never written again.
--   * nothing here reads or writes `candidates.status`. The only candidate column read is
--     `decision_use_blocked_at` (an open appeal still blocks an R1 status: `decision_blocked`, unchanged
--     pending the owner's decision on appeal scope). `candidate_status_at_send` is kept and decides
--     nothing any more.
--   * every R1 status change is audited on the ROUND (action `resource_update`, an existing
--     chk_audit_action member, so 0114 stays the last re-creation of that list; target_type
--     `interview_round`), never as `candidate_status_changed`, because the candidate's status did not
--     change. The TA readers of `candidate_status_changed` (0114 §4e repair, 0125 §5b relabel) count
--     only non-system rows; HR's R1 cancel used to write one as `recruiter`, which could block the TA
--     relabel. It no longer does.
--   * the override monitor counts R1-level overrides only: HR cancelling a pending R1 reject. It no
--     longer joins `candidates`, so no TA write can switch auto-status off.
--
--   §1  chk_assessments_source admits `r1`; the R1 scorer tags its rows `r1` (services/r1-assessment.ts).
--   §2  backfill: existing R1 rows (raw carries `r1` AND the session is an R1 round session) get
--       source `r1`. ONLY that column changes: the updated_at trigger is held off for this one UPDATE.
--   §3  r1_attach_assessment (0122, its only declaration), ONE marked hunk: the superseded pending
--       reject is audited on the round.
--   §4  r1_apply_status_effect (0122): rewritten; the R1 status on the round only.
--   §5  r1_check_override_rate (0122): rewritten; HR cancels of pending R1 rejects only.
--   §6  r1_apply_due_pending_rejects (0122): rewritten; closes the window on the round only.
--   §7  r1_cancel_pending_reject (0122), ONE marked hunk: audited on the round.
--   §8  relabel_zero_answer_phone_engagement (0125, its only declaration), ONE marked hunk: the
--       candidate's latest TA (non-R1) assessment decides, so a newer R1 row never blocks the relabel.
--   §90 privileges and comments.
--
-- Nothing retroactive: a round whose effect was already recorded (`flag_off`, `human_review`, ...)
-- keeps it; `r1_apply_status_effect` answers `already_applied` for it. Turning auto-status on after
-- this file acts only on NEW attaches.
--
-- Forward-only and re-runnable: `create or replace` functions, a guarded CHECK swap (drop if exists,
-- add not valid, validate), an idempotent backfill (`source = 'browser'` rows only), re-stated grants.
-- No table, column, index or row other than the backfilled `source` tags changes.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. assessments.source admits `r1`.
-- ---------------------------------------------------------------------------------------------
-- Every SQL reader of this column compares it to 'phone' (0044's partial index and the phone
-- interlocks) or is session-scoped, so `r1` reads exactly as `browser` did for each of them.
alter table screening_v2.assessments
  drop constraint if exists chk_assessments_source;
alter table screening_v2.assessments
  add constraint chk_assessments_source check (
    source in ('browser', 'phone', 'r1')
  ) not valid;
alter table screening_v2.assessments
  validate constraint chk_assessments_source;

comment on column screening_v2.assessments.source is
  'Which pipeline produced this assessment: `browser` (the legacy browser screening, the default), '
  '`phone` (the phone screening; the only rows the partial unique index constrains) or `r1` (the R1 '
  'sales role-play interview, 0156; tagged by the R1 scorer and backfilled for older R1 rows).';

-- ---------------------------------------------------------------------------------------------
-- §2. Backfill: older R1 rows get their own tag, and nothing else changes.
-- ---------------------------------------------------------------------------------------------
-- trg_v2_assess_updated (0004) would stamp updated_at on every row; the owner's rule is that the
-- backfill touches only `source`, so the trigger is held off for this UPDATE alone, inside this
-- migration's transaction (no other session can see it off).
do $$
begin
  execute 'alter table screening_v2.assessments disable trigger trg_v2_assess_updated';
  update screening_v2.assessments a
     set source = 'r1'
   where a.source = 'browser'
     and a.raw ? 'r1'
     and exists (select 1 from screening_v2.call_sessions s
                  where s.id = a.session_id and s.interview_round_id is not null);
  execute 'alter table screening_v2.assessments enable trigger trg_v2_assess_updated';
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_attach_assessment: lifted from 0122 §3, ONE marked hunk (R1-OWN-a).
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.r1_attach_assessment(
  p_round_id uuid,
  p_session_id uuid,
  p_assessment_id uuid,
  p_recommendation text,
  p_overall numeric,
  p_valid boolean,
  p_audit jsonb default '{}'::jsonb,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_round screening_v2.interview_rounds%rowtype;
  v_settings_locked boolean;
  v_attempt integer;
  v_revision integer;
  v_cur_attempt integer;
  v_cur_revision integer;
  v_final boolean;
  -- Only a VALID gated score carries a recommendation on the round: a score that failed the
  -- coverage/fidelity gate can never be applied as a status effect, whatever the caller passes.
  v_rec text := case
    when coalesce(p_valid, false) and p_recommendation in ('advance', 'hold', 'reject')
      then p_recommendation
    else null
  end;
  v_audit jsonb := case
    when octet_length(coalesce(p_audit, '{}'::jsonb)::text) <= 2048 then coalesce(p_audit, '{}'::jsonb)
    else jsonb_build_object('audit_input', 'truncated')
  end;
begin
  select true into v_settings_locked from screening_v2.r1_settings where singleton for update;
  if not found then return jsonb_build_object('status', 'settings_missing'); end if;

  select a.attempt_number into v_attempt
    from screening_v2.interview_round_attempts a
   where a.session_id = p_session_id and a.round_id = p_round_id;
  if not found then return jsonb_build_object('status', 'session_not_in_round'); end if;

  select s.revision into v_revision
    from screening_v2.assessments s
   where s.id = p_assessment_id and s.session_id = p_session_id;
  if not found then return jsonb_build_object('status', 'assessment_not_for_session'); end if;

  select * into v_round from screening_v2.interview_rounds where id = p_round_id for update;
  if not found then return jsonb_build_object('status', 'round_not_found'); end if;

  if v_round.assessment_id = p_assessment_id then
    return jsonb_build_object('status', 'ok', 'attached', true, 'unchanged', true,
                              'round_status', v_round.status);
  end if;

  if v_round.assessment_id is not null then
    select att.attempt_number, a2.revision into v_cur_attempt, v_cur_revision
      from screening_v2.assessments a2
      left join screening_v2.interview_round_attempts att on att.session_id = a2.session_id
     where a2.id = v_round.assessment_id;
    if v_cur_attempt is not null
       and (v_cur_attempt > v_attempt or (v_cur_attempt = v_attempt and v_cur_revision >= v_revision)) then
      return jsonb_build_object('status', 'superseded_by_newer');
    end if;
  end if;

  -- A new deciding assessment invalidates an unresolved pending reject: the
  -- reject belonged to the assessment it replaces.
  if v_round.status_write = 'pending_reject' and v_round.status_written_at is null then
    -- ▼ 0156 R1-OWN-a the R1 status lives on the round: audited there, never as a candidate status change
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
       'interview_round', p_round_id::text, 'failure',
       jsonb_build_object('actor', 'system:r1', 'resource', 'r1_status',
                          'stage', 'pending_reject_superseded',
                          'round_id', p_round_id, 'candidate_id', v_round.candidate_id,
                          'assessment_id', v_round.assessment_id,
                          'new_assessment_id', p_assessment_id,
                          'prior_r1_status', 'pending_reject', 'new_r1_status', 'pending_reject_dropped'));
    -- ▲ 0156 R1-OWN-a the R1 status lives on the round: audited there, never as a candidate status change
    update screening_v2.interview_rounds
       set status_write = 'pending_reject_dropped'
     where id = p_round_id;
  end if;

  v_final := coalesce(p_valid, false) or v_round.attempts_counted >= v_round.attempts_allowed;
  update screening_v2.interview_rounds
     set assessment_id = p_assessment_id,
         recommendation = v_rec,
         overall = case when p_overall is null then null else least(100, greatest(0, p_overall)) end,
         pending_reject_until = null,
         status = case when v_final and status in ('invited', 'in_progress') then 'completed' else status end,
         version = version + 1,
         updated_at = p_now
   where id = p_round_id;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'assessment_recorded',
     'assessment', p_assessment_id::text, 'success',
     v_audit || jsonb_build_object(
       'actor', 'system:r1', 'round_id', p_round_id, 'session_id', p_session_id,
       'attempt_number', v_attempt, 'recommendation', coalesce(v_rec, 'human_review'),
       'valid', coalesce(p_valid, false)));

  return jsonb_build_object('status', 'ok', 'attached', true, 'unchanged', false,
                            'final', v_final);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §4. r1_apply_status_effect: the R1 status, on the round only.
-- ---------------------------------------------------------------------------------------------
-- advance -> `advanced` (R1 Selected) at once; reject -> a pending R1 reject for 24 h; hold -> a flag
-- only. With auto_status_enabled = false (the shipped default) the outcome is recorded as `flag_off`
-- and is never retro-applied. A round that is not final (`completed` or `expired`), because HR
-- cancelled it or a manual retake re-opened it, records `round_not_final`. An open appeal on the
-- candidate (`decision_use_blocked_at`) records `decision_blocked`. Nothing here reads or writes
-- `candidates.status`: a TA status change can neither block nor change an R1 status.
create or replace function screening_v2.r1_apply_status_effect(
  p_round_id uuid,
  p_assessment_id uuid,
  p_recommendation text,
  p_audit jsonb default '{}'::jsonb,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
  v_blocked timestamptz;
  v_rec text := case when p_recommendation in ('advance', 'hold', 'reject') then p_recommendation else null end;
  v_audit jsonb := case
    when octet_length(coalesce(p_audit, '{}'::jsonb)::text) <= 2048 then coalesce(p_audit, '{}'::jsonb)
    else jsonb_build_object('audit_input', 'truncated')
  end;
  v_write text;
  v_written timestamptz;
  v_pending timestamptz;
begin
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then return jsonb_build_object('status', 'settings_missing'); end if;

  select * into v_round from screening_v2.interview_rounds where id = p_round_id for update;
  if not found then return jsonb_build_object('status', 'round_not_found'); end if;
  if v_round.assessment_id is distinct from p_assessment_id then
    return jsonb_build_object('status', 'superseded');
  end if;
  -- An effect already recorded for this assessment is never re-applied, whatever the switch says
  -- now: turning auto-status on later changes no older round.
  if v_round.status_write_assessment_id is not distinct from p_assessment_id then
    return jsonb_build_object('status', 'already_applied', 'status_write', v_round.status_write);
  end if;
  -- The recommendation attach stored on the round (null unless the score was valid) is the
  -- only one that may be applied.
  if v_round.recommendation is distinct from v_rec then
    return jsonb_build_object('status', 'recommendation_mismatch');
  end if;

  if v_rec is null then
    v_write := 'human_review';
  elsif v_rec = 'hold' then
    v_write := 'hold_flag';
  elsif v_round.status not in ('completed', 'expired') then
    -- D1: an R1 status is set only when the round is FINAL. A round HR cancelled before the scorer
    -- attached, or one a manual retake re-opened (`invited`), has been changed by a human since the
    -- session ended: that change wins and nothing is set.
    v_write := 'round_not_final';
  elsif not v_settings.auto_status_enabled then
    v_write := 'flag_off';
  else
    -- The ONE candidate column read: an open appeal blocks decision use (unchanged rule). The round's
    -- foreign key guarantees the candidate exists. FOR SHARE, as 0122's FOR UPDATE did, serialises
    -- with an appeal being opened (create_appeal UPDATEs this row) so the check cannot miss it; nothing
    -- is written to the candidate. Lock order: settings, round, then the candidate (share). Neither
    -- create_appeal nor any TA status writer locks a round or r1_settings, so no cycle can form.
    select c.decision_use_blocked_at into v_blocked
      from screening_v2.candidates c where c.id = v_round.candidate_id
       for share;
    if v_blocked is not null then
      v_write := 'decision_blocked';
    elsif v_rec = 'advance' then
      v_write := 'advanced';
      v_written := p_now;
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
         'interview_round', p_round_id::text, 'success',
         v_audit || jsonb_build_object(
           'actor', 'system:r1', 'resource', 'r1_status', 'stage', 'applied',
           'round_id', p_round_id, 'candidate_id', v_round.candidate_id,
           'assessment_id', p_assessment_id,
           'prior_r1_status', v_round.status_write, 'new_r1_status', 'advanced'));
    else
      -- reject: open the cancellable 24 h window on the round.
      v_write := 'pending_reject';
      v_pending := p_now + interval '24 hours';
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
         'interview_round', p_round_id::text, 'pending',
         v_audit || jsonb_build_object(
           'actor', 'system:r1', 'resource', 'r1_status', 'stage', 'pending_reject_opened',
           'round_id', p_round_id, 'candidate_id', v_round.candidate_id,
           'assessment_id', p_assessment_id,
           'prior_r1_status', v_round.status_write, 'new_r1_status', 'pending_reject',
           'pending_until', v_pending));
    end if;
  end if;

  update screening_v2.interview_rounds
     set status_write = v_write,
         status_write_assessment_id = p_assessment_id,
         -- The new assessment's decision REPLACES the round's previous one (the latest attempt is the
         -- round's result). Nothing of an earlier decision carries over: a stale status_written_at
         -- would leave a new pending reject that neither the due sweep nor HR's cancel can ever close
         -- (both require it null), and would mis-order the override window; a stale cancel stamp
         -- would describe a decision that is no longer the round's. The audit rows keep the history.
         status_written_at = v_written,
         pending_reject_cancelled_at = null,
         pending_reject_cancelled_by = null,
         pending_reject_until = case when v_write = 'pending_reject' then v_pending else null end,
         -- Kept only while a window is open: the close of the window audits with the same versions.
         status_write_audit = case when v_write = 'pending_reject' then v_audit else null end,
         updated_at = p_now
   where id = p_round_id;

  return jsonb_build_object('status', 'ok', 'status_write', v_write, 'pending_reject_until', v_pending);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §5. r1_check_override_rate: R1-level overrides only.
-- ---------------------------------------------------------------------------------------------
-- An R1 reject decision is RESOLVED when it was executed (`rejected`) or cancelled by HR
-- (`pending_reject_cancelled`). It counts as an OVERRIDE when HR cancelled the pending R1 reject:
-- the one HR act that undoes an R1 decision on the round. (A manual retake re-opens the round
-- before or after a decision; the next attempt's score is a new decision, not an override.) The
-- candidate's status is NOT read: 0122 also counted an executed reject whose candidate later left
-- `rejected`, which a TA phone result could cause. Same window (the latest 20 resolved since the
-- owner last switched auto-status on), same threshold (> 10 %), same audited auto-disable.
create or replace function screening_v2.r1_check_override_rate(
  p_now timestamptz default now(),
  p_window integer default 20,
  p_threshold_pct numeric default 10
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_n integer;
  v_over integer;
  v_disabled boolean := false;
begin
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then return jsonb_build_object('status', 'settings_missing'); end if;

  select count(*), count(*) filter (where w.status_write = 'pending_reject_cancelled')
    into v_n, v_over
    from (
      select r.status_write
        from screening_v2.interview_rounds r
       where r.status_write in ('rejected', 'pending_reject_cancelled')
         and coalesce(r.status_written_at, r.pending_reject_cancelled_at)
               > coalesce(v_settings.override_window_reset_at, '-infinity'::timestamptz)
       order by coalesce(r.status_written_at, r.pending_reject_cancelled_at) desc nulls last, r.id
       limit greatest(1, least(coalesce(p_window, 20), 200))
    ) w;

  if v_settings.auto_status_enabled and v_n > 0 and v_over * 100 > p_threshold_pct * v_n then
    update screening_v2.r1_settings
       set auto_status_enabled = false, updated_by = null, updated_at = p_now
     where singleton;
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'config_changed',
       'r1_settings', 'default', 'success',
       jsonb_build_object('actor', 'system:r1', 'reason', 'override_rate_exceeded',
                          'window', v_n, 'overrides', v_over,
                          'threshold_pct', p_threshold_pct));
    v_disabled := true;
  end if;

  return jsonb_build_object('status', 'ok', 'window', v_n, 'overrides', v_over, 'disabled', v_disabled);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §6. r1_apply_due_pending_rejects: close due 24 h windows on the round.
-- ---------------------------------------------------------------------------------------------
-- A window that closes while auto-status is OFF (the owner or the override monitor switched it
-- off), that is overdue by more than an hour (`window_stale`: the loop did not run), whose round is
-- no longer final (a manual retake or a cancel), or whose candidate has an open appeal, is DROPPED,
-- never executed. Otherwise the round's R1 status becomes `rejected`. The candidate's status is never
-- read or written, so a TA status change during the window changes nothing here.
create or replace function screening_v2.r1_apply_due_pending_rejects(
  p_now timestamptz default now(),
  p_limit integer default 50
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
  v_ids uuid[];
  v_id uuid;
  v_applied integer := 0;
  v_drop text;
  v_blocked timestamptz;
  v_audit jsonb;
begin
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then return 0; end if;

  select coalesce(array_agg(x.id), '{}'::uuid[]) into v_ids
    from (
      select r.id
        from screening_v2.interview_rounds r
       where r.status_write = 'pending_reject'
         and r.status_written_at is null
         and r.pending_reject_until <= p_now
       order by r.pending_reject_until, r.id
       limit greatest(1, least(coalesce(p_limit, 50), 500))
    ) x;

  foreach v_id in array v_ids loop
    select * into v_round from screening_v2.interview_rounds where id = v_id for update;
    if not found or v_round.status_write is distinct from 'pending_reject'
       or v_round.status_written_at is not null then
      continue;
    end if;
    v_drop := null;
    -- The versions the window was opened with ride along on every audit row written here.
    v_audit := coalesce(v_round.status_write_audit, '{}'::jsonb);
    -- FOR SHARE: the same appeal serialisation and lock order (settings, round, candidate) as §4.
    select c.decision_use_blocked_at into v_blocked
      from screening_v2.candidates c where c.id = v_round.candidate_id
       for share;
    if not v_settings.auto_status_enabled then
      v_drop := 'auto_status_off';
    elsif v_round.pending_reject_until < p_now - interval '1 hour' then
      -- Overdue by more than the grace period: the status loop did not run while R1 was
      -- switched off (or the API was down). The window HR saw closed long ago, so the
      -- reject is not executed late; a human decides.
      v_drop := 'window_stale';
    elsif v_round.status not in ('completed', 'expired') then
      -- A manual retake re-opened the round (or HR cancelled it) after the window opened.
      v_drop := 'round_not_final';
    elsif v_blocked is not null then
      v_drop := 'decision_blocked';
    end if;

    if v_drop is not null then
      update screening_v2.interview_rounds
         set status_write = 'pending_reject_dropped', pending_reject_until = null, updated_at = p_now
       where id = v_id;
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
         'interview_round', v_id::text, 'failure',
         v_audit || jsonb_build_object(
           'actor', 'system:r1', 'resource', 'r1_status', 'stage', 'pending_reject_dropped',
           'reason', v_drop, 'round_id', v_id, 'candidate_id', v_round.candidate_id,
           'assessment_id', v_round.assessment_id,
           'prior_r1_status', 'pending_reject', 'new_r1_status', 'pending_reject_dropped'));
      continue;
    end if;

    update screening_v2.interview_rounds
       set status_write = 'rejected', status_written_at = p_now, updated_at = p_now
     where id = v_id;
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
       'interview_round', v_id::text, 'success',
       v_audit || jsonb_build_object(
         'actor', 'system:r1', 'resource', 'r1_status', 'stage', 'applied',
         'round_id', v_id, 'candidate_id', v_round.candidate_id,
         'assessment_id', v_round.assessment_id,
         'prior_r1_status', 'pending_reject', 'new_r1_status', 'rejected'));
    v_applied := v_applied + 1;
  end loop;

  perform screening_v2.r1_check_override_rate(p_now);
  return v_applied;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §7. r1_cancel_pending_reject: lifted from 0122 §7, ONE marked hunk (R1-OWN-b).
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.r1_cancel_pending_reject(
  p_round_id uuid,
  p_actor uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
begin
  if p_actor is null then return jsonb_build_object('status', 'actor_required'); end if;
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then return jsonb_build_object('status', 'settings_missing'); end if;

  select * into v_round from screening_v2.interview_rounds where id = p_round_id for update;
  if not found then return jsonb_build_object('status', 'round_not_found'); end if;
  if v_round.status_write is distinct from 'pending_reject' or v_round.status_written_at is not null then
    return jsonb_build_object('status', 'not_pending');
  end if;

  update screening_v2.interview_rounds
     set status_write = 'pending_reject_cancelled',
         pending_reject_until = null,
         pending_reject_cancelled_at = p_now,
         pending_reject_cancelled_by = p_actor,
         updated_at = p_now
   where id = p_round_id;
  -- ▼ 0156 R1-OWN-b HR's cancel changes the R1 status on the round, not the candidate's status
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'interview_round', p_round_id::text,
     'success',
     jsonb_build_object('resource', 'r1_status', 'stage', 'pending_reject_cancelled',
                        'round_id', p_round_id, 'candidate_id', v_round.candidate_id,
                        'assessment_id', v_round.assessment_id,
                        'prior_r1_status', 'pending_reject', 'new_r1_status', 'pending_reject_cancelled'));
  -- ▲ 0156 R1-OWN-b HR's cancel changes the R1 status on the round, not the candidate's status

  return jsonb_build_object('status', 'ok', 'override',
                            screening_v2.r1_check_override_rate(p_now));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §8. relabel_zero_answer_phone_engagement: lifted from 0125 §5b, ONE marked hunk (R1-OWN-c).
-- ---------------------------------------------------------------------------------------------
-- The candidate move (step 2) required the zero-answer phone row to be the candidate's latest
-- assessment of ANY pipeline, so an R1 interview scored after it silently stopped the TA relabel.
-- It now compares with the candidate's latest TA assessment: R1 rows (by their round session, the
-- predicate the funnel views use since 0122) are left out. Every other line is the 0125 text.
create or replace function screening_v2.relabel_zero_answer_phone_engagement(
  p_engagement_id uuid,
  p_actor_id      uuid,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_system constant uuid := '00000000-0000-0000-0000-000000000000';
  v_eng        screening_v2.phone_engagements%rowtype;
  v_asm_id     uuid;
  v_asm_cand   uuid;
  v_asm_at     timestamptz;
  v_asm_source text;
  v_asm_grade  text;
  v_asm_answered integer;
  v_actor_type text;
  v_moved      integer;
begin
  if p_engagement_id is null or p_actor_id is null or p_now is null then
    return jsonb_build_object('status', 'not_eligible', 'reason', 'invalid_request');
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where id = p_engagement_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_eligible', 'reason', 'not_found');
  end if;

  -- Idempotent: a second call (a queue retry, an operator re-run) writes
  -- nothing.
  if v_eng.state = 'failed' and v_eng.state_reason = 'screening_abandoned' then
    return jsonb_build_object('status', 'already',
                              'engagement_id', v_eng.id,
                              'session_id', v_eng.session_id);
  end if;

  if v_eng.state is distinct from 'completed'
     or v_eng.terminal_at is null
     or v_eng.session_id is null then
    return jsonb_build_object('status', 'not_eligible', 'reason', 'not_completed',
                              'engagement_id', v_eng.id);
  end if;

  -- The bound session's LATEST assessment, exactly as the §5a interlock
  -- reads it.
  select a.id, a.candidate_id, a.created_at, a.source, a.evidence_grade,
         a.evidence_answered
    into v_asm_id, v_asm_cand, v_asm_at, v_asm_source, v_asm_grade,
         v_asm_answered
    from screening_v2.assessments a
   where a.session_id = v_eng.session_id
   order by a.created_at desc, a.revision desc, a.id desc
   limit 1;
  if v_asm_id is null
     or v_asm_source is distinct from 'phone'
     or v_asm_grade is distinct from 'insufficient'
     or v_asm_answered is distinct from 0 then
    return jsonb_build_object('status', 'not_eligible', 'reason', 'not_zero_answer',
                              'engagement_id', v_eng.id);
  end if;

  v_actor_type := case when p_actor_id = c_system then 'system' else 'recruiter' end;

  -- 1. The relabel. The GUC is transaction-local, names THIS engagement and
  --    is cleared straight after, so no later statement in the transaction
  --    can ride it.
  perform pg_catalog.set_config('screening_v2.zero_answer_relabel', v_eng.id::text, true);
  update screening_v2.phone_engagements
     set state        = 'failed',
         state_reason = 'screening_abandoned',
         version      = version + 1,
         updated_at   = p_now
   where id = v_eng.id;
  perform pg_catalog.set_config('screening_v2.zero_answer_relabel', '', true);

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata,
     created_at)
  values
    (p_actor_id, v_actor_type, 'screening_failed', 'phone_engagement',
     v_eng.id::text, 'success',
     jsonb_build_object('from', 'completed', 'to', 'failed',
                        'reason', 'screening_abandoned', 'migration', '0125',
                        'session_id', v_eng.session_id),
     p_now);

  -- 2. The candidate, under the 0114 §4e guards. Never `queued`.
  update screening_v2.candidates c
     set status = 'screening'
   where c.id = v_asm_cand
     and c.status = 'screened'
     and c.decision_use_blocked_at is null
     and (select l.id
            from screening_v2.assessments l
           where l.candidate_id = c.id
             -- ▼ 0156 R1-OWN-c the candidate's latest TA assessment: an R1 interview row never counts
             and not exists (select 1 from screening_v2.call_sessions rs
                              where rs.id = l.session_id and rs.interview_round_id is not null)
             -- ▲ 0156 R1-OWN-c the candidate's latest TA assessment: an R1 interview row never counts
           order by l.created_at desc, l.revision desc, l.id desc
           limit 1) = v_asm_id
     and not exists (
       select 1
         from screening_v2.audit_events ae
        where ae.action = 'candidate_status_changed'
          and ae.target_type = 'candidate'
          and ae.target_id = c.id::text
          and ae.actor_type <> 'system'
          and ae.created_at >= v_asm_at);
  get diagnostics v_moved = row_count;

  if v_moved > 0 then
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata,
       created_at)
    values
      (p_actor_id, v_actor_type, 'candidate_status_changed', 'candidate',
       v_asm_cand::text, 'success',
       jsonb_build_object('from', 'screened', 'to', 'screening',
                          'reason', 'screening_abandoned', 'migration', '0125'),
       p_now);
  end if;

  return jsonb_build_object('status', 'applied',
                            'engagement_id', v_eng.id,
                            'session_id', v_eng.session_id,
                            'candidate_moved', v_moved > 0);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges (re-stated, unchanged: service_role only) and comments.
-- ---------------------------------------------------------------------------------------------
revoke all on function
  screening_v2.r1_attach_assessment(uuid, uuid, uuid, text, numeric, boolean, jsonb, timestamptz),
  screening_v2.r1_apply_status_effect(uuid, uuid, text, jsonb, timestamptz),
  screening_v2.r1_check_override_rate(timestamptz, integer, numeric),
  screening_v2.r1_apply_due_pending_rejects(timestamptz, integer),
  screening_v2.r1_cancel_pending_reject(uuid, uuid, timestamptz),
  screening_v2.relabel_zero_answer_phone_engagement(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function
  screening_v2.r1_attach_assessment(uuid, uuid, uuid, text, numeric, boolean, jsonb, timestamptz),
  screening_v2.r1_apply_status_effect(uuid, uuid, text, jsonb, timestamptz),
  screening_v2.r1_check_override_rate(timestamptz, integer, numeric),
  screening_v2.r1_apply_due_pending_rejects(timestamptz, integer),
  screening_v2.r1_cancel_pending_reject(uuid, uuid, timestamptz),
  screening_v2.relabel_zero_answer_phone_engagement(uuid, uuid, timestamptz)
  to service_role;

comment on column screening_v2.interview_rounds.status_write is
  'The R1 interview''s OWN status (0156), never the candidate''s screening status: advanced (R1 '
  'Selected), pending_reject (R1 Reject pending until pending_reject_until), rejected (R1 Rejected), '
  'pending_reject_cancelled (HR cancelled it), hold_flag (R1 Borderline); flag_off, human_review, '
  'round_not_final, decision_blocked and pending_reject_dropped record an effect not applied; '
  'cas_lost is historic (0122) and no longer written.';

comment on column screening_v2.r1_settings.auto_status_enabled is
  'When true, a scored R1 verdict sets the R1 interview''s own status on the round (0156): Select at '
  'once, Reject after a 24 h window HR can cancel, Borderline as a flag. It never changes the '
  'candidate''s screening status.';

comment on function screening_v2.r1_apply_status_effect(uuid, uuid, text, jsonb, timestamptz) is
  '0156: sets the R1 interview''s own status on the round (advanced, pending_reject, hold_flag, or a '
  'not-applied record). Never reads or writes candidates.status; audits resource_update on the round.';

comment on function screening_v2.r1_apply_due_pending_rejects(timestamptz, integer) is
  '0156: closes due 24 h pending R1 rejects on the round (rejected, or dropped with a reason). Never '
  'reads or writes candidates.status.';

comment on function screening_v2.r1_check_override_rate(timestamptz, integer, numeric) is
  '0156: switches auto-status off at more than 10 % HR cancels of pending R1 rejects over the latest 20 '
  'resolved R1 reject decisions since the last re-enable. Reads no candidate column.';

comment on function screening_v2.relabel_zero_answer_phone_engagement is
  '0125 (M013 S02, D1): relabels a completed phone engagement whose bound '
  'session''s latest assessment is a phone row graded insufficient with a '
  'measured evidence_answered = 0 -> failed/screening_abandoned (terminal_at '
  'and every other column unchanged), and moves the candidate screened -> '
  'screening (never queued) under the 0114 §4e guards (latest TA assessment, '
  'R1 interview rows excluded since 0156; not decision-blocked; no human status '
  'change since). Audits screening_failed (phone_engagement) and '
  'candidate_status_changed with metadata {from, to, reason: screening_abandoned, '
  'migration: 0125}. Never requeues, rescreens, creates an attempt, ledger row or '
  'job, or touches the Ashby link.';
