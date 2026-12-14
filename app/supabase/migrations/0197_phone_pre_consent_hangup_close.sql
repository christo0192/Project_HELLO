-- =====================================================================
-- 0197 — one-time close of the waiting candidates who already have 3 or
-- more pre-consent hang-ups in a row.
--
-- WHY. 0195 caps pre-consent hang-ups in a row at
-- phone_max_pre_consent_hangups() (3): the hang-up that reaches the limit
-- closes the engagement row as abandoned_no_answer / pre_consent_hangup_limit
-- ("Abandoned: hung up"). 0195 has no counter and no backfill, so a candidate
-- who was already past the limit when it shipped stays queued and is dialled
-- again, and is closed only by their own NEXT hang-up. The owner asked for
-- those queued candidates to be closed now, by the same rule, so they are not
-- dialled again.
--
-- THE RULE. Every engagement row that is
--   * waiting: state eligible or awaiting_retry (never pending_prereqs,
--     scheduled, dialing, in_call, reconnecting, nor a terminal row),
--   * not bound to a session (a bound row is a candidate who passed the
--     disclosure on an earlier leg; the stranded-session sweep resolves it),
--   * without a live appointment (scheduled or confirmed),
--   * and whose run of pre-consent hang-ups in a row, worked out over ALL its
--     attempts with the 0195 CASE word for word, is at or above
--     phone_max_pre_consent_hangups()
-- is closed exactly as the 0195 cap closes it: state abandoned_no_answer,
-- state_reason pre_consent_hangup_limit, terminal_at = now(), version + 1.
-- Nothing else changes: no budget is charged, the epoch, the session, the
-- consent record and next_eligible_at keep their values, nothing is
-- suppressed, nothing is written to Ashby, no attempt or job is written. A
-- null or non-positive limit closes nobody.
--
-- THE EDGE. The transition trigger allows awaiting_retry -> abandoned_no_answer
-- but not eligible -> abandoned_no_answer; from eligible the only legal way
-- there is the path a real cap close takes, eligible -> dialing ->
-- abandoned_no_answer. So an eligible row is moved along it in two UPDATEs
-- inside this one transaction. The row is locked and the middle state is
-- never committed, so no other session can see it; no CHECK ties dialing to
-- an attempt, and no trigger acts on the middle state (the candidate-list
-- trigger only marks the candidate dirty). The trigger is not changed and no
-- other writer gains the edge. This is done here and only here.
--
-- AUDIT. One phone_call_events row per closed engagement: source internal,
-- provider_event_id hangupclose:<engagement id>, event_type
-- engagement.hangup_limit_closed, no attempt and no epoch, applied, metadata
-- {prior_state, run, limit, reason}. Count after deploy:
--   select count(*) from screening_v2.phone_call_events
--    where source = 'internal' and event_type = 'engagement.hangup_limit_closed';
-- A NOTICE also reports closed / left open counts.
--
-- LOCKS. Row locks on the rows that will be closed, and only those, in id
-- order, bounded by the lock_timeout below. No skip locked: a skipped row
-- would stay queued and be dialled. If a lock is held too long the file
-- raises, the whole file rolls back (nothing is closed), the production
-- migrate job fails and the API deploy is skipped; re-running Deploy (Fly)
-- is safe. No table, index, trigger, constraint or function is created or
-- changed.
--
-- RE-RUN. A second application closes nobody: closed rows are terminal and
-- fall out of the rule. It is not a way to close future candidates: the live
-- 0195 cap handles those at their next hang-up.
--
-- ROLLBACK. Terminal rows are immutable; a wrongly closed candidate is put
-- back by HR's Rescreen (a new cycle, at most 3 cycles).
-- =====================================================================

set local lock_timeout = '10s';

do $hangclose$
declare
  v_limit  integer := screening_v2.phone_max_pre_consent_hangups();
  v_now    timestamptz := now();
  v_closed integer := 0;
  v_left   integer := 0;
  v_bound  integer := 0;
  v_appt   integer := 0;
  v_other  integer := 0;
  v_run    integer;
  v_n      integer;
  r        record;
