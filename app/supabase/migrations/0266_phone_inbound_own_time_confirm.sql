-- =====================================================================
-- 0266_phone_inbound_own_time_confirm.sql: the same rule as 0265 where a time is confirmed on the call itself
--
-- WHY. When the bot reads a time back and the person says yes, the booking is written by
-- confirm_candidate_voice_callback, not by schedule_phone_appointment (0265). It has a refusal of its own for our
-- wait between two calls, so "tomorrow at eleven", said before the consent line on a call the person made, was
-- still refused (`slot_not_yet_eligible`) and the wish was lost.
--
-- WHAT. confirm_candidate_voice_callback (0257, byte for byte, plus the blocks marked `M065 inbound own time`): on
-- an inbound call the wait no longer refuses the time, and once the slot is written the wait ends at its start, so
-- that the dialler may place the booked call.
--
-- UNCHANGED. A call we placed. On an inbound one: a time today, the day limit, the calling hours, the lead time, a
-- full slot, the do-not-call list, "wrong person" and closed screenings; each leaves the wait alone.
--
-- DEPLOY. One function body; no table is touched. It needs 0257 and nothing later.
-- ROLLBACK. Run the function's text from 0257 again.
-- =====================================================================

set local lock_timeout = '5s';

-- confirm_candidate_voice_callback: 0257, line 2149.
create or replace function screening_v2.confirm_candidate_voice_callback(
  p_attempt_id uuid,
  p_starts_at timestamptz,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_attempt screening_v2.phone_call_attempts%rowtype;
  v_eng screening_v2.phone_engagements%rowtype;
  v_live screening_v2.phone_appointments%rowtype;
  v_eng_id uuid;
  v_appointment_id uuid;
  v_version integer;
  v_live_count integer;
  v_max constant integer := screening_v2.phone_max_concurrent();
  v_end timestamptz;
  v_day date;
  -- 0113 / E4: the session the engagement was bound to BEFORE this confirm,
  -- and whether the leg's engagement claim was actually released.
  v_bound_session_id uuid;
  v_claim_released boolean := false;
  v_released integer;
begin
  if p_attempt_id is null or p_starts_at is null or p_now is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  -- Serialize booking decisions with one deterministic lock. This is separate
  -- from the engagement row lock and makes overlapping callback reservations
  -- a real capacity decision rather than an advisory UI projection.
  perform pg_advisory_xact_lock(hashtext('phone_callback_booking'));

  select engagement_id into v_eng_id
    from screening_v2.phone_call_attempts
   where id = p_attempt_id;
  if not found then
    return jsonb_build_object('status', 'unknown_attempt');
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where id = v_eng_id for update;
  if not found or v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal');
  end if;

  select * into v_attempt
    from screening_v2.phone_call_attempts
   where id = p_attempt_id for update;
  if not found or v_attempt.engagement_id <> v_eng.id then
    return jsonb_build_object('status', 'unknown_attempt');
  end if;

  -- Only an answered, live leg can prove that the candidate confirmed. A
  -- stale/replayed worker cannot close an unrelated attempt.
  if v_attempt.state not in ('answered_unclassified', 'human')
     or v_eng.state not in ('dialing', 'in_call') then
    if exists (
      select 1 from screening_v2.phone_appointments
       where confirmed_from_attempt_id = p_attempt_id
    ) then
      select id, version into v_appointment_id, v_version
        from screening_v2.phone_appointments
       where confirmed_from_attempt_id = p_attempt_id;
      return jsonb_build_object('status', 'already_confirmed',
                                'appointment_id', v_appointment_id,
                                'version', v_version);
    end if;
    return jsonb_build_object('status', 'attempt_in_flight');
  end if;

  -- ▼ M065 inbound booking hold
  -- On a call the person placed: no slot for somebody who asked not to be called, whichever screening is
  -- open, nor after "wrong person". Nothing is written; the call goes on.
  if v_attempt.kind = 'inbound' then
    if exists (select 1
                 from screening_v2.candidates c
                 join screening_v2.phone_suppressions s
                   on s.candidate_id = c.id or s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164)
                where c.id = v_eng.candidate_id) then
      return jsonb_build_object('status', 'engagement_terminal', 'state', 'opted_out');
    end if;
    if screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null then
      return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
    end if;
  end if;
  -- ▲ M065 inbound booking hold
  if p_starts_at < p_now + interval '5 minutes' then
    return jsonb_build_object('status', 'lead_time_too_short');
  end if;
  if not screening_v2.phone_ist_window_open(p_starts_at) then
    return jsonb_build_object('status', 'window_closed');
  end if;
  if screening_v2.phone_ist_date(p_starts_at) <> screening_v2.phone_ist_date(
       p_starts_at + interval '15 minutes') then
    return jsonb_build_object('status', 'slot_straddles_ist_midnight');
  end if;

  v_day := screening_v2.phone_ist_date(p_starts_at);
  if v_day = screening_v2.phone_ist_date(p_now) then
    -- Preserve the existing per-IST-day contact ledger. The callback is not a
    -- loophole for a second same-day cold call.
    return jsonb_build_object('status', 'slot_not_yet_eligible', 'ist_date', v_day);
  end if;
  -- ▼ M065 inbound own time
  -- The person rang us and names a time on this call: our own wait between two calls does not refuse it. The
  -- variable only; the row is written below, once the slot is.
  if v_attempt.kind = 'inbound' and v_attempt.inbound_note is distinct from 'wrong_person' then
    v_eng.next_eligible_at := null;
  end if;
  -- ▲ M065 inbound own time
  if v_eng.next_eligible_at is not null and p_starts_at < v_eng.next_eligible_at then
    return jsonb_build_object('status', 'slot_not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;
  if exists (
    select 1 from screening_v2.phone_call_attempts a
     where a.engagement_id = v_eng.id
       and a.ist_date = v_day
       and a.kind in ('initial','no_answer_retry','scheduled')
  ) then
    return jsonb_build_object('status', 'daily_attempt_exists', 'ist_date', v_day);
  end if;

  v_end := p_starts_at + interval '15 minutes';
  select count(*) into v_live_count
    from screening_v2.phone_appointments a
   where a.status in ('scheduled','confirmed')
     and a.starts_at < v_end
     and a.ends_at > p_starts_at
     and a.engagement_id <> v_eng.id;
  if v_live_count >= v_max then
    return jsonb_build_object('status', 'slot_full', 'live', v_live_count,
                              'max_concurrent', v_max);
  end if;

  -- ▼ M065 inbound booking clear
  -- Every refusal is behind us: the booking is honoured, so an inbound-only cycle becomes a normal one.
  if v_eng.inbound_only
     and screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false) not in ('cleared','not_marked') then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  -- ▲ M065 inbound booking clear
  select * into v_live
    from screening_v2.phone_appointments
   where engagement_id = v_eng.id
     and status in ('scheduled','confirmed')
   for update;

  if found then
    update screening_v2.phone_appointments
       set status = 'superseded', version = version + 1,
           cancel_reason = 'superseded', updated_at = p_now
     where id = v_live.id;
  end if;

  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source,
     confirmed_at, confirmed_from_attempt_id, created_by, created_at, updated_at)
  values
    (v_eng.id, p_starts_at, v_end, v_day, 'confirmed', 'candidate_voice',
     p_now, p_attempt_id,
     '00000000-0000-0000-0000-000000000000'::uuid, p_now, p_now)
  returning id, version into v_appointment_id, v_version;

  -- End the current leg in the same transaction. This is deliberately not an
  -- assessment completion/score claim and does not charge a no-answer budget.
  update screening_v2.phone_call_attempts
     set state = 'ended', outcome_class = 'disconnected', ended_at = p_now
   where id = p_attempt_id;
  -- 0113 / E4: DETACH the engagement from the leg that just ended. A booked
  -- callback is a deferral, not a screening: left bound, the leg's session was
  -- finalized ~180 s later, scored as a 0-coverage partial, published to Ashby,
  -- and its stranded-shape assessment.completed drove the engagement terminal
  -- `completed` before the callback slot ever arrived. With session_id null
  -- the stranded edges are unreachable for this engagement, and the slot dial
  -- mints a fresh session behind a fresh consent gate.
  v_bound_session_id := v_eng.session_id;
  update screening_v2.phone_engagements
     set state = 'scheduled', state_reason = 'candidate_callback_confirmed',
         session_id = null,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  -- ▼ M065 inbound own time wait
  -- Booked: admission refuses a dial while the wait stands, so it ends when the slot starts. Never made longer.
  if v_attempt.kind = 'inbound' then
    update screening_v2.phone_engagements
       set next_eligible_at = p_starts_at
     where id = v_eng.id and next_eligible_at > p_starts_at;
  end if;
  -- ▲ M065 inbound own time wait
  -- ...and RELEASE the leg's 0107 engagement claim. Required even under
  -- 0112's live-only unique index: the leg session is still `in_progress`
  -- (live) until partial-finalize runs, so the slot's createSession would hit
  -- 23505 and the callback would be skipped `no_session`. Guarded on this
  -- engagement's own claim, so no other engagement's claim can be touched.
  -- call_sessions is LAST in the pinned lock order (engagement, appointment,
  -- then sessions), exactly where this statement sits.
  update screening_v2.call_sessions
     set phone_engagement_id = null
   where phone_engagement_id = v_eng.id
     and id in (v_bound_session_id, v_attempt.session_id);
  get diagnostics v_released = row_count;
  v_claim_released := v_released > 0;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_callback_confirmed', 'phone_appointment', v_appointment_id::text,
     'success', jsonb_build_object('engagement_id', v_eng.id,
                                    'source_attempt_id', p_attempt_id,
                                    'duration_seconds', 900,
                                    'ist_date', v_day,
                                    'superseded', v_live.id is not null,
                                    'session_detached', v_bound_session_id is not null,
                                    'claim_released', v_claim_released));

  return jsonb_build_object('status', 'ok', 'appointment_id', v_appointment_id,
                            'version', v_version,
                            'superseded_appointment_id', v_live.id);
exception when unique_violation then
  -- A retry after the first transaction committed is a success, not a second
  -- booking. The unique source-attempt index is the final idempotency fence.
  select id, version into v_appointment_id, v_version
    from screening_v2.phone_appointments
   where confirmed_from_attempt_id = p_attempt_id;
  if v_appointment_id is not null then
    return jsonb_build_object('status', 'already_confirmed',
                              'appointment_id', v_appointment_id,
                              'version', v_version);
  end if;
  raise;
end;
$$;

revoke all on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) to service_role;

notify pgrst, 'reload schema';
