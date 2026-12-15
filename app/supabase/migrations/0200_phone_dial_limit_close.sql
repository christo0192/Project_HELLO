-- =====================================================================
-- 0200 — one-time close of the waiting candidates who already have 3 or
-- more dials in their current cycle.
--
-- WHY. 0199 limits every engagement row (one screening cycle) to
-- phone_max_dials_per_cycle() (3) dials that reached the phone: admission
-- closes a row at or above the limit instead of dialling it. Rows already at
-- or above the limit would close at their next offer; the owner asked for
-- them to be closed now ("Closes 34 waiting candidates now"), so the list
-- stops showing them as queued.
--
-- THE RULE (the 0199 admission rule, word for word). Every engagement row
-- that is
--   * waiting: state eligible or awaiting_retry (never pending_prereqs,
--     scheduled, dialing, in_call, reconnecting, nor a terminal row),
--   * not bound to a session (consent was given on an earlier leg: the
--     reconnect and stranded-session paths own it),
--   * without a live appointment (scheduled or confirmed),
--   * without an owed callback (phone_engagement_callback_owed: a booked slot
--     that has not yet bought one placed dial),
--   * and whose dials that reached the phone
--     (phone_engagement_reached_dials) are at or above
--     phone_max_dials_per_cycle()
-- is closed as 0199 closes it: state abandoned_no_answer, state_reason
-- dial_limit_reached, terminal_at = now(), version + 1. Nothing else changes:
-- no budget is charged, the epoch, the session, the consent record and
-- next_eligible_at keep their values, nothing is suppressed, nothing is
-- written to Ashby, no attempt or job is written. A null or non-positive
-- limit closes nobody.
--
-- THE EDGE. As 0197: awaiting_retry -> abandoned_no_answer is legal; from
-- eligible the only legal path is eligible -> dialing -> abandoned_no_answer,
-- taken in two UPDATEs inside this one transaction on a locked row (the middle
-- state is never committed). The trigger is not changed.
--
-- AUDIT. One phone_call_events row per closed engagement: source internal,
-- provider_event_id dialcap:<engagement id> (the id 0199's admission close
-- uses; a row is closed once, by one of the two), event_type
-- engagement.dial_limit_closed, no attempt and no epoch, applied, metadata
-- {prior_state, dials, limit, reason, cycle}. Count after deploy:
--   select count(*) from screening_v2.phone_call_events
--    where source = 'internal' and event_type = 'engagement.dial_limit_closed';
-- A NOTICE also reports the closed count, how many of those were on cycle 3
-- (a Rescreen cannot reopen those), and the rows at or above the limit left
-- open, by why.
--
-- LOCKS. Row locks on the rows that will be closed, and only those, in id
-- order, bounded by the lock_timeout below. No skip locked. If a lock is held
-- too long the file raises and rolls back (nothing is closed), the production
-- migrate job fails and the API deploy is skipped; re-running Deploy (Fly) is
-- safe. No table, index, trigger, constraint or function is created or
-- changed.
--
-- RE-RUN. A second application closes nobody: closed rows are terminal and
-- fall out of the rule. Future rows are closed by 0199 at admission.
--
-- ROLLBACK. Terminal rows are immutable; a wrongly closed candidate is put
-- back by HR's Rescreen (a new cycle; refused at cycle 3, so a cycle-3 row
-- closed here is final).
-- =====================================================================

set local lock_timeout = '10s';

do $dialclose$
declare
  v_limit  integer := screening_v2.phone_max_dials_per_cycle();
  v_now    timestamptz := now();
  v_closed integer := 0;
  v_cycle3 integer := 0;
  v_left   integer := 0;
  v_bound  integer := 0;
  v_appt   integer := 0;
  v_owed   integer := 0;
  v_other  integer := 0;
  v_dials  integer;
  v_n      integer;
  r        record;
begin
  if v_limit is null or v_limit <= 0 then
    raise notice 'dial limit close 0200: limit % closes nobody', coalesce(v_limit::text, 'null');
    return;
  end if;

  -- Only the rows that will be closed are returned, and so locked.
  for r in
    select e.id, e.state, e.cycle_number
      from screening_v2.phone_engagements e
     where e.state in ('eligible','awaiting_retry')
       and e.terminal_at is null
       and e.session_id is null
       and not exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = e.id
                          and ap.status in ('scheduled','confirmed'))
       and not screening_v2.phone_engagement_callback_owed(e.id)
       and screening_v2.phone_engagement_reached_dials(e.id) >= v_limit
     order by e.id
       for update of e
  loop
    -- Under the lock, in a fresh statement: an attempt or appointment
    -- committed while this block waited for the row is seen here.
    select screening_v2.phone_engagement_reached_dials(e.id)
      into v_dials
      from screening_v2.phone_engagements e
     where e.id = r.id
       and e.state in ('eligible','awaiting_retry')
       and e.terminal_at is null
       and e.session_id is null
       and not exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = e.id
                          and ap.status in ('scheduled','confirmed'))
       and not screening_v2.phone_engagement_callback_owed(e.id);

    if v_dials is null or v_dials < v_limit then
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
          raise exception 'dial limit close 0200: % moved % rows to dialing', r.id, v_n;
        end if;
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached',
               terminal_at = v_now, updated_at = v_now
         where id = r.id and state = 'dialing';
      else
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached',
               terminal_at = v_now, version = version + 1, updated_at = v_now
         where id = r.id and state = 'awaiting_retry';
      end if;
      get diagnostics v_n = row_count;
      if v_n <> 1 then
        raise exception 'dial limit close 0200: % closed % rows', r.id, v_n;
      end if;

      insert into screening_v2.phone_call_events
        (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
         received_at, applied, ignored_reason, metadata, created_at)
      values
        ('internal', 'dialcap:' || r.id::text, r.id, null, null,
         'engagement.dial_limit_closed', v_now, true, null,
         jsonb_build_object('prior_state', r.state, 'dials', v_dials, 'limit', v_limit,
                            'reason', 'dial_limit_reached', 'cycle', r.cycle_number),
         v_now);

      v_closed := v_closed + 1;
      if r.cycle_number >= 3 then
        v_cycle3 := v_cycle3 + 1;
      end if;
    end if;
  end loop;

  -- Report only, no lock: open rows still at or above the limit, by why
  -- (first matching reason wins, in this order).
  with open_rows as (
    select e.state, e.session_id,
           exists (select 1 from screening_v2.phone_appointments ap
                    where ap.engagement_id = e.id
                      and ap.status in ('scheduled','confirmed')) as has_appt,
           screening_v2.phone_engagement_callback_owed(e.id) as owed
      from screening_v2.phone_engagements e
     where e.terminal_at is null
       and screening_v2.phone_engagement_reached_dials(e.id) >= v_limit
  )
  select count(*) filter (where state not in ('eligible','awaiting_retry')),
         count(*) filter (where state in ('eligible','awaiting_retry') and session_id is not null),
         count(*) filter (where state in ('eligible','awaiting_retry') and session_id is null
                                and has_appt),
         count(*) filter (where state in ('eligible','awaiting_retry') and session_id is null
                                and not has_appt and owed)
    into v_other, v_bound, v_appt, v_owed
    from open_rows;

  raise notice 'dial limit close 0200: closed % (cycle 3: %), left open after recheck %, '
               'bound to a session %, live appointment %, callback owed %, not waiting %, limit %',
               v_closed, v_cycle3, v_left, v_bound, v_appt, v_owed, v_other, v_limit;
end
$dialclose$;
