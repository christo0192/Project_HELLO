-- 0255_phone_put_back_slot.sql
-- A put-back gives the booked slot back too.
--
-- A dial is admitted before a call server is found. For a booked call (kind `scheduled`) admission
-- marks the appointment `fulfilled` (0208). When no server is free, abandon_phone_attempt_infra (0083)
-- undoes the admission: the attempt is abandoned as `infra_deferred`, nothing is charged and the
-- engagement goes back to `scheduled` with a short wait. The appointment stayed `fulfilled`, and a
-- `scheduled` engagement is dialled only through a live appointment, so the call-back was lost until
-- expire_phone_appointments (0114) released it for 09:00 the next day.
--
-- This file re-declares ONE function, abandon_phone_attempt_infra, from 0083 (its only declaration), byte for
-- byte plus one marked hunk; stripping the hunk gives the 0083 body back. Same signature, search_path,
-- grants, audit row and return value. Nothing else changes.
--
-- WHAT REACTS TO A SLOT THAT IS LIVE AGAIN
--   dialling    the due reads list it again once next_eligible_at (the 0083 wait) has passed: the due read,
--               the separate call-back read and list_phone_wa_book_due, all through that same check.
--   missed      expire_phone_appointments treats it as any live slot: past its end plus the grace it is
--               `missed` and the engagement is eligible the same day. A WhatsApp booking keeps its own rule
--               (0246: never dialled after its slot; an ordinary call waits until the next day).
--   WhatsApp    nothing is sent when a slot changes. The planner writes only for `eligible` cycles. With the
--               slot live, Change time and Cancel this time work again, as before the admission.
--   bookings    one live slot per engagement as always; a new booking supersedes it.
--   screens     the calendar, the candidate page, Ask Hiku and the Ashby panel read live slots, so they show
--               the booked time again. No trigger on phone_appointments but the window one (0092: a change of
--               status only is not checked against the calling window).
--
-- DEPLOY: one function body. No table, index, grant or signature changes, no lock on any table, no custom SET
-- clause (the migration role is not a superuser). Independent of 0254. Re-runnable.
-- ROLLBACK: a forward migration that re-declares the 0083 body (this body without the hunk). Slots already
-- given back need nothing: they are ordinary live slots.

set local lock_timeout = '10s';

