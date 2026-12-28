/** The exact text of every M065 inbound hunk, by function, in order. See m065-inbound-migration.test.ts. */
export const M065_HUNKS: Readonly<Record<string, readonly string[]>> = {
  phone_engagement_reached_dials: [
    `     -- ▼ M065 inbound counters
     and a.kind <> 'inbound'
     -- ▲ M065 inbound counters
`,
  ],
  phone_due_row_dialable: [
    `      -- ▼ M065 inbound never dialled
      -- A cycle opened by an inbound call is never dialled while it carries the marker.
      and not e.inbound_only
      -- ▲ M065 inbound never dialled
`,
  ],
  phone_due_sibling_blocked: [
    `       -- ▼ M065 inbound never dialled
       -- A cycle nothing dials holds back none of the person's other screenings.
       and not a.inbound_only
       -- ▲ M065 inbound never dialled
`,
  ],
  ensure_ashby_phone_engagement: [
    `         -- ▼ M065 inbound duplicate hold
         -- A cycle opened by an inbound call and not asked for holds no other application.
         and not o.inbound_only
         -- ▲ M065 inbound duplicate hold
`,
    `           -- ▼ M065 inbound duplicate hold
           -- A cycle opened by an inbound call and not asked for holds no other application.
           and not o.inbound_only
           -- ▲ M065 inbound duplicate hold
`,
  ],
  admit_phone_attempt: [
    `  -- ▼ M065 inbound never dialled
  -- Second line of defence: no due read returns such a cycle. Covers the test-gate admission too, which
  -- calls this function. An eligible, scheduled or reconnecting state in this refusal comes only from here.
  if v_eng.inbound_only then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  -- ▲ M065 inbound never dialled
`,
  ],
  release_ashby_number_after_identity_mismatch: [
    `  -- ▼ M065 inbound wrong person
  -- The caller's number is only claimed on an inbound call: "wrong person" there never releases the
  -- number and never counts as the first of two.
  if exists (select 1 from screening_v2.phone_call_attempts i
              where i.id = p_attempt_id and i.kind = 'inbound')
     and not screening_v2.phone_inbound_mismatch_releases_number() then
    return jsonb_build_object('status', 'not_applicable');
  end if;
  -- ▲ M065 inbound wrong person
`,
  ],
  reclaim_phone_attempt_leases: [
    `    -- ▼ M065 inbound reclaim
    -- Never answered: the engagement goes back exactly as it was before the call.
    if v_att.kind = 'inbound' and v_att.state = 'admitted' and v_att.answered_at is null then
      perform screening_v2.end_phone_inbound_attempt_unbridged(v_att.id, 'lease_reclaimed', p_now);
      v_count := v_count + 1;
      continue;
    end if;
    -- ▲ M065 inbound reclaim
`,
    `        -- ▼ M065 inbound reclaim
        when v_att.kind = 'inbound'
          then screening_v2.phone_inbound_preconsent_next_at(
                 v_att.inbound_prior_state, v_att.inbound_prior_next_eligible_at, p_now)
        -- ▲ M065 inbound reclaim
`,
  ],
  apply_phone_event: [
    `  -- ▼ M065 inbound declare
  v_inbound_exact          boolean := false;   -- never answered: put everything back
  v_inbound_clear          boolean := false;   -- clear the inbound_only marker, if it may be cleared
  v_inbound_note           text;
  -- ▲ M065 inbound declare
`,
    `  -- ▼ M065 inbound late event
  -- A late event of an attempt that has ENDED, while the engagement is \`dialing\` again. The epoch moves only
  -- at consent, so the ended attempt and the newer one carry the same value and the fence above cannot tell
  -- them apart. Two of our own dials are hours apart; a person who rings us is back within seconds, so the
  -- event would land on the newer call: consent it never gave, or a charge for a call still up. It applies
  -- when the ended attempt is inbound, or an inbound one is live now; with neither, nothing changes.
  -- \`candidate.opt_out\` is not named: its do-not-call row must still be written (by the opt-out block below).
  elsif v_eng.state = 'dialing'
        and v_att.state in ('ended','abandoned')
        and (p_event_type in ('disclosure.delivered','disclosure.refused','classify.human','classify.machine',
                              'sip.participant_joined','candidate.wrong_number','consent.failed')
             or left(p_event_type, 14) = 'sip.originate_')
        and (v_att.kind = 'inbound'
             or exists (select 1 from screening_v2.phone_call_attempts a
                         where a.engagement_id = v_eng.id and a.id <> v_att.id and a.kind = 'inbound'
                           and a.state in ('admitted','ringing','answered_unclassified','human','machine'))) then
    v_ignored := 'unexpected_event';
  -- ▲ M065 inbound late event
`,
    `      -- ▼ M065 inbound before consent
      -- An INBOUND attempt before consent: the caller rang us, so an end here charges nobody and closes
      -- nothing; the engagement goes back to the state it was admitted from. Placed before every
      -- \`dialing\` branch, so a consented-live continuation behaves the same. An event not named here
      -- (answer, human, disclosure, resume, opt-out) takes the ordinary branch. This branch only sets
      -- variables: a duplicate event must write nothing.
      when v_att.kind = 'inbound' and v_eng.state = 'dialing'
           and (p_event_type in ('sip.participant_left','sip.connection_aborted',
                                 'candidate.deferred_pre_disclosure','candidate.wrong_number',
                                 'consent.failed','classify.machine',
                                 'call.no_answer','call.busy','call.failed')
                or left(p_event_type, 14) = 'sip.originate_'
                or (p_event_type = 'disclosure.refused'
                    and not screening_v2.phone_inbound_refusal_is_opt_out())) then
        if v_att.state in ('answered_unclassified','human')
           and p_event_type in ('sip.participant_left','sip.connection_aborted',
                                'candidate.deferred_pre_disclosure','candidate.wrong_number',
                                'consent.failed','disclosure.refused') then
          v_att_state := 'ended';
          v_outcome   := case when p_event_type = 'consent.failed' then 'consent_failed'
                              else 'abandoned_pre_disclosure' end;
          v_new_state := case coalesce(v_att.inbound_prior_state, v_att.prior_engagement_state)
                           when 'awaiting_retry' then 'eligible'
                           else coalesce(v_att.inbound_prior_state, v_att.prior_engagement_state) end;
          v_reason    := v_att.inbound_prior_state_reason;
          v_defer_at  := screening_v2.phone_inbound_preconsent_next_at(
                           coalesce(v_att.inbound_prior_state, v_att.prior_engagement_state),
                           v_att.inbound_prior_next_eligible_at, p_now);
          if p_event_type = 'candidate.wrong_number'
             or (p_event_type = 'candidate.deferred_pre_disclosure'
                 and v_metadata->>'inbound_deferral' = 'wrong_person') then
            v_inbound_note := 'wrong_person';
          elsif p_event_type = 'candidate.deferred_pre_disclosure'
                and v_metadata->>'inbound_deferral' = 'busy' then
            v_inbound_clear := true;
          end if;
        elsif v_att.state = 'admitted' and v_att.answered_at is null
              and (p_event_type in ('call.no_answer','call.busy','call.failed','consent.failed')
                   or left(p_event_type, 14) = 'sip.originate_') then
          v_inbound_exact := true;
        else
          v_ignored := 'unexpected_event';
        end if;
      -- "Wrong number" after consent on an inbound call: the attempt ends, the screening stays open.
      when v_att.kind = 'inbound' and v_eng.state = 'in_call' and p_event_type = 'candidate.wrong_number'
           and v_att.state in ('answered_unclassified','human') then
        v_att_state := 'ended'; v_outcome := 'wrong_number';
        v_new_state := case when v_att.inbound_prior_state = 'scheduled' then 'scheduled' else 'eligible' end;
        v_defer_at  := screening_v2.phone_inbound_preconsent_next_at(
                         v_new_state, v_att.inbound_prior_next_eligible_at, p_now);
        v_detach_session := true;
        v_inbound_note   := 'wrong_person';
      -- ▲ M065 inbound before consent
`,
    `                           -- ▼ M065 inbound counters
                           when a.kind = 'inbound' then 'skip'
                           -- ▲ M065 inbound counters
`,
    `    -- ▼ M065 inbound crossed calls
    -- The person was ringing us at that moment: two calls crossed, nobody declined. True only for a
    -- call the bot took, so with the inbound screening off the rule above is unchanged. The one-hour
    -- bound keeps a call whose end was never reported from counting for ever.
    if v_reject is not null
       and exists (select 1
                     from screening_v2.candidates cd
                     join screening_v2.phone_inbound_calls ic
                       on ic.caller_sha256 = screening_v2.sha256_hex(cd.phone_e164)
                    where cd.id = v_eng.candidate_id
                      and ic.route = 'bot'
                      and ic.created_at > p_now - interval '1 hour'
                      and (ic.ended_at is null
                           or ic.created_at between v_att.dial_started_at - interval '60 seconds'
                                                and v_att.dial_started_at)) then
      v_reject := null;
    end if;
    -- ▲ M065 inbound crossed calls
`,
    `  -- ▼ M065 inbound apply
  if v_att.kind = 'inbound' then
    if v_new_state = 'opted_out' then
      v_inbound_note := 'opt_out_inbound';
    end if;
    if v_inbound_note is not null then
      update screening_v2.phone_call_attempts set inbound_note = v_inbound_note where id = v_att.id;
    end if;
    -- Consent, or a plain request to be called another time, makes an inbound-only cycle a normal one.
    if v_inbound_clear
       or (v_new_state = 'in_call' and p_event_type in ('disclosure.delivered','consent.resumed')) then
      perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
    end if;
    -- A do-not-call person who consented on their own call and dropped: nothing dials this cycle.
    if v_eng.state = 'in_call' and v_new_state in ('eligible','scheduled','reconnecting') then
      update screening_v2.phone_engagements set state_reason = 'inbound_opted_out'
       where id = v_eng.id and screening_v2.phone_inbound_marker_hold(id, false) = 'suppressed';
    end if;
    if v_inbound_exact then
      perform screening_v2.end_phone_inbound_attempt_unbridged(v_att.id, 'provider_event', p_now);
      select e.state into v_eng.state from screening_v2.phone_engagements e where e.id = v_eng.id;
      select a.state into v_att.state from screening_v2.phone_call_attempts a where a.id = v_att.id;
    end if;
  end if;
  -- ▲ M065 inbound apply
`,
    `  -- ▼ M065 inbound appointments
  -- The engagement ended through an inbound call: a slot booked before that call goes with it. An
  -- outbound call has already used its slot at admission; an inbound one leaves it live. The second
  -- arm is a completion that arrives after the inbound attempt was reclaimed (it names no attempt).
  if v_new_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
     and (v_att.kind = 'inbound'
          or (v_att.id is null and v_stranded
              and (select a.kind from screening_v2.phone_call_attempts a
                    where a.engagement_id = v_eng.id
                    order by a.admitted_at desc, a.attempt_seq desc
                    limit 1) = 'inbound')) then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed');
  end if;
  -- ▲ M065 inbound appointments
`,
  ],
};