begin
  if v_limit is null or v_limit <= 0 then
    raise notice 'hangup close 0197: limit % closes nobody', coalesce(v_limit::text, 'null');
    return;
  end if;

  -- Only the rows that will be closed are returned, and so locked.
  for r in
    select e.id, e.state
      from screening_v2.phone_engagements e
     where e.state in ('eligible','awaiting_retry')
       and e.terminal_at is null
       and e.session_id is null
       and not exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = e.id
                          and ap.status in ('scheduled','confirmed'))
       and (with prior as (
              select a.attempt_seq,
                     case
                       when a.state = 'abandoned'
                            and a.answered_at is null and a.classified_at is null
                         then 'skip'
                       when a.state = 'abandoned' then 'end'
                       when a.outcome_class in ('no_answer','busy','voicemail','provider_error')
                         then 'skip'
                       when a.outcome_class in ('cancelled','consent_failed')
                            and a.answered_at is null and a.classified_at is null
                         then 'skip'
                       when a.outcome_class = 'abandoned_pre_disclosure'
                            and exists (
                              select 1 from screening_v2.phone_call_events ev
                               where ev.attempt_id = a.id and ev.applied
                                 and ev.event_type in ('sip.participant_left',
                                                       'sip.connection_aborted'))
                            and not exists (
                              select 1 from screening_v2.phone_call_events ev
                               where ev.attempt_id = a.id and ev.applied
                                 and ev.event_type = 'candidate.deferred_pre_disclosure')
                         then 'count'
                       else 'end'
                     end as cls
                from screening_v2.phone_call_attempts a
               where a.engagement_id = e.id)
            select count(*)::integer
              from prior
             where cls = 'count'
               and attempt_seq > coalesce((select max(p.attempt_seq) from prior p
                                            where p.cls = 'end'), 0)) >= v_limit
     order by e.id
       for update of e
  loop
    -- Under the lock, in a fresh statement: an attempt committed while this
    -- block waited for the row is seen here.
    with prior as (
      select a.attempt_seq,
             case
               when a.state = 'abandoned'
                    and a.answered_at is null and a.classified_at is null
                 then 'skip'
               when a.state = 'abandoned' then 'end'
               when a.outcome_class in ('no_answer','busy','voicemail','provider_error')
                 then 'skip'
               when a.outcome_class in ('cancelled','consent_failed')
                    and a.answered_at is null and a.classified_at is null
                 then 'skip'
               when a.outcome_class = 'abandoned_pre_disclosure'
                    and exists (
                      select 1 from screening_v2.phone_call_events ev
                       where ev.attempt_id = a.id and ev.applied
                         and ev.event_type in ('sip.participant_left',
                                               'sip.connection_aborted'))
                    and not exists (
                      select 1 from screening_v2.phone_call_events ev
                       where ev.attempt_id = a.id and ev.applied
                         and ev.event_type = 'candidate.deferred_pre_disclosure')
                 then 'count'
               else 'end'
             end as cls
        from screening_v2.phone_call_attempts a
       where a.engagement_id = r.id)
    select count(*)::integer into v_run
      from prior
     where cls = 'count'
       and attempt_seq > coalesce((select max(p.attempt_seq) from prior p
                                    where p.cls = 'end'), 0);

    if v_run < v_limit then
      v_left := v_left + 1;
    else
      if r.state = 'eligible' then
        -- The one legal path from eligible: eligible -> dialing ->
        -- abandoned_no_answer. The middle state is never committed.
        update screening_v2.phone_engagements
           set state = 'dialing', version = version + 1, updated_at = v_now
         where id = r.id and state = 'eligible';
        get diagnostics v_n = row_count;
        if v_n <> 1 then
          raise exception 'hangup close 0197: % moved % rows to dialing', r.id, v_n;
        end if;
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'pre_consent_hangup_limit',
               terminal_at = v_now, updated_at = v_now
         where id = r.id and state = 'dialing';
      else
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'pre_consent_hangup_limit',
               terminal_at = v_now, version = version + 1, updated_at = v_now
         where id = r.id and state = 'awaiting_retry';
      end if;
      get diagnostics v_n = row_count;
      if v_n <> 1 then
        raise exception 'hangup close 0197: % closed % rows', r.id, v_n;
      end if;

      insert into screening_v2.phone_call_events
        (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
         received_at, applied, ignored_reason, metadata, created_at)
      values
        ('internal', 'hangupclose:' || r.id::text, r.id, null, null,
         'engagement.hangup_limit_closed', v_now, true, null,
         jsonb_build_object('prior_state', r.state, 'run', v_run, 'limit', v_limit,
                            'reason', 'pre_consent_hangup_limit'),
         v_now);

      v_closed := v_closed + 1;
    end if;
  end loop;

  -- Report only, no lock: open rows still at or above the limit, by why.
  with runs as (
    select e.state, e.session_id,
           exists (select 1 from screening_v2.phone_appointments ap
                    where ap.engagement_id = e.id
                      and ap.status in ('scheduled','confirmed')) as has_appt,
           (with prior as (
              select a.attempt_seq,
                     case
                       when a.state = 'abandoned'
                            and a.answered_at is null and a.classified_at is null
                         then 'skip'
                       when a.state = 'abandoned' then 'end'
                       when a.outcome_class in ('no_answer','busy','voicemail','provider_error')
                         then 'skip'
                       when a.outcome_class in ('cancelled','consent_failed')
                            and a.answered_at is null and a.classified_at is null
                         then 'skip'
                       when a.outcome_class = 'abandoned_pre_disclosure'
                            and exists (
                              select 1 from screening_v2.phone_call_events ev
                               where ev.attempt_id = a.id and ev.applied
                                 and ev.event_type in ('sip.participant_left',
                                                       'sip.connection_aborted'))
                            and not exists (
                              select 1 from screening_v2.phone_call_events ev
                               where ev.attempt_id = a.id and ev.applied
                                 and ev.event_type = 'candidate.deferred_pre_disclosure')
                         then 'count'
                       else 'end'
                     end as cls
                from screening_v2.phone_call_attempts a
               where a.engagement_id = e.id)
            select count(*)::integer
              from prior
             where cls = 'count'
               and attempt_seq > coalesce((select max(p.attempt_seq) from prior p
                                            where p.cls = 'end'), 0)) as run
      from screening_v2.phone_engagements e
     where e.terminal_at is null
  )
  select count(*) filter (where state in ('eligible','awaiting_retry') and session_id is not null),
         count(*) filter (where state in ('eligible','awaiting_retry') and session_id is null
                                and has_appt),
         count(*) filter (where state not in ('eligible','awaiting_retry'))
    into v_bound, v_appt, v_other
    from runs
   where run >= v_limit;

  raise notice 'hangup close 0197: closed %, left open after recheck %, bound to a session %, '
               'live appointment %, not waiting %, limit %',
               v_closed, v_left, v_bound, v_appt, v_other, v_limit;
end
$hangclose$;