create or replace function screening_v2.abandon_phone_attempt_infra(
  p_attempt_id     uuid,
  p_backoff_seconds integer     default 300,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_att      screening_v2.phone_call_attempts%rowtype;
  v_eng_id   uuid;
  v_restored integer;
  v_jobs     integer;
  v_backoff  integer;
begin
  if p_attempt_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  -- Clamp the backoff defensively in SQL: the app clamps too, but the RPC is
  -- service-role callable directly and must not trust its input. [60,3600].
  v_backoff := greatest(60, least(coalesce(p_backoff_seconds, 300), 3600));

  -- Peek at the attempt (unlocked) to find its engagement, then take the
  -- ENGAGEMENT lock first (pinned suffix of the admission order), then
  -- re-verify the attempt under that lock. Mirrors reclaim's lock discipline.
  select engagement_id into v_eng_id
    from screening_v2.phone_call_attempts
   where id = p_attempt_id;
  if not found then
    return jsonb_build_object('status', 'unknown_attempt');
  end if;

  perform 1
    from screening_v2.phone_engagements
   where id = v_eng_id
   for update;

  select * into v_att
    from screening_v2.phone_call_attempts
   where id = p_attempt_id
     and state in ('admitted','ringing','answered_unclassified','human','machine')
   for update;
  if not found then
    -- Already terminal (a duplicate refusal, or the reclaimer won): a no-op
    -- success, never a double-restore.
    return jsonb_build_object('status', 'already_ended');
  end if;

  update screening_v2.phone_call_attempts
     set state         = 'abandoned',
         -- The DEDICATED discriminator: this abandonment is an infra defer, not
         -- a lease reclaim. The narrowed per-IST-day index and admission's two
         -- daily pre-checks exclude exactly this (state='abandoned' AND
         -- abandon_reason='infra_deferred') pair, so ONLY this row — never a
         -- reclaim-abandoned answered call — frees the same-day redial.
         abandon_reason = 'infra_deferred',
         outcome_class = null,
         lease_token   = null,
         lease_owner   = null,
         ended_at      = p_now
   where id = v_att.id;

  -- Complete the attempt's pending/delayed dial job so no orphan lingers.
  update screening_v2.job_queue
     set status       = 'completed',
         completed_at = p_now
   where name = 'phone.dial'
     and dedup_key = 'phone.dial:' || v_att.id::text
     and status in ('pending', 'delayed');
  get diagnostics v_jobs = row_count;

  -- Restore the engagement to the state it was admitted from — transition
  -- #30, the same restore reclaim performs. `worker_not_ready` gates BEFORE
  -- disclosure, so the engagement is `dialing` here; `in_call` is included
  -- for symmetry with reclaim (a defensive superset that costs nothing).
  --
  -- P3: push `next_eligible_at` forward by the clamped backoff so a
  -- persistently-broken pool defers once per window, not once per tick. The
  -- bump is `greatest(now, next_eligible_at) + backoff` so it never SHORTENS a
  -- longer existing backoff. The due read filters eligible engagements on
  -- `next_eligible_at`, so this suppresses the immediate re-admit that would
  -- otherwise churn.
  update screening_v2.phone_engagements
     set state           = v_att.prior_engagement_state,
         state_reason    = 'infra_deferred',
         next_eligible_at = greatest(p_now, coalesce(next_eligible_at, p_now))
                            + (v_backoff * interval '1 second'),
         version         = version + 1,
         updated_at      = p_now
   where id = v_att.engagement_id
     and terminal_at is null
     and state in ('dialing', 'in_call');
  get diagnostics v_restored = row_count;
  -- ▼ 0255 put back slot
  -- Admission spent the booked slot (`fulfilled`) before it was known whether a
  -- call server was free. Nobody was called, so the slot is live again, with the
  -- status it had: only the candidate's own confirmation on a call stamps
  -- confirmed_at, and it writes `confirmed`; every other booking is `scheduled`.
  -- Exactly the slot THIS admission spent: it wrote updated_at = its p_now, the
  -- attempt's admitted_at. Left spent when the person has spoken since then:
  -- another slot is live, or was made or ended meanwhile (moved, cancelled); a
  -- do-not-call entry; a STOP or a Not interested on WhatsApp.
  -- Locks: the engagement is held from above and every writer of an appointment
  -- takes it first, so this is the lane's order (engagement, then appointment).
  -- A slot that cannot go back never fails the put-back.
  if v_restored > 0
     and v_att.kind = 'scheduled'
     and v_att.prior_engagement_state = 'scheduled' then
    begin
      update screening_v2.phone_appointments a
         set status     = case when a.confirmed_at is null then 'scheduled' else 'confirmed' end,
             version    = a.version + 1,
             updated_at = p_now
       where a.engagement_id = v_att.engagement_id
         and a.status = 'fulfilled'
         and a.updated_at = v_att.admitted_at
         and not exists (
           select 1 from screening_v2.phone_appointments o
            where o.engagement_id = a.engagement_id
              and o.id <> a.id
              and (o.status in ('scheduled','confirmed')
                   or o.updated_at >= v_att.admitted_at))
         and not exists (
           select 1
             from screening_v2.phone_engagements e
             join screening_v2.candidates c on c.id = e.candidate_id
             join screening_v2.phone_suppressions s
               on s.candidate_id = c.id
               or s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164)
            where e.id = a.engagement_id)
         and not exists (
           select 1
             from screening_v2.phone_engagements e
             join screening_v2.whatsapp_threads t
               on t.application_link_id = e.application_link_id
            where e.id = a.engagement_id
              and greatest(t.opted_out_at, t.closed_at,
                           case when t.pending_confirm = 'stop' then t.pending_confirm_at end)
                  >= v_att.admitted_at);
    exception
      when unique_violation or check_violation or raise_exception then
        raise warning 'phone_slot_not_put_back: %', sqlstate;
    end;
  end if;
  -- ▲ 0255 put back slot

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_ended', 'phone_call_attempt', v_att.id::text, 'success',
     jsonb_build_object('engagement_id', v_att.engagement_id,
                        'attempt_seq', v_att.attempt_seq,
                        'attempt_state', 'abandoned',
                        'reason', 'infra_deferred',
                        'budget_charged', false,
                        'restored', v_restored > 0,
                        'restored_state',
                        case when v_restored > 0
                             then v_att.prior_engagement_state else null end,
                        'dial_jobs_completed', v_jobs,
                        -- P3: the backoff actually applied (post-clamp), so an
                        -- operator can see how long the engagement was deferred.
                        'backoff_seconds',
                        case when v_restored > 0 then v_backoff else null end));

  return jsonb_build_object(
    'status', 'abandoned',
    'restored', v_restored > 0,
    'backoff_seconds', case when v_restored > 0 then v_backoff else null end,
    'engagement_id', v_att.engagement_id);
end;
$$;

revoke all on function screening_v2.abandon_phone_attempt_infra(uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.abandon_phone_attempt_infra(uuid, integer, timestamptz)
  to service_role;

comment on function screening_v2.abandon_phone_attempt_infra(uuid, integer, timestamptz) is
  'Immediately abandon a post-admission, pre-originate attempt (worker_not_ready '
  'defer) and restore the engagement to its prior state — transition #30 without '
  'waiting for the lease to expire. Stamps abandon_reason=infra_deferred on the '
  'attempt (the discriminator the narrowed per-IST-day index and admission daily '
  'pre-checks key their exclusion on) and pushes next_eligible_at forward by a '
  'clamped [60,3600]s backoff so a broken pool defers once per window not per '
  'tick. CHARGES NO BUDGET. Same engagement redials the same IST day once the '
  'backoff elapses. Since 0255 a booked call also gets its slot back: the '
  'appointment this admission marked fulfilled is live again, unless the person '
  'moved, cancelled or opted out meanwhile. Service-role only.';

notify pgrst, 'reload schema';