/** The hunks of 0257, the same way. See m065-requests-migration.test.ts. */
export const M065_REQUEST_HUNKS: Readonly<Record<string, readonly string[]>> = {
  phone_inbound_marker_hold: [
    `  -- ▼ M065 inbound hold
  -- The test above reads the last call only. A later call that told us nothing (it never reached the bot, nobody
  -- spoke, or the bot was lost) does not show that the right person is there: one such note on any inbound call of
  -- this cycle holds it. Not held while the last call is answered and going on, so consent and a booking on that
  -- call count, or when it ended because the person asked to be called another time.
  if not coalesce(p_by_ta, false)
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.engagement_id = v_eng.id and a.kind = 'inbound' and a.inbound_note = 'wrong_person')
     and not exists (
       select 1
         from (select a.id, a.inbound_note, a.answered_at, a.ended_at from screening_v2.phone_call_attempts a
                where a.engagement_id = v_eng.id and a.kind = 'inbound'
                order by a.admitted_at desc, a.attempt_seq desc
                limit 1) l
        where l.inbound_note is null and l.answered_at is not null
          and ((l.ended_at is null
                and (v_eng.state = 'in_call'
                     or not exists (select 1 from screening_v2.phone_inbound_calls i
                                     where i.inbound_attempt_id = l.id and i.bot_fallback is not null)))
               -- The end of that call is already written when the marker is cleared, so its event is read.
               or exists (select 1 from screening_v2.phone_call_events ev
                           where ev.attempt_id = l.id and ev.applied
                             and ev.event_type = 'candidate.deferred_pre_disclosure'
                             and ev.metadata ->> 'inbound_deferral' = 'busy'))) then
    return 'held_wrong_person';
  end if;
  -- ▲ M065 inbound hold
`,
  ],
  phone_inbound_clear_marker: [
    `  -- ▼ M065 inbound wait
  -- apply_phone_event asks at the moment of consent, when the engagement is in_call. A wait from before this call
  -- is over then: if the line drops, the reconnect is due at once, as on a call of ours. On every cycle, marked or
  -- not; never for a person who asked not to be called, and never on a call we placed.
  update screening_v2.phone_engagements e
     set next_eligible_at = null
   where e.id = p_engagement_id and e.terminal_at is null and e.state = 'in_call'
     and e.next_eligible_at > p_now
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.engagement_id = e.id and a.kind = 'inbound' and a.ended_at is null
                    and a.state in ('answered_unclassified','human'))
     and not exists (select 1
                       from screening_v2.candidates c
                       join screening_v2.phone_suppressions s
                         on s.candidate_id = c.id or s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164)
                      where c.id = e.candidate_id);
  -- ▲ M065 inbound wait
`,
  ],
  phone_callback_hangup: [
    `-- ▼ M065 inbound declare
declare
  v_end text;
-- ▲ M065 inbound declare
`,
    `  -- ▼ M065 inbound hang-up
  -- A call the bot took. The call row is locked before the engagement, as a key press does: a caller who presses
  -- 1 and hangs up at once must not make the two wait for each other. Answered: a conversation took place,
  -- whatever order the callbacks came in. Not answered: the caller left before the bridge and everything goes
  -- back. An outcome another path wrote is never changed.
  begin
    perform 1 from screening_v2.phone_inbound_calls i
      where i.plivo_call_uuid = p_call_uuid and i.outcome is null and i.step <> 'confirm_9'
        and i.inbound_attempt_id is not null
        and (i.route = 'bot' or i.bot_fallback = 'caller_left')
      for update;
    if found then
      v_end := screening_v2.end_phone_inbound_attempt_for_call(p_call_uuid, 'caller_left', p_now) ->> 'status';
      update screening_v2.phone_inbound_calls
         set outcome = case when v_end = 'answered' then 'bridged' else 'caller_left' end,
             route   = 'bot'
       where plivo_call_uuid = p_call_uuid
         and outcome is null
         and (v_end = 'answered'
              or (v_end in ('ended','already_ended') and bot_fallback = 'caller_left'));
    end if;
  exception
    when deadlock_detected or lock_not_available then
      -- The end of a failed bridge locks the engagement first. It is ending this very attempt, so only the lines
      -- below are left to do: without them the row would keep no end and no length.
      raise log 'phone_callback_hangup_end_skipped';
  end;
  -- ▲ M065 inbound hang-up
`,
  ],
  phone_callback_digits: [
    `  -- ▼ M065 inbound keys
  -- After a bot call that failed the message starts late: the 180 seconds below run from that moment.
  v_in.created_at := coalesce(v_in.greeted_at, v_in.created_at);
  -- ▲ M065 inbound keys
`,
  ],
  phone_callback_report: [
    `                     -- ▼ M065 inbound outcomes
                     'bridged', count(*) filter (where i.outcome = 'bridged'),
                     'caller_left', count(*) filter (where i.outcome = 'caller_left'),
                     -- ▲ M065 inbound outcomes
`,
  ],
  phone_callback_press: [
    `  -- ▼ M065 inbound press declare
  v_guard   boolean;
  -- ▲ M065 inbound press declare
`,
    `    -- ▼ M065 inbound press lost bot
    -- The bot of this very call is gone, but its leg is not reported yet. The answer stays "in a call"; the
    -- person asked for a call, so a cycle an inbound call opened becomes a normal one and is dialled once the leg ends.
    if v_in.route = 'bot' and v_in.bot_fallback = 'bot_lost'
       and screening_v2.phone_inbound_clear_marker(v_peek.id, p_now, false) = 'cleared' then
      -- The end of the leg puts the saved reason back; this one describes a marked cycle only.
      update screening_v2.phone_call_attempts
         set inbound_prior_state_reason = null
       where id = v_in.inbound_attempt_id and inbound_prior_state_reason = 'inbound_waiting';
    end if;
    -- ▲ M065 inbound press lost bot
`,
    `    -- ▼ M065 inbound press hold
    -- "Wrong person" on an inbound call: a key press from the same phone does not start calls again.
    elsif screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null then
      v_out := 'closed';
    -- ▲ M065 inbound press hold
`,
    `                                     -- ▼ M065 inbound infra read
                                     -- A call of theirs that never reached the bot is not a dial of ours that failed.
                                     and a.kind <> 'inbound'
                                     -- ▲ M065 inbound infra read
`,
    `                             -- ▼ M065 inbound infra read
                             -- A call of theirs that never reached the bot is not a dial of ours that failed.
                             and a.kind <> 'inbound'
                             -- ▲ M065 inbound infra read
`,
    `        -- ▼ M065 inbound press guard
        -- The two minutes our own end of a failed bridge leaves behind do not refuse a request: it is honoured
        -- now, and the wait itself stays (below).
        v_guard := screening_v2.phone_inbound_guard_hold(v_eng.id);
        v_shape := v_shape or v_guard;
        -- ▲ M065 inbound press guard
`,
    `            -- ▼ M065 inbound press clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
            -- ▲ M065 inbound press clear
`,
    `            -- ▼ M065 inbound press line
            -- Their line may still be busy with the message or our closing words: no dial before the wait is over,
            -- nor in the 20 seconds after the request.
            if v_guard then
              update screening_v2.phone_engagements
                 set next_eligible_at = greatest(v_eng.next_eligible_at, p_now + interval '20 seconds')
               where id = v_eng.id;
            end if;
            -- ▲ M065 inbound press line
`,
    `  -- ▼ M065 inbound press lost bot wait
  -- The sweep ended the attempt of the lost bot before the press: the hold stays and so does the answer, but the
  -- person asked for a call, so the cycle is dialled when the hold is over.
  if v_out in ('soon', 'tomorrow', 'out_of_hours') and v_in.route = 'bot' and v_in.bot_fallback = 'bot_lost' then
    perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
  end if;
  -- ▲ M065 inbound press lost bot wait
`,
  ],
  whatsapp_tap_press: [
    `  -- ▼ M065 inbound tap declare
  v_guard   boolean;
  -- ▲ M065 inbound tap declare
`,
    `    -- ▼ M065 inbound tap hold
    -- "Wrong person" on an inbound call: a tap from the same phone does not start calls again.
    elsif screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null then
      v_out := 'closed';
    -- ▲ M065 inbound tap hold
`,
    `                                     -- ▼ M065 inbound infra read
                                     -- A call of theirs that never reached the bot is not a dial of ours that failed.
                                     and a.kind <> 'inbound'
                                     -- ▲ M065 inbound infra read
`,
    `        -- ▼ M065 inbound tap guard
        -- The two minutes our own end of a failed bridge leaves behind do not refuse a request: it is honoured
        -- now, and the wait itself stays (below).
        v_guard := screening_v2.phone_inbound_guard_hold(v_eng.id);
        v_park := v_park or v_guard;
        -- ▲ M065 inbound tap guard
`,
    `            -- ▼ M065 inbound tap clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
            -- ▲ M065 inbound tap clear
`,
    `            -- ▼ M065 inbound tap line
            -- Their line may still be busy with the message or our closing words: no dial before the wait is over,
            -- nor in the 20 seconds after the request.
            if v_guard then
              update screening_v2.phone_engagements
                 set next_eligible_at = greatest(v_eng.next_eligible_at, p_now + interval '20 seconds')
               where id = v_eng.id;
            end if;
            -- ▲ M065 inbound tap line
`,
  ],
  partner_press_call_now: [
    `              -- ▼ M065 inbound call now read
              -- A marked cycle is decided by the test in the block below, after the marker is cleared.
              and not v_eng.inbound_only
              -- ▲ M065 inbound call now read
`,
    `            -- ▼ M065 inbound call now clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, true);
            -- ▲ M065 inbound call now clear
`,
  ],
  // The own time blocks are 0265's.
  schedule_phone_appointment: [
    `  -- ▼ M065 inbound booking declare
  v_hold    text;
  -- ▲ M065 inbound booking declare
`,
    `  -- ▼ M065 inbound own time declare
  v_own_time boolean;
  -- ▲ M065 inbound own time declare
`,
    `  -- ▼ M065 inbound booking hold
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
`,
    `  -- ▼ M065 inbound own time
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
`,
    `  -- ▼ M065 inbound own time close
  end if;
  -- ▲ M065 inbound own time close
`,
    `  -- ▼ M065 inbound booking clear
  if v_eng.inbound_only then
    perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, p_source = 'hr_manual');
  end if;
  -- ▲ M065 inbound booking clear
`,
    `  -- ▼ M065 inbound own time wait
  -- Booked: admission refuses a dial while the wait stands, so it ends when the slot starts. Never made longer.
  if v_own_time then
    update screening_v2.phone_engagements
       set next_eligible_at = p_starts_at, updated_at = p_now
     where id = v_eng.id and next_eligible_at > p_starts_at;
  end if;
  -- ▲ M065 inbound own time wait
`,
  ],
  request_phone_rescreen: [
    `    -- ▼ M065 inbound convert
    -- Only the team may do so after "wrong person": any other source gets the answer below, as for a normal cycle.
    if v_prev.inbound_only
       and screening_v2.phone_inbound_marker_hold(v_prev.id, p_source = 'hr_manual') is distinct from 'held_wrong_person' then
      if screening_v2.phone_inbound_clear_marker(v_prev.id, p_now, p_source = 'hr_manual') = 'suppressed' then
        return jsonb_build_object('status', 'opted_out');
      end if;
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        (coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid),
         case when p_actor_id is null then 'system' else 'recruiter' end,
         'phone_rescreen_requested', 'phone_engagement', v_prev.id::text, 'success',
         jsonb_build_object('application_link_id', v_link.id, 'cycle_number', v_prev.cycle_number,
           'source', p_source, 'reason', p_reason, 'converted_inbound_only', true));
      return jsonb_build_object('status', 'ok', 'engagement_id', v_prev.id,
        'cycle_number', v_prev.cycle_number, 'predecessor_engagement_id',
        (select e.id from screening_v2.phone_engagements e
          where e.application_link_id = v_link.id and e.cycle_number < v_prev.cycle_number
          order by e.cycle_number desc, e.created_at desc, e.id desc limit 1),
        'prerequisite_status', 'eligible');
    end if;
    -- ▲ M065 inbound convert
`,
  ],
  whatsapp_plan: [
    `         -- ▼ M065 inbound cold question
         -- Nothing dials a cycle an inbound call opened, so nobody is asked whether we may.
         and not e.inbound_only
         -- ▲ M065 inbound cold question
`,
  ],
  // The own time blocks are 0266's.
  confirm_candidate_voice_callback: [
    `  -- ▼ M065 inbound booking hold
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
`,
    `  -- ▼ M065 inbound own time
  -- The person rang us and names a time on this call: our own wait between two calls does not refuse it. The
  -- variable only; the row is written below, once the slot is.
  if v_attempt.kind = 'inbound' and v_attempt.inbound_note is distinct from 'wrong_person' then
    v_eng.next_eligible_at := null;
  end if;
  -- ▲ M065 inbound own time
`,
    `  -- ▼ M065 inbound booking clear
  -- Every refusal is behind us: the booking is honoured, so an inbound-only cycle becomes a normal one.
  if v_eng.inbound_only
     and screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false) not in ('cleared','not_marked') then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  -- ▲ M065 inbound booking clear
`,
    `  -- ▼ M065 inbound own time wait
  -- Booked: admission refuses a dial while the wait stands, so it ends when the slot starts. Never made longer.
  if v_attempt.kind = 'inbound' then
    update screening_v2.phone_engagements
       set next_eligible_at = p_starts_at
     where id = v_eng.id and next_eligible_at > p_starts_at;
  end if;
  -- ▲ M065 inbound own time wait
`,
  ],
};
