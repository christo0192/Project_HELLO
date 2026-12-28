-- =====================================================================
-- 0265_phone_inbound_own_time.sql: a caller's own time is booked although our wait between two calls still runs
--
-- WHY. A person who rings us and says "call me tomorrow at eleven" before the consent line was refused
-- (`slot_not_yet_eligible`) when our own wait ended later than that, for example a day after a call nobody
-- answered. The wish was lost. After consent it already worked, because the wait is over there (0257).
--
-- WHAT. schedule_phone_appointment (0257, byte for byte, plus the blocks marked `M065 inbound own time`): for a
-- booking said on a call (`candidate_voice`) while the newest attempt of the screening is an inbound one that was
-- answered, the wait no longer refuses the slot, and once the slot is written the wait ends at its start. Every other refusal comes
-- before that write and leaves the wait alone.
--
-- UNCHANGED. The day limit, the do-not-call list, "wrong person", closed screenings, a booking on a call we placed,
-- by the team, on WhatsApp or by the system.
--
-- AFTERWARDS. A cancelled or missed slot sets the wait to that moment, as before (0042, 0114); a moved one can only
-- shorten it.
--
-- DEPLOY. One function body; no table is touched. It needs 0257 and nothing later.
-- ROLLBACK. Run the function's text from 0257 again.
-- =====================================================================

set local lock_timeout = '5s';

-- schedule_phone_appointment: 0257, line 1420.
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
  -- ▼ M065 inbound booking declare
  v_hold    text;
  -- ▲ M065 inbound booking declare
  -- ▼ M065 inbound own time declare
  v_own_time boolean;
  -- ▲ M065 inbound own time declare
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
  -- ▼ M065 inbound booking hold
  -- A cycle opened by an inbound call: no slot for a person who asked not to be called, nor (unless the team
  -- books it) after "wrong person". A booking on any other engagement is unchanged.
  if v_eng.inbound_only then
    v_hold := screening_v2.phone_inbound_marker_hold(v_eng.id, p_source = 'hr_manual');
    if v_hold is not null then
      return jsonb_build_object('status', 'engagement_terminal',
                                'state', case when v_hold = 'suppressed' then 'opted_out' else v_eng.state end);
    end if;
  end if;
  -- ▲ M065 inbound booking hold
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
  -- ▼ M065 inbound own time
  -- The person rang us and names a time on that call: our own wait between two calls does not refuse it, and it is
  -- shortened below once the slot is written. Read here, under the engagement lock. The refusal stands as before
  -- for a person who asked not to be called, after "wrong person" on that call, and when that call never reached
  -- the bot (nobody can have named a time on it).
  v_own_time := p_source = 'candidate_voice'
    and coalesce((select a.kind = 'inbound' and a.answered_at is not null and a.inbound_note is distinct from 'wrong_person'
                    from screening_v2.phone_call_attempts a
                   where a.engagement_id = v_eng.id
                   order by a.admitted_at desc, a.attempt_seq desc
                   limit 1), false)
    and not exists (select 1
                      from screening_v2.candidates c
                      join screening_v2.phone_suppressions s
                        on s.candidate_id = c.id or s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164)
                     where c.id = v_eng.candidate_id);
  if not v_own_time then
  -- ▲ M065 inbound own time
  if v_eng.next_eligible_at is not null and p_starts_at < v_eng.next_eligible_at then
    return jsonb_build_object('status', 'slot_not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;
  -- ▼ M065 inbound own time close
  end if;
  -- ▲ M065 inbound own time close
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

  -- ▼ M065 inbound booking clear
  if v_eng.inbound_only then
    perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, p_source = 'hr_manual');
  end if;
  -- ▲ M065 inbound booking clear
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source,
     created_by, created_at, updated_at)
  values
    (p_engagement_id, p_starts_at, p_ends_at,
     screening_v2.phone_ist_date(p_starts_at), 'scheduled', p_source,
     coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid), p_now, p_now)
  returning id, version into v_new_id, v_version;
  -- ▼ M065 inbound own time wait
  -- Booked: admission refuses a dial while the wait stands, so it ends when the slot starts. Never made longer.
  if v_own_time then
    update screening_v2.phone_engagements
       set next_eligible_at = p_starts_at, updated_at = p_now
     where id = v_eng.id and next_eligible_at > p_starts_at;
  end if;
  -- ▲ M065 inbound own time wait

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

revoke all on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) to service_role;

notify pgrst, 'reload schema';
