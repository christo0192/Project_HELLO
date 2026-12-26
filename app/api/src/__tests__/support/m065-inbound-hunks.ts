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
