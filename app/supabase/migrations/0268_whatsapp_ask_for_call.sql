-- 0268: a candidate who writes in the WhatsApp chat after their calls are over can have a call now or pick a time.
--
-- Before: a finished call round answered "closed" to "Call me now" and to every time they picked, a second call on the
-- same day was refused even when they asked for it, and a person had three rounds in all.
-- Now: their message opens a WAITING round, the marked round of 0256 (inbound_only): nothing dials it. The chat reads it
-- as a live one, so "Call me now", a time, "tomorrow" and yes take the paths they always took. Only a request clears the
-- marker: a stamped tap, a booking, or a reply that tells them a call will come. An offer alone rings nobody.
-- And a call they asked for goes out only after our reply to that request was sent.
-- Switch: natural_on off = as before 0268.
set local lock_timeout = '5s';

-- ── rounds: the three-round limit is our dialler's; a technical upper number for all ─────────────────────────────────
create or replace function screening_v2.phone_cycle_max()
returns integer
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$ select 50 $$;

-- The rounds that count for the limit of three: every round but those the candidate asked for (they rang in, or wrote to
-- us). One the team took over (request_phone_rescreen on a marked round) counts.
create or replace function screening_v2.phone_outbound_cycles(p_link_id uuid)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- the number of the newest round, less the rounds they asked for
  select (coalesce(max(e.cycle_number), 0) - count(*) filter (where
            exists (select 1 from screening_v2.phone_rescreen_requests r
                     where r.new_engagement_id = e.id and r.source = 'automation' and (r.request_id like 'wa-ask:%' or r.request_id like 'inbound:%'))
            and not exists (select 1 from screening_v2.audit_events x
                             where x.action = 'phone_rescreen_requested' and x.target_type = 'phone_engagement'
                               and x.target_id = e.id::text and x.metadata -> 'converted_inbound_only' = 'true'::jsonb)))::integer
    from screening_v2.phone_engagements e
   where e.application_link_id = p_link_id;
$$;

-- ── the waiting round ────────────────────────────────────────────────────────────────────────────────────────────────
-- A round the chat opened, and the team has not taken over.
create or replace function screening_v2.whatsapp_own_round(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.phone_rescreen_requests r
                  where r.new_engagement_id = p_engagement_id and r.request_id like 'wa-ask:%'
                    and not exists (select 1 from screening_v2.audit_events x
                                     where x.action = 'phone_rescreen_requested' and x.target_type = 'phone_engagement'
                                       and x.target_id = p_engagement_id::text
                                       and x.metadata -> 'converted_inbound_only' = 'true'::jsonb));
$$;

-- A marked round the chat must not see: held ("wrong person", do-not-call), or the natural chat is off.
create or replace function screening_v2.whatsapp_round_hidden(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select e.inbound_only and e.terminal_at is null
           and (not screening_v2.whatsapp_natural_on() or screening_v2.phone_inbound_marker_hold(e.id, false) is not null)
      from screening_v2.phone_engagements e where e.id = p_engagement_id), false);
$$;

-- A marked round the chat may offer a call on: nothing is planned until they ask.
create or replace function screening_v2.whatsapp_round_waiting(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select e.inbound_only and e.terminal_at is null
           and screening_v2.whatsapp_natural_on() and screening_v2.phone_inbound_marker_hold(e.id, false) is null
      from screening_v2.phone_engagements e where e.id = p_engagement_id), false);
$$;

create or replace function screening_v2.whatsapp_thread_waiting(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select screening_v2.whatsapp_round_waiting(e.id)
                     from screening_v2.whatsapp_threads t
                     join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
                    where t.id = p_thread_id and t.lane in ('warm', 'cold')
                    order by e.cycle_number desc, e.created_at desc, e.id desc
                    limit 1), false);
$$;

-- ── which replies tell them that a call will come ────────────────────────────────────────────────────────────────────
-- A reply with one of these codes says "I'll call you", with no "if": it clears the marker (whatsapp_queue_reply), and
-- the call waits until it was sent. Offers and questions are not here (nat_now, nat_when, bkopt_, bkask_, tap_missed ...).
create or replace function screening_v2.whatsapp_reply_tells(p_code text)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(p_code in ('tap_calling', 'tap_soon', 'tap_out_of_hours', 'tap_tomorrow', 'tap_booked',
                             'yes_in_hours', 'yes_soon', 'yes_out_of_hours', 'tomorrow',
                             'nat_ack', 'nat_when_call', 'nat_soft', 'bkcancelled')
                  or p_code ~ '^(bkok|bkmoved|bkhave|bktaken)_[0-9]{12}$', false);
$$;

-- ── the ten minutes of "Call me now" ─────────────────────────────────────────────────────────────────────────────────
-- They start when our reply went out, not when they pressed: a slow message does not use them up. At most 30 minutes
-- after the press.
create or replace function screening_v2.whatsapp_tap_clock(p_thread_id uuid, p_now timestamptz)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case when t.tap_at is null or not screening_v2.whatsapp_natural_on() then t.tap_at
              else least(t.tap_at + interval '30 minutes', greatest(t.tap_at, coalesce((
                select case when m.status in ('queued', 'sending') then p_now else m.sent_at end
                  from screening_v2.whatsapp_messages m
                 where m.thread_id = t.id and m.purpose = 'reply' and m.created_at >= t.tap_at
                   and screening_v2.whatsapp_reply_tells(m.reply_code)
                   and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
                 order by m.created_at, m.id
                 limit 1), t.tap_at))) end
    from screening_v2.whatsapp_threads t where t.id = p_thread_id;
$$;

-- 0230's body, with the clock above.
create or replace function screening_v2.whatsapp_tap_honoured(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_tap_on() and exists (
    select 1 from screening_v2.whatsapp_threads t
     where t.tap_engagement_id = p_engagement_id
       and t.tap_outcome = 'stamped'
       and t.tap_at <= p_now
       -- ▼ 0268 ask clock
       and screening_v2.whatsapp_tap_clock(t.id, p_now) > p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())
       -- ▲ 0268 ask clock
       and not exists (select 1 from screening_v2.phone_call_attempts x
                        where x.engagement_id = p_engagement_id and x.created_at >= t.tap_at
                          and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')));
$$;

-- ── how often a day ──────────────────────────────────────────────────────────────────────────────────────────────────
-- Two calls of ours a day per person and per line, over all their applications: that stays, also when they ask.
create or replace function screening_v2.whatsapp_day_left(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select (select count(*)
              from screening_v2.phone_call_attempts a
             where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                                        where e2.candidate_id = e.candidate_id
                                       union
                                       select e2.id from screening_v2.candidates c1
                                         join screening_v2.candidates c2 on c2.phone_e164 = c1.phone_e164
                                         join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                                        where c1.id = e.candidate_id)
               and a.ist_date = screening_v2.phone_ist_date(p_now)
               and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
               and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) < 2
      from screening_v2.phone_engagements e where e.id = p_engagement_id), false);
$$;

-- "Call me now" can be offered today: a call is left, and no hold of the round itself reaches past today.
create or replace function screening_v2.whatsapp_now_fits(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_day_left(p_engagement_id, p_now) and coalesce((
    select not (e.state = 'eligible' and e.next_eligible_at > p_now
                and screening_v2.phone_ist_date(e.next_eligible_at) > screening_v2.phone_ist_date(p_now))
      from screening_v2.phone_engagements e where e.id = p_engagement_id), true);
$$;

-- A call they asked for in the chat: a round the chat opened for them, or an honoured "Call me now".
create or replace function screening_v2.whatsapp_asked_call(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_natural_on()
     and (screening_v2.whatsapp_own_round(p_engagement_id) or screening_v2.whatsapp_tap_honoured(p_engagement_id, p_now));
$$;

-- ── opening it ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- Their calls are over and nothing speaks against another one: nobody answered, the call failed, or the cold question
-- stayed without a reply. Never after a finished screening, a STOP, "not interested", a wrong number or person, or once the
-- team stopped this screening.
create or replace function screening_v2.whatsapp_ask_open(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_natural_on() and (screening_v2.whatsapp_tap_on() or screening_v2.whatsapp_book_on()) and coalesce((
    select t.lane in ('warm', 'cold') and t.opted_out_at is null and t.answer is distinct from 'no'
       and (t.closed_reason is null or t.closed_reason = 'whatsapp_no_reply')
       and l.terminal_state is null and l.lifecycle not in ('completed', 'cancelled')
       and exists (select 1 from screening_v2.ashby_job_mappings m
                    where m.id = l.job_mapping_id and m.status = 'enabled')
       and coalesce(c.phone_valid, false) and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
       and screening_v2.sha256_hex(c.phone_e164) = t.recipient_sha256
       and not exists (select 1 from screening_v2.phone_suppressions s
                        where s.candidate_id = c.id or s.phone_sha256 = t.recipient_sha256)
       and coalesce((select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
                       from screening_v2.consent_records cr
                      where cr.candidate_id = c.id
                      order by cr.created_at desc, cr.id desc limit 1), false)
       and e.terminal_at is not null
       and (e.state in ('abandoned_no_answer', 'failed')
            or (e.state = 'cancelled' and e.state_reason = 'whatsapp_no_reply'))
       -- the call took place and its score can still land (complete_phone_engagement_after_late_score): a screening done
       and not (e.state = 'failed' and e.session_id is not null and exists (
                  select 1 from screening_v2.phone_call_events ev
                   where ev.source = 'internal' and ev.engagement_id = e.id and ev.applied
                     and ev.provider_event_id = 'stranded:' || e.session_id::text || ':assessment.aborted')
                and exists (select 1 from screening_v2.assessments s where s.session_id = e.session_id and s.source = 'phone'))
       and not exists (select 1 from screening_v2.job_queue j
                        where e.session_id is not null and j.name = 'phone.assessment'
                          and j.payload ->> 'session_id' = e.session_id::text and j.status in ('pending', 'active', 'delayed'))
       -- nor when this person finished a screening for the same job on another application (phone_inbound_pick_engagement)
       and not exists (select 1 from screening_v2.candidates c2
                         join screening_v2.phone_engagements d on d.candidate_id = c2.id
                        where (c2.id = c.id or c2.phone_e164 = c.phone_e164) and d.state = 'completed'
                          and d.application_link_id <> e.application_link_id
                          and screening_v2.ashby_links_same_job(d.application_link_id, e.application_link_id)
                          and not exists (select 1 from screening_v2.phone_engagements n
                                           where n.application_link_id = d.application_link_id
                                             and n.cycle_number > d.cycle_number))
       and e.cycle_number < screening_v2.phone_cycle_max()
       and not exists (select 1 from screening_v2.phone_call_attempts a
                        where a.engagement_id = e.id and a.kind = 'inbound' and a.inbound_note = 'wrong_person')
       -- "Cancel" on Christy's screening in Ashby after this round began: the team's word stands
       and not exists (select 1 from screening_v2.partner_assessments pa
                        where pa.product = 'phone' and pa.external_application_id = l.external_application_id
                          and pa.phone_stop_requested_at >= e.created_at)
      from screening_v2.whatsapp_threads t
      join screening_v2.ashby_application_links l on l.id = t.application_link_id
      join lateral (select x.* from screening_v2.phone_engagements x
                     where x.application_link_id = l.id
                     order by x.cycle_number desc, x.created_at desc, x.id desc limit 1) e on true
      join screening_v2.candidates c on c.id = e.candidate_id
     where t.id = p_thread_id), false);
$$;

-- Opens the waiting round (open_phone_inbound_cycle's round, for somebody who wrote). True when one was opened. Lock
-- order: the thread (held by the caller), phone_rescreen, ashby_phone_engagement, the link, the newest round.
create or replace function screening_v2.whatsapp_ask_round(p_thread_id uuid, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id uuid;
  v_cand_id uuid;
  v_prev    screening_v2.phone_engagements%rowtype;
  v_child   screening_v2.phone_engagements%rowtype;
  v_consent uuid;
  v_role    uuid;
  v_new_id  uuid;
begin
  if p_thread_id is null or p_now is null or not isfinite(p_now)
     or not screening_v2.whatsapp_ask_open(p_thread_id, p_now) then
    return false;
  end if;
  select t.application_link_id into v_link_id from screening_v2.whatsapp_threads t where t.id = p_thread_id for update;
  select e.candidate_id into v_cand_id from screening_v2.phone_engagements e
   where e.application_link_id = v_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
  perform pg_advisory_xact_lock(hashtext('phone_rescreen'), hashtext(coalesce(v_cand_id::text, '')));
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(coalesce(v_link_id::text, '')));
  perform 1 from screening_v2.ashby_application_links where id = v_link_id for update;
  select e.* into v_prev from screening_v2.phone_engagements e
   where e.application_link_id = v_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1
   for update;
  -- read again under the locks: somebody may have opened a round, or stopped the calls, meanwhile
  if v_prev.candidate_id is distinct from v_cand_id or not screening_v2.whatsapp_ask_open(p_thread_id, p_now) then
    return false;
  end if;
  select cr.id into v_consent from screening_v2.consent_records cr
   where cr.candidate_id = v_cand_id order by cr.created_at desc, cr.id desc limit 1;
  select c.role_id into v_role from screening_v2.candidates c where c.id = v_cand_id;

  begin
    insert into screening_v2.phone_engagements
      (application_link_id, candidate_id, role_id, cycle_number, no_answer_limit, state, state_reason,
       consent_record_id, inbound_only, created_at, updated_at)
    values
      (v_link_id, v_cand_id, v_role, v_prev.cycle_number + 1, 1, 'pending_prereqs', 'rescreen_requested',
       v_consent, true, p_now, p_now)
    returning id into v_new_id;
    insert into screening_v2.phone_rescreen_requests
      (application_link_id, candidate_id, predecessor_engagement_id, new_engagement_id, source, reason,
       request_id, actor_id, created_at)
    values
      (v_link_id, v_cand_id, v_prev.id, v_new_id, 'automation', 'candidate_requested',
       'wa-ask:' || v_prev.id::text || ':' || (v_prev.cycle_number + 1)::text, null, p_now);
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
       'phone_rescreen_requested', 'phone_engagement', v_new_id::text, 'success',
       jsonb_build_object('application_link_id', v_link_id, 'predecessor_engagement_id', v_prev.id,
                          'cycle_number', v_prev.cycle_number + 1, 'source', 'automation',
                          'reason', 'candidate_requested', 'channel', 'whatsapp'));
    perform screening_v2.ensure_ashby_phone_engagement(v_link_id, p_now);
    select e.* into v_child from screening_v2.phone_engagements e where e.id = v_new_id;
    if v_child.state is distinct from 'eligible' or not v_child.inbound_only then
      raise exception using errcode = 'PWA01', message = 'ask: the prerequisites are not met';
    end if;
  exception when sqlstate 'PWA01' then
    return false;      -- nothing of it stays; the chat answers as it did for a finished round
  end;
  update screening_v2.phone_engagements set state_reason = 'inbound_waiting' where id = v_new_id;
  -- "no reply in 48 hours" is no longer true, and would close the new round (whatsapp_reconcile, step 3)
  update screening_v2.whatsapp_threads set closed_reason = null, closed_at = null, updated_at = p_now
   where id = p_thread_id and closed_reason = 'whatsapp_no_reply';
  return true;
end;
$$;

-- A round that used up our three calls is closed by the dialler at its next look only, mostly the next morning
-- (admit_phone_attempt, 0199). Whoever writes before that is not refused for it: the same close, now. One with a session
-- (they agreed to the screening), a booking, a callback we owe or a call going on is left alone, as there.
create or replace function screening_v2.whatsapp_ask_spent(p_thread_id uuid, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id uuid;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_max     integer := screening_v2.phone_max_dials_per_cycle();
  v_dials   integer;
begin
  select t.application_link_id into v_link_id from screening_v2.whatsapp_threads t
   where t.id = p_thread_id and t.lane in ('warm', 'cold');
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
  if v_eng.id is null or v_eng.terminal_at is not null or v_eng.state not in ('eligible', 'awaiting_retry')
     or v_eng.inbound_only or v_eng.session_id is not null or coalesce(v_max, 0) <= 0
     or screening_v2.phone_engagement_reached_dials(v_eng.id) < v_max or not screening_v2.whatsapp_natural_on() then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtext('phone_rescreen'), hashtext(coalesce(v_eng.candidate_id::text, '')));
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(coalesce(v_link_id::text, '')));
  perform 1 from screening_v2.ashby_application_links where id = v_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e where e.id = v_eng.id for update;
  v_dials := screening_v2.phone_engagement_reached_dials(v_eng.id);
  if v_eng.terminal_at is not null or v_eng.state not in ('eligible', 'awaiting_retry') or v_eng.inbound_only
     or v_eng.session_id is not null or v_dials < v_max
     or exists (select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'))
     or screening_v2.phone_engagement_callback_owed(v_eng.id)
     or exists (select 1 from screening_v2.phone_call_attempts a
                 where a.engagement_id = v_eng.id and a.ended_at is null and a.lease_expires_at > p_now) then
    return;
  end if;
  if v_eng.state = 'eligible' then      -- the one legal way, as 0199 closes it
    update screening_v2.phone_engagements set state = 'dialing', version = version + 1, updated_at = p_now where id = v_eng.id;
  end if;
  update screening_v2.phone_engagements
     set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached', terminal_at = p_now, updated_at = p_now
   where id = v_eng.id;
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'dialcap:' || v_eng.id::text, v_eng.id, null, null,
     'engagement.dial_limit_closed', p_now, true, null,
     jsonb_build_object('prior_state', v_eng.state, 'dials', v_dials, 'limit', v_max,
                        'reason', 'dial_limit_reached', 'site', 'whatsapp'), p_now)
  on conflict (source, provider_event_id) do nothing;
end;
$$;

-- Back to waiting: a round the chat opened whose call nobody will be told of any more (the reply could not be delivered, or
-- they cancelled their time). Nothing dials it, "Re-screen" and a new request of theirs take it from there.
create or replace function screening_v2.whatsapp_ask_rest(p_link_id uuid, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng screening_v2.phone_engagements%rowtype;
begin
  perform 1 from screening_v2.whatsapp_threads t
   where t.application_link_id = p_link_id and t.lane in ('warm', 'cold') for update skip locked;
  if not found then
    return false;      -- somebody works on the chat: the next look (a minute later) sees it again
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(coalesce(p_link_id::text, '')));
  perform 1 from screening_v2.ashby_application_links where id = p_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = p_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1
   for update;
  if v_eng.id is null or v_eng.terminal_at is not null or v_eng.state <> 'eligible' or v_eng.inbound_only
     or v_eng.session_id is not null or not screening_v2.whatsapp_own_round(v_eng.id)
     or exists (select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'))
     or exists (select 1 from screening_v2.phone_call_attempts a
                 where a.engagement_id = v_eng.id and a.ended_at is null and a.lease_expires_at > p_now) then
    return false;
  end if;
  update screening_v2.phone_engagements
     set inbound_only = true, state_reason = 'inbound_waiting', next_eligible_at = null,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  -- the press goes with it: the next one is a new request, inside its ten minutes too
  update screening_v2.whatsapp_threads
     set tap_at = null, tap_engagement_id = null, tap_outcome = null, tap_outcome_at = null, updated_at = p_now
   where application_link_id = p_link_id and tap_engagement_id = v_eng.id;
  return true;
end;
$$;

-- "I'll call you" could not be delivered, or nobody knows: the call does not ring (whatsapp_ask_reply) and the team sees the
-- chat. A time they booked still stands, so they are told once more ("I'll call you on ...").
create or replace function screening_v2.whatsapp_tell_lost(p_thread_id uuid, p_code text, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_ap  screening_v2.phone_appointments%rowtype;
begin
  if not screening_v2.whatsapp_reply_tells(p_code) or not screening_v2.whatsapp_natural_on() then
    return;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null then
    return;
  end if;
  update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
  if p_code ~ '^(bkok|bkmoved)_' then
    select ap.* into v_ap from screening_v2.phone_appointments ap
      join screening_v2.phone_engagements e on e.id = ap.engagement_id
     where e.application_link_id = v_thr.application_link_id and e.terminal_at is null
       and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp' and ap.starts_at > p_now
       and to_char(ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI') = split_part(p_code, '_', 2)
     limit 1;
    if v_ap.id is not null and not exists (
         select 1 from screening_v2.whatsapp_messages m
          where m.thread_id = v_thr.id and m.created_at >= v_ap.created_at
            and m.reply_code = 'bkhave_' || split_part(p_code, '_', 2)) then
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'bkhave_' || split_part(p_code, '_', 2), p_now);
    end if;
  end if;
end;
$$;

-- For one message of theirs, before it is acted on. Not for a STOP or a "no". While "do you want us to stop all calls?"
-- is open: never. While "are you not interested?" is open: only for words or a button that ask for a call, because a new
-- round overtakes that question (whatsapp_natural_later_word).
create or replace function screening_v2.whatsapp_ask_message(
  p_thread_id uuid, p_item jsonb, p_kind text, p_action text, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_pending text;
begin
  if p_kind is null or p_kind not in ('text', 'button')
     or coalesce(p_action, 'other') in ('stop', 'stop_maybe', 'no', 'nat_role', 'nat_role_act')
     or coalesce(p_item -> 'nat' ->> 'ans', '') in ('no', 'not_int') then
    return false;
  end if;
  select t.pending_confirm into v_pending from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  if not found or v_pending = 'stop' then
    return false;
  end if;
  if v_pending = 'no' and not (
       coalesce(p_action in ('now', 'tomorrow', 'tap_off'), false)
       or (p_kind = 'button' and (coalesce(p_action in ('yes', 'later', 'keep'), false)
                                  or coalesce(p_item ->> 'choice' in ('pick', 'at', 'times'), false)))
       or coalesce(p_item -> 'book' ->> 'kind' in ('at', 'refused'), false)
       or coalesce(p_item ->> 'call_ask' = 'true', false)) then
    return false;
  end if;
  perform screening_v2.whatsapp_ask_spent(p_thread_id, p_now);
  return screening_v2.whatsapp_ask_round(p_thread_id, p_now);
end;
$$;

-- ── a call they asked for goes out after our reply to that request was sent ──────────────────────────────────────────
-- Null: nothing to wait for. 'wait': the reply is on its way. 'lost': it could not be delivered, or there was none.
create or replace function screening_v2.whatsapp_ask_reply(p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng   screening_v2.phone_engagements%rowtype;
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_ap    screening_v2.phone_appointments%rowtype;
  v_own   boolean;
  v_today boolean;
  v_slot  text;
  v_sent  boolean;
  v_going boolean;
  v_rang  timestamptz;
begin
  if p_engagement_id is null or p_now is null or p_kind is null
     or p_kind not in ('initial', 'no_answer_retry', 'scheduled') then
    return null;
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e where e.id = p_engagement_id;
  if not found then
    return null;
  end if;
  select t.* into v_thr from screening_v2.whatsapp_threads t
   where t.application_link_id = v_eng.application_link_id and t.lane in ('warm', 'cold');
  if not found then
    return null;
  end if;
  v_own := screening_v2.whatsapp_own_round(v_eng.id);
  if (not v_own and not screening_v2.whatsapp_natural_on())
     or screening_v2.whatsapp_call_now_honoured(v_eng.id, p_now) then
    return null;
  end if;

  -- a slot they took in the chat: the message that names this very slot. One the team or a call set: nothing to wait for
  if p_kind = 'scheduled' then
    select ap.* into v_ap from screening_v2.phone_appointments ap
     where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
       and ap.source = 'candidate_whatsapp' limit 1;
    if not found then
      return null;
    end if;
    v_slot := to_char(v_ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI');
    select bool_or(m.status in ('sent', 'delivered', 'read')), bool_or(m.status in ('queued', 'sending'))
      into v_sent, v_going
      from screening_v2.whatsapp_messages m
     where m.thread_id = v_thr.id and m.purpose = 'reply'
       and m.reply_code in ('bkok_' || v_slot, 'bkmoved_' || v_slot, 'bkhave_' || v_slot)
       and m.created_at >= v_ap.created_at - interval '1 minute';
    return case when v_sent then null when v_going then 'wait' else 'lost' end;
  end if;

  -- they pressed 1 on our phone line: they were told there, no message belongs to it
  if screening_v2.phone_callback_honoured(v_eng.id, p_now) then
    return null;
  end if;

  -- "Call me now": any reply that tells of the call, made at or after the press
  if screening_v2.whatsapp_tap_honoured(v_eng.id, p_now) then
    select bool_or(m.status in ('sent', 'delivered', 'read')), bool_or(m.status in ('queued', 'sending'))
      into v_sent, v_going
      from screening_v2.whatsapp_messages m
     where m.thread_id = v_thr.id and m.purpose = 'reply' and m.created_at >= v_thr.tap_at
       and screening_v2.whatsapp_reply_tells(m.reply_code);
    if v_sent then
      return null;
    elsif v_going then
      return 'wait';
    end if;
    -- the press itself asks whether this row can be dialled, before it queues its reply
    return case when v_sent is null and v_thr.tap_at >= p_now then null else 'lost' end;
  end if;

  -- their newest call to us on a round the chat opened: what we said before it no longer counts, only what is still on its way
  if v_own then
    select max(a.created_at) into v_rang from screening_v2.phone_call_attempts a
     where a.engagement_id = v_eng.id and a.kind = 'inbound';
  end if;
  -- anything else we told them on this round: one of them delivered is enough. And any reply of ours on its way goes first,
  -- so the phone never rings between their message and our answer.
  select bool_or(m.status in ('sent', 'delivered', 'read'))
           filter (where screening_v2.whatsapp_reply_tells(m.reply_code) and (v_rang is null or m.created_at >= v_rang)),
         bool_or(m.status in ('queued', 'sending')
                 -- a round that was coming anyway never waits for a sender that is down, nor longer than 15 minutes
                 and ((v_own and screening_v2.whatsapp_reply_tells(m.reply_code))
                      or (m.created_at > p_now - interval '15 minutes' and screening_v2.whatsapp_sender_healthy(p_now)))),
         bool_or(m.status not in ('queued', 'sending') and m.ist_date = screening_v2.phone_ist_date(p_now))
           filter (where screening_v2.whatsapp_reply_tells(m.reply_code))
    into v_sent, v_going, v_today
    from screening_v2.whatsapp_messages m
   where m.thread_id = v_thr.id and m.purpose = 'reply' and m.created_at >= v_eng.created_at
     -- after they cancelled a time on a round the chat opened, only what we said since then counts
     and (not v_own or v_thr.book_tap_at is null or m.created_at >= v_thr.book_tap_at);
  if v_going then
    return 'wait';
  elsif v_sent then
    return null;
  elsif v_own then
    -- they rang in on a round the chat opened, and agreed to a call there: no message belongs to it, and one that
    -- fails later does not take that call back
    return case when v_rang is not null and (v_sent is null or v_eng.state_reason = 'callback_deferred_in_call') then null
                else 'lost' end;
  end if;
  -- a round that was coming anyway waits that calling day only; one the team took over ("Re-screen") or wants called now
  -- ("Call now", on the row before its stamp) is their word
  return case when v_today and not exists (select 1 from screening_v2.phone_rescreen_requests r
                                            where r.new_engagement_id = v_eng.id and r.request_id like 'wa-ask:%')
                   and not exists (select 1 from screening_v2.ashby_application_links l
                                     join screening_v2.partner_assessments a
                                       on l.provider = 'ashby' and a.external_application_id = l.external_application_id
                                    where l.id = v_eng.application_link_id and a.call_now and a.state in ('starting', 'active')
                                      and a.call_now_requested_at > p_now - interval '30 minutes') then 'lost' end;
end;
$$;

-- ── functions declared again: each is its newest body, with only the marked 0268 places changed ──────────────────────

-- whatsapp_queue_reply: 0216's body
create or replace function screening_v2.whatsapp_queue_reply(
  p_thread_id uuid, p_code text, p_now timestamptz, p_chat_message_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_id  uuid;
  -- ▼ 0268 ask tells
  v_eng  uuid;
  v_link uuid;
  -- ▲ 0268 ask tells
begin
  insert into screening_v2.whatsapp_messages
    (thread_id, purpose, reply_code, chat_message_id, status, recipient_sha256, ist_date, created_at, status_at)
  select t.id, 'reply', p_code, p_chat_message_id, 'queued', t.recipient_sha256,
         screening_v2.phone_ist_date(p_now), p_now, p_now
    from screening_v2.whatsapp_threads t
   where t.id = p_thread_id
  returning id into v_id;
  -- ▼ 0268 ask tells
  -- "I'll call you" is about to be said: the waiting round becomes one we may dial (after this very message was sent,
  -- whatsapp_ask_reply). Nothing else clears it here: an offer or a question rings nobody.
  if v_id is not null and screening_v2.whatsapp_reply_tells(p_code) then
    select e.id into v_eng
      from screening_v2.whatsapp_threads t
      join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
     where t.id = p_thread_id and t.lane in ('warm', 'cold')
     order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
    if screening_v2.whatsapp_round_waiting(v_eng) then
      -- the order of every writer of a round: its advisory lock, the link, the round
      select e.application_link_id into v_link from screening_v2.phone_engagements e where e.id = v_eng;
      perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link::text));
      perform 1 from screening_v2.ashby_application_links where id = v_link for update;
      perform screening_v2.phone_inbound_clear_marker(v_eng, p_now, false);
    end if;
  end if;
  -- ▲ 0268 ask tells
  return v_id;
end;
$$;

-- open_phone_inbound_cycle: 0256's body
create or replace function screening_v2.open_phone_inbound_cycle(p_engagement_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id   uuid;
  v_cand_id   uuid;
  v_link      screening_v2.ashby_application_links%rowtype;
  v_candidate screening_v2.candidates%rowtype;
  v_prev      screening_v2.phone_engagements%rowtype;
  v_consent   screening_v2.consent_records%rowtype;
  v_child     screening_v2.phone_engagements%rowtype;
  v_new_id    uuid;
  v_digest    text;
begin
  select e.application_link_id, e.candidate_id into v_link_id, v_cand_id
    from screening_v2.phone_engagements e where e.id = p_engagement_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  perform pg_advisory_xact_lock(hashtext('phone_rescreen'), hashtext(coalesce(v_cand_id::text, '')));
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(coalesce(v_link_id::text, '')));
  select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;
  if v_link.terminal_state is not null or v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live');
  end if;

  select * into v_prev from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc limit 1
   for update;
  if v_prev.id is distinct from p_engagement_id
     or v_prev.state not in ('abandoned_no_answer','opted_out') then
    return jsonb_build_object('status', 'state_changed');
  end if;
  -- ▼ 0268 ask limit
  -- The limit of three is for our own calls: whoever rings in is stopped by the technical upper number only.
  if v_prev.cycle_number >= screening_v2.phone_cycle_max() then
  -- ▲ 0268 ask limit
    return jsonb_build_object('status', 'cycle_limit_reached');
  end if;

  select * into v_candidate from screening_v2.candidates where id = v_prev.candidate_id;
  if not found then
    return jsonb_build_object('status', 'candidate_not_found');
  end if;
  select * into v_consent from screening_v2.consent_records
   where candidate_id = v_prev.candidate_id
   order by created_at desc, id desc limit 1;
  if not found or v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted');
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;

  insert into screening_v2.phone_engagements
    (application_link_id, candidate_id, role_id, cycle_number, no_answer_limit, state, state_reason,
     consent_record_id, inbound_only, created_at, updated_at)
  values
    (v_link.id, v_prev.candidate_id, v_candidate.role_id, v_prev.cycle_number + 1, 1, 'pending_prereqs',
     'rescreen_requested', v_consent.id, true, p_now, p_now)
  returning id into v_new_id;

  insert into screening_v2.phone_rescreen_requests
    (application_link_id, candidate_id, predecessor_engagement_id, new_engagement_id, source, reason,
     request_id, actor_id, created_at)
  values
    (v_link.id, v_prev.candidate_id, v_prev.id, v_new_id, 'automation', 'candidate_requested',
     'inbound:' || v_prev.id::text || ':' || (v_prev.cycle_number + 1)::text, null, p_now);

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_rescreen_requested', 'phone_engagement', v_new_id::text, 'success',
     jsonb_build_object('application_link_id', v_link.id, 'predecessor_engagement_id', v_prev.id,
                        'cycle_number', v_prev.cycle_number + 1, 'source', 'automation',
                        'reason', 'candidate_requested', 'channel', 'inbound'));

  perform screening_v2.ensure_ashby_phone_engagement(v_link.id, p_now);
  select * into v_child from screening_v2.phone_engagements where id = v_new_id;
  if v_child.state is distinct from 'eligible' or not v_child.inbound_only then
    return jsonb_build_object('status', 'prerequisites_not_met');
  end if;

  -- An opted-out person stays on the do-not-call list: a missing row is written before the cycle can
  -- be read by anything that dials. Not when the team lifted it after that screening ended (0094's
  -- audit row): their decision stands. CASE keeps the cast to that one action's rows.
  if v_prev.state = 'opted_out' and v_candidate.phone_e164 is not null
     and not exists (
       select 1 from screening_v2.audit_events x
        where x.action = 'phone_suppression_released'
          and x.target_type = 'candidate'
          and x.target_id = v_prev.candidate_id::text
          and case when x.action = 'phone_suppression_released'
                   then (x.metadata->>'at')::timestamptz > v_prev.terminal_at end) then
    v_digest := screening_v2.sha256_hex(v_candidate.phone_e164);
    insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
    values (v_prev.candidate_id, v_digest, 'candidate_opt_out', 'candidate', p_now)
    on conflict (phone_sha256) do nothing;
    if found then
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
         'phone_suppression_added', 'phone_suppression', v_digest, 'success',
         jsonb_build_object('engagement_id', v_prev.id, 'reason', 'candidate_opt_out',
                            'source', 'candidate', 'channel', 'inbound'));
    end if;
  end if;

  -- What the team reads on the candidate page while nothing dials this cycle.
  update screening_v2.phone_engagements
     set state_reason = case when screening_v2.phone_inbound_marker_hold(v_new_id, false) = 'suppressed'
                             then 'inbound_opted_out' else 'inbound_waiting' end
   where id = v_new_id;

  return jsonb_build_object('status', 'ok', 'engagement_id', v_new_id,
                            'cycle_number', v_prev.cycle_number + 1);
end;
$$;

-- phone_inbound_answer: 0256's body
create or replace function screening_v2.phone_inbound_answer(
  p_call_uuid     text,
  p_from          text,
  p_to            text,
  p_now           timestamptz,
  p_lease_owner   text,
  p_honour_halt   boolean,
  p_audience      text,
  p_allow_digests text[],
  p_unknown_clips boolean,
  p_info_calls    boolean)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
set statement_timeout = '1500ms'
set lock_timeout = '800ms'
as $$
declare
  v_base      jsonb;
  v_row       screening_v2.phone_inbound_calls%rowtype;
  v_att       screening_v2.phone_call_attempts%rowtype;
  v_eng       screening_v2.phone_engagements%rowtype;
  v_end       jsonb;
  v_sha       text;
  v_keep_sha  text;
  v_pick      jsonb;
  v_kind      text;
  v_pick_id   uuid;
  v_keep_pick boolean := false;
  v_opened    jsonb;
  v_admit     jsonb;
  v_status    text;
  v_route     text := 'recorded';
  v_greeting  text;
  v_step      text;
  v_outcome   text;
  v_fallback  text;
  v_clear     boolean := false;
  v_listed    boolean := false;
  v_lift      boolean := false;
begin
  v_base := screening_v2.phone_callback_answer(p_call_uuid, p_from, p_to, p_now);
  if v_base->>'status' is distinct from 'ok' then
    return v_base;
  end if;
  select * into v_row from screening_v2.phone_inbound_calls where plivo_call_uuid = p_call_uuid;

  -- ── The same call again ─────────────────────────────────────────────
  if (v_base->>'replay')::boolean then
    if v_row.route is distinct from 'bot' then
      return jsonb_build_object('status', 'ok', 'replay', true, 'route', coalesce(v_row.route, 'recorded'),
                                'greeting', v_row.greeting, 'bot_fallback', v_row.bot_fallback);
    end if;
    -- The first request never got the caller through (it is still running, or it is lost).
    if v_row.barrier_passed_at is null then
      v_end := screening_v2.end_phone_inbound_attempt_unbridged(v_row.inbound_attempt_id, 'replay', p_now);
      if v_end->>'status' is distinct from 'answered' then
        begin
          perform screening_v2.phone_inbound_server_release(p_call_uuid);
        exception
          when lock_not_available or deadlock_detected then
            raise log 'phone_inbound_server_release_skipped';
        end;
        return jsonb_build_object('status', 'ok', 'replay', true, 'route', 'recorded', 'greeting', 'open',
                                  'bot_fallback', 'replay', 'attempt_id', v_row.inbound_attempt_id,
                                  'room_name', v_end->>'room_name');
      end if;
    end if;
    select * into v_att from screening_v2.phone_call_attempts where id = v_row.inbound_attempt_id;
    if not found or v_att.state not in ('admitted','ringing','answered_unclassified','human','machine') then
      begin
        perform screening_v2.phone_inbound_server_release(p_call_uuid);
      exception
        when lock_not_available or deadlock_detected then
          raise log 'phone_inbound_server_release_skipped';
      end;
      return jsonb_build_object('status', 'ok', 'replay', true, 'route', 'recorded',
                                'greeting', v_row.greeting, 'bot_fallback', v_row.bot_fallback);
    end if;
    select * into v_eng from screening_v2.phone_engagements where id = v_att.engagement_id;
    return jsonb_build_object('status', 'ok', 'replay', true, 'route', 'bot', 'greeting', v_row.greeting,
                              'attempt_id', v_att.id, 'epoch', v_att.epoch, 'engagement_id', v_eng.id,
                              'candidate_id', v_eng.candidate_id, 'role_id', v_eng.role_id,
                              'existing_session_id', coalesce(v_row.inbound_session_id, v_eng.session_id));
  end if;

  v_greeting := v_row.greeting;
  v_step     := v_row.step;
  v_outcome  := v_row.outcome;
  v_sha := case when p_from is not null and p_from ~ '^\+91[6-9][0-9]{9}$'
                then screening_v2.sha256_hex(p_from) end;

  <<decide>>
  begin
    -- 0. Switched off in SQL.
    if not coalesce((select r.inbound_bot_on from screening_v2.phone_dial_rules r where r.id), false) then
      v_fallback := 'sql_stop';
      exit decide;
    end if;
    -- phone_callback_answer has already answered `limited` for either of its limits. Its hourly one counts
    -- every call, so one stranger ringing on and on would keep the bot from every candidate. For the bot
    -- phone_inbound_hour_full decides instead. While that is not full:
    --   * a listed caller of the pilot is our own phone: the per-caller limit does not hold it (here and in
    --     7), and the greeting is worked out again;
    --   * anybody else goes on, still `limited`; the greeting is lifted only in 7, for a caller with a record
    --     who is under the per-caller limit. A stranger keeps the short message.
    v_listed := p_audience is distinct from 'all' and coalesce(v_sha = any (p_allow_digests), false);
    if v_greeting = 'limited' and not screening_v2.phone_inbound_hour_full(p_call_uuid, p_now) then
      if v_listed then
        v_greeting := case when screening_v2.phone_ist_window_open(p_now) then 'open' else 'closed' end;
        v_step     := 'greeted';
        v_outcome  := null;
      else
        v_lift := screening_v2.phone_ist_window_open(p_now);
      end if;
    end if;
    -- 1, 2. Closed, or a limit that also holds for the bot.
    exit decide when v_greeting is distinct from 'open' and not v_lift;
    -- 3. The dialling halt, only when asked. An unreadable control row counts as halted.
    if coalesce(p_honour_halt, false)
       and not exists (select 1 from screening_v2.phone_control k
                        where k.control_key = 'default' and k.halted_at is null) then
      exit decide;
    end if;
    -- 4. Pilot unless the audience is exactly 'all': only listed digests pass, and no list is nobody.
    if p_audience is distinct from 'all' and not v_listed then
      exit decide;
    end if;
    -- 5, 6. No usable number, or nobody we know.
    v_pick := screening_v2.phone_inbound_pick_engagement(p_from, p_now);
    v_kind := v_pick->>'kind';
    if v_kind = 'no_record' then
      if coalesce(p_unknown_clips, false) and not v_lift then
        v_route := 'unknown_clips'; v_step := 'done'; v_outcome := 'unmatched';
      end if;
      exit decide;
    end if;
    v_keep_sha := v_sha;
    -- 7. phone_callback_answer's own per-caller limit, now for every caller with a record.
    if not v_listed
       and (select count(*) from screening_v2.phone_inbound_calls i
         where i.caller_sha256 = v_sha and i.created_at > p_now - interval '24 hours'
           and i.id <> v_row.id) >= 6 then
      v_greeting := 'limited'; v_step := 'done'; v_outcome := 'rate_limited';
      exit decide;
    end if;
    if v_lift then
      v_greeting := 'open'; v_step := 'greeted'; v_outcome := null;
    end if;

    v_clear    := true;
    v_fallback := 'not_routable';
    v_pick_id  := (v_pick->>'engagement_id')::uuid;
    -- 8, 9, 10. No screening, one on a call now, or one still waiting for its prerequisites.
    exit decide when v_kind in ('none','pending') or v_pick->>'state' in ('dialing','in_call');
    -- 12, 13. Finished, at the last cycle, or not reopened by rule. (11 names a full line first.)
    if v_kind = 'terminal'
       or (v_kind = 'closed_out'
           -- ▼ 0268 ask limit
           and ((v_pick->>'cycle_number')::integer >= screening_v2.phone_cycle_max()
           -- ▲ 0268 ask limit
                or not screening_v2.phone_inbound_reopen_closed())) then
      if screening_v2.phone_inbound_capacity_full(p_now) then
        v_fallback := 'capacity';
      end if;
      exit decide;
    end if;

    -- 11, 14, 15. From here the call row carries the pick, whatever happens: a key press after a
    -- failed bridge acts on the screening the caller was matched to.
    v_keep_pick := true;
    begin
      perform pg_advisory_xact_lock(hashtext('phone_admission'));
      if screening_v2.phone_inbound_capacity_full(p_now) then
        raise exception using errcode = 'PIB01', message = 'capacity';
      end if;
      if not coalesce(screening_v2.phone_inbound_server_take(p_call_uuid, p_now), false) then
        raise exception using errcode = 'PIB01', message = 'server';
      end if;
      -- Every refusal from here on raises, so the take is undone with the rest of this block.
      perform pg_advisory_xact_lock(hashtext('phone_candidate'), hashtext(coalesce(v_pick->>'candidate_id', '')));
      if v_kind = 'closed_out' then
        v_opened := screening_v2.open_phone_inbound_cycle(v_pick_id, p_now);
        if v_opened->>'status' is distinct from 'ok' then
          raise exception using errcode = 'PIB01',
            message = case when v_opened->>'status' = 'state_changed' then 'not_routable' else 'admit_refused' end;
        end if;
        v_admit := screening_v2.phone_inbound_admit(
          (v_opened->>'engagement_id')::uuid, p_lease_owner, p_honour_halt, p_now);
      else
        v_admit := screening_v2.phone_inbound_admit(v_pick_id, p_lease_owner, p_honour_halt, p_now);
      end if;
      v_status := v_admit->>'status';
      if v_status is distinct from 'ok' then
        raise exception using errcode = 'PIB01',
          message = case when v_status = 'at_capacity' then 'capacity'
                         when v_status in ('engagement_terminal','state_not_admissible','attempt_in_flight')
                           then 'not_routable'
                         else 'admit_refused' end;
      end if;
      v_route := 'bot';
      v_fallback := null;
    exception
      when lock_not_available or deadlock_detected then
        v_admit := null; v_route := 'recorded'; v_fallback := 'lock_timeout';
      when sqlstate 'PIB01' then
        v_admit := null; v_route := 'recorded'; v_fallback := sqlerrm;
    end;
  end;

  -- ── The person rang back: a rejection marked in the last minute was two calls crossing ───────
  -- Its own sub-block: a refusal above does not undo it, and a lock it cannot get skips it.
  if v_clear and v_pick_id is not null then
    begin
      perform 1 from screening_v2.phone_engagements e
        where e.id = v_pick_id and e.terminal_at is null
        for update;
      if found then
        update screening_v2.phone_call_attempts
           set rejection = null
         where engagement_id = v_pick_id
           and kind <> 'inbound'
           and rejection is not null
           and ended_at > p_now - interval '60 seconds';
      end if;
    exception
      when lock_not_available or deadlock_detected then
        raise log 'phone_inbound_rejection_clear_skipped';
    end;
  end if;

  update screening_v2.phone_inbound_calls
     set route                 = v_route,
         greeting              = v_greeting,
         step                  = v_step,
         outcome               = v_outcome,
         bot_fallback          = v_fallback,
         caller_sha256         = coalesce(caller_sha256, v_keep_sha),
         -- After a new cycle was opened the row names that cycle: it is the screening on the line.
         matched_engagement_id = case when v_keep_pick
                                      then coalesce((v_admit->>'engagement_id')::uuid, v_pick_id)
                                      else matched_engagement_id end,
         matched_candidate_id  = case when v_keep_pick then (v_pick->>'candidate_id')::uuid
                                      else matched_candidate_id end,
         inbound_attempt_id    = (v_admit->>'attempt_id')::uuid,
         greeted_at            = case when v_route = 'bot' then p_now else greeted_at end
   where id = v_row.id;

  return jsonb_build_object('status', 'ok', 'replay', false, 'route', v_route, 'greeting', v_greeting,
                            'bot_fallback', v_fallback,
                            'attempt_id', v_admit->'attempt_id',
                            'epoch', v_admit->'epoch',
                            'engagement_id', v_admit->'engagement_id',
                            'candidate_id', v_admit->'candidate_id',
                            'role_id', v_admit->'role_id',
                            'existing_session_id', v_admit->'session_id');
end;
$$;

-- request_phone_rescreen: 0257's body
create or replace function screening_v2.request_phone_rescreen(
  p_candidate_id uuid,
  p_reason text,
  p_request_id text,
  p_source text default 'hr_manual',
  p_actor_id uuid default null,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_candidate screening_v2.candidates%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_prev screening_v2.phone_engagements%rowtype;
  v_consent screening_v2.consent_records%rowtype;
  v_request screening_v2.phone_rescreen_requests%rowtype;
  v_new_id uuid;
  v_cycle integer;
  v_verified_at timestamptz;
  -- ▼ 0114 C6-declare
  v_link_id uuid;
  v_newest_link_id uuid;
  v_child screening_v2.phone_engagements%rowtype;
  v_prereq jsonb;
  v_prereq_status text;
  -- ▲ 0114 C6-declare
begin
  if p_source is null or p_source not in ('hr_manual','automation') then
    return jsonb_build_object('status', 'invalid_source');
  end if;
  if p_reason is null or p_reason not in (
    'candidate_requested','incomplete_screening','technical_issue',
    'role_changed','quality_review') then
    return jsonb_build_object('status', 'invalid_reason');
  end if;
  if p_request_id is null or p_request_id !~ '^[A-Za-z0-9_.:-]{1,128}$' then
    return jsonb_build_object('status', 'invalid_request_id');
  end if;
  if p_source = 'hr_manual' and p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;

  perform pg_advisory_xact_lock(
    hashtext('phone_rescreen'),
    hashtext(coalesce(p_candidate_id::text, ''))
  );

  select * into v_request from screening_v2.phone_rescreen_requests
   where source = p_source and request_id = p_request_id
   for update;
  if found then
    if v_request.candidate_id <> p_candidate_id then
      return jsonb_build_object('status', 'idempotency_conflict');
    end if;
    -- ▼ 0114 C6-replay
    -- A same-intent replay is a READ, with ONE strictly predicated self-heal:
    -- the stored child is non-terminal, still pending_prereqs, and still the
    -- newest cycle of its link. That is exactly the child the #145 drift left
    -- stuck, so the retry a caller naturally sends now promotes it. An
    -- eligible, scheduled, live or terminal child, or one a newer cycle has
    -- superseded, is answered untouched (no write, prerequisite_status null).
    select * into v_child from screening_v2.phone_engagements
     where id = v_request.new_engagement_id;
    if found
       and v_child.terminal_at is null
       and v_child.state = 'pending_prereqs'
       and not exists (select 1 from screening_v2.phone_engagements n
                        where n.application_link_id = v_child.application_link_id
                          and n.cycle_number > v_child.cycle_number) then
      -- The canonical order (ensure's own): the link's advisory lock, then the
      -- link row, then the engagement row. Re-checked under the locks, since a
      -- concurrent evaluator may already have promoted or ended the child.
      perform pg_advisory_xact_lock(
        hashtext('ashby_phone_engagement'),
        hashtext(coalesce(v_child.application_link_id::text, ''))
      );
      perform 1 from screening_v2.ashby_application_links
       where id = v_child.application_link_id
       for update;
      select * into v_child from screening_v2.phone_engagements
       where id = v_request.new_engagement_id
       for update;
      if v_child.terminal_at is null
         and v_child.state = 'pending_prereqs'
         and not exists (select 1 from screening_v2.phone_engagements n
                          where n.application_link_id = v_child.application_link_id
                            and n.cycle_number > v_child.cycle_number) then
        v_prereq := screening_v2.ensure_ashby_phone_engagement(
          v_child.application_link_id, p_now);
        if (v_prereq ->> 'engagement_id') is distinct from v_child.id::text then
          raise exception 'rescreen_evaluator_target_mismatch'
            using errcode = 'data_exception';
        end if;
        v_prereq_status := v_prereq ->> 'status';
      end if;
    end if;
    return jsonb_build_object('status', 'already_requested',
      'request_id', v_request.request_id,
      'engagement_id', v_request.new_engagement_id,
      'cycle_number', (select cycle_number from screening_v2.phone_engagements where id = v_request.new_engagement_id),
      'prerequisite_status', v_prereq_status);
    -- ▲ 0114 C6-replay
  end if;

  select * into v_candidate from screening_v2.candidates
   where id = p_candidate_id;
  if not found then return jsonb_build_object('status', 'candidate_not_found'); end if;

  -- One application is selected deterministically. The application link is
  -- never accepted from the browser, preventing cross-candidate/link abuse.
  -- ▼ 0114 C6-lock
  -- Resolve the newest link UNLOCKED, take ensure's advisory lock on it, and
  -- only then lock the row: the same order ensure, schedule_candidate and
  -- release_phone_identity_hold take. The row is re-validated as still the
  -- newest under the lock; a link that moved in that gap fails the intent
  -- with a retry-safe serialization_failure instead of acting on a stale pick.
  select id into v_link_id from screening_v2.ashby_application_links
   where provider = 'ashby' and candidate_id = p_candidate_id
   order by updated_at desc, id desc limit 1;
  if not found then return jsonb_build_object('status', 'application_not_found'); end if;
  perform pg_advisory_xact_lock(
    hashtext('ashby_phone_engagement'),
    hashtext(coalesce(v_link_id::text, ''))
  );
  select * into v_link from screening_v2.ashby_application_links
   where id = v_link_id
   for update;
  if not found then return jsonb_build_object('status', 'application_not_found'); end if;
  select id into v_newest_link_id from screening_v2.ashby_application_links
   where provider = 'ashby' and candidate_id = p_candidate_id
   order by updated_at desc, id desc limit 1;
  if v_newest_link_id is distinct from v_link_id then
    raise exception 'rescreen_application_link_moved'
      using errcode = 'serialization_failure';
  end if;
  -- ▲ 0114 C6-lock
  if v_link.terminal_state is not null or v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live');
  end if;

  select * into v_prev from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc limit 1 for update;
  if not found then return jsonb_build_object('status', 'engagement_not_found'); end if;
  if v_prev.terminal_at is null then
    -- ▼ 0268 ask limit open
    -- A round nothing dials yet, taken over by the team, is one of its three too.
    if v_prev.inbound_only and screening_v2.phone_outbound_cycles(v_link.id) >= 3 then
      return jsonb_build_object('status', 'cycle_limit_reached');
    end if;
    -- ▲ 0268 ask limit open
    -- ▼ M065 inbound convert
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
    return jsonb_build_object('status', 'active_cycle',
      'engagement_id', v_prev.id, 'cycle_number', v_prev.cycle_number);
  end if;
  if v_prev.state = 'opted_out' then return jsonb_build_object('status', 'opted_out'); end if;
  if v_prev.state = 'wrong_number' then
    select max(verified_at) into v_verified_at
      from screening_v2.phone_number_verifications
     where candidate_id = p_candidate_id
       and verified_at > v_prev.terminal_at;
    if v_verified_at is null then
      return jsonb_build_object('status', 'wrong_number_unverified');
    end if;
  elsif v_prev.state not in ('completed','failed','abandoned_no_answer','cancelled') then
    return jsonb_build_object('status', 'not_eligible', 'state', v_prev.state);
  end if;

  -- ▼ 0268 ask limit
  -- Three rounds of ours; those the candidate asked for (they rang in, or wrote on WhatsApp) are not counted.
  if screening_v2.phone_outbound_cycles(v_link.id) >= 3 or v_prev.cycle_number >= screening_v2.phone_cycle_max() then
  -- ▲ 0268 ask limit
    return jsonb_build_object('status', 'cycle_limit_reached');
  end if;

  select * into v_consent from screening_v2.consent_records
   where candidate_id = p_candidate_id
   order by created_at desc, id desc limit 1;
  if not found or v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted');
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;

  v_cycle := v_prev.cycle_number + 1;
  insert into screening_v2.phone_engagements
    (application_link_id, candidate_id, role_id, cycle_number,
     no_answer_limit, state, state_reason, consent_record_id, created_at, updated_at)
  values
    (v_link.id, p_candidate_id, v_candidate.role_id, v_cycle,
     1, 'pending_prereqs', 'rescreen_requested', v_consent.id, p_now, p_now)
  returning id into v_new_id;

  insert into screening_v2.phone_rescreen_requests
    (application_link_id, candidate_id, predecessor_engagement_id,
     new_engagement_id, source, reason, request_id, actor_id, created_at)
  values
    (v_link.id, p_candidate_id, v_prev.id, v_new_id,
     p_source, p_reason, p_request_id, p_actor_id, p_now);

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid),
     case when p_actor_id is null then 'system' else 'recruiter' end,
     'phone_rescreen_requested', 'phone_engagement', v_new_id::text, 'success',
     jsonb_build_object('application_link_id', v_link.id,
       'predecessor_engagement_id', v_prev.id, 'cycle_number', v_cycle,
       'source', p_source, 'reason', p_reason));

  -- ▼ 0114 C6-ensure
  -- Run the ordinary Ashby prerequisite evaluator NOW, after the child, the
  -- request row and the audit row exist, so a new cycle never waits for an
  -- unrelated trigger (the #145 intent prod never received). It may leave the
  -- child pending with a stable reason, but it never creates an attempt or a
  -- queue job. The evaluator works on the link's NEWEST cycle, which is this
  -- child; anything else is a broken invariant, so the intent rolls back.
  v_prereq := screening_v2.ensure_ashby_phone_engagement(v_link.id, p_now);
  if (v_prereq ->> 'engagement_id') is distinct from v_new_id::text then
    raise exception 'rescreen_evaluator_target_mismatch'
      using errcode = 'data_exception';
  end if;
  v_prereq_status := v_prereq ->> 'status';

  return jsonb_build_object('status', 'ok', 'engagement_id', v_new_id,
    'cycle_number', v_cycle, 'predecessor_engagement_id', v_prev.id,
    'prerequisite_status', v_prereq_status);
  -- ▲ 0114 C6-ensure
end;
$$;

-- partner_press_call_now: 0257's body
create or replace function screening_v2.partner_press_call_now(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link_id uuid;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
  v_cand    screening_v2.candidates%rowtype;
  v_out     text;
  v_verdict text;
  v_max     integer;
  v_changed boolean;
  v_retry   boolean;
  v_last    uuid;
  v_ledger  uuid;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' or not v_a.call_now then
    return jsonb_build_object('status', 'not_found');
  end if;
  if not screening_v2.partner_call_now_open(v_a.call_now_outcome) then
    return jsonb_build_object('status', 'final', 'outcome', v_a.call_now_outcome);
  end if;

  -- Unlocked read: the link id only; its row is locked after the advisory lock, in the lane's order.
  select l.id into v_link_id from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;

  if v_link_id is not null and exists (
       select 1 from screening_v2.phone_engagements e
         join screening_v2.phone_call_attempts x on x.engagement_id = e.id
        where e.application_link_id = v_link_id
          and x.created_at >= v_a.call_now_requested_at
          and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')) then
    v_out := 'called';
  elsif v_a.state not in ('starting', 'active') then
    v_out := 'closed';
  elsif screening_v2.partner_call_now_day(p_now) > v_a.call_now_day then
    v_out := 'lapsed';
  elsif v_link_id is null then
    v_out := 'waiting_not_imported';
  else
    select e.* into v_peek from screening_v2.phone_engagements e
     where e.application_link_id = v_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_peek.id is not null and v_peek.terminal_at is null
       and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
      v_out := 'waiting_in_call';
    else
      perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text));
      select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
      select * into v_eng from screening_v2.phone_engagements e
       where e.application_link_id = v_link_id
       order by e.cycle_number desc, e.created_at desc, e.id desc
       limit 1
       for update;
      if v_eng.id is not null then
        select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
      end if;
      v_max := screening_v2.phone_max_dials_per_cycle();

      if v_eng.id is null then
        v_out := 'waiting_stage';
      elsif v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
        v_out := 'refused_closed';
      elsif v_eng.terminal_at is not null then
        v_out := case v_eng.state when 'abandoned_no_answer' then 'refused_three_calls'
                                  when 'opted_out' then 'refused_do_not_call'
                                  when 'wrong_number' then 'refused_no_number'
                                  else 'refused_finished' end;
      elsif v_eng.state in ('dialing', 'in_call', 'reconnecting') then
        v_out := 'waiting_in_call';
      elsif v_eng.state = 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments ap
               where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')) then
        v_out := 'refused_booked';
      elsif v_eng.state not in ('eligible', 'awaiting_retry') then
        v_out := 'waiting_prereqs';
      elsif exists (select 1 from screening_v2.phone_suppressions s1
                     where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
         or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
        v_out := 'refused_do_not_call';
      elsif not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 is null
         or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
        v_out := 'refused_no_number';
      elsif (v_max > 0 and v_eng.session_id is null
             and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
             and not screening_v2.phone_engagement_callback_owed(v_eng.id))
         or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
        v_out := 'refused_three_calls';
      -- ▼ 0268 ask limit
      -- A round nothing dials yet: with Call now the team takes it over, as with Re-screen, and has three rounds in all.
      elsif v_eng.inbound_only and screening_v2.phone_outbound_cycles(v_link.id) >= 3 then
        v_out := 'refused_three_calls';
      -- ▲ 0268 ask limit
      elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                         where m.id = v_link.job_mapping_id and m.status = 'enabled') then
        v_out := 'waiting_job_paused';
      else
        v_verdict := screening_v2.phone_route_verdict(v_eng.id, 'initial', p_now);
        if v_verdict = 'stage_conflict' then
          v_out := 'refused_stage_conflict';
        elsif v_verdict = 'lane_off' then
          v_out := case screening_v2.phone_route_link_lane(v_link.id, p_now)
                     when 'cold' then 'waiting_cold_off' else 'waiting_warm_off' end;
        elsif v_verdict <> 'ok' then
          v_out := 'waiting_no_agent';
        elsif (v_link.intake_type is distinct from 'phone_parsing'
               and (v_link.external_resume_file_handle is null
                    or (select r.state from screening_v2.ashby_resume_ingestions r
                         where r.application_link_id = v_link.id) is distinct from 'ready'))
           or not coalesce((
                select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
                  from screening_v2.consent_records cr
                 where cr.candidate_id = v_eng.candidate_id
                 order by cr.created_at desc, cr.id desc
                 limit 1), false)
           or not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
           or not coalesce((
                select (select t.required_consents
                          from screening_v2.consent_templates t
                         where t.is_active
                         order by t.updated_at desc, t.id desc
                         limit 1) <@ cr.consents
                  from screening_v2.consent_records cr
                 where cr.candidate_id = v_eng.candidate_id
                 order by cr.created_at desc, cr.id desc
                 limit 1), false) then
          v_out := 'waiting_prereqs';
        elsif v_eng.state = 'eligible' and v_eng.next_eligible_at > p_now
              and v_eng.state_reason is distinct from 'call_now' then
          -- N18: a hold is kept (callback asked for in the call, provider pacing, a reclaimed lease,
          -- a grace). Only a retry this file moved is brought forward.
          v_out := 'waiting_hold';
        elsif not screening_v2.phone_ist_window_open(p_now) then
          v_out := 'waiting_window';
        elsif (select count(*) from screening_v2.phone_call_attempts a
                where a.engagement_id = v_eng.id
                  and a.ist_date = screening_v2.phone_ist_date(p_now)
                  and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                  and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) >= 2 then
          v_out := 'refused_two_today';
        elsif exists (select 1 from screening_v2.phone_engagements e2
                        join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                       where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                         and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                         and a.lease_expires_at > p_now)
           or exists (select 1 from screening_v2.candidates c2
                        join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                        join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                       where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                         and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                         and a.lease_expires_at > p_now) then
          v_out := 'waiting_in_call';
        elsif exists (select 1 from screening_v2.phone_engagements e2
                        join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                       where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                         and a.ist_date = screening_v2.phone_ist_date(p_now)
                         and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                         and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))
           or exists (select 1 from screening_v2.candidates c2
                        join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                        join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                       where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                         and a.ist_date = screening_v2.phone_ist_date(p_now)
                         and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                         and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) then
          v_out := 'refused_called_today';
        elsif v_eng.session_id is not null and not exists (
                select 1 from screening_v2.call_sessions s
                 where s.id = v_eng.session_id and s.mode = 'live'
                   and s.status in ('created', 'waiting', 'in_progress')) then
          -- A bound session that can no longer be dialled (consent.failed, for one): seen before any
          -- write, so nothing is moved and rolled back every minute.
          v_out := case when v_eng.state = 'awaiting_retry' then 'waiting_retry' else 'waiting_not_dialable' end;
        elsif v_eng.state = 'eligible' and (v_eng.next_eligible_at is null or v_eng.next_eligible_at <= p_now)
              -- ▼ M065 inbound call now read
              -- A marked cycle is decided by the test in the block below, after the marker is cleared.
              and not v_eng.inbound_only
              -- ▲ M065 inbound call now read
              and not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
          v_out := 'waiting_not_dialable';
        else
          -- The stamp, then the due read's own test on the stamped row. A row the due read would
          -- not offer is never stamped: the subtransaction is undone (with the retry's move).
          v_retry := v_eng.state = 'awaiting_retry';
          begin
            -- ▼ M065 inbound call now clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, true);
            -- ▲ M065 inbound call now clear
            -- ▼ 0268 ask call now
            -- From here on it is a round of the team: it counts as one, and waits for no reply of the chat.
            if v_eng.inbound_only and exists (select 1 from screening_v2.phone_engagements x
                                               where x.id = v_eng.id and not x.inbound_only) then
              insert into screening_v2.audit_events (actor_id, actor_type, action, target_type, target_id, result, metadata)
              values ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'phone_rescreen_requested', 'phone_engagement',
                      v_eng.id::text, 'success',
                      jsonb_build_object('application_link_id', v_link.id, 'cycle_number', v_eng.cycle_number,
                        'source', 'partner_call_now', 'converted_inbound_only', true));
            end if;
            -- ▲ 0268 ask call now
            if v_retry then
              -- N15: bring the no-answer retry forward, exactly as apply_phone_event's #27b moves it.
              select a.id into v_last from screening_v2.phone_call_attempts a
               where a.engagement_id = v_eng.id
               order by a.admitted_at desc, a.attempt_seq desc
               limit 1;
              insert into screening_v2.phone_call_events
                (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
                 received_at, applied, ignored_reason, metadata, created_at)
              values
                ('internal', 'call_now:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'call_now', 'site', 'partner_call_now'),
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                raise exception using errcode = 'PCN01', message = 'call now: retry already brought forward once';
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                raise exception using errcode = 'PCN01', message = 'call now: the retry moved meanwhile';
              end if;
            end if;
            update screening_v2.phone_engagements
               set call_now_at = case when call_now_at is not null and call_now_at <= p_now
                                           and call_now_at > p_now - interval '10 minutes'
                                      then call_now_at else p_now end,
                   -- Only a cycle this file moved is brought forward (N18).
                   next_eligible_at = case when next_eligible_at > p_now and state_reason = 'call_now'
                                           then p_now else next_eligible_at end
             where id = v_eng.id
               -- Written only when something changes (a fresh stamp, a renewal, a moved retry's time).
               and (call_now_at is null or call_now_at > p_now
                    or call_now_at <= p_now - interval '10 minutes'
                    or (next_eligible_at > p_now and state_reason = 'call_now'));
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              raise exception using errcode = 'PCN01', message = 'call now: not dialable';
            end if;
            v_out := 'stamped';
          exception
            when sqlstate 'PCN01' then
              v_out := case when v_retry then 'waiting_retry' else 'waiting_not_dialable' end;
          end;
        end if;
      end if;
    end if;
  end if;

  if v_out <> 'stamped' and v_out <> 'waiting_in_call' and v_link_id is not null then
    perform screening_v2.partner_call_now_clear(v_a.external_application_id);
  end if;

  v_changed := v_a.call_now_outcome is distinct from v_out;
  if v_changed then
    update screening_v2.partner_assessments set call_now_outcome = v_out, updated_at = p_now where id = v_a.id;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_a.id),
            'ashby-partner:update:' || v_a.id::text, 8)
    on conflict do nothing;
  end if;
  return jsonb_build_object('status', 'ok', 'outcome', v_out, 'changed', v_changed);
end;
$$;

-- phone_whatsapp_gate: 0261's body
create or replace function screening_v2.phone_whatsapp_gate(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl  screening_v2.whatsapp_control%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_msg  screening_v2.whatsapp_messages%rowtype;
  -- ▼ 0230 tap declare
  v_tap  text;
  -- ▲ 0230 tap declare
  -- ▼ 0246 book declare
  v_book text;
  -- ▲ 0246 book declare
  -- ▼ 0268 ask gate declare
  v_reply text;
  -- ▲ 0268 ask gate declare
begin
  -- A reconnect has a person who already consented on the line: never gated.
  if p_kind = 'reconnect' then
    return 'ok';
  end if;
  if coalesce(current_setting('hiku.whatsapp_gate', true), '') = 'bypass' then
    return 'ok';
  end if;
  -- NEVER ON: one primary-key read, then today's behaviour. ever_on_at is set the first time any
  -- lane or the test mode is switched on and is never cleared (the cold_rule reset clears only the
  -- cold and test marks, so threads keep their promise after it).
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if not found or v_ctl.ever_on_at is null then
    return 'ok';
  end if;
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id;
  if not found then
    return 'ok';            -- admission's own checks answer for a missing row
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if not found then
    return 'ok';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where application_link_id = v_link.id;

  -- A STOP phrase inside a longer message holds the application until the candidate taps one of
  -- the two confirmation buttons, at most 48 hours (then the reconcile closes it, W11).
  if v_thr.id is not null and v_thr.pending_confirm = 'stop'
     and v_thr.pending_confirm_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
    return 'wa_confirm';
  end if;
  -- ▼ 0246 book gate
  -- A WhatsApp booking at DIAL time (0246, whatsapp_book_gate): a booked dial is not placed once the person or the
  -- line has two counted call attempts that IST day across their applications, nor after its slot ended; an
  -- ordinary call waits like "Call me tomorrow" after a WhatsApp booking ended undialled. Null (no WhatsApp
  -- booking on the cycle): the rules below, exactly as before.
  v_book := screening_v2.whatsapp_book_gate(v_eng.id, p_kind, p_now);
  if v_book is not null then
    return v_book;
  end if;
  -- ▲ 0246 book gate
  -- ▼ 0268 ask gate
  -- A call they asked for in the chat rings after our reply to that request was sent, never before it.
  v_reply := screening_v2.whatsapp_ask_reply(v_eng.id, p_kind, p_now);
  if v_reply = 'wait' then
    return 'wa_sending';
  elsif v_reply = 'lost' then
    return case when screening_v2.whatsapp_own_round(v_eng.id) then 'wa_undeliverable' else 'wa_deferred' end;
  end if;
  -- ▲ 0268 ask gate
  -- The candidate's own deferral wins on both lanes, over a Yes and over Call now (W13, F1), for every
  -- kind but reconnect. Once it has passed: a warm cycle is dialled with no new notice (W12); a cold
  -- one goes back to its rule (a Yes calls). A slot the candidate booked on a call is their later word
  -- (a booked cycle refuses "tomorrow"), so it is kept; a slot booked by staff waits like Call now.
  if v_thr.id is not null and v_thr.deferred_until is not null and v_thr.deferral_cycle = v_eng.cycle_number then
    if v_thr.deferred_until > p_now
       -- ▼ 0261 times gate
       -- a call the team booked during a hold of ours is the later word: a hold is never set while a call is booked (N103)
       and not (p_kind = 'scheduled' and coalesce(v_thr.times_hold_until = v_thr.deferred_until, false) and exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.source = 'hr_manual'
                and ap.status in ('scheduled', 'confirmed')))
       -- ▲ 0261 times gate
       and not (p_kind = 'scheduled' and exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.source = 'candidate_voice'
                and ap.status in ('scheduled', 'confirmed'))) then
      return 'wa_deferred';
    end if;
    if v_link.call_lane is distinct from 'cold' then
      return 'ok';
    end if;
  end if;

  if v_link.call_lane = 'cold' then
    -- THE COLD RULE (W1): every kind but reconnect.
    if v_thr.id is null or screening_v2.whatsapp_never_asked(v_thr.id) then
      if not screening_v2.whatsapp_cold_in_force(v_link.id, p_now) then
        return 'ok';        -- cold WhatsApp not in force for this link: today's cold calling
      end if;
      if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
        return 'ok';        -- a call already happened in this cycle (m12)
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.opted_out_at is not null or v_thr.closed_reason = 'whatsapp_opt_out' or v_thr.answer = 'no' then
      return 'wa_declined';
    end if;
    if v_thr.answer = 'yes' then
      return 'ok';
    end if;
    if screening_v2.phone_engagement_reached_dials(v_eng.id) > 0 then
      return 'ok';
    end if;
    if v_thr.closed_reason = 'whatsapp_undeliverable' then
      return 'wa_undeliverable';
    end if;
    if v_thr.closed_reason = 'whatsapp_no_reply' then
      return 'wa_no_reply';
    end if;
    if v_thr.question_sent_at is null then
      if exists (select 1 from screening_v2.whatsapp_messages m
                  where m.thread_id = v_thr.id and m.purpose = 'cold_question'
                    and m.status in ('queued', 'sending')) then
        return 'wa_sending';
      end if;
      return 'wa_not_asked';
    end if;
    if v_thr.needs_team
       or v_thr.question_sent_at > p_now - make_interval(hours => screening_v2.whatsapp_question_hours()) then
      return 'wa_awaiting_yes';
    end if;
    return 'wa_no_reply';
  end if;

  -- THE WARM RULE (W2): only the first dial of a cycle is announced; booked callbacks never wait.
  if p_kind not in ('initial', 'no_answer_retry') then
    return 'ok';
  end if;
  -- ▼ 0268 ask warm
  -- a round they opened by writing to us: they were just told, no notice before the call
  if screening_v2.whatsapp_own_round(v_eng.id)
     -- nor when the team took over, with Call now, a round they opened by writing or ringing
     or (v_eng.call_now_at <= p_now and v_eng.call_now_at > p_now - interval '10 minutes' and exists (
           select 1 from screening_v2.phone_rescreen_requests r
            where r.new_engagement_id = v_eng.id and r.source = 'automation' and (r.request_id like 'wa-ask:%' or r.request_id like 'inbound:%'))) then
    return 'ok';
  end if;
  -- ▲ 0268 ask warm
  if not screening_v2.whatsapp_warm_in_force(v_link.id, p_now) then
    return 'ok';
  end if;
  -- One notice per cycle: once the cycle was dialled, or its notice went out on an earlier day, the
  -- next dials (retries, another day) go without a new one.
  if screening_v2.whatsapp_cycle_announced(v_eng.id, p_now) then
    return 'ok';
  end if;
  if screening_v2.whatsapp_call_now_honoured(v_eng.id, p_now) then
    return 'ok';            -- Call now skips the 10-minute wait
  end if;
  -- ▼ 0230 tap warm
  -- "Call me now" (0230): an honoured tap skips the wait; a notice sent with the tap template waits
  -- until its automatic call (whatsapp_tap_auto_at), whatever the switch. Null: the rule below decides.
  v_tap := screening_v2.whatsapp_tap_gate(v_eng.id, p_now);
  if v_tap is not null then
    return v_tap;
  end if;
  -- ▲ 0230 tap warm
  v_msg := screening_v2.whatsapp_governing_notice(v_eng.id, p_now);
  if v_msg.id is not null then
    if v_msg.status in ('sent', 'delivered', 'read') then
      if v_msg.sent_at <= p_now - make_interval(mins => screening_v2.whatsapp_wait_minutes()) then
        return 'ok';
      end if;
      return 'wa_wait';
    end if;
    if v_msg.status in ('failed', 'skipped', 'unknown') then
      return 'ok';
    end if;
    -- queued or sending: held only while the sender is alive.
    if screening_v2.whatsapp_sender_healthy(p_now) then
      return 'wa_sending';
    end if;
    return 'ok';
  end if;
  -- wa_unsent only when the planner could plan this row now (F5): the sender runs, the dialler can
  -- call (not halted, no test gate armed, calling hours open, fleet cap not reached) and it is not
  -- past the notice cut-off.
  if screening_v2.whatsapp_sender_healthy(p_now)
     and p_now <= screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at()) - interval '30 minutes'
     and not screening_v2.whatsapp_warm_hold(p_now) then
    return 'wa_unsent';
  end if;
  return 'ok';              -- no notice can be planned now: call without a message
end;
$$;

-- phone_due_row_dialable: 0256's body
create or replace function screening_v2.phone_due_row_dialable(
  p_engagement_id uuid,
  p_now           timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select
      -- a. The runtime's gates that admission does not hold.
      --    A scheduled engagement is due when its live appointment has started.
      (e.state <> 'scheduled' or exists (
         select 1 from screening_v2.phone_appointments a
          where a.engagement_id = e.id
            and a.status in ('scheduled', 'confirmed')
            and a.starts_at <= p_now))
      --    A bound session must still be resumable, or the session port refuses the row.
      and (e.session_id is null or exists (
         select 1 from screening_v2.call_sessions s
          where s.id = e.session_id
            and s.mode = 'live'
            and s.status in ('created', 'waiting', 'in_progress')))
      -- ▼ M065 inbound never dialled
      -- A cycle opened by an inbound call is never dialled while it carries the marker.
      and not e.inbound_only
      -- ▲ M065 inbound never dialled
      -- b. Admission's benign row refusals, in admission's order.
      and l.terminal_state is null                                     -- application_terminal
      and l.lifecycle not in ('completed', 'cancelled')                 -- application_not_live
      and exists (select 1 from screening_v2.ashby_job_mappings m       -- mapping_not_enabled
                   where m.id = l.job_mapping_id and m.status = 'enabled')
      -- ▼ 0208 routing
      -- A lane refusal (lane_off, lane_no_agent, lane_agent_type) leaves the read while blocked,
      -- so it never holds the head of the queue; ok and stage_conflict stay (admission closes a
      -- conflict on its first offer). Every legacy row is ok.
      and screening_v2.phone_route_verdict(
            e.id,
            case e.state when 'reconnecting' then 'reconnect'
                         when 'scheduled' then 'scheduled'
                         else 'initial' end,
            p_now) in ('ok', 'stage_conflict')
      -- ▲ 0208 routing
      -- ▼ 0216 whatsapp
      -- WhatsApp (0216): a row the WhatsApp gate holds is not dialable now (a cold lead without a
      -- Yes, a warm notice not yet given its 10 minutes, a deferral, a STOP confirmation). The gate
      -- answers ok for every row while WhatsApp was never switched on.
      and screening_v2.phone_whatsapp_gate(
            e.id,
            case e.state when 'reconnecting' then 'reconnect'
                         when 'scheduled' then 'scheduled'
                         else 'initial' end,
            p_now) = 'ok'
      -- ▲ 0216 whatsapp
      and (
        -- ingestion_not_ready is a STARVING refusal: such a row stays in the read, whatever
        -- admission would check after it, so the starvation alarm keeps seeing it. The gate
        -- applies only to a resume-backed application (0130's M017-a intake gate).
        (l.intake_type is distinct from 'phone_parsing'
         and (l.external_resume_file_handle is null
              or (select r.state from screening_v2.ashby_resume_ingestions r
                   where r.application_link_id = l.id) is distinct from 'ready'))
        or (
          -- consent_missing, consent_not_granted, consent_expired: the LATEST record, ordered
          -- as admission orders it.
          coalesce((
            select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
              from screening_v2.consent_records cr
             where cr.candidate_id = e.candidate_id
             order by cr.created_at desc, cr.id desc
             limit 1), false)
          and (
            -- consent_template_inactive is a lane refusal (starving): the row stays.
            not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
            or (
              coalesce((                                                -- consent_subset_missing
                select (select t.required_consents
                          from screening_v2.consent_templates t
                         where t.is_active
                         order by t.updated_at desc, t.id desc
                         limit 1) <@ cr.consents
                  from screening_v2.consent_records cr
                 where cr.candidate_id = e.candidate_id
                 order by cr.created_at desc, cr.id desc
                 limit 1), false)
              and coalesce(c.phone_valid, false)                        -- phone_invalid
              and c.phone_e164 is not null
              and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
              and not exists (select 1 from screening_v2.phone_suppressions s1   -- suppressed (line)
                               where s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
              and not exists (select 1 from screening_v2.phone_suppressions s2   -- suppressed (person)
                               where s2.candidate_id = e.candidate_id)
              and (e.next_eligible_at is null or e.next_eligible_at <= p_now)    -- not_yet_eligible
              -- The budget and the engagement's own day count apply to initial, no_answer_retry
              -- and scheduled; a reconnect redeems a budget charged at the grant.
              and (e.state = 'reconnecting'                             -- no_answer_budget_exhausted
                   or e.no_answer_attempts < e.no_answer_limit)
              and (e.state = 'reconnecting' or (                        -- daily_attempt_exists
                   select count(*) from screening_v2.phone_call_attempts a
                    where a.engagement_id = e.id
                      and a.ist_date = screening_v2.phone_ist_date(p_now)
                      and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                      and (a.state <> 'abandoned'
                           or a.abandon_reason is distinct from 'infra_deferred')) < 2)
              -- candidate_call_in_flight (Guard A, every kind): another engagement of this person
              -- or of anyone on this line has a live call. Two lookups instead of one OR: the
              -- person through the engagement candidate index, the line through the candidate
              -- phone index; attempts through the engagement index.
              and not exists (
                   select 1
                     from screening_v2.phone_engagements e2
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where e2.candidate_id = e.candidate_id
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              and not exists (
                   select 1
                     from screening_v2.candidates c2
                     join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where c2.phone_e164 = c.phone_e164
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              -- candidate_daily_attempt_exists (Guard B): only a cold call (initial or
              -- no_answer_retry, i.e. an eligible engagement); scheduled and reconnect are exempt.
              and (e.state <> 'eligible'
                   -- ▼ 0268 ask guard B
                   -- a call they asked for in the chat: while the second call of the day is left (person and line)
                   or (screening_v2.whatsapp_asked_call(e.id, p_now) and screening_v2.whatsapp_day_left(e.id, p_now))
                   -- ▲ 0268 ask guard B
                   or (
                   not exists (
                     select 1
                       from screening_v2.phone_engagements e2
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where e2.candidate_id = e.candidate_id
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))
                   and not exists (
                     select 1
                       from screening_v2.candidates c2
                       join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where c2.phone_e164 = c.phone_e164
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))))
            )
          )
        )
      )
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.candidates c on c.id = e.candidate_id
     where e.id = p_engagement_id
  ), false)
$$;

-- admit_phone_attempt: 0256's body
create or replace function screening_v2.admit_phone_attempt(
  p_engagement_id uuid,
  p_kind          text,
  p_lease_owner   text        default null,
  p_lease_seconds integer     default 60,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id        uuid;
  v_eng            screening_v2.phone_engagements%rowtype;
  v_link           screening_v2.ashby_application_links%rowtype;
  v_map            screening_v2.ashby_job_mappings%rowtype;
  v_ing_state      text;
  v_consent        screening_v2.consent_records%rowtype;
  v_required       screening_v2.consent_type[];
  v_phone          text;
  v_phone_valid    boolean;
  v_digest         text;
  v_ctl_found      boolean;
  v_halted_at      timestamptz;
  v_live           integer;
  v_seq            integer;
  v_attempt_id     uuid;
  v_lease_token    uuid;
  v_lease_expires  timestamptz;
  v_ist_date       date;
  v_job_id         uuid;
  v_dedup_key      text;
  v_constraint     text;
  -- 0095: which dial of the IST day this admission would be (1 or 2).
  v_day_seq        integer;
  v_apt_id         uuid;
  v_max_concurrent constant integer := screening_v2.phone_max_concurrent();
  v_day_dials      integer;
  v_max_daily      constant integer := screening_v2.phone_max_daily_dials();
  v_queue_name     constant text    := 'phone.dial';
  v_job_max_attempts constant integer := 5;
  -- ▼ 0114 C8-a declare
  -- Every candidate row on this admission's LINE (same phone_e164), and
  -- which of them a guard refusal matched. Opaque ids only.
  v_line_candidates uuid[];
  v_hit_candidate   uuid;
  -- ▲ 0114 C8-a declare
  -- ▼ 0199 dial limit declare
  v_dial_limit     integer;
  v_dials          integer;
  v_dial_rows      integer;
  -- ▲ 0199 dial limit declare
  -- ▼ 0208 routing declare
  v_route          jsonb;
  -- ▲ 0208 routing declare
begin
  -- ── LOCK 1: the global admission serialiser, FIRST statement ───────
  -- Before any `select ... for update`. The inverse order deadlocks with
  -- two concurrent admissions; see the file header.
  perform pg_advisory_xact_lock(hashtext('phone_admission'));

  -- ── LOCK 1b (0045): the CANDIDATE serialiser ───────────────────────
  -- Taken immediately after the global one and before any row lock, so
  -- the pinned order is preserved and the pair can never deadlock: no two
  -- admissions hold lock 1 at once, so lock 1b is never contended today.
  --
  -- It is taken anyway, and deliberately. The per-candidate guard below
  -- is a read-then-decide, and its atomicity currently rests ENTIRELY on
  -- the global serialiser. Narrowing that serialiser for throughput is an
  -- obvious future optimisation, and if it happens this guard must not
  -- silently lose the atomicity it depends on. One advisory lock is the
  -- cost of making that safe to do later.
  --
  -- Keyed by the CANDIDATE, resolved before the engagement row is read,
  -- because the whole point of the guard is that one person may hold more
  -- than one engagement.
  -- The two-int4 form. `hashtext` returns int4; `hashtextextended` returns
  -- int8 and narrowing it would risk an overflow on a value chosen by no
  -- one. The classifier half is a constant, so this lock can never collide
  -- with `hashtext('phone_admission')` on a different key space.
  --
  -- The candidate id comes from an UNLOCKED read, exactly like the
  -- `application_link_id` read a few lines below: it takes no row lock, so
  -- the pinned order still holds. An engagement that does not exist hashes
  -- the empty string and is refused by `not_found` moments later.
  perform pg_advisory_xact_lock(
    hashtext('phone_candidate'),
    hashtext(coalesce(
      (select candidate_id::text from screening_v2.phone_engagements
        where id = p_engagement_id), ''))
  );

  if p_kind is null or p_kind not in ('initial','no_answer_retry','reconnect','scheduled') then
    return jsonb_build_object('status', 'invalid_kind');
  end if;

  -- Unlocked read: takes NO row lock, so the pinned order still holds.
  -- It exists only because the link id is reachable solely through the
  -- engagement row.
  select application_link_id into v_link_id
    from screening_v2.phone_engagements
   where id = p_engagement_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── LOCK 2: the application link ───────────────────────────────────
  select * into v_link
    from screening_v2.ashby_application_links
   where id = v_link_id
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  -- ── LOCK 3: the engagement ─────────────────────────────────────────
  select * into v_eng
    from screening_v2.phone_engagements
   where id = p_engagement_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── The application must still be live and still mapped in ─────────
  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'application_terminal',
                              'terminal_state', v_link.terminal_state);
  end if;
  if v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live',
                              'lifecycle', v_link.lifecycle);
  end if;

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  if not found or v_map.status <> 'enabled' then
    return jsonb_build_object('status', 'mapping_not_enabled',
                              'mapping_status', coalesce(v_map.status, 'missing'));
  end if;

  -- ▼ 0130 M017-a intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-a intake gate open
  -- Resume-backed applications only: an application with no resume file
  -- handle has no ingestion to be ready, and is not phone-eligible here.
  if v_link.external_resume_file_handle is null then
    return jsonb_build_object('status', 'ingestion_not_ready', 'ingestion_state', 'absent');
  end if;
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link_id;
  if v_ing_state is distinct from 'ready' then
    return jsonb_build_object('status', 'ingestion_not_ready',
                              'ingestion_state', coalesce(v_ing_state, 'absent'));
  end if;
  -- ▼ 0130 M017-a intake gate close
  end if;
  -- ▲ 0130 M017-a intake gate close

  -- ── The engagement must be in an admissible state for this kind ────
  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('eligible','scheduled','reconnecting') then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  if (v_eng.state = 'reconnecting') <> (p_kind = 'reconnect')
     or (v_eng.state = 'scheduled')  <> (p_kind = 'scheduled') then
    return jsonb_build_object('status', 'kind_not_admissible',
                              'state', v_eng.state, 'kind', p_kind);
  end if;
  -- ▼ M065 inbound never dialled
  -- Second line of defence: no due read returns such a cycle. Covers the test-gate admission too, which
  -- calls this function. An eligible, scheduled or reconnecting state in this refusal comes only from here.
  if v_eng.inbound_only then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  -- ▲ M065 inbound never dialled

  -- ── Consent: the LATEST record, fail-closed on every negative ──────
  -- Layer 1 of the two-layer consent model. The in-call spoken
  -- disclosure is notice plus a right of refusal (P4); it is not this.
  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_eng.candidate_id
   order by created_at desc, id desc
   limit 1;
  if not found then
    return jsonb_build_object('status', 'consent_missing');
  end if;
  if v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted',
                              'consent_status', v_consent.status);
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;
  select required_consents into v_required
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if v_required is null then
    return jsonb_build_object('status', 'consent_template_inactive');
  end if;
  if not (v_required <@ v_consent.consents) then
    return jsonb_build_object('status', 'consent_subset_missing');
  end if;

  -- ── A dialable Indian mobile, read from the candidate model only ───
  -- The number is never copied into a phone table, a payload, an audit
  -- row or a log line. It is read here and turned straight into a digest.
  select phone_e164, phone_valid into v_phone, v_phone_valid
    from screening_v2.candidates
   where id = v_eng.candidate_id;
  if not coalesce(v_phone_valid, false) or v_phone is null
     or v_phone !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('status', 'phone_invalid');
  end if;

  v_digest := screening_v2.sha256_hex(v_phone);
  -- ── 0094: SUPPRESSION IS CHECKED ON THE LINE **AND** ON THE PERSON ──
  -- The digest half is 0042's and is unchanged: it is what makes a
  -- do-not-call promise survive the person applying to a second role, and
  -- what covers a household or reassigned line.
  --
  -- The `candidate_id` half is new, and it closes a hole that the retiring
  -- allowlist was incidentally covering. `phone_suppressions` keys on the
  -- digest of the number AT THE TIME THE PROMISE WAS MADE, while
  -- `verify_candidate_phone` (0057) rewrites `candidates.phone_e164` for an
  -- arbitrary candidate with no suppression check at all. So: candidate opts
  -- out in-call, HR later corrects a typo in the number, the new digest
  -- matches nothing, and the person who said "never call me" is dialable
  -- again. Under `allowlist` that could not happen automatically, because the
  -- corrected number ALSO had to be hand-pasted into PHONE_DIAL_ALLOWLIST
  -- before anything could dial it, and a human was in that loop.
  -- `PHONE_DIAL_SCOPE=pipeline` removes the human, so the check has to be
  -- here instead.
  --
  -- The two halves are an OR, deliberately: either the line is suppressed or
  -- this person is, and both refuse. A row whose `candidate_id` was NULLed by
  -- the FK's ON DELETE SET NULL still refuses on the digest half.
  if exists (select 1 from screening_v2.phone_suppressions
              where phone_sha256 = v_digest
                 or candidate_id = v_eng.candidate_id) then
    return jsonb_build_object('status', 'suppressed');
  end if;

  -- ── The kill switch. Read OUTSIDE any exception handler ────────────
  -- No `begin ... exception` wraps this read, and none appears anywhere
  -- above it in this body — asserted structurally in policy_tests.sql.
  -- Swallowing the read is exactly how a halt becomes fail-open, and a
  -- fail-open kill switch on a billable dialer is a defect. A MISSING
  -- singleton is a STOP.
  select halted_at into v_halted_at
    from screening_v2.phone_control
   where control_key = 'default'
   for share;
  v_ctl_found := found;
  if not v_ctl_found then
    return jsonb_build_object('status', 'halt_unreadable');
  end if;
  if v_halted_at is not null then
    return jsonb_build_object('status', 'halted');
  end if;
  -- ▼ 0208 routing
  -- COLD / WARM ROUTING (0208). After the halt read, so a halted dialer (and the test gate's
  -- halted lane) writes nothing, and before the 0199 dial limit. Null = go on: the verdict is
  -- ok and a cold or governed Hello Christy row whose conversation has not begun has been
  -- handed to its lane's agent under the locks taken above. Otherwise the refusal:
  -- engagement_terminal (cancelled / stage_conflict) or mapping_not_enabled with the verdict
  -- as mapping_status (lane_off, lane_no_agent, lane_agent_type). A legacy row is always ok.
  v_route := screening_v2.phone_route_admit(v_eng.id, p_kind, p_now);
  if v_route is not null then
    return v_route;
  end if;
  -- ▲ 0208 routing
  -- ▼ 0199 dial limit
  -- THREE DIALS IN TOTAL PER CYCLE (owner, 2026-12-15). A cold dial
  -- (initial / no_answer_retry, so the row is `eligible`) on an engagement
  -- row that already has phone_max_dials_per_cycle() dials that reached the
  -- phone is not placed: the row is closed here, in this transaction, as
  -- abandoned_no_answer / dial_limit_reached, and the refusal is the existing
  -- `engagement_terminal`. Placed AFTER the halt read, so a halted dialer (and
  -- the test gate's halted lane) writes nothing, and before the window read.
  -- Exempt, exactly as today: a booked dial (kind scheduled), a reconnect
  -- (kind reconnect), a row bound to a session (consent was given), a row
  -- with a live appointment, and a row whose booked slot has not yet bought
  -- one placed dial (phone_engagement_callback_owed). A null or non-positive
  -- limit is no limit. The close takes the one legal path from `eligible`,
  -- eligible -> dialing -> abandoned_no_answer (0125's transition trigger),
  -- under the engagement lock taken above; the middle state is never
  -- committed. Nothing is charged, nothing is suppressed, no attempt, job,
  -- lease or appointment is written; one ledger row records the close.
  if p_kind in ('initial','no_answer_retry') then
    v_dial_limit := screening_v2.phone_max_dials_per_cycle();
    if v_dial_limit > 0
       and v_eng.session_id is null
       and not exists (
         select 1 from screening_v2.phone_appointments ap
          where ap.engagement_id = v_eng.id
            and ap.status in ('scheduled','confirmed'))
       and not screening_v2.phone_engagement_callback_owed(v_eng.id) then
      v_dials := screening_v2.phone_engagement_reached_dials(v_eng.id);
      if v_dials >= v_dial_limit then
        update screening_v2.phone_engagements
           set state = 'dialing', version = version + 1, updated_at = p_now
         where id = v_eng.id and state = 'eligible';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % moved % rows to dialing', v_eng.id, v_dial_rows;
        end if;
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached',
               terminal_at = p_now, updated_at = p_now
         where id = v_eng.id and state = 'dialing';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % closed % rows', v_eng.id, v_dial_rows;
        end if;
        insert into screening_v2.phone_call_events
          (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
           received_at, applied, ignored_reason, metadata, created_at)
        values
          ('internal', 'dialcap:' || v_eng.id::text, v_eng.id, null, null,
           'engagement.dial_limit_closed', p_now, true, null,
           jsonb_build_object('prior_state', v_eng.state, 'dials', v_dials,
                              'limit', v_dial_limit, 'reason', 'dial_limit_reached'),
           p_now);
        return jsonb_build_object('status', 'engagement_terminal',
                                  'state', 'abandoned_no_answer',
                                  'reason', 'dial_limit_reached');
      end if;
    end if;
  end if;
  -- ▲ 0199 dial limit

  -- ── The window, re-evaluated at the moment of dialling ─────────────
  if not screening_v2.phone_ist_window_open(p_now) then
    return jsonb_build_object('status', 'window_closed');
  end if;

  if v_eng.next_eligible_at is not null and v_eng.next_eligible_at > p_now then
    return jsonb_build_object('status', 'not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;

  -- ── Budgets: checked, never charged, here ──────────────────────────
  if p_kind in ('initial','no_answer_retry','scheduled')
     and v_eng.no_answer_attempts >= v_eng.no_answer_limit then
    return jsonb_build_object('status', 'no_answer_budget_exhausted',
                              'no_answer_attempts', v_eng.no_answer_attempts);
  end if;
  -- There is deliberately NO reconnect-budget refusal here. The budget
  -- is spent at the GRANT (apply_phone_event #19), so an engagement
  -- sitting in `reconnecting` is by construction one whose reconnect has
  -- already been charged and is now being redeemed. Refusing it at
  -- admission would strand the engagement in `reconnecting` for ever
  -- with no edge out — the budget would be enforced by wedging the row
  -- rather than by ending it. Exhaustion is terminal, decided at the
  -- fourth drop (#21), and `kind_not_admissible` above already refuses a
  -- reconnect from any other state.

  -- ── 0083 DELTA (engagement-level daily pre-check) ────────────────────
  -- Narrowed to match the 0083 per-IST-day INDEX predicate exactly: an
  -- infra-deferred abandonment (state='abandoned' AND
  -- abandon_reason='infra_deferred') is EXCLUDED here just as it is excluded
  -- from the index, so the SELECT pre-check and the INSERT-conflict path agree.
  -- Without this narrowing the pre-check would still count the infra-deferred
  -- row and fire `daily_attempt_exists`, leaving the engagement wedged until
  -- IST midnight even though the index would now let the insert through — i.e.
  -- the index fix alone would be INERT. A lease-RECLAIMED abandonment
  -- (abandon_reason NULL — the call rang/answered) is NOT excluded and still
  -- charges the day.
  v_ist_date := screening_v2.phone_ist_date(p_now);

  -- ── 0095: WHICH DIAL OF THE IST DAY THIS WOULD BE ──────────────────
  -- This REPLACES 0083's `exists(...)` test in place. It is deliberately not
  -- a second check bolted on somewhere below: 0083's own comment above warns
  -- that a pre-check which disagrees with the index leaves "the index fix
  -- alone INERT", and an `exists` test in front of a 1..2 sequence index is
  -- exactly that disagreement — it refuses the SECOND dial before the
  -- sequence is ever consulted, making the whole same-day retry dead code.
  -- One site now decides both the refusal and the sequence number, so they
  -- cannot drift apart again.
  --
  -- Counted over exactly the rows the unique index covers, under the same
  -- advisory lock that serialises admission, so the count and the index can
  -- never disagree. 0094's `infra_deferred` exemption is honoured here too:
  -- an attempt our own infrastructure deferred never consumed the
  -- candidate's day.
  --
  -- Guarded by `p_kind` exactly as the old check was, so `reconnect` is
  -- NEITHER COUNTED NOR REFUSED. Refusing a reconnect here would strand the
  -- engagement in `reconnecting` for ever with no edge out — the failure this
  -- function warns about twice elsewhere. A reconnect keeps the column's
  -- default of 1 and sits outside the index predicate entirely.
  if p_kind in ('initial','no_answer_retry','scheduled') then
    select coalesce(max(a.ist_day_seq), 0) + 1 into v_day_seq
      from screening_v2.phone_call_attempts a
     where a.engagement_id = p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind = any (array['initial','no_answer_retry','scheduled'])
       -- NULL-SAFE: see the index predicate. Reclaim rows have
       -- abandon_reason NULL; NOT(... AND NULL) is NULL and would
       -- silently uncount them. IS DISTINCT FROM keeps them charged.
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred');

    if v_day_seq > 2 then
      -- The anti-harassment invariant, refused in the open rather than as an
      -- index violation, so the caller learns WHY. 0043 held this at one dial
      -- per IST day; 0095 moves it to two and not one more.
      return jsonb_build_object('status', 'daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_seq - 1,
                                'max_per_day', 2);
    end if;
  else
    v_day_seq := 1;
  end if;

  -- ── 0045: THE PER-CANDIDATE GUARDS ────────────────────────────────
  -- Every anti-harassment index in 0042 is keyed by ENGAGEMENT, and a
  -- person is not. `uq_phone_engagements_application` keys an engagement
  -- to an application link and `idx_phone_engagements_candidate` is
  -- deliberately not unique, so one person applying to two roles holds two
  -- engagements — two independent budgets, two independent IST-day slots,
  -- and, before this guard, two admissions that both succeeded. The
  -- advisory lock serialised them and refused neither. One phone rang
  -- twice, possibly at once.
  --
  -- This is the guard that makes the cross-replica claim true. The P5
  -- runtime's own `offeredCandidates` set bounds the hazard to one pass in
  -- one process; only a check INSIDE admission, under the lock, bounds it
  -- across passes and across replicas.
  --
  -- ▼ 0114 C8-a line set
  -- 0114 (C8): BOTH per-person guards below key on the LINE, not only on this
  -- candidate row. Ashby import creates one candidate row per application
  -- and never dedups (house rule 0029/0042), so one human can sit on two rows
  -- for one role; keyed by candidate_id, each row passed its own guard and one
  -- phone was dialled twice on one IST day (prod lines ffc393 / 3247c3).
  -- The set is every row whose phone_e164 equals the number validated above,
  -- plus this row itself. The number never leaves v_phone: it is not
  -- returned, logged or audited. ATOMICITY: this read-then-decide spans
  -- sibling rows, which LOCK 1b (keyed by THIS row's candidate id) does not
  -- cover; it rests on LOCK 1, the global phone_admission serialiser, taken
  -- as the first statement. Narrowing LOCK 1 must re-key this guard first.
  -- The scheduled/reconnect exemptions and ist_day_seq are unchanged.
  select array_agg(c.id) into v_line_candidates
    from screening_v2.candidates c
   where c.phone_e164 = v_phone
      or c.id = v_eng.candidate_id;
  -- ▲ 0114 C8-a line set
  -- Guard A — nobody is on the phone with this person right now.
  -- ▼ 0114 C8-a guard A
  select e.candidate_id into v_hit_candidate
    from screening_v2.phone_call_attempts a
    join screening_v2.phone_engagements e on e.id = a.engagement_id
   where e.candidate_id = any (v_line_candidates)
     and a.engagement_id <> p_engagement_id
     and a.state in ('admitted','ringing','answered_unclassified','human','machine')
     and a.lease_expires_at > p_now
   order by (e.candidate_id = v_eng.candidate_id) desc
   limit 1;
  if found then
    -- Status string unchanged; `scope` is an additive detail key: `candidate`
    -- when this row's own person matched (the 0045 meaning), `line` when only
    -- a sibling row on the same number did. The sibling row is never named.
    return jsonb_build_object('status', 'candidate_call_in_flight',
                              'scope', case when v_hit_candidate = v_eng.candidate_id
                                            then 'candidate' else 'line' end);
  end if;
  -- ▲ 0114 C8-a guard A

  -- Guard B — this person has not already been COLD-CALLED today, on any
  -- engagement.
  --
  -- `reconnect` is excluded for the same reason the per-engagement index
  -- excludes it: it redeems a budget already charged at the grant and must
  -- not be refused by a daily counter.
  --
  -- `scheduled` is excluded too, and that exclusion is the whole difference
  -- between an anti-harassment guard and a broken promise. A scheduled dial
  -- is NOT a cold call — it is a slot the candidate or HR booked
  -- (`schedule_phone_appointment` sources `hr_manual` / `candidate_voice`),
  -- and it is booked on an engagement whose owner cannot see the person's
  -- other engagements. Refusing it means the candidate agreed to a time,
  -- nobody rang, the appointment sat `scheduled` until the expiry sweep
  -- dropped it, and the only signal was a counter on a health page. The
  -- person asked to be called; declining to call them is not protecting
  -- them.
  --
  -- What still protects them is Guard A: if the other engagement is on the
  -- phone with them right now, the scheduled dial is refused
  -- `candidate_call_in_flight` — one line, one conversation, always.
  --
  -- ── 0083 DELTA (candidate-level daily pre-check) ─────────────────────
  -- Same narrowing as the engagement-level pre-check and the index: an
  -- infra-deferred abandonment on ANOTHER engagement of this candidate is
  -- EXCLUDED, so a pool hiccup on engagement A does not wedge a same-day cold
  -- call on engagement B. A reclaim-abandoned row (abandon_reason NULL) on
  -- another engagement — a call that reached this person — still charges the
  -- candidate's day, so the anti-harassment guard holds.
  -- ▼ 0114 C8-a guard B
  if p_kind in ('initial','no_answer_retry')
     -- ▼ 0268 ask guard B
     -- A call they asked for in the WhatsApp chat goes out while the second call of the day is left (person and line).
     and not (screening_v2.whatsapp_asked_call(p_engagement_id, p_now) and screening_v2.whatsapp_day_left(p_engagement_id, p_now))
     -- ▲ 0268 ask guard B
  then
    select e.candidate_id into v_hit_candidate
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where e.candidate_id = any (v_line_candidates)
       and a.engagement_id <> p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind in ('initial','no_answer_retry','scheduled')
       -- NULL-SAFE: see the index predicate (reclaim rows carry NULL reason).
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred')
     order by (e.candidate_id = v_eng.candidate_id) desc
     limit 1;
    if found then
      return jsonb_build_object('status', 'candidate_daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'scope', case when v_hit_candidate = v_eng.candidate_id
                                              then 'candidate' else 'line' end);
    end if;
  end if;
  -- ▲ 0114 C8-a guard B

  -- ── 0094: THE FLEET DAILY CAP ──────────────────────────────────────
  -- The blast-radius control that lets `PHONE_DIAL_SCOPE=pipeline` retire
  -- the per-number allowlist. Until now the only thing bounding how many
  -- DISTINCT people the dialer could ring in a day was that an operator had
  -- to paste each number's digest into `PHONE_DIAL_ALLOWLIST` by hand.
  -- `phone_max_concurrent()` bounds SIMULTANEITY, not VOLUME: ten at a time,
  -- all day, is thousands of calls.
  --
  -- It lives HERE, inside the sole grantor, under the same advisory lock as
  -- every other guard, for the reason `phone-screening/config.ts` states
  -- about knobs generally: a cap enforced in TypeScript is decoration. Any
  -- other caller bypasses it, and two API replicas racing would each read a
  -- count below the cap and both admit. Counted under
  -- `pg_advisory_xact_lock(hashtext('phone_admission'))`, count-then-refuse
  -- is atomic by construction.
  --
  -- COUNTED, NEVER STORED. Derived from `phone_call_attempts` at decision
  -- time, so there is no counter to drift, to reset at IST midnight, or to
  -- leave wrong after a manual row change.
  --
  -- ── WHY THIS SITS BEFORE THE CONCURRENCY CAP ───────────────────────
  -- Both refusals can be true at once, and the caller is told only the first.
  -- `at_capacity` clears BY ITSELF as live calls end; `fleet_daily_cap_reached`
  -- clears at IST midnight and not before. Reporting the self-clearing one
  -- first sends an operator to wait for calls to finish that will not help —
  -- the precise misreport `rpc-contract.ts` promises this status will not
  -- make. The one that clears LAST is the one that must be reported.
  --
  -- ── `reconnect` IS EXCLUDED ────────────────────────────────────────
  -- Load-bearing rather than cosmetic. A reconnect redeems a budget already
  -- charged at the grant (apply_phone_event #19); refusing it would strand
  -- the engagement in `reconnecting` with no edge out — the cap would be
  -- enforced by wedging rows rather than by declining calls. Same reasoning
  -- the no-answer budget above states for itself.
  --
  -- ── `scheduled` IS COUNTED BUT NEVER REFUSED ───────────────────────
  -- This is the distinction Guard B above spends a paragraph on, and an
  -- earlier draft of this block got it wrong in the direction that breaks a
  -- promise. A scheduled dial is NOT a cold call: it is a slot the candidate
  -- or HR booked, and `schedule_phone_appointment` sources it `hr_manual` or
  -- `candidate_voice`. Refusing it means the candidate agreed to a time,
  -- nobody rang, and the appointment sat `scheduled` until the expiry sweep
  -- marked it `missed` — with the only signal a counter on a health page,
  -- which is the exact failure shape this whole migration exists to end.
  --
  -- It is still COUNTED, because it is a real billable call and the ceiling
  -- is about spend and blast radius. So a day full of booked slots can push
  -- the count past the ceiling and stop COLD calls, which is right: the
  -- people who asked to be called still are, and the people who did not are
  -- not rung by a runaway.
  --
  -- The infra-defer narrowing matches the per-engagement and per-candidate
  -- daily pre-checks and the 0083 index predicate exactly: a pool hiccup
  -- that placed no call must not spend the fleet's day. Reclaim rows carry
  -- a NULL `abandon_reason` and IS DISTINCT FROM keeps them counted, because
  -- those calls did reach somebody.
  --
  -- THE DAY KEY IS `p_now`, not the machine clock, exactly like every other
  -- guard in this function. That is a deliberate, structurally-enforced
  -- property (`phone-screening-rpc-contract.test.ts` asserts no RPC body
  -- reads the clock), and it means the ceiling is only as strong as the
  -- caller's clock: a caller supplying a date inside the IST window gets that
  -- date's budget. Production has exactly one caller and it passes the real
  -- instant. Anything that backfills or replays MUST pass the true `p_now`,
  -- or it will both mint a fresh budget and write a wrong `ist_date` into the
  -- per-IST-day uniqueness index.
  if p_kind in ('initial','no_answer_retry') then
    select count(*) into v_day_dials
      from screening_v2.phone_call_attempts
     where ist_date = v_ist_date
       and kind in ('initial','no_answer_retry','scheduled')
       and (state <> 'abandoned'
            or abandon_reason is distinct from 'infra_deferred');
    if v_day_dials >= v_max_daily then
      return jsonb_build_object('status', 'fleet_daily_cap_reached',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_dials,
                                'max_daily', v_max_daily);
    end if;
  end if;

  -- ── The fleet cap: a DB-derived count, never a stored counter ──────
  -- Counted under the advisory lock, over live states holding an
  -- UNEXPIRED lease. A lease that is not actively renewed by P5's
  -- heartbeat expires and frees its slot; that is a stated dependency,
  -- not a hidden one.
  select count(*) into v_live
    from screening_v2.phone_call_attempts
   where state in ('admitted','ringing','answered_unclassified','human','machine')
     and lease_expires_at > p_now;
  if v_live >= v_max_concurrent then
    return jsonb_build_object('status', 'at_capacity', 'live', v_live,
                              'max_concurrent', v_max_concurrent);
  end if;

  -- ── Everything below is one transaction: attempt + lease + job ─────
  select coalesce(max(attempt_seq), 0) + 1 into v_seq
    from screening_v2.phone_call_attempts
   where engagement_id = p_engagement_id;

  -- `v_day_seq` was decided ABOVE, in the same place as the refusal, and is
  -- not recomputed here. An earlier draft had the count in this position,
  -- behind 0083's untouched `exists(...)` pre-check — which meant the second
  -- same-day dial was refused ~180 lines before this line could ever run, and
  -- the entire same-day retry feature was dead code. Deciding the sequence
  -- and the refusal at one site is what stops that recurring.

  v_lease_token   := gen_random_uuid();
  v_lease_expires := p_now + (greatest(5, least(coalesce(p_lease_seconds, 60), 900))
                              * interval '1 second');

  begin
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq,
       prior_engagement_state, lease_token, lease_owner, lease_expires_at,
       admitted_at, created_at)
    values
      (p_engagement_id, v_seq, v_eng.epoch, p_kind, 'admitted', v_ist_date,
       v_day_seq, v_eng.state, v_lease_token, p_lease_owner, v_lease_expires,
       p_now, p_now)
    returning id into v_attempt_id;
  exception
    -- The ONLY handled condition, and it is handled narrowly. Two
    -- different indexes can raise it and they mean different things, so
    -- the constraint name is read rather than guessed: reporting a
    -- same-day race as an in-flight attempt would send an operator
    -- looking for a call that is not happening.
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      -- BOTH names are matched. 0095 replaces
      -- `uq_phone_attempts_one_per_ist_day` with
      -- `uq_phone_attempts_per_ist_day_seq`, and this handler was written
      -- against the old name. Left unchanged, every race lost on the NEW
      -- index would fall through to `attempt_in_flight` — precisely the
      -- misreport the comment above forbids, and one that sends an operator
      -- looking for a call that is not happening. The old name is kept so
      -- the handler stays correct against a database where 0095 has not yet
      -- been applied.
      if v_constraint in ('uq_phone_attempts_one_per_ist_day',
                          'uq_phone_attempts_per_ist_day_seq') then
        return jsonb_build_object('status', 'daily_attempt_exists',
                                  'ist_date', v_ist_date,
                                  'max_per_day', 2);
      end if;
      return jsonb_build_object('status', 'attempt_in_flight',
                                'constraint', v_constraint);
  end;

  update screening_v2.phone_call_attempts
     set participant_identity = 'phone-' || v_attempt_id::text
   where id = v_attempt_id;

  update screening_v2.phone_engagements
     set state             = 'dialing',
         state_reason      = null,
         last_attempt_at   = p_now,
         -- Pin WHICH consent record authorised this dial, so the
         -- authority for a call is auditable after the fact rather than
         -- re-derived from whatever the latest record happens to be.
         consent_record_id = v_consent.id,
         version           = version + 1,
         updated_at        = p_now
   where id = p_engagement_id;

  -- ── Queue admission, in this SAME transaction ──────────────────────
  -- The 0040 shape verbatim: untargeted `on conflict do nothing` so the
  -- guard covers every unique index, a read-back of a CLAIMABLE job when
  -- the insert is skipped, and a fail-closed raise when neither exists.
  -- Returning `ok` must mean live work exists.
  --
  -- The dedup key is ATTEMPT-scoped, so it is unique by construction and
  -- `uq_job_queue_dedup_active` is only a secondary guard; a stale
  -- engagement-scoped key could otherwise wedge an engagement forever.
  -- The payload is camelCase because that is what the handler will read;
  -- snake_case dead-letters the job as a malformed payload — the
  -- documented 0040 trap. It carries an opaque attempt id and nothing
  -- else: no phone number, no name, no provider field, no token, no URL.
  v_dedup_key := 'phone.dial:' || v_attempt_id::text;

  insert into screening_v2.job_queue
    (name, payload, status, dedup_key,
     attempts, max_attempts, priority, scheduled_at, created_at)
  values
    (v_queue_name,
     jsonb_build_object('provider', 'phone', 'attemptId', v_attempt_id),
     'pending',
     v_dedup_key,
     0, v_job_max_attempts, 0, p_now, p_now)
  on conflict do nothing
  returning id into v_job_id;

  if v_job_id is null then
    select id into v_job_id
      from screening_v2.job_queue
     where name = v_queue_name
       and dedup_key = v_dedup_key
       and status in ('pending', 'delayed')
     limit 1;
    if v_job_id is null then
      -- Fail CLOSED. Aborting rolls back the attempt, the lease, the
      -- engagement transition and the audit row together, so the
      -- engagement rests truthfully in its prior state with every budget
      -- intact and its future eligibility unchanged. An admission that
      -- cannot schedule work must not report that it did.
      raise exception 'phone_dial_enqueue_failed'
        using errcode = 'data_exception',
              detail  = 'no live phone.dial job could be admitted';
    end if;
  end if;

  -- The slot that authorised this dial has been spent. `fulfilled` is
  -- written HERE, at the dial, rather than at the answer: the slot's job
  -- was to authorise a call at a time the candidate agreed to, and that
  -- job is done the moment the call is admitted. What the call then does
  -- is the attempt's business, and the attempt records it. Leaving the
  -- slot live instead would keep a stale entry on HR's calendar and push
  -- every later booking down the supersede path.
  if p_kind = 'scheduled' then
    update screening_v2.phone_appointments
       set status     = 'fulfilled',
           version    = version + 1,
           updated_at = p_now
     where engagement_id = p_engagement_id
       and status in ('scheduled', 'confirmed')
    returning id into v_apt_id;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    -- A worker/domain action: the documented all-zero system sentinel
    -- with actor_type 'system' (the 0024 precedent), never a human
    -- identity. OPERATOR actions — the halt RPCs, and a calendar action
    -- with a named actor — use actor_type 'recruiter' with the admin
    -- identity in actor_id, falling back to the house recruiter sentinel
    -- 00000000-0000-4000-8000-000000000001 (the 0035/0040/0041
    -- precedent). Two sentinels because there are two actor types, and
    -- chk_audit_actor_type is what makes the distinction load-bearing.
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_admitted', 'phone_call_attempt', v_attempt_id::text, 'success',
     -- Opaque ids and stable codes only. No number, no digest, no
     -- provider field, no lease token.
     jsonb_build_object('engagement_id', p_engagement_id,
                        'attempt_seq', v_seq,
                        'kind', p_kind,
                        'epoch', v_eng.epoch,
                        'ist_date', v_ist_date,
                        'live_before', v_live,
                        'max_concurrent', v_max_concurrent,
                        'fulfilled_appointment', v_apt_id is not null));

  return jsonb_build_object('status', 'ok',
                            'attempt_id', v_attempt_id,
                            'attempt_seq', v_seq,
                            'kind', p_kind,
                            'epoch', v_eng.epoch,
                            'ist_date', v_ist_date,
                            'lease_token', v_lease_token,
                            'lease_expires_at', v_lease_expires,
                            'live_before', v_live);
end;
$$;

-- whatsapp_tap_press: 0257's body
create or replace function screening_v2.whatsapp_tap_press(p_thread_id uuid, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_cand    screening_v2.candidates%rowtype;
  v_out     text;
  v_verdict text;
  v_max     integer;
  v_retry   boolean;
  v_park    boolean;
  v_grace   boolean;
  -- ▼ M065 inbound tap declare
  v_guard   boolean;
  -- ▲ M065 inbound tap declare
  v_last    uuid;
  v_ledger  uuid;
begin
  if p_thread_id is null or p_now is null or not isfinite(p_now) then
    return 'soon';
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.lane not in ('warm', 'cold') then
    return 'closed';
  end if;
  select e.* into v_peek from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_peek.id is not null and v_thr.tap_outcome = 'stamped' and v_thr.tap_engagement_id = v_peek.id
     and screening_v2.whatsapp_tap_honoured(v_peek.id, p_now) then
    return 'again';
  end if;
  if v_peek.id is not null and v_peek.terminal_at is null
     and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
    return 'in_call';
  end if;

  if v_peek.id is null then
    v_out := 'closed';
  else
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
    select * into v_link from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
    select e.* into v_eng from screening_v2.phone_engagements e
     where e.application_link_id = v_thr.application_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1
     for update;
    if v_eng.id is not null then
      select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
    end if;
    v_max := screening_v2.phone_max_dials_per_cycle();

    if v_link.id is null or v_eng.id is null then
      v_out := 'closed';
    elsif v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
      v_out := 'closed';
    elsif v_eng.terminal_at is not null then
      v_out := 'closed';
    elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
      -- FX-6: the tap came from a number that is no longer the candidate's (the reply claim's
      -- number_changed test): never stamp, never dial the new number; the team looks.
      v_out := 'closed';
    elsif v_eng.state in ('dialing', 'in_call', 'reconnecting') then
      v_out := 'in_call';
    elsif exists (select 1 from screening_v2.phone_suppressions s1
                   where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
       or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
      v_out := 'closed';
    -- ▼ M065 inbound tap hold
    -- "Wrong person" on an inbound call: a tap from the same phone does not start calls again.
    elsif screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null then
      v_out := 'closed';
    -- ▲ M065 inbound tap hold
    elsif not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 is null
       or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
      v_out := 'closed';
    elsif (v_max > 0 and v_eng.session_id is null
           and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
           and not screening_v2.phone_engagement_callback_owed(v_eng.id))
       or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
      v_out := 'closed';
    elsif exists (select 1 from screening_v2.phone_engagements e2
                    join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                   where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                     and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                     and a.lease_expires_at > p_now)
       or exists (select 1 from screening_v2.candidates c2
                    join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                    join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                   where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                     and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                     and a.lease_expires_at > p_now) then
      v_out := 'in_call';
    elsif v_eng.state = 'scheduled' or exists (
            select 1 from screening_v2.phone_appointments ap
             where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')) then
      v_out := 'booked';
    elsif v_eng.state not in ('eligible', 'awaiting_retry') then
      v_out := 'soon';
    elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                       where m.id = v_link.job_mapping_id and m.status = 'enabled') then
      v_out := 'soon';
    else
      v_verdict := screening_v2.phone_route_verdict(v_eng.id, 'initial', p_now);
      if v_verdict <> 'ok' then
        v_out := 'soon';
      elsif (v_link.intake_type is distinct from 'phone_parsing'
             and (v_link.external_resume_file_handle is null
                  or (select r.state from screening_v2.ashby_resume_ingestions r
                       where r.application_link_id = v_link.id) is distinct from 'ready'))
         or not coalesce((
              select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
                from screening_v2.consent_records cr
               where cr.candidate_id = v_eng.candidate_id
               order by cr.created_at desc, cr.id desc
               limit 1), false)
         or not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
         or not coalesce((
              select (select t.required_consents
                        from screening_v2.consent_templates t
                       where t.is_active
                       order by t.updated_at desc, t.id desc
                       limit 1) <@ cr.consents
                from screening_v2.consent_records cr
               where cr.candidate_id = v_eng.candidate_id
               order by cr.created_at desc, cr.id desc
               limit 1), false) then
        v_out := 'soon';
      elsif not screening_v2.phone_ist_window_open(p_now) then
        v_out := 'out_of_hours';
      elsif (select count(*) from screening_v2.phone_call_attempts a
              where a.engagement_id = v_eng.id
                and a.ist_date = screening_v2.phone_ist_date(p_now)
                and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) >= 2 then
        v_out := 'tomorrow';
      -- ▼ 0268 ask guard B
      -- One automatic call a day, over all applications: not for a call they ask for, while the second one of the day is left.
      elsif not (screening_v2.whatsapp_natural_on() and screening_v2.whatsapp_day_left(v_eng.id, p_now)) and (
         exists (select 1 from screening_v2.phone_engagements e2
      -- ▲ 0268 ask guard B
                      join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                     where e2.candidate_id = v_eng.candidate_id and e2.id <> v_eng.id
                       and a.ist_date = screening_v2.phone_ist_date(p_now)
                       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))
         or exists (select 1 from screening_v2.candidates c2
                      join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                      join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                     where c2.phone_e164 = v_cand.phone_e164 and e2.id <> v_eng.id
                       and a.ist_date = screening_v2.phone_ist_date(p_now)
                       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))) then   -- 0268: one more bracket
        v_out := 'tomorrow';
      elsif screening_v2.whatsapp_warm_hold(p_now) then
        v_out := 'soon';
      else
        -- X3: the WhatsApp gate's own park (admission parks a gated row until the notice wait ends, else
        -- 15 minutes) on a cycle never dialled is the candidate's own wait: a tap ends it. Callback,
        -- pacing and lease holds all follow an attempt, so they are never shortened.
        -- FX-1: ONLY a hold provably written by that park. The park (0216 gate hunk) writes updated_at =
        -- its own now and next_eligible_at = that now + 15 minutes or the notice's wait end, so the hold
        -- must carry one of those two shapes. 0104's candidate-questions grace never writes updated_at
        -- (so its hold never has the shape); an infra backoff (0083) writes updated_at + 60..3600 s, so
        -- any cycle with an infra_deferred attempt in the last hour is never shortened. Anything else
        -- (or a hold whose writer cannot be told) is kept: the tap answers soon.
        v_park := v_eng.state = 'eligible'
                  and v_eng.next_eligible_at is not null
                  and not screening_v2.whatsapp_cycle_announced(v_eng.id, p_now)
                  and v_eng.next_eligible_at <= greatest(p_now + interval '15 minutes',
                                                         coalesce(screening_v2.whatsapp_wait_until(v_eng.id, p_now), p_now))
                  and (v_eng.next_eligible_at = v_eng.updated_at + interval '15 minutes'
                       or v_eng.next_eligible_at = screening_v2.whatsapp_wait_until(v_eng.id, p_now))
                  and not exists (select 1 from screening_v2.phone_call_attempts a
                                   where a.engagement_id = v_eng.id
                                     and a.abandon_reason = 'infra_deferred'
                                     -- ▼ M065 inbound infra read
                                     -- A call of theirs that never reached the bot is not a dial of ours that failed.
                                     and a.kind <> 'inbound'
                                     -- ▲ M065 inbound infra read
                                     and coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');
        -- FX-17a: 0104's candidate-questions grace can hide behind a park or a call_now hold (it moves
        -- next_eligible_at only later and writes no updated_at, so a later hold leaves it "unchanged").
        -- Its own condition: the generation it waits for (0103's 'candidate.questions' job for this link,
        -- enqueued just before the push) was enqueued within 0104's largest grace (600 s) and the cycle
        -- has no finished set yet (ready or failed). While that holds, no hold is shortened: soon.
        v_grace := exists (select 1 from screening_v2.job_queue j
                            where j.name = 'candidate.questions'
                              and j.dedup_key = 'candidate-questions:' || v_link.id::text
                              and j.created_at > p_now - interval '600 seconds')
                   and not exists (select 1 from screening_v2.candidate_screening_questions q
                                    where q.engagement_id = v_eng.id and q.status in ('ready', 'failed'));
        -- ▼ M065 inbound tap guard
        -- The two minutes our own end of a failed bridge leaves behind do not refuse a request: it is honoured
        -- now, and the wait itself stays (below).
        v_guard := screening_v2.phone_inbound_guard_hold(v_eng.id);
        v_park := v_park or v_guard;
        -- ▲ M065 inbound tap guard
        if v_eng.state = 'eligible' and v_eng.next_eligible_at > p_now
           and ((v_eng.state_reason is distinct from 'call_now' and not v_park) or v_grace) then
          v_out := 'soon';          -- N18: any other hold is kept
        elsif v_eng.session_id is not null and not exists (
                select 1 from screening_v2.call_sessions s
                 where s.id = v_eng.session_id and s.mode = 'live'
                   and s.status in ('created', 'waiting', 'in_progress')) then
          v_out := 'soon';
        else
          v_retry := v_eng.state = 'awaiting_retry';
          begin
            -- ▼ M065 inbound tap clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
            -- ▲ M065 inbound tap clear
            if v_retry then
              -- 0214 N15: bring the no-answer retry forward, exactly as apply_phone_event's #27b moves it,
              -- and (X4) due now, so the urgent read lists it.
              select a.id into v_last from screening_v2.phone_call_attempts a
               where a.engagement_id = v_eng.id
               order by a.admitted_at desc, a.attempt_seq desc
               limit 1;
              insert into screening_v2.phone_call_events
                (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
                 received_at, applied, ignored_reason, metadata, created_at)
              values
                ('internal', 'wa_tap:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'whatsapp_tap', 'site', 'whatsapp_tap'),
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                raise exception using errcode = 'PWT01', message = 'tap: retry already brought forward once';
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', next_eligible_at = p_now,
                     version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                raise exception using errcode = 'PWT01', message = 'tap: the retry moved meanwhile';
              end if;
            elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now') then
              update screening_v2.phone_engagements
                 set next_eligible_at = p_now, updated_at = p_now
               where id = v_eng.id;
            end if;
            update screening_v2.whatsapp_threads
               set tap_at = p_now, tap_engagement_id = v_eng.id, tap_outcome = 'stamped', tap_outcome_at = p_now,
                   tap_followup_at = null, updated_at = p_now
             where id = v_thr.id;
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              raise exception using errcode = 'PWT01', message = 'tap: not dialable';
            end if;
            -- ▼ M065 inbound tap line
            -- Their line may still be busy with the message or our closing words: no dial before the wait is over,
            -- nor in the 20 seconds after the request.
            if v_guard then
              update screening_v2.phone_engagements
                 set next_eligible_at = greatest(v_eng.next_eligible_at, p_now + interval '20 seconds')
               where id = v_eng.id;
            end if;
            -- ▲ M065 inbound tap line
            v_out := 'stamped';
          exception
            when sqlstate 'PWT01' then
              v_out := 'soon';
          end;
        end if;
      end if;
    end if;
  end if;

  if v_out not in ('stamped', 'again', 'in_call') then
    update screening_v2.whatsapp_threads
       set tap_outcome = v_out, tap_outcome_at = p_now, updated_at = p_now
     where id = v_thr.id;
  end if;
  return v_out;
end;
$$;

-- whatsapp_tap_followups: 0267's body
create or replace function screening_v2.whatsapp_tap_followups(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim     integer := greatest(1, least(coalesce(p_limit, 20), 50));
  v_missed  integer := 0;
  v_lapsed  integer := 0;
  v_reached integer := 0;
  v_code    text;
  v_state   text;
  r         screening_v2.whatsapp_threads%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for r in
    select t.* from screening_v2.whatsapp_threads t
     where t.tap_at is not null
       and t.tap_followup_at is null
       and t.tap_outcome = 'stamped'
       and t.tap_at > p_now - interval '6 hours'
       and t.tap_at <= p_now
     order by t.tap_at, t.id
     limit v_lim
     for update skip locked
  loop
    v_code := null;
    continue when exists (select 1 from screening_v2.phone_call_attempts a
                           where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                             and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine'));
    if exists (select 1 from screening_v2.phone_call_attempts a
                where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                  and a.answered_at is not null
                  and a.outcome_class is distinct from 'voicemail'
                  and a.outcome_class is distinct from 'no_answer'
                  and a.outcome_class is distinct from 'busy'
                  and a.outcome_class is distinct from 'declined') then
      v_reached := v_reached + 1;
    elsif exists (select 1 from screening_v2.phone_call_attempts a
                   where a.engagement_id = r.tap_engagement_id and a.created_at >= r.tap_at
                     and a.state in ('ended', 'abandoned')
                     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
                     -- FX-4: "Sorry I missed you" only when the phone actually rang; an attempt that never
                     -- rang (provider_error, window_closed, cancelled, infra) is treated like lapsed.
                     and a.outcome_class in ('no_answer', 'busy', 'voicemail', 'declined')) then
      v_missed := v_missed + 1;
      v_code := 'tap_missed';
    -- ▼ 0268 ask clock
    elsif screening_v2.whatsapp_tap_clock(r.id, p_now) <= p_now - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes()) then
    -- ▲ 0268 ask clock
      v_lapsed := v_lapsed + 1;
      -- FX-5: no "tap again" invitation while no call can be placed: calling hours closed -> the
      -- out-of-hours text; dialling halted or held (test gate, fleet cap) -> the soon text.
      v_code := case when not screening_v2.phone_ist_window_open(p_now) then 'tap_out_of_hours'
                     when screening_v2.whatsapp_warm_hold(p_now) then 'tap_soon'
                     else 'tap_lapsed' end;
    else
      continue;
    end if;
    select e.state into v_state from screening_v2.phone_engagements e where e.id = r.tap_engagement_id;
    if v_code is not null and v_state is distinct from 'opted_out' and v_state is distinct from 'wrong_number'
       -- ▼ 0268 ask missed
       -- one missed call ends the round: they are told all the same, because a tap opens the next one
       and (screening_v2.whatsapp_tap_open(r.id, p_now)
            or (v_code = 'tap_missed' and screening_v2.whatsapp_ask_open(r.id, p_now))) then
       -- ▲ 0268 ask missed
      perform screening_v2.whatsapp_queue_reply(r.id, v_code, p_now);
    end if;
    update screening_v2.whatsapp_threads set tap_followup_at = p_now, updated_at = p_now where id = r.id;
  end loop;
  return jsonb_build_object('status', 'ok', 'missed', v_missed, 'lapsed', v_lapsed, 'reached', v_reached);
end;
$$;

-- whatsapp_plan: 0257's body
create or replace function screening_v2.whatsapp_plan(
  p_now                   timestamptz,
  p_daily_cap             integer,
  p_in_flight_max         integer,
  p_limit                 integer,
  p_exclude_phone_parsing boolean default false,
  p_dial_allowlist        text[] default null)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl        screening_v2.whatsapp_control%rowtype;
  v_today      date;
  v_cap        integer := greatest(0, least(coalesce(p_daily_cap, 200), 100000));
  v_flight_max integer := greatest(0, least(coalesce(p_in_flight_max, 15), 1000));
  v_lim        integer := greatest(1, least(coalesce(p_limit, 25), 200));
  v_total      integer := 0;
  v_cold       integer := 0;
  v_close      timestamptz;
  v_hold       boolean;
  v_excl       boolean := coalesce(p_exclude_phone_parsing, false);
  v_flight     integer := 0;
  v_stale      boolean := false;
  v_cutoff     boolean;
  v_since      timestamptz;
  v_code       text;
  v_digest     text;
  v_thr        uuid;
  v_rows       integer;
  v_cold_q     integer := 0;
  v_warm_q     integer := 0;
  v_warm_s     integer := 0;
  r            record;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if v_ctl.paused_at is not null then
    return jsonb_build_object('status', 'ok', 'paused', true, 'cold_queued', 0, 'warm_queued', 0, 'warm_skipped', 0);
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  select count(*), count(*) filter (where m.purpose = 'cold_question')
    into v_total, v_cold
    from screening_v2.whatsapp_messages m
   where m.ist_date = v_today
     and m.purpose in ('warm_notice', 'cold_question')
     and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');
  v_close := screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at());

  -- ── Cold questions ──────────────────────────────────────────────────────────────────────
  if (v_ctl.cold_on or v_ctl.tests_on) and screening_v2.phone_ist_window_open(p_now)
     and p_now <= v_close - interval '60 minutes' then
    for r in
      select e.id as eng_id, e.cycle_number, e.candidate_id, l.id as link_id, c.phone_e164
        from screening_v2.phone_engagements e
        join screening_v2.ashby_application_links l on l.id = e.application_link_id
        join screening_v2.candidates c on c.id = e.candidate_id
       where e.state = 'eligible'
         and e.terminal_at is null
         -- ▼ M065 inbound cold question
         -- Nothing dials a cycle an inbound call opened, so nobody is asked whether we may.
         and not e.inbound_only
         -- ▲ M065 inbound cold question
         and l.call_lane = 'cold'
         and l.terminal_state is null
         and l.lifecycle not in ('completed', 'cancelled')
         and (v_ctl.cold_on or (v_ctl.tests_on and screening_v2.whatsapp_link_pass(l.id, 'cold', p_now, true)))
         and (not v_excl or l.intake_type is distinct from 'phone_parsing')
         and coalesce(c.phone_valid, false)
         and c.phone_e164 is not null
         and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
         and (p_dial_allowlist is null or screening_v2.sha256_hex(c.phone_e164) = any (p_dial_allowlist))
         -- Asked again only after a try that did not reach the person (F7, F11): at most one try per
         -- IST day, three tries in all; never while a question may be live, after any reply or close.
         and not exists (
               select 1 from screening_v2.whatsapp_threads t
                where t.application_link_id = l.id
                  and (t.answer is not null or t.closed_reason is not null or t.opted_out_at is not null
                       or t.last_inbound_at is not null
                       or exists (select 1 from screening_v2.whatsapp_messages m
                                   where m.thread_id = t.id and m.purpose = 'cold_question'
                                     and (m.ist_date = v_today
                                          or m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
                                          or (m.status = 'unknown'
                                              and coalesce(m.claimed_at, m.status_at) > p_now - interval '24 hours')))
                       or (select count(*) from screening_v2.whatsapp_messages m
                            where m.thread_id = t.id and m.purpose = 'cold_question' and m.attempts > 0) >= 3))
         and not exists (select 1 from screening_v2.whatsapp_threads t2
                          where t2.recipient_sha256 = screening_v2.sha256_hex(c.phone_e164)
                            and t2.opted_out_at is not null)
         and not exists (select 1 from screening_v2.phone_suppressions s1
                          where s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
         and not exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = e.candidate_id)
         and screening_v2.phone_engagement_reached_dials(e.id) = 0
         and screening_v2.phone_route_verdict(e.id, 'initial', p_now) = 'ok'
       order by e.updated_at, e.id
       limit v_lim
    loop
      exit when v_cold >= v_cap / 2 or v_total >= v_cap;
      v_digest := screening_v2.sha256_hex(r.phone_e164);
      continue when exists (
        select 1 from screening_v2.whatsapp_messages m
         where m.recipient_sha256 = v_digest and m.ist_date = v_today
           and m.purpose in ('warm_notice', 'cold_question')
           and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown'));
      insert into screening_v2.whatsapp_threads
        (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
      values (r.link_id, r.candidate_id, 'cold', v_digest, p_now, p_now, p_now)
      on conflict (application_link_id) do update
        set recipient_sha256 = excluded.recipient_sha256, updated_at = excluded.updated_at
      returning id into v_thr;
      insert into screening_v2.whatsapp_messages
        (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256, ist_date, created_at, status_at)
      values (v_thr, r.eng_id, r.cycle_number, 'cold_question', 'queued', v_digest, v_today, p_now, p_now)
      on conflict do nothing;
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        v_cold_q := v_cold_q + 1;
        v_cold := v_cold + 1;
        v_total := v_total + 1;
      end if;
    end loop;
  end if;

  -- ── Warm notices ────────────────────────────────────────────────────────────────────────
  if v_ctl.warm_on or v_ctl.tests_on then
    v_hold := screening_v2.whatsapp_warm_hold(p_now);
    if v_hold then
      -- The dialler cannot call now: nothing is promised. The pacing clock restarts when it can.
      update screening_v2.whatsapp_control set warm_held_at = p_now where control_key = 'default';
    else
      v_cutoff := p_now > v_close - interval '30 minutes';
      select count(*),
             coalesce(bool_or(coalesce(m.sent_at, m.created_at) < p_now - interval '30 minutes'), false)
        into v_flight, v_stale
        from screening_v2.whatsapp_messages m
        join screening_v2.phone_engagements e on e.id = m.engagement_id
       where m.purpose = 'warm_notice'
         and m.ist_date = v_today
         and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
         -- ▼ 0230 tap flight
         -- a tap notice is "in flight" only in its last 10 minutes before the automatic call (or after it)
         and (m.variant is distinct from 'tap'
              or p_now >= screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at)) - interval '10 minutes')
         -- ▲ 0230 tap flight
         and e.state = 'eligible'
         and e.terminal_at is null
         and not exists (select 1 from screening_v2.phone_call_attempts a
                          where a.engagement_id = e.id and a.created_at >= m.created_at)
         and not exists (select 1 from screening_v2.whatsapp_threads t
                          where t.id = m.thread_id and t.deferral_cycle = e.cycle_number
                            and t.deferred_until is not null)
         -- only a notice whose row can still be dialled today counts (F15)
         and (e.next_eligible_at is null or e.next_eligible_at <= v_close - interval '30 minutes')
         -- ▼ 0246 book flight
         -- review2 M3: a row the WhatsApp booking rules hold (a WhatsApp booking ended undialled: no ordinary
         -- call before the next morning, whatsapp_book_gate) is never in flight nor stale, as a deferred thread
         and screening_v2.whatsapp_book_gate(e.id, 'initial', greatest(p_now, coalesce(e.next_eligible_at, p_now))) is null
         -- ▲ 0246 book flight
         and screening_v2.whatsapp_row_ready(e.id, greatest(p_now, coalesce(e.next_eligible_at, p_now)), v_excl);
      -- ▼ 0230 tap stale
      -- A tap notice counts from 10 minutes before its automatic call (the flight hunk), so it is stale
      -- 30 minutes after THAT moment, not 30 minutes after it was sent (else every tap notice in its last
      -- 10 minutes would pause the planner as stale). Recomputed only when the plain rule found a stale
      -- notice and a tap notice is live today: with no tap notice v_stale is 0216's.
      if v_stale and exists (select 1 from screening_v2.whatsapp_messages m
                              where m.purpose = 'warm_notice' and m.ist_date = v_today and m.variant = 'tap'
                                and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')) then
        select coalesce(bool_or(case when m.variant = 'tap'
                                     then screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at))
                                          - interval '10 minutes'
                                     else coalesce(m.sent_at, m.created_at) end < p_now - interval '30 minutes'), false)
          into v_stale
          from screening_v2.whatsapp_messages m
          join screening_v2.phone_engagements e on e.id = m.engagement_id
         where m.purpose = 'warm_notice'
           and m.ist_date = v_today
           and m.status in ('queued', 'sending', 'sent', 'delivered', 'read')
           and (m.variant is distinct from 'tap'
                or p_now >= screening_v2.whatsapp_tap_auto_at(coalesce(m.sent_at, m.created_at)) - interval '10 minutes')
           and e.state = 'eligible'
           and e.terminal_at is null
           and not exists (select 1 from screening_v2.phone_call_attempts a
                            where a.engagement_id = e.id and a.created_at >= m.created_at)
           and not exists (select 1 from screening_v2.whatsapp_threads t
                            where t.id = m.thread_id and t.deferral_cycle = e.cycle_number
                              and t.deferred_until is not null)
           and (e.next_eligible_at is null or e.next_eligible_at <= v_close - interval '30 minutes')
           -- ▼ 0246 book stale
           and screening_v2.whatsapp_book_gate(e.id, 'initial', greatest(p_now, coalesce(e.next_eligible_at, p_now))) is null
           -- ▲ 0246 book stale
           and screening_v2.whatsapp_row_ready(e.id, greatest(p_now, coalesce(e.next_eligible_at, p_now)), v_excl);
      end if;
      -- ▲ 0230 tap stale
      for r in
        select e.id as eng_id, e.cycle_number, e.candidate_id, e.updated_at, e.next_eligible_at,
               l.id as link_id, c.phone_e164
          from screening_v2.phone_engagements e
          join screening_v2.ashby_application_links l on l.id = e.application_link_id
          join screening_v2.candidates c on c.id = e.candidate_id
         where e.state = 'eligible'
           and e.terminal_at is null
           and l.call_lane is distinct from 'cold'
           and (e.next_eligible_at is null or e.next_eligible_at <= p_now)
           and (not v_excl or l.intake_type is distinct from 'phone_parsing')
           and (p_dial_allowlist is null or screening_v2.sha256_hex(c.phone_e164) = any (p_dial_allowlist))
           and screening_v2.whatsapp_warm_in_force(l.id, p_now)
           and not exists (select 1 from screening_v2.whatsapp_messages m
                            where m.engagement_id = e.id and m.purpose = 'warm_notice' and m.ist_date = v_today)
           and not exists (select 1 from screening_v2.whatsapp_threads t
                            where t.application_link_id = l.id
                              and ((t.deferral_cycle = e.cycle_number and t.deferred_until is not null)
                                   or t.pending_confirm = 'stop'))
           and not screening_v2.whatsapp_cycle_announced(e.id, p_now)
           and not screening_v2.whatsapp_call_now_honoured(e.id, p_now)
           -- ▼ 0268 ask warm
           -- no notice for a round they opened by writing to us
           and not e.inbound_only and not screening_v2.whatsapp_own_round(e.id)
           -- ▲ 0268 ask warm
           -- ▼ 0246 book warm
           -- review2 M3: and no new notice for a row the WhatsApp booking rules hold
           and screening_v2.whatsapp_book_gate(e.id, 'initial', p_now) is null
           -- ▲ 0246 book warm
           and screening_v2.whatsapp_row_ready(e.id, p_now, v_excl)
         order by e.updated_at, e.id
         limit v_lim
      loop
        v_digest := screening_v2.sha256_hex(r.phone_e164);
        v_code := null;
        if v_cutoff then
          v_code := 'cutoff';
        elsif exists (select 1 from screening_v2.whatsapp_threads t
                       where t.recipient_sha256 = v_digest and t.opted_out_at is not null) then
          v_code := 'opted_out';
        elsif exists (select 1 from screening_v2.whatsapp_messages m
                       where m.recipient_sha256 = v_digest and m.ist_date = v_today
                         and m.purpose in ('warm_notice', 'cold_question')
                         and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')) then
          v_code := 'person_day';
        elsif v_total >= v_cap then
          v_code := 'daily_cap';
        elsif v_flight >= v_flight_max or v_stale then
          -- Pacing holds it, but never for ever (W6): 30 minutes after it became ready, call without.
          v_since := greatest(coalesce(r.next_eligible_at, r.updated_at), r.updated_at,
                              screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_open_at()),
                              coalesce(v_ctl.warm_held_at, '-infinity'::timestamptz), v_ctl.updated_at);
          if v_since > p_now - interval '30 minutes' then
            continue;
          end if;
          v_code := 'queue_slow';
        end if;
        insert into screening_v2.whatsapp_threads
          (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
        values (r.link_id, r.candidate_id, 'warm', v_digest, p_now, p_now, p_now)
        on conflict (application_link_id) do update
          set recipient_sha256 = excluded.recipient_sha256, updated_at = excluded.updated_at
        returning id into v_thr;
        insert into screening_v2.whatsapp_messages
          (thread_id, engagement_id, cycle_number, purpose, status, failure_code, recipient_sha256,
           ist_date, created_at, status_at)
        values (v_thr, r.eng_id, r.cycle_number, 'warm_notice',
                case when v_code is null then 'queued' else 'skipped' end, v_code, v_digest,
                v_today, p_now, p_now)
        on conflict do nothing;
        get diagnostics v_rows = row_count;
        if v_rows = 1 and v_code is null then
          v_warm_q := v_warm_q + 1;
          v_total := v_total + 1;
          v_flight := v_flight + 1;
        elsif v_rows = 1 then
          v_warm_s := v_warm_s + 1;
        end if;
      end loop;
    end if;
  end if;
  return jsonb_build_object('status', 'ok', 'paused', false, 'cold_queued', v_cold_q,
                            'warm_queued', v_warm_q, 'warm_skipped', v_warm_s);
end;
$$;

-- whatsapp_claim: 0222's body
create or replace function screening_v2.whatsapp_claim(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim    integer := greatest(1, least(coalesce(p_limit, 10), 50));
  v_today  date;
  v_ctl    screening_v2.whatsapp_control%rowtype;
  v_close  timestamptz;
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_eng    screening_v2.phone_engagements%rowtype;
  v_cand   screening_v2.candidates%rowtype;
  v_why    text;
  v_title  text;
  v_chat   text;
  v_items  jsonb := '[]'::jsonb;
  r        screening_v2.whatsapp_messages%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  v_close := screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at());
  for r in
    select m.* from screening_v2.whatsapp_messages m
     where m.status = 'queued' and (m.next_attempt_at is null or m.next_attempt_at <= p_now)
     order by m.created_at, m.id
     limit v_lim
     for update skip locked
  loop
    select * into v_thr from screening_v2.whatsapp_threads where id = r.thread_id;
    select * into v_cand from screening_v2.candidates where id = v_thr.candidate_id;
    v_why := null;
    v_title := null;
    v_chat := null;
    -- ▼ 0222 lexy claim
    -- A Lexy first message: failed `paused` while paused (left queued, 20 of them filled every claim
    -- and starved the replies, STOP acknowledgements included; the planner tries again the next IST
    -- day); else re-checked by Lexy's rules, refused rows fail with the code, the rest are claimed
    -- (without this the reply branch would fail them).
    if r.purpose in ('lexy_invite', 'lexy_reminder') then
      if v_ctl.paused_at is not null then
        update screening_v2.whatsapp_messages
           set status = 'failed', failure_code = 'paused', status_at = p_now
         where id = r.id;
        continue;
      end if;
      v_why := screening_v2.whatsapp_lexy_send_check(r.id, p_now);
      if v_why is not null then
        update screening_v2.whatsapp_messages
           set status = 'failed', failure_code = v_why, status_at = p_now
         where id = r.id;
        continue;
      end if;
      update screening_v2.whatsapp_messages
         set status = 'sending', attempts = attempts + 1, claimed_at = p_now, status_at = p_now
       where id = r.id;
      v_items := v_items || jsonb_build_array(screening_v2.whatsapp_lexy_claim_item(r.id));
      continue;
    end if;
    -- ▲ 0222 lexy claim
    -- ▼ 0222 lexy cold pause
    -- The same starvation from Christy's cold questions (0216 left them queued while paused, so 20 of
    -- them filled every claim): failed `paused`, never claimed; 0216's planner asks again the next IST
    -- day (a failed question of today blocks today only, and one never claimed counts no try).
    if r.purpose = 'cold_question' and v_ctl.paused_at is not null then
      update screening_v2.whatsapp_messages
         set status = 'failed', failure_code = 'paused', status_at = p_now
       where id = r.id;
      continue;
    end if;
    -- ▲ 0222 lexy cold pause
    if r.purpose in ('warm_notice', 'cold_question') then
      if v_ctl.paused_at is not null then
        if r.purpose = 'cold_question' then
          continue;
        end if;
        v_why := 'paused';
      end if;
      select * into v_eng from screening_v2.phone_engagements where id = r.engagement_id;
      if v_why is null and r.ist_date <> v_today then
        v_why := 'expired';
      elsif v_why is null and (v_eng.id is null or v_eng.terminal_at is not null or v_eng.state <> 'eligible') then
        v_why := 'not_waiting';
      elsif v_why is null and v_thr.opted_out_at is not null then
        v_why := 'opted_out';
      elsif v_why is null and (v_cand.phone_e164 is null
             or screening_v2.sha256_hex(v_cand.phone_e164) <> r.recipient_sha256
             or exists (select 1 from screening_v2.phone_suppressions s
                         where s.candidate_id = v_cand.id
                            or s.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))) then
        v_why := 'do_not_call';
      elsif v_why is null and r.purpose = 'warm_notice' and (
             not screening_v2.phone_ist_window_open(p_now) or p_now > v_close - interval '30 minutes') then
        v_why := 'cutoff';
      elsif v_why is null and r.purpose = 'cold_question' and (
             not screening_v2.phone_ist_window_open(p_now) or p_now > v_close - interval '60 minutes') then
        v_why := 'window';
      elsif v_why is null and r.purpose = 'warm_notice' and (
             screening_v2.whatsapp_cycle_announced(v_eng.id, p_now)
             or screening_v2.whatsapp_call_now_honoured(v_eng.id, p_now)
             or (v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferred_until is not null)) then
        v_why := 'not_needed';
      end if;
      if v_why is not null then
        update screening_v2.whatsapp_messages
           set status = case when r.purpose = 'warm_notice' then 'skipped' else 'failed' end,
               failure_code = v_why, status_at = p_now
         where id = r.id;
        continue;
      end if;
      select coalesce(nullif(btrim(m.label), ''), ro.title) into v_title
        from screening_v2.ashby_application_links l
        join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
        left join screening_v2.roles ro on ro.id = m.role_id
       where l.id = v_thr.application_link_id;
    else
      if r.created_at < p_now - interval '24 hours' then
        v_why := 'expired';
      elsif v_thr.last_inbound_at is null or v_thr.last_inbound_at < p_now - interval '24 hours' then
        v_why := 'window_closed';
      elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> r.recipient_sha256 then
        v_why := 'number_changed';
      elsif v_thr.opted_out_at is not null and r.reply_code <> 'stop' then
        v_why := 'opted_out';
      end if;
      if v_why is not null then
        update screening_v2.whatsapp_messages
           set status = 'failed', failure_code = v_why, status_at = p_now
         where id = r.id;
        -- ▼ 0268 ask lost
        perform screening_v2.whatsapp_tell_lost(r.thread_id, r.reply_code, p_now);
        -- ▲ 0268 ask lost
        continue;
      end if;
      if r.chat_message_id is not null then
        select cm.body into v_chat from screening_v2.whatsapp_chat_messages cm where cm.id = r.chat_message_id;
      end if;
    end if;
    update screening_v2.whatsapp_messages
       set status = 'sending', attempts = attempts + 1, claimed_at = p_now, status_at = p_now
     where id = r.id;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'message_id', r.id,
      'thread_id', r.thread_id,
      'purpose', r.purpose,
      'lane', v_thr.lane,
      'reply_code', r.reply_code,
      'phone_e164', v_cand.phone_e164,
      'name', case when r.purpose <> 'reply' then v_cand.name end,
      'job_title', v_title,
      'text', v_chat));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items);
end;
$$;

-- whatsapp_settle: 0222's body
create or replace function screening_v2.whatsapp_settle(
  p_message_id      uuid,
  p_outcome         text,
  p_provider_sha256 text,
  p_failure_code    text,
  p_failure_kind    text,
  p_now             timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_m    screening_v2.whatsapp_messages%rowtype;
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_code text;
begin
  if p_message_id is null or p_now is null or not isfinite(p_now) or p_outcome is null
     or p_outcome not in ('sent', 'failed', 'unknown')
     or (p_outcome = 'sent' and (p_provider_sha256 is null or p_provider_sha256 !~ '^[0-9a-f]{64}$'))
     or (p_outcome = 'failed' and (p_failure_kind is null
                                   or p_failure_kind not in ('recipient', 'account', 'transient', 'later', 'other')))
     or (p_failure_code is not null and p_failure_code !~ '^[a-z0-9_]{1,48}$') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_m from screening_v2.whatsapp_messages where id = p_message_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_m.status <> 'sending' then
    return jsonb_build_object('status', 'ignored', 'state', v_m.status);
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = v_m.thread_id for update;
  -- ▼ 0222 lexy settle
  if v_m.purpose in ('lexy_invite', 'lexy_reminder') then
    return screening_v2.whatsapp_lexy_settle_first(p_message_id, p_outcome, p_provider_sha256, p_failure_code,
                                                   p_failure_kind, p_now);
  end if;
  -- ▲ 0222 lexy settle
  if p_outcome = 'sent' then
    update screening_v2.whatsapp_messages
       set status = 'sent', sent_at = p_now, status_at = p_now, provider_sha256 = p_provider_sha256
     where id = v_m.id;
    update screening_v2.whatsapp_threads
       set last_outbound_at = p_now, last_activity_at = p_now, updated_at = p_now,
           question_sent_at = case when v_m.purpose = 'cold_question'
                                   then greatest(coalesce(question_sent_at, p_now), p_now)
                                   else question_sent_at end
     where id = v_thr.id;
    return jsonb_build_object('status', 'ok', 'state', 'sent');
  end if;
  if p_outcome = 'unknown' and v_m.purpose in ('warm_notice', 'cold_question') then
    -- It may have gone out: the thread is treated as written to (a reply or a tap matches it).
    update screening_v2.whatsapp_messages
       set status = 'unknown', status_at = p_now, failure_code = coalesce(p_failure_code, failure_code)
     where id = v_m.id;
    update screening_v2.whatsapp_threads
       set last_outbound_at = greatest(coalesce(last_outbound_at, p_now), p_now), last_activity_at = p_now,
           updated_at = p_now,
           question_sent_at = case when v_m.purpose = 'cold_question'
                                   then greatest(coalesce(question_sent_at, p_now), p_now)
                                   else question_sent_at end
     where id = v_thr.id;
    return jsonb_build_object('status', 'ok', 'state', 'unknown');
  end if;
  v_code := coalesce(p_failure_code, case when p_outcome = 'unknown' then 'meta_unknown' else 'meta_error' end);
  if p_failure_kind = 'transient' or p_outcome = 'unknown' then
    if v_m.attempts < 3 and v_m.created_at > p_now - interval '10 minutes' then
      update screening_v2.whatsapp_messages
         set status = 'queued', next_attempt_at = p_now + make_interval(secs => 60 * v_m.attempts),
             failure_code = v_code, status_at = p_now
       where id = v_m.id;
      return jsonb_build_object('status', 'ok', 'state', 'queued');
    end if;
    v_code := 'meta_unavailable';
  end if;
  update screening_v2.whatsapp_messages
     set status = 'failed', failure_code = v_code, status_at = p_now
   where id = v_m.id;
  -- ▼ 0268 ask lost
  if v_m.purpose = 'reply' then
    perform screening_v2.whatsapp_tell_lost(v_thr.id, v_m.reply_code, p_now);
  end if;
  -- ▲ 0268 ask lost
  if p_failure_kind = 'recipient' and v_m.purpose = 'cold_question' and v_thr.closed_reason is null
     and v_thr.answer is null then
    update screening_v2.whatsapp_threads
       set closed_reason = 'whatsapp_undeliverable', closed_at = p_now, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_close_cycle(v_thr.application_link_id, 'whatsapp_undeliverable', p_now);
  elsif v_m.purpose = 'cold_question' and p_failure_kind <> 'account' then
    perform screening_v2.whatsapp_cold_try_failed(v_thr.id, p_now);
  end if;
  if p_failure_kind = 'account' then
    update screening_v2.whatsapp_control
       set paused_at = coalesce(paused_at, p_now),
           pause_reason = coalesce(pause_reason, left(v_code, 48))
     where control_key = 'default';
  end if;
  return jsonb_build_object('status', 'ok', 'state', 'failed');
end;
$$;

-- whatsapp_reconcile: 0216's body
create or replace function screening_v2.whatsapp_reconcile(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim       integer := greatest(1, least(coalesce(p_limit, 200), 1000));
  v_today     date;
  v_unknown   integer := 0;
  v_expired   integer := 0;
  v_closed    integer := 0;
  v_confirm   integer := 0;
  v_not_asked integer := 0;
  v_deleted   integer := 0;
  v_n         integer;
  v_reason    text;
  r           record;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);

  -- 1.
  for r in
    select m.id, m.thread_id, m.purpose, m.claimed_at from screening_v2.whatsapp_messages m
     where m.status = 'sending' and m.claimed_at < p_now - interval '5 minutes'
     order by m.claimed_at limit v_lim for update skip locked
  loop
    update screening_v2.whatsapp_messages set status = 'unknown', status_at = p_now where id = r.id;
    if r.purpose in ('warm_notice', 'cold_question') then
      -- It may have gone out: a reply or a tap matches the thread (F11).
      update screening_v2.whatsapp_threads
         set last_outbound_at = coalesce(last_outbound_at, r.claimed_at),
             question_sent_at = case when r.purpose = 'cold_question'
                                     then coalesce(question_sent_at, r.claimed_at) else question_sent_at end,
             updated_at = p_now
       where id = r.thread_id;
    end if;
    v_unknown := v_unknown + 1;
  end loop;

  -- 2.
  with x as (
    select m.id from screening_v2.whatsapp_messages m
     where m.status = 'queued'
       and ((m.purpose in ('warm_notice', 'cold_question') and m.ist_date < v_today)
            or (m.purpose = 'reply' and m.created_at < p_now - interval '24 hours'))
     limit v_lim for update skip locked)
  update screening_v2.whatsapp_messages m
     set status = case when m.purpose = 'warm_notice' then 'skipped' else 'failed' end,
         failure_code = 'expired', status_at = p_now
    from x where m.id = x.id;
  get diagnostics v_expired = row_count;
  -- ▼ 0268 ask lost
  -- "I'll call you" that never went out, or that we cannot know of (1, 2)
  for r in
    select m.thread_id, m.reply_code from screening_v2.whatsapp_messages m
     where m.purpose = 'reply' and m.status in ('unknown', 'failed') and m.status_at = p_now
       and screening_v2.whatsapp_reply_tells(m.reply_code)
     order by m.thread_id
  loop
    perform screening_v2.whatsapp_tell_lost(r.thread_id, r.reply_code, p_now);
  end loop;
  -- and a round the chat opened whose word is lost goes back to waiting
  for r in
    select e.application_link_id from screening_v2.phone_rescreen_requests q
      join screening_v2.phone_engagements e on e.id = q.new_engagement_id
     where q.request_id like 'wa-ask:%' and e.state = 'eligible' and e.terminal_at is null and not e.inbound_only
       and screening_v2.whatsapp_ask_reply(e.id, 'initial', p_now) = 'lost'
     order by e.application_link_id limit v_lim
  loop
    perform screening_v2.whatsapp_ask_rest(r.application_link_id, p_now);
  end loop;
  -- ▲ 0268 ask lost

  -- 3.
  for r in
    select t.id, t.application_link_id, t.answer, t.opted_out_at, t.closed_reason
      from screening_v2.whatsapp_threads t
      join lateral (
        select e.id, e.state, e.terminal_at from screening_v2.phone_engagements e
         where e.application_link_id = t.application_link_id
         order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) e on true
     where t.lane = 'cold'
       and t.answer is distinct from 'yes'
       and e.terminal_at is null
       and e.state in ('pending_prereqs', 'eligible', 'awaiting_retry')
       and (t.answer = 'no' or t.opted_out_at is not null or t.closed_reason is not null
            or (t.question_sent_at <= p_now - make_interval(hours => screening_v2.whatsapp_question_hours())
                and t.last_inbound_at is null and not t.needs_team))
       and screening_v2.phone_engagement_reached_dials(e.id) = 0
     limit v_lim
  loop
    v_reason := case when r.opted_out_at is not null or r.closed_reason = 'whatsapp_opt_out' then 'whatsapp_opt_out'
                     when r.answer = 'no' then 'whatsapp_not_interested'
                     when r.closed_reason is not null then r.closed_reason
                     else 'whatsapp_no_reply' end;
    if r.closed_reason is null and v_reason = 'whatsapp_no_reply' then
      update screening_v2.whatsapp_threads
         set closed_reason = 'whatsapp_no_reply', closed_at = p_now, last_activity_at = p_now, updated_at = p_now
       where id = r.id and closed_reason is null;
    end if;
    if screening_v2.whatsapp_close_cycle(r.application_link_id, v_reason, p_now) = 'closed' then
      v_closed := v_closed + 1;
    end if;
  end loop;

  -- 4.
  for r in
    select t.id, t.application_link_id from screening_v2.whatsapp_threads t
     where t.pending_confirm = 'stop'
       and t.pending_confirm_at <= p_now - make_interval(hours => screening_v2.whatsapp_question_hours())
     limit v_lim
  loop
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null,
           closed_reason = coalesce(closed_reason, 'whatsapp_opt_out'), closed_at = coalesce(closed_at, p_now),
           last_activity_at = p_now, updated_at = p_now
     where id = r.id;
    perform screening_v2.whatsapp_close_cycle(r.application_link_id, 'whatsapp_opt_out', p_now);
    v_confirm := v_confirm + 1;
  end loop;

  -- 5.
  for r in
    select e.application_link_id as link_id, e.candidate_id, c.phone_e164
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      left join screening_v2.candidates c on c.id = e.candidate_id
     where e.state = 'eligible'
       and e.terminal_at is null
       and l.call_lane = 'cold'
       and e.created_at <= p_now - interval '24 hours'
       and not exists (select 1 from screening_v2.whatsapp_threads t
                        where t.application_link_id = l.id
                          and (t.not_asked_at is not null or t.question_sent_at is not null
                               or t.answer is not null or t.closed_reason is not null
                               or t.opted_out_at is not null))
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        join screening_v2.whatsapp_threads t on t.id = m.thread_id
                       where t.application_link_id = l.id and m.purpose = 'cold_question'
                         and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown'))
       and screening_v2.whatsapp_cold_in_force(l.id, p_now)
       and screening_v2.phone_engagement_reached_dials(e.id) = 0
     limit v_lim
  loop
    insert into screening_v2.whatsapp_threads
      (application_link_id, candidate_id, lane, recipient_sha256, not_asked_at, last_activity_at, created_at, updated_at)
    values (r.link_id, r.candidate_id, 'cold', screening_v2.sha256_hex(coalesce(r.phone_e164, '')),
            p_now, p_now, p_now, p_now)
    on conflict (application_link_id) do update
      set not_asked_at = coalesce(screening_v2.whatsapp_threads.not_asked_at, excluded.not_asked_at),
          updated_at = excluded.updated_at;
    v_not_asked := v_not_asked + 1;
  end loop;

  -- 6.
  with x as (
    select t.id from screening_v2.whatsapp_threads t
     where t.last_activity_at < p_now - make_interval(days => screening_v2.whatsapp_retention_days())
       and not exists (select 1 from screening_v2.phone_engagements e
                        where e.application_link_id = t.application_link_id and e.terminal_at is null
                          -- ▼ 0268 ask cleanup
                          -- a marked round has no call to come: the chat goes after its 90 days all the same
                          and not (e.inbound_only and screening_v2.whatsapp_natural_on()))
                          -- ▲ 0268 ask cleanup
     limit v_lim)
  delete from screening_v2.whatsapp_threads t using x where t.id = x.id;
  get diagnostics v_n = row_count;
  v_deleted := v_n;
  delete from screening_v2.whatsapp_inbound_receipts
   where thread_id is null and received_at < p_now - interval '14 days';
  delete from screening_v2.whatsapp_chat_usage
   where ist_date < v_today - screening_v2.whatsapp_retention_days();

  return jsonb_build_object('status', 'ok', 'unknown', v_unknown, 'expired', v_expired, 'closed', v_closed,
                            'confirm_expired', v_confirm, 'not_asked', v_not_asked, 'deleted', v_deleted);
end;
$$;

-- whatsapp_natural_rang_in: 0260's body
create or replace function screening_v2.whatsapp_natural_rang_in(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select screening_v2.whatsapp_round_hidden(e.id)
                     from screening_v2.whatsapp_threads t
                     join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
                    where t.id = p_thread_id and t.lane in ('warm', 'cold')
                    order by e.cycle_number desc, e.created_at desc, e.id desc
                    limit 1), false);
$$;

-- whatsapp_natural_call_state: 0260's body
create or replace function screening_v2.whatsapp_natural_call_state(p_link_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select case when e.state = 'completed' then 'done'
                               when e.terminal_at is not null then 'ended'
                               else 'live' end
                     from screening_v2.phone_engagements e
                    where e.application_link_id = p_link_id
                    and not screening_v2.whatsapp_round_hidden(e.id)
                    order by e.cycle_number desc, e.created_at desc, e.id desc
                    limit 1), 'none');
$$;

-- whatsapp_natural_ringing: 0260's body
create or replace function screening_v2.whatsapp_natural_ringing(p_engagement_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id
              and ((a.state in ('answered_unclassified', 'human') and a.lease_expires_at > p_now)
                   or (e.state in ('in_call', 'reconnecting')
                       and (a.lease_expires_at > p_now or a.ended_at > p_now - interval '5 minutes')))) then 'talking'
    when e.state = 'dialing' or exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id and a.state in ('admitted', 'ringing') and a.lease_expires_at > p_now) then 'calling'
    when e.state in ('in_call', 'reconnecting') then 'waiting'   -- N84: dropped, and nobody called back yet (a halt)
    when screening_v2.whatsapp_tap_honoured(e.id, p_now) then
      case when not screening_v2.whatsapp_warm_hold(p_now)
                and (screening_v2.phone_due_row_dialable(
                      e.id, greatest(p_now, least(coalesce(e.next_eligible_at, p_now), p_now + interval '2 minutes')))
                     -- 0268: only our own reply is still on its way
                     or screening_v2.whatsapp_ask_reply(e.id, 'initial', p_now + interval '1 millisecond') is not distinct from 'wait')
           then 'calling' else 'waiting' end
    end
    from screening_v2.phone_engagements e where e.id = p_engagement_id;
$$;

-- whatsapp_natural_ack_code: 0261's body
create or replace function screening_v2.whatsapp_natural_ack_code(p_thread_id uuid, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_ap    screening_v2.phone_appointments%rowtype;
  v_hold  jsonb;
  v_today date := screening_v2.phone_ist_date(p_now);
  v_n     integer;
  v_other integer;
  v_ring  text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not screening_v2.whatsapp_round_hidden(e.id)
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_eng.id is null or v_eng.terminal_at is not null or v_thr.closed_reason is not null
     or v_thr.opted_out_at is not null or v_thr.answer is not distinct from 'no' then
    return 'nat_none';
  end if;
  v_hold := screening_v2.whatsapp_natural_hold(v_eng.id, p_now);
  if v_hold is not null then
    return case when v_hold ->> 'ask' = 'no' then 'confirm_no'
                when v_hold ->> 'lane' = 'lexy' then 'lexy_confirm_stop' else 'confirm_stop' end;
  end if;
  if v_thr.lane = 'cold' and v_thr.answer is null then
    return 'nat_call';
  end if;
  v_ring := screening_v2.whatsapp_natural_ringing(v_eng.id, p_now);
  if v_ring in ('talking', 'calling') then
    return null;
  end if;
  select ap.* into v_ap from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') limit 1;
  if v_ap.id is not null then
    return case when v_ap.source = 'candidate_whatsapp'
                then 'bkhave_' || to_char(v_ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI')
                else 'tap_booked' end;
  end if;
  -- the booking ladder's `closed`: number changed, do-not-call, dial or no-answer budget used, routed away
  if screening_v2.whatsapp_book_check(p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, time '11:00'),
                                      coalesce(p_xpp, false), p_now) = 'closed'
     or not exists (select 1 from screening_v2.ashby_application_links l
                      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
                     where l.id = v_thr.application_link_id and m.status = 'enabled') then
    return 'nat_none';
  end if;
  -- ▼ 0268 ask ack
  -- Their calls were over and they wrote: nothing is planned until they ask, so a call is offered, never announced.
  if screening_v2.whatsapp_round_waiting(v_eng.id) then
    return case when screening_v2.whatsapp_tap_open(p_thread_id, p_now) and screening_v2.phone_ist_window_open(p_now)
                     and not screening_v2.whatsapp_warm_hold(p_now) and screening_v2.whatsapp_now_fits(v_eng.id, p_now)
                     and not coalesce(v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferred_until > p_now, false)
                then 'nat_now'
                when screening_v2.whatsapp_book_on() then 'nat_when' else 'nat_none' end;
  end if;
  -- ▲ 0268 ask ack
  if (v_thr.deferral_cycle = v_eng.cycle_number and screening_v2.phone_ist_date(v_thr.deferred_until) > v_today)
     or coalesce(screening_v2.whatsapp_book_gate(
          v_eng.id, 'initial', greatest(p_now, screening_v2.whatsapp_ist_at(p_now, 0, time '20:59'))) = 'wa_deferred',
          false) then
    -- ▼ 0261 times ack
    -- a hold of several days: "I'll call you tomorrow" would not be true (N103)
    if v_thr.deferral_cycle = v_eng.cycle_number and screening_v2.phone_ist_date(v_thr.deferred_until) > v_today + 1 then
      return 'nat_when';
    end if;
    -- ▲ 0261 times ack
    return 'tomorrow';
  end if;
  -- the person's and the line's counted dials today (admission's predicate)
  select count(*), count(*) filter (where a.engagement_id <> v_eng.id) into v_n, v_other
    from screening_v2.phone_call_attempts a
   where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                              where e2.candidate_id = v_eng.candidate_id
                             union
                             select e2.id from screening_v2.candidates c1
                               join screening_v2.candidates c2 on c2.phone_e164 = c1.phone_e164
                               join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                              where c1.id = v_eng.candidate_id)
     and a.ist_date = v_today
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  -- N85: one dial today on another application of the number is enough. A dropped call is taken up again whatever the count
  if v_eng.state not in ('in_call', 'reconnecting')
     -- 0268: a round the chat opened may use the second call of the day (whatsapp_asked_call)
     and (v_n >= 2 or (v_other >= 1 and not screening_v2.whatsapp_own_round(v_eng.id)) or (v_n >= 1 and screening_v2.phone_ist_date(v_eng.next_eligible_at) = v_today + 1)) then
    return 'tap_tomorrow';
  end if;
  if not screening_v2.phone_ist_window_open(p_now) then
    return 'tap_out_of_hours';
  end if;
  -- they pressed "Call me now" and it cannot go out now (N63)
  return case when v_ring = 'waiting' then 'tap_soon' else 'nat_ack' end;
end;
$$;

-- whatsapp_natural_ack: 0260's body
create or replace function screening_v2.whatsapp_natural_ack(p_thread_id uuid, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_code text := screening_v2.whatsapp_natural_ack_code(p_thread_id, p_xpp, p_now);
  v_ask  uuid;
begin
  -- ▼ 0268 ask thumb
  -- a thumbs up to our last words after their calls were over: "I can't call you" would not be true, and they ask nothing
  if v_code = 'nat_none' and screening_v2.whatsapp_ask_open(p_thread_id, p_now) then
    return 'nat_quiet';
  end if;
  -- ▲ 0268 ask thumb
  -- A STOP question open on another application of the number: that one goes again, on its own thread, so its
  -- buttons and a typed answer reach it. Never a wait for that thread's lock (two threads are locked in id order
  -- only): if it is busy, the same question goes from here.
  if v_code in ('confirm_stop', 'lexy_confirm_stop') then
    select (screening_v2.whatsapp_natural_hold(e.id, p_now) ->> 'thread')::uuid into v_ask
      from screening_v2.phone_engagements e
      join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
     where t.id = p_thread_id
     and not screening_v2.whatsapp_round_hidden(e.id)
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    select x.id into v_ask from screening_v2.whatsapp_threads x where x.id = v_ask for update skip locked;
    return screening_v2.whatsapp_natural_say(
      coalesce(v_ask, p_thread_id), case when v_ask is null then 'confirm_stop' else v_code end, p_now);
  end if;
  if v_code is null or (v_code = 'nat_ack' and exists (
       select 1 from screening_v2.whatsapp_messages m
        where m.thread_id = p_thread_id and m.reply_code = 'nat_ack' and m.status not in ('failed', 'skipped')
          and m.created_at > p_now - interval '6 hours')) then
    return 'nat_quiet';
  end if;
  -- ▼ 0268 ask ack
  -- the offer of a call on this round was made in the last 6 hours: not the same line again
  if v_code in ('nat_now', 'nat_when') and screening_v2.whatsapp_thread_waiting(p_thread_id) and exists (
       select 1 from screening_v2.whatsapp_messages m
         join screening_v2.whatsapp_threads t on t.id = m.thread_id
        where m.thread_id = p_thread_id and m.reply_code = v_code and m.status not in ('failed', 'skipped')
          and m.created_at > p_now - interval '6 hours'
          and m.created_at >= (select max(e.created_at) from screening_v2.phone_engagements e
                                where e.application_link_id = t.application_link_id)) then
    return 'nat_quiet';
  end if;
  -- ▲ 0268 ask ack
  return screening_v2.whatsapp_natural_say(p_thread_id, v_code, p_now);
end;
$$;

-- whatsapp_natural_again: 0267's body
create or replace function screening_v2.whatsapp_natural_again(
  p_thread_id uuid, p_ask jsonb, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_k   text := p_ask ->> 'kind';
  -- ▼ 0268 ask again declare
  v_code text;
  -- ▲ 0268 ask again declare
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.pending_confirm = 'stop' then
    return screening_v2.whatsapp_natural_say(
      p_thread_id, case when v_thr.lane = 'lexy' then 'lexy_confirm_stop' else 'confirm_stop' end, p_now);
  end if;
  if v_k in ('stop', 'not_int', 'lx_stop', 'lx_not_int') then
    return screening_v2.whatsapp_natural_say(
      p_thread_id, case v_k when 'stop' then 'confirm_stop' when 'not_int' then 'confirm_no'
                            when 'lx_stop' then 'lexy_confirm_stop' else 'lexy_confirm_no' end, p_now);
  end if;
  if v_thr.lane = 'lexy' then
    return screening_v2.whatsapp_lexy_apply_action(p_thread_id, 'keep', 'button', p_now, false, false, p_now);
  end if;
  if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
  end if;
  if screening_v2.whatsapp_natural_rang_in(p_thread_id) then   -- N27: no question about a call nobody will make
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_none', p_now);
  end if;
  if v_k in ('book', 'times') and not coalesce((p_ask ->> 'old')::boolean, false) and screening_v2.whatsapp_book_on() then
    if v_k = 'book' then
      return screening_v2.whatsapp_book_ask(
        p_thread_id, screening_v2.whatsapp_book_slot(p_ask ->> 'slot'), coalesce(p_xpp, false), p_now);
    end if;
    return screening_v2.whatsapp_book_list(p_thread_id, '', coalesce(p_xpp, false), p_now);
  end if;
  if v_k = 'tomorrow' and not coalesce((p_ask ->> 'old')::boolean, false) then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'confirm_tomorrow', p_now);
  end if;
  -- N35: "Shall I call you now?" only when a call now can really go out; else what is true
  -- ▼ 0268 ask again
  -- also when no call comes by itself today, but one they ask for still can: the second of the day, or a waiting round
  v_code := screening_v2.whatsapp_natural_ack_code(p_thread_id, p_xpp, p_now);
  if v_code = 'tap_tomorrow' and screening_v2.phone_ist_window_open(p_now) and not screening_v2.whatsapp_warm_hold(p_now)
     and coalesce((select screening_v2.whatsapp_now_fits(e.id, p_now) from screening_v2.phone_engagements e
                    where e.application_link_id = v_thr.application_link_id
                    order by e.cycle_number desc, e.created_at desc, e.id desc limit 1), false) then
    v_code := 'nat_now';
  end if;
  if v_code in ('nat_ack', 'nat_now')
  -- ▲ 0268 ask again
     and screening_v2.whatsapp_tap_open(p_thread_id, p_now) then
    if not screening_v2.whatsapp_warm_hold(p_now) then
      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_now', p_now);
    end if;
    -- 0267: that answer stands right above, less than a minute old: not the same line twice
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = p_thread_id and m.reply_code = 'tap_soon' and m.status not in ('failed', 'skipped')
                  and m.created_at > p_now - interval '1 minute') then
      return 'none';
    end if;
    return screening_v2.whatsapp_natural_say(p_thread_id, 'tap_soon', p_now);
  end if;
  return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
end;
$$;

-- whatsapp_natural_not_stop: 0260's body
create or replace function screening_v2.whatsapp_natural_not_stop(
  p_thread_id uuid, p_source text, p_at timestamptz, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_eng    screening_v2.phone_engagements%rowtype;
  v_booked boolean;
  v_simple boolean;
  v_cold   boolean;
  v_used   boolean;
  v_day    timestamptz := screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                          + make_interval(mins => screening_v2.whatsapp_wait_minutes());
  v_done   text;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  -- N57, N65: every other call to the number waits for the next calling day too (whatsapp_natural_not_today)
  update screening_v2.whatsapp_threads set not_stop_at = p_now where id = p_thread_id;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not screening_v2.whatsapp_round_hidden(e.id)
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  v_booked := exists (select 1 from screening_v2.phone_appointments ap
                       where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed'));
  -- a call that is still to come and that "tomorrow" can move
  v_simple := not v_booked and v_eng.id is not null and v_eng.terminal_at is null
              and v_eng.state in ('pending_prereqs', 'eligible', 'awaiting_retry')
              -- ▼ 0268 ask not stop
              -- a typed "no" to the STOP question asks for no call: where none is planned, none is announced
              and (p_source = 'button' or not screening_v2.whatsapp_round_waiting(v_eng.id));
              -- ▲ 0268 ask not stop
  v_cold := v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes';
  v_used := coalesce(v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2, false);
  if v_simple and not v_cold and not v_used then
    v_done := screening_v2.whatsapp_apply_action(p_thread_id, 'later', p_source, p_at, p_paused, p_chat, p_now);
    update screening_v2.whatsapp_threads
       set deferrals = case when v_thr.deferral_cycle = v_eng.cycle_number then v_thr.deferrals else 0 end
     where id = p_thread_id and deferral_cycle = v_eng.cycle_number;
    return v_done;
  end if;
  update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
   where id = p_thread_id and pending_confirm = 'stop';
  if v_simple and (not v_cold or screening_v2.phone_engagement_reached_dials(v_eng.id) > 0) then
    update screening_v2.whatsapp_threads
       set deferred_until = case when deferral_cycle = v_eng.cycle_number then greatest(deferred_until, v_day) else v_day end,
           deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals else 0 end,
           deferral_cycle = v_eng.cycle_number
     where id = p_thread_id;
  end if;
  return screening_v2.whatsapp_natural_say(p_thread_id, case when v_simple and not v_cold then 'tomorrow' else 'nat_still' end, p_now);
end;
$$;

-- whatsapp_natural_now_said: 0261's body
create or replace function screening_v2.whatsapp_natural_now_said(p_thread_id uuid, p_code text, p_but uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_code <> 'tap_calling' and coalesce(
           (array_agg(m.reply_code order by m.created_at desc, m.id desc))[1] = p_code or count(*) filter (where m.reply_code = p_code) >= 3, false)
    from screening_v2.whatsapp_messages m
   where m.thread_id = p_thread_id and m.purpose = 'reply' and m.id is distinct from p_but and m.status not in ('failed', 'skipped')
     and m.reply_code not in ('chat', 'chat_tap', 'staff', 'handoff')
     -- ▼ 0268 ask said
     -- a round the chat opened starts afresh: its call waits for its own words, so they are never dropped as a repeat
     and m.created_at >= coalesce((
           select case when screening_v2.whatsapp_own_round(e.id) then e.created_at end
             from screening_v2.whatsapp_threads t
             join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
            where t.id = p_thread_id
            order by e.cycle_number desc, e.created_at desc, e.id desc limit 1), '-infinity'::timestamptz)
     -- ▲ 0268 ask said
     and screening_v2.phone_ist_date(m.created_at) = screening_v2.phone_ist_date(p_now);
$$;

-- whatsapp_natural_team_call: 0261's body
create or replace function screening_v2.whatsapp_natural_team_call(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_appointments ap
     where ap.status in ('scheduled', 'confirmed') and ap.source is distinct from 'candidate_whatsapp'
       and ap.engagement_id = (select e.id from screening_v2.phone_engagements e
                                 join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                                where t.id = p_thread_id
                                and not screening_v2.whatsapp_round_hidden(e.id)
                                order by e.cycle_number desc, e.created_at desc, e.id desc limit 1));
$$;

-- whatsapp_natural_offer: 0261's body
create or replace function screening_v2.whatsapp_natural_offer(
  p_thread_id uuid, p_from timestamptz, p_to timestamptz, p_hold timestamptz, p_xpp boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_xpp  boolean := coalesce(p_xpp, false);
  v_own  timestamptz;
  v_free timestamptz[];
  v_n    integer;
  v_code text;
  v_step integer;
begin
  select ap.starts_at into v_own
    from screening_v2.whatsapp_threads t
    join lateral (select e.id from screening_v2.phone_engagements e
                   where e.application_link_id = t.application_link_id
                   and not screening_v2.whatsapp_round_hidden(e.id)
                   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) e on true
    join screening_v2.phone_appointments ap on ap.engagement_id = e.id
   where t.id = p_thread_id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  -- the booked time already fits what they say
  if v_own >= p_from and v_own < p_to then
    perform screening_v2.whatsapp_book_answer(p_thread_id, 'have', v_own, 'ask', v_xpp, p_now);
    return 'when_have';
  end if;
  foreach v_step in array array[30, 15] loop
    select array_agg(x.s order by x.s) into v_free
      from (select p_from as s
            union
            select g from generate_series(date_trunc('hour', p_from), p_to, make_interval(mins => v_step)) as g) x
     where x.s >= p_from and x.s < p_to
       and screening_v2.whatsapp_book_check(p_thread_id, x.s, v_xpp, p_now) = 'ok';
    exit when v_free is not null;
  end loop;
  v_n := coalesce(cardinality(v_free), 0);
  if v_n = 0 then
    -- why not at all (closed, a slot booked on a call, the phone is ringing ...): the answers of booking; else the list
    v_code := screening_v2.whatsapp_book_check(p_thread_id, screening_v2.whatsapp_ist_at(p_now, 1, time '11:00'), v_xpp, p_now);
    if v_code in ('closed', 'stop_pending', 'in_call', 'taken', 'none') then
      perform screening_v2.whatsapp_book_answer(p_thread_id, v_code, null, 'ask', v_xpp, p_now);
      return 'when_' || v_code;
    end if;
    perform screening_v2.whatsapp_book_list(p_thread_id, 'x', v_xpp, p_now);
    return 'when_list';
  end if;
  if v_n = 1 and p_hold is null then
    return screening_v2.whatsapp_book_ask(p_thread_id, v_free[1], v_xpp, p_now);
  end if;
  v_code := case when p_hold is not null then 'bkopth_' || screening_v2.whatsapp_natural_slot_code(p_hold, p_now) || '_'
                 when v_own is not null then 'bkoptm_' || screening_v2.whatsapp_natural_slot_code(v_own, p_now) || '_'
                 else 'bkopt_' end
            || to_char(screening_v2.phone_ist_date(p_now), 'YYYYMMDD') || '_'
            || screening_v2.whatsapp_natural_slot_code(v_free[1], p_now);
  if v_n >= 3 then
    v_code := v_code || '_' || screening_v2.whatsapp_natural_slot_code(v_free[(v_n + 1) / 2], p_now);
  end if;
  if v_n >= 2 then
    v_code := v_code || '_' || screening_v2.whatsapp_natural_slot_code(v_free[v_n], p_now);
  end if;
  perform screening_v2.whatsapp_book_say(p_thread_id, v_code, p_now);
  return 'when_offer';
end;
$$;

-- whatsapp_natural_hold_until: 0261's body
create or replace function screening_v2.whatsapp_natural_hold_until(
  p_thread_id uuid, p_until timestamptz, p_keep boolean, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_id    uuid;
  v_t     screening_v2.whatsapp_threads%rowtype;
  v_e     screening_v2.phone_engagements%rowtype;
  v_until timestamptz;
  v_held  boolean := false;
begin
  if p_until is null or p_now is null or p_until <= p_now
     or screening_v2.phone_ist_date(p_until) > screening_v2.phone_ist_date(p_now) + 7 then   -- days, not hours (N103)
    return false;
  end if;
  for v_id in
    select t.id from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = (select x.recipient_sha256 from screening_v2.whatsapp_threads x where x.id = p_thread_id)
       and t.lane in ('warm', 'cold') and t.opted_out_at is null and t.closed_reason is null
     order by t.id
       for update skip locked
  loop
    select * into v_t from screening_v2.whatsapp_threads where id = v_id;
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_t.application_link_id::text));
    perform 1 from screening_v2.ashby_application_links where id = v_t.application_link_id for update;
    select e.* into v_e from screening_v2.phone_engagements e
     where e.application_link_id = v_t.application_link_id
     and not screening_v2.whatsapp_round_hidden(e.id)
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1
       for update;
    -- today's rule of "Call me tomorrow", and no booking: a booked call is never touched
    continue when v_e.id is null or v_e.terminal_at is not null
      or v_e.state not in ('pending_prereqs', 'eligible', 'awaiting_retry')
      or v_t.answer is not distinct from 'no'
      or (v_t.lane = 'cold' and v_t.answer is distinct from 'yes'
          and screening_v2.phone_engagement_reached_dials(v_e.id) = 0)
      or exists (select 1 from screening_v2.phone_appointments ap
                  where ap.engagement_id = v_e.id and ap.status in ('scheduled', 'confirmed'));
    v_until := p_until;
    if v_t.deferral_cycle = v_e.cycle_number and v_t.deferred_until > p_until
       and (coalesce(p_keep, false) or v_t.times_hold_until is distinct from v_t.deferred_until) then
      v_until := v_t.deferred_until;
    end if;
    update screening_v2.whatsapp_threads
       set times_hold_until = case when v_until = p_until then p_until else times_hold_until end,
           deferred_until = v_until,
           deferrals = case when deferral_cycle = v_e.cycle_number then deferrals else 0 end,
           deferral_cycle = v_e.cycle_number,
           -- N63: an earlier "Call me now" that has not been dialled is over: their newer word is a later time. No "I'll
           -- call you soon" and no "I couldn't call you" for it. It stays the ask it was in every other rule.
           tap_outcome = case when tap_outcome = 'stamped' and screening_v2.whatsapp_tap_honoured(v_e.id, p_now)
                              then 'soon' else tap_outcome end,
           updated_at = p_now
     where id = v_id;
    v_held := true;
  end loop;
  return v_held;
end;
$$;

-- whatsapp_natural_settle_held: 0260's body
create or replace function screening_v2.whatsapp_natural_settle_held(p_now timestamptz, p_off boolean)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  r         record;
  v_n       integer := 0;
  v_reached boolean;
  v_wrote   boolean;
  v_keep    boolean;
  v_later   text;
begin
  if p_off then
    -- going off, a busy row is waited for, never skipped (in id order, as everywhere)
    perform 1 from screening_v2.whatsapp_threads t
     where t.lane in ('cold', 'warm') and t.pending_confirm = 'no' order by t.id for update;
  end if;
  for r in
    select t.id, t.lane, t.application_link_id, t.recipient_sha256, t.answer, t.pending_confirm_at from screening_v2.whatsapp_threads t
     where t.lane in ('cold', 'warm') and t.pending_confirm = 'no'
       and (p_off or (t.pending_confirm_at <= p_now - make_interval(hours => screening_v2.whatsapp_question_hours(), mins => -5)
                      and t.confirm_team_at is distinct from t.pending_confirm_at))
       and exists (select 1 from screening_v2.whatsapp_messages m
                    where m.thread_id = t.id and m.reply_code = 'confirm_no' and m.voice is not null
                      and m.created_at >= t.pending_confirm_at)
     order by t.id
     limit case when p_off then null else 50 end
     for update skip locked
  loop
    v_n := v_n + 1;
    v_keep := false;
    begin
      if screening_v2.whatsapp_natural_call_state(r.application_link_id) = 'live' then
        v_reached := coalesce((select screening_v2.phone_engagement_reached_dials(e.id) > 0 from screening_v2.phone_engagements e
                                where e.application_link_id = r.application_link_id
                                and not screening_v2.whatsapp_round_hidden(e.id)
                                order by e.cycle_number desc, e.created_at desc, e.id desc limit 1), false);
        v_wrote := exists (select 1 from screening_v2.whatsapp_threads o
                            where o.recipient_sha256 = r.recipient_sha256 and o.last_inbound_at > r.pending_confirm_at);
        v_later := (select screening_v2.whatsapp_natural_later_word(e.id, r.pending_confirm_at) from screening_v2.phone_engagements e
                     where e.application_link_id = r.application_link_id
                     and not screening_v2.whatsapp_round_hidden(e.id)
                     order by e.cycle_number desc, e.created_at desc, e.id desc limit 1);
        if v_later is not null then
          -- N53: overtaken, never a closing. With a booking the question stays (cancelled, it counts again), except for
          -- a cold one when the switch goes off: the rule of before knows no such question
          v_keep := v_later = 'booking' and (r.lane = 'warm' or not p_off);
        elsif r.lane = 'warm' then
          v_keep := true;
        elsif r.answer is not distinct from 'yes' and not v_wrote then
          perform screening_v2.whatsapp_apply_action(r.id, 'no', 'button', p_now, false, false, p_now);
          update screening_v2.whatsapp_threads set answer_source = 'text' where id = r.id and answer = 'no';
        else
          v_keep := r.answer is not distinct from 'yes' or v_reached;
        end if;
      end if;
      if not v_keep then
        update screening_v2.whatsapp_threads
           set pending_confirm = null, pending_confirm_at = null,
               needs_team = needs_team or (p_off and closed_reason is null)
         where id = r.id and pending_confirm = 'no';
      end if;
    exception when others then
      v_keep := true;
      v_reached := true;
    end;
    if v_keep and (r.lane = 'warm' or not p_off) then
      update screening_v2.whatsapp_threads
         set needs_team = needs_team or confirm_team_at is distinct from pending_confirm_at, confirm_team_at = pending_confirm_at
       where id = r.id;
    elsif v_keep then
      -- not callable by the rule of today and not closed: no answer; after a call that reached them only a stored "no"
      -- keeps the dialler away (their word was "no"; a later Yes is taken as today's late Yes)
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, needs_team = true,
             answer = case when v_reached then 'no' end, answer_at = case when v_reached then p_now end,
             answer_source = case when v_reached then 'text' end
       where id = r.id;
    end if;
  end loop;
  return v_n;
end;
$$;

-- whatsapp_natural_time_route: 0261's body
create or replace function screening_v2.whatsapp_natural_time_route(
  p_thread_id uuid, p_when jsonb, p_item jsonb, p_action text, p_mid text, p_at timestamptz,
  p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_call text;
  v_wish jsonb := jsonb_build_object('kind', 'when') || p_when;
  v_xpp  boolean := coalesce(p_item ->> 'book_xpp', '') = 'true';
  v_ask  text;
  v_held boolean;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null or v_thr.lane = 'lexy' then
    return null;
  end if;
  if p_when ->> 'bare' = 'true' and not (p_action = 'other' and screening_v2.whatsapp_natural_asked_time(v_thr.id, p_at, p_mid, p_now)) then
    return null;
  end if;
  -- "don't call me before 6" with a call booked for 5: the booking stays only when they move it, so the STOP question
  -- goes, as before (it takes the booking back)
  if p_item ->> 'class' = 'stop_maybe' and exists (
       select 1 from screening_v2.whatsapp_threads t
         join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
         join screening_v2.phone_appointments ap on ap.engagement_id = e.id
        where t.recipient_sha256 = v_thr.recipient_sha256 and ap.status in ('scheduled', 'confirmed')
          and ap.starts_at < screening_v2.whatsapp_book_slot(p_when ->> 'from')) then
    return case when p_action <> 'stop_maybe'
                then screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now) end;
  end if;
  v_call := screening_v2.whatsapp_natural_call_state(v_thr.application_link_id);
  if p_action in ('nat_role', 'nat_role_act', 'nat_chat') then
    v_held := screening_v2.whatsapp_natural_when_hold(v_thr.id, p_when, p_now);
    -- a STOP phrase is a time only when a call could be moved; else the STOP question, as before
    if not v_held and p_item ->> 'class' = 'stop_maybe' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if p_action <> 'nat_chat' and (v_held or p_when ->> 'k' <> 'ask') then
      return screening_v2.whatsapp_natural_ask_role(v_thr.id, true, v_wish, p_now);
    end if;
    return null;
  end if;
  -- a STOP phrase where no call is left to move: the STOP question, as before
  if p_action = 'stop_maybe' and (v_call <> 'live' or v_thr.closed_reason is not null or v_thr.pending_confirm = 'stop') then
    return null;
  end if;
  if v_call = 'done' then
    return case when p_when ->> 'k' = 'ask' then null else screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now) end;
  end if;
  v_held := screening_v2.whatsapp_natural_when_hold(v_thr.id, p_when, p_now);
  -- an open STOP question, here or on another application of the number, is answered first
  if v_thr.pending_confirm = 'stop' then
    return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
  end if;
  select screening_v2.whatsapp_natural_hold(e.id, p_now) ->> 'ask' into v_ask from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   and not screening_v2.whatsapp_round_hidden(e.id)
   order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
  if v_ask = 'stop' and v_call = 'live' then
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;
  -- a STOP phrase that moves no call and stands beside no booking: the STOP question, as before
  if p_item ->> 'class' = 'stop_maybe' and not v_held and not exists (
       select 1 from screening_v2.whatsapp_threads t
         join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id
         join screening_v2.phone_appointments ap on ap.engagement_id = e.id
        where t.recipient_sha256 = v_thr.recipient_sha256 and ap.status in ('scheduled', 'confirmed')) then
    return case when p_action <> 'stop_maybe'
                then screening_v2.whatsapp_apply_action(v_thr.id, 'stop_maybe', 'text', p_at, p_paused, p_chat, p_now) end;
  end if;
  -- part of a burst the chat is about to answer: it reads the time there
  if coalesce(p_chat, false) and not coalesce(p_paused, false) and v_thr.chat_pending_at is not null
     and exists (select 1 from screening_v2.whatsapp_chat_messages cm
                  where cm.thread_id = v_thr.id and cm.awaiting and cm.created_at > p_now - interval '24 hours') then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  if screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
    if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
      return 'kept';
    end if;
    return screening_v2.whatsapp_natural_ask_role(v_thr.id, true, v_wish, p_now);
  end if;
  return screening_v2.whatsapp_natural_when_time(v_thr.id, p_when, v_xpp, p_now);
end;
$$;

-- whatsapp_natural_wish: 0261's body
create or replace function screening_v2.whatsapp_natural_wish(
  p_thread_id uuid, p_wish jsonb, p_at timestamptz, p_xpp boolean, p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_kind text := p_wish ->> 'kind';
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  -- ▼ 0268 ask round
  -- A time or "tomorrow" kept until they said which application: that one's calls may be over.
  if v_kind is not null and v_thr.lane is distinct from 'lexy' and v_thr.pending_confirm is distinct from 'stop'
     and screening_v2.whatsapp_ask_round(p_thread_id, p_now) then
    select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  end if;
  -- ▲ 0268 ask round
  -- ▼ 0261 times wish
  if v_kind = 'when' and v_thr.lane is distinct from 'lexy' and screening_v2.whatsapp_natural_times_on()
     and screening_v2.whatsapp_book_on() then
    if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
      return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
    end if;
    if (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
         where e.application_link_id = v_thr.application_link_id
         and not screening_v2.whatsapp_round_hidden(e.id)
         order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) ->> 'ask' = 'stop' then
      return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_when_time(p_thread_id, p_wish, p_xpp, p_now);
  end if;
  -- ▲ 0261 times wish
  if v_thr.lane = 'lexy' or v_kind is null or v_kind not in ('at', 'refused', 'tomorrow')
     or (v_kind <> 'tomorrow' and not screening_v2.whatsapp_book_on()) then
    return null;
  end if;
  if screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) = 'done' then
    return screening_v2.whatsapp_natural_say(p_thread_id, 'nat_done', p_now);
  end if;
  if (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
       where e.application_link_id = v_thr.application_link_id
       and not screening_v2.whatsapp_round_hidden(e.id)
       order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) ->> 'ask' = 'stop' then
    return screening_v2.whatsapp_natural_ack(p_thread_id, p_xpp, p_now);
  end if;
  if screening_v2.whatsapp_natural_rang_in(p_thread_id) then   -- N27
    return screening_v2.whatsapp_natural_rang(p_thread_id, '{}'::jsonb, 'text', v_kind, p_at, p_xpp, p_paused, p_chat, p_now);
  end if;
  if v_kind = 'tomorrow' then
    return screening_v2.whatsapp_apply_action(p_thread_id, 'tomorrow', 'text', p_at, p_paused, p_chat, p_now);
  end if;
  return screening_v2.whatsapp_book_apply(
    p_thread_id, case v_kind when 'at' then 'book_ask' else 'book_refused' end,
    case v_kind when 'at' then p_wish ->> 'slot' else p_wish ->> 'why' end, 'text', p_at, coalesce(p_xpp, false), p_now);
end;
$$;

-- whatsapp_natural_route: 0261's body
create or replace function screening_v2.whatsapp_natural_route(
  p_thread_id uuid, p_item jsonb, p_kind text, p_action text, p_mid text, p_at timestamptz,
  p_paused boolean, p_chat boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_nat    jsonb := p_item -> 'nat';
  v_ans    text := v_nat ->> 'ans';
  v_plain  boolean := coalesce((v_nat ->> 'plain')::boolean, false);
  v_type   text := v_nat ->> 'mtype';
  v_xpp    boolean := coalesce(p_item ->> 'book_xpp', '') = 'true';
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_q      jsonb;
  v_k      text;
  v_fresh  boolean;
  v_said   boolean;
  v_call   text;
  v_lexy   boolean;
  v_open   boolean;
  v_over   boolean;
  v_done   text;
  v_code   text;
  v_held   boolean;
  v_rang   boolean;
  v_not    timestamptz;   -- their newest "no" to the STOP question, on any application of the number
  -- a time or "tomorrow" in this message, kept if we must ask which application it is about (N39)
  v_wish   jsonb := case when p_item -> 'book' ->> 'kind' in ('at', 'refused') then p_item -> 'book'
                         when p_item ->> 'class' = 'tomorrow' then '{"kind":"tomorrow"}'::jsonb end;
  -- ▼ 0261 times route declare
  v_when   jsonb := screening_v2.whatsapp_natural_time_of(p_item);
  -- ▲ 0261 times route declare
  -- ▼ 0268 ask route declare
  v_wait   boolean;
  -- ▲ 0268 ask route declare
begin
  -- ▼ 0261 times route
  if v_when is not null and p_action in ('other', 'stop_maybe', 'nat_role', 'nat_role_act', 'nat_chat') then
    v_done := screening_v2.whatsapp_natural_time_route(p_thread_id, v_when, p_item, p_action, p_mid, p_at, p_paused, p_chat, p_now);
    if v_done is not null then
      return v_done;
    end if;
  end if;
  if v_nat ->> 'soft' = 'true' and p_action = 'other' and p_kind = 'text' and v_ans is null then
    v_done := screening_v2.whatsapp_natural_soft(p_thread_id, p_paused, p_now);
    if v_done is not null then
      return v_done;
    end if;
  end if;
  -- ▲ 0261 times route
  if jsonb_typeof(v_nat) is distinct from 'object' or p_action in ('stop', 'stop_maybe') then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or v_thr.opted_out_at is not null then
    return null;
  end if;
  if p_action in ('nat_role', 'nat_role_act') then
    -- an ordinary message, a time or "tomorrow" waits for the choice and is answered after it; "yes", "call me" and
    -- the like are asked again there
    return screening_v2.whatsapp_natural_ask_role(
      p_thread_id, p_action = 'nat_role' or (v_ans is null and (coalesce(p_chat, false) or v_wish is not null)), v_wish, p_now);
  end if;
  if p_action = 'nat_chat' then
    return screening_v2.whatsapp_natural_chat(p_thread_id, p_at, p_paused, p_chat, p_now);
  end if;
  v_lexy := v_thr.lane = 'lexy';
  v_call := case when v_lexy then 'live' else screening_v2.whatsapp_natural_call_state(v_thr.application_link_id) end;

  -- N26: calls to this number wait for the answer to a STOP question asked on ANOTHER application
  v_rang := screening_v2.whatsapp_natural_rang_in(v_thr.id);
  -- ▼ 0268 ask route
  v_wait := not v_lexy and screening_v2.whatsapp_thread_waiting(v_thr.id);
  -- ▲ 0268 ask route
  v_held := not v_lexy and (v_call = 'live' or v_rang) and v_thr.pending_confirm is distinct from 'stop' and coalesce((
    select h ->> 'ask' = 'stop' from (
      select screening_v2.whatsapp_natural_hold(e.id, p_now) as h from screening_v2.phone_engagements e
       where e.application_link_id = v_thr.application_link_id
       and not screening_v2.whatsapp_round_hidden(e.id)
       order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) x), false);

  -- N25, N26, N30, N45: a wish for a call from BEFORE the open question (it arrives late) never frees the call
  -- N82: nor one from before their "no" to the STOP question (either bot asked it), however late we handle it
  select max(n.not_stop_at) into v_not from screening_v2.whatsapp_threads n where n.recipient_sha256 = v_thr.recipient_sha256;
  if ((v_thr.pending_confirm_at > p_at and (v_thr.pending_confirm = 'stop' or v_thr.pending_confirm = 'no')) or v_not > p_at)
     and not v_lexy and (p_action in ('now', 'tap_off', 'tomorrow') or (p_kind = 'button' and p_action = 'yes')
                         or (p_kind = 'button' and p_item ->> 'choice' in ('pick', 'at', 'times'))) then
    return 'stale';
  end if;
  -- N83: that "no" ended an earlier "Call me now": the next one is a new request, not the same one again
  if v_thr.tap_outcome = 'stamped' and v_thr.tap_outcome_at <= v_not then
    update screening_v2.whatsapp_threads set tap_outcome = 'soon' where id = v_thr.id;
    v_thr.tap_outcome := 'soon';
  end if;

  -- N36: the "Call me later" button of the open STOP question means what a typed "no" to it means
  if p_kind = 'button' and p_action = 'later' and v_thr.pending_confirm = 'stop' and not v_lexy then
    return screening_v2.whatsapp_natural_not_stop(v_thr.id, 'button', p_at, p_paused, p_chat, p_now);
  end if;
  -- N65: Lexy's button for it acts as before; calls to the number wait for the next calling day
  if p_kind = 'button' and v_lexy and p_action in ('later', 'keep') and v_thr.pending_confirm = 'stop' then
    update screening_v2.whatsapp_threads set not_stop_at = p_now where id = v_thr.id;
  end if;

  -- 1. buttons: new only after the screening call, while a question holds the call, and for a second Yes
  if p_kind = 'button' then
    if v_call = 'done' and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                            or p_item ->> 'choice' in ('pick', 'at', 'times', 'unbook')) then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    -- "Call me" in any form while the number is held: nothing is promised; the open question goes again. The tap
    -- still answers "Are you not interested?" here, and the team sees it.
    if v_held and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                   or p_item ->> 'choice' in ('pick', 'at', 'times')) then
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null
       where id = v_thr.id and pending_confirm_at <= p_at;
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    if p_action = 'tap_off' and v_thr.pending_confirm = 'stop' and not v_lexy then   -- N63
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    if v_rang and (p_action in ('yes', 'now', 'tap_off', 'tomorrow', 'later', 'keep')
                   or p_item ->> 'choice' in ('pick', 'at', 'times', 'unbook')) then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'button', p_action, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    -- N25: the first question's Yes tapped again answers "Are you not interested?" too (today it changes nothing)
    if p_action = 'yes' and v_thr.lane = 'cold' and v_thr.answer = 'yes' and v_thr.pending_confirm = 'no'
       and not screening_v2.whatsapp_tap_takes(v_thr.id, p_action, 'button', p_now) then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    return null;
  end if;

  -- 2. a voice note, a file, anything else we cannot read: one honest line per 60 seconds; the team sees it
  if p_kind in ('media', 'other') and v_type in ('voice', 'file', 'other') then
    v_code := case v_type when 'voice' then '[voice note]' when 'file' then '[file]' else '[a message that cannot be shown here]' end;
    if p_kind = 'media' then
      update screening_v2.whatsapp_chat_messages set body = v_code
       where body is null and id = (select cm.id from screening_v2.whatsapp_chat_messages cm
                                     where cm.thread_id = v_thr.id and cm.direction = 'in'
                                     order by cm.seq desc nulls last, cm.created_at desc limit 1);
    else
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr.id, 'in', 'media', v_code, p_at);
    end if;
    update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
      return 'kept';
    end if;
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.thread_id = v_thr.id and m.reply_code in ('nat_voice', 'nat_file', 'nat_other')
                  and m.status not in ('failed', 'skipped') and m.created_at > p_now - interval '60 seconds') then
      return 'nat_media_again';
    end if;
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_' || v_type, p_now);
  end if;
  if p_kind <> 'text' then
    return null;
  end if;

  -- N59: a filler alone ("hmm", "...") straight after an open question of ours: no reply, the question stands. A
  -- second one gets the question again; to a question of the chat, or which application, the chat answers it.
  if v_nat ->> 'filler' = 'true' and v_ans is null and not exists (
       select 1 from screening_v2.whatsapp_chat_messages cm
        where cm.thread_id = v_thr.id and cm.awaiting and cm.wish is null and cm.created_at > p_now - interval '24 hours') then
    v_q := screening_v2.whatsapp_natural_open_ask(v_thr.id, p_at, p_mid, p_now);
    if v_q ->> 'state' = 'fresh' then
      if not exists (
           select 1 from screening_v2.whatsapp_threads t
             join screening_v2.whatsapp_inbound_receipts x on x.thread_id = t.id
             join screening_v2.whatsapp_messages m on m.id = (v_q ->> 'id')::uuid
            where t.recipient_sha256 = v_thr.recipient_sha256 and x.class = 'filler' and x.received_at > m.created_at
              and x.provider_sha256 is distinct from p_mid) then
        update screening_v2.whatsapp_inbound_receipts set class = 'filler' where provider_sha256 = p_mid;
        return 'nat_quiet';
      end if;
      if v_q ->> 'kind' not in ('chat_q', 'role', 'lx_first') then
        return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
      end if;
    end if;
  end if;

  -- 3. words that ask for nothing here: the chat, as before
  if v_ans is null and p_action = 'other' and coalesce(p_item -> 'book' ->> 'kind', '') not in ('at', 'refused') then
    return null;
  end if;
  -- ▼ 0261 times route quiet
  -- "call me at 6 pm" while a colleague holds the chat: they answer, nobody asks "shall I call you at 6?", and a due call
  -- does not ring before 6 all the same (N112)
  if v_ans is null and p_action in ('other', 'yes') and coalesce(p_item ->> 'tap', '') <> 'true'
     and p_item -> 'book' ->> 'kind' = 'at' and v_thr.staff_quiet_until > p_now and not v_lexy and v_call = 'live'
     and screening_v2.whatsapp_natural_times_on() and screening_v2.whatsapp_book_on() then
    perform screening_v2.whatsapp_natural_when_hold(
      v_thr.id, jsonb_build_object('k', 'at', 'slot', p_item -> 'book' ->> 'slot'), p_now);
  end if;
  -- ▲ 0261 times route quiet
  -- 4. messages are waiting for an answer: only a STOP acts; everything else is part of the same burst
  if coalesce(p_chat, false) and not coalesce(p_paused, false)
     and (v_thr.chat_pending_at is not null
          or (v_lexy and exists (select 1 from screening_v2.whatsapp_lexy_invites i
                                  where i.thread_id = v_thr.id and i.chat_pending_at is not null)))
     and exists (select 1 from screening_v2.whatsapp_chat_messages cm
                  where cm.thread_id = v_thr.id and cm.awaiting and cm.created_at > p_now - interval '24 hours') then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  -- 5. a time, "tomorrow" or "call me now" keeps its own path, except after the screening call
  if v_ans is null or p_action in ('now', 'tomorrow') then
    if v_call = 'done' and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                            or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    if v_held and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                   or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
    end if;
    -- N31: like a yes or a no, it is not acted on when the newest message on their phone is about another application
    if (p_action in ('now', 'tomorrow', 'yes', 'tap_off') or coalesce(p_item -> 'book' ->> 'kind', '') in ('at', 'refused'))
       and screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
      if coalesce(p_paused, false) or v_thr.staff_quiet_until > p_now then
        update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
         where id = v_thr.id;
        return 'kept';
      end if;
      return screening_v2.whatsapp_natural_ask_role(
        v_thr.id, v_ans is null and (coalesce(p_chat, false) or v_wish is not null), v_wish, p_now);
    end if;
    if v_rang and (p_action in ('now', 'tomorrow', 'yes', 'tap_off')
                   or p_item -> 'book' ->> 'kind' in ('at', 'refused')) then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'text', p_action, p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    return null;
  end if;

  v_q := screening_v2.whatsapp_natural_open_ask(v_thr.id, p_at, p_mid, p_now);
  v_k := v_q ->> 'kind';
  v_fresh := v_q ->> 'state' = 'fresh';
  v_said := coalesce((v_q ->> 'said')::boolean, false);
  -- a confirmation nobody answered is still open whatever was said after it
  if not v_fresh and v_thr.pending_confirm in ('stop', 'no') then
    v_k := case when v_lexy then 'lx_' else '' end || case v_thr.pending_confirm when 'stop' then 'stop' else 'not_int' end;
    v_q := v_q || jsonb_build_object('kind', v_k);
    v_said := false;
  end if;
  -- N41: a "yes" after the screening is no closing word to what we said before that call; nor from somebody whose calls
  -- are over and who rang in (N27)
  -- ▼ 0268 ask said
  -- nor from somebody whose last round is over: a yes now is an answer to us, not a closing word to that call
  if v_said and v_ans = 'yes' and (v_call = 'done' or v_rang or v_wait) and (v_q ->> 'said_at')::timestamptz < (
       select e.terminal_at from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not screening_v2.whatsapp_round_hidden(e.id) and (e.terminal_at is not null or not v_wait)
  -- ▲ 0268 ask said
        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) then
    v_said := false;
  end if;

  -- N53: a booking or a cycle made since is the later word: no answer typed now belongs to that old question. N66: but
  -- while that question is still the newest message on their phone, "yes", "haan" and "ok" are about it, never about the
  -- call: it is asked again (a new time, so it holds). A thumbs up repeats it, as every fresh question.
  if v_k = 'not_int' and not (v_fresh and v_ans = 'thumb') and v_thr.pending_confirm = 'no' and v_call = 'live' and (
       select screening_v2.whatsapp_natural_later_word(e.id, v_thr.pending_confirm_at) from screening_v2.phone_engagements e
        where e.application_link_id = v_thr.application_link_id
        and not screening_v2.whatsapp_round_hidden(e.id)
        order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) is not null then
    if v_fresh and v_ans in ('yes', 'ok') then
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    v_k := null; v_fresh := false;
    v_q := v_q || '{"kind":null,"state":"none"}'::jsonb;
  end if;

  -- 6. "Do you want us to stop all calls and messages to this number?" A yes that speaks of a call ("yes call", "yes
  -- you can") is no yes to that: it goes again (N56)
  if v_k in ('stop', 'lx_stop') and v_ans <> 'thumb' then
    if v_fresh and v_ans = 'yes' and coalesce(v_nat ->> 'call', '') <> 'true' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'stop', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_fresh and v_ans = 'no' then
      if v_lexy then
        update screening_v2.whatsapp_threads set not_stop_at = p_now where id = v_thr.id;   -- N65
        return screening_v2.whatsapp_apply_action(v_thr.id, 'later', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_not_stop(v_thr.id, 'text', p_at, p_paused, p_chat, p_now);   -- N36
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- 7. a colleague holds the chat: only an answer to our own fresh question acts
  if v_thr.staff_quiet_until > p_now and not v_fresh then
    update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    return 'kept';
  end if;

  -- 8. the newest message on their phone is about another application: ask which one
  if v_ans <> 'thumb' and screening_v2.whatsapp_natural_elsewhere(v_thr.id, p_now) then
    return screening_v2.whatsapp_natural_ask_role(v_thr.id, false, null, p_now);
  end if;

  -- 9. thumbs up
  if v_ans = 'thumb' then
    if v_said then
      return 'nat_quiet';
    end if;
    return coalesce(screening_v2.whatsapp_natural_thumb(v_thr.id, v_q, v_xpp, p_now),
                    screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now));
  end if;

  -- 10. "Are you not interested in this role?" closes only on a plain yes or on words that say so
  if v_k in ('not_int', 'lx_not_int') then
    -- ▼ 0261 times hinglish yes
    -- N50: the Hinglish question asks "shall I close it?": any yes to it closes. The English one ("Are you not
    -- interested?") needs the plain words, and Lexy's question stays English.
    v_plain := v_plain or (not v_lexy and coalesce(v_q ->> 'voice' = 'hi', false));
    -- ▲ 0261 times hinglish yes
    if v_fresh and (v_ans = 'not_int' or (v_ans = 'yes' and v_plain)) then
      v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'button', p_at, p_paused, p_chat, p_now);
      -- ▼ 0261 times no kept
      -- N112: they had said no before (then a press or a booking freed the call): the call is off again, and they are told
      if v_done = 'no_again' and not v_lexy then
        perform screening_v2.whatsapp_natural_no_kept(v_thr.id, p_at, p_now);
        return screening_v2.whatsapp_natural_say(v_thr.id, 'not_interested', p_now);
      end if;
      -- ▲ 0261 times no kept
      if not v_lexy then
        update screening_v2.whatsapp_threads set answer_source = 'confirm'
         where id = v_thr.id and v_done = 'no' and answer = 'no';
      end if;
      return v_done;
    end if;
    if v_fresh and v_ans in ('no', 'want') then
      if v_lexy then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'keep', 'button', p_at, p_paused, p_chat, p_now);
      end if;
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id and pending_confirm = 'no';
      return screening_v2.whatsapp_natural_say(
        v_thr.id, case when v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null
                            and v_call = 'live' then 'nat_call' else 'nat_still' end, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- N26: a yes to a call cannot be kept while the number is held: the open STOP question goes again
  if v_held and v_ans in ('yes', 'ok', 'want') and not v_said and not (v_fresh and v_k = 'chat_q') then
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;

  -- 11. Lexy: the rest is hers already; a "no" to "anything else?" simply ends, a closing "ok" gets no reply
  if v_lexy then
    if v_k = 'chat_q' and v_fresh then
      if v_ans = 'no' then
        if (v_q ->> 'else')::boolean then
          return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_bye', p_now);
        end if;
        return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
      end if;
      if v_ans <> 'not_int' then
        return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
      end if;
    end if;
    if v_said and ((v_ans = 'ok' and v_q ->> 'newest_code' <> 'lexy_link')
                   or v_q ->> 'newest_code' in ('nat_bye', 'nat_still', 'lexy_not_interested')) and v_ans <> 'want' then
      return 'nat_quiet';
    end if;
    if v_ans = 'want' and p_action <> 'yes' then
      return null;                       -- "call me" is a question for her chat, as before
    end if;
    v_done := screening_v2.whatsapp_apply_action(
      v_thr.id, case when v_ans in ('no', 'not_int') then 'no' else 'yes' end, 'text', p_at, p_paused, p_chat, p_now);
    perform screening_v2.whatsapp_natural_after(v_thr.id, v_done, p_now);
    return v_done;
  end if;

  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null and v_call = 'live';
  v_over := v_call <> 'live' or v_thr.closed_reason is not null or v_thr.answer is not distinct from 'no';

  -- ▼ 0261 times no freed
  -- N128: "We won't call you", then our team booked it again: the call goes out, so this "no" is no closing word (14)
  if v_said and v_ans = 'no' and v_q ->> 'newest_code' in ('nat_none', 'not_interested') and v_call = 'live'
     and screening_v2.whatsapp_natural_freed(v_thr.id) then
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;
  -- ▲ 0261 times no freed
  -- 12. after our own confirmation a closing word gets no reply, as between people
  if v_said and (v_ans = 'ok' or (v_ans = 'yes' and not v_open)
                 or (v_ans = 'no' and v_q ->> 'newest_code' in ('nat_bye', 'nat_still', 'nat_done', 'nat_none', 'not_interested'))) then
    return 'nat_quiet';
  end if;

  -- 13. the chat's own question: a "yes" to it is for the chat
  if v_k = 'chat_q' and v_fresh then
    if v_ans = 'yes' then
      return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'no' and (v_q ->> 'else')::boolean then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_bye', p_now);
    end if;
    v_k := null;
  end if;

  -- 14. the call is over, or the application is closed
  if v_over then
    if v_ans in ('no', 'not_int') then
      if v_thr.answer is not distinct from 'no' or v_thr.closed_reason = 'whatsapp_not_interested' then
        -- ▼ 0261 times no again
        -- N112: they said no, and a later press or booking freed the call: it can go out again, so this no is asked about
        -- (the question holds every call). Else there is nothing to say.
        if v_call = 'live' and exists (
             select 1 from screening_v2.phone_engagements e
              where e.application_link_id = v_thr.application_link_id and e.terminal_at is null
                and not screening_v2.whatsapp_said_no(e.id) and not (e.inbound_only and e.terminal_at is null)) then
          return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
        end if;
        -- ▲ 0261 times no again
        return 'nat_quiet';
      end if;
      if v_ans = 'not_int' and p_action = 'no' and v_thr.lane = 'cold' then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    if v_call = 'done' then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_done', p_now);
    end if;
    if v_rang and v_ans in ('yes', 'want') then
      return screening_v2.whatsapp_natural_rang(v_thr.id, p_item, 'text', 'yes', p_at, v_xpp, p_paused, p_chat, p_now);
    end if;
    if v_thr.lane = 'cold' and v_ans in ('yes', 'want') and v_thr.answer is distinct from 'yes' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);  -- a late yes
    end if;
    -- ▼ 0261 times booked again
    -- N128: our team booked it again after their "no": "I can't call you" would not be true
    if v_call = 'live' and screening_v2.whatsapp_natural_team_call(v_thr.id) and screening_v2.whatsapp_natural_freed(v_thr.id) then
      return screening_v2.whatsapp_natural_say(v_thr.id, 'tap_booked', p_now);
    end if;
    -- ▲ 0261 times booked again
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_none', p_now);
  end if;

  -- 15. words that say not interested, with no confirmation open: as before (cold closes, warm asks). Only the words
  -- of before close (p_action `no`); the new short ones are asked first (N55), here and in 14 and 16
  if v_ans = 'not_int' then
    if v_thr.lane = 'cold' and p_action = 'no' then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;

  -- 16. a cold question not answered yet: consent only for a call they were just asked about, or asked for
  if v_open and v_k is distinct from 'book' and v_k is distinct from 'times' then
    if v_ans in ('yes', 'ok') and v_fresh and v_k in ('cold_first', 'call_cold') then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'want' and coalesce((v_q ->> 'newest_here')::boolean, false) then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'yes', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    if v_ans = 'no' then
      if v_fresh and v_k = 'cold_first' and p_action = 'no' then
        return screening_v2.whatsapp_apply_action(v_thr.id, 'no', 'text', p_at, p_paused, p_chat, p_now);
      end if;
      return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
    end if;
    return screening_v2.whatsapp_natural_say(v_thr.id, 'nat_call', p_now);
  end if;

  -- 17. an answer to a fresh question
  if v_fresh and v_k = 'book' then
    if not screening_v2.whatsapp_book_on() then
      return screening_v2.whatsapp_book_apply(v_thr.id, 'book_off', null, 'text', p_at, v_xpp, p_now);
    end if;
    if v_ans in ('yes', 'ok') then
      v_done := screening_v2.whatsapp_book_apply(v_thr.id, 'book_take', v_q ->> 'slot', 'text', p_at, v_xpp, p_now);
      update screening_v2.whatsapp_threads set answer_source = 'text'
       where id = v_thr.id and v_thr.answer is null and answer = 'yes' and v_done in ('book_take_ok', 'book_take_moved');
      if v_done = 'book_take_again' then
        perform screening_v2.whatsapp_natural_say(v_thr.id, 'bkhave_' || (v_q ->> 'slot'), p_now);
      elsif v_done = 'book_take_stale' then
        return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
      end if;
      return v_done;
    end if;
    if v_ans = 'no' then
      return screening_v2.whatsapp_book_apply(v_thr.id, 'book_decline', null, 'text', p_at, v_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;
  if v_fresh and v_k = 'times' then
    if v_ans = 'no' then
      return screening_v2.whatsapp_natural_when(v_thr.id, false, v_xpp, p_now);
    end if;
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;
  if v_fresh and v_k in ('call', 'tap_notice') then
    if v_ans = 'no' then
      return screening_v2.whatsapp_natural_when(v_thr.id, true, v_xpp, p_now);
    end if;
    -- "I am interested" to the notice, with no word for a call (the API marks those `call_ask`): we ask (N38)
    -- ▼ 0268 ask notice: a plain "ok" to "Would a quick call now work for you?" is a yes to that call
    if v_k = 'tap_notice' and v_ans = 'want' and coalesce(p_item ->> 'call_ask', '') <> 'true' then
    -- ▲ 0268 ask notice
      return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
    end if;
    if screening_v2.whatsapp_tap_on() then
      v_done := screening_v2.whatsapp_apply_action(v_thr.id, 'now', 'text', p_at, p_paused, p_chat, p_now);
      -- an answer of the press that has no words yet is never met with silence
      if v_done not in ('tap_stamped', 'tap_soon', 'tap_out_of_hours', 'tap_tomorrow', 'tap_booked', 'tap_closed',
                        'tap_in_call') then
        perform screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
      end if;
      return v_done;
    end if;
    -- a yes to a call, with "Call me now" switched off: it also answers "Are you not interested?" (as a tap does)
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id and pending_confirm = 'no';
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;
  if v_fresh and v_k = 'tomorrow' then
    if v_ans in ('yes', 'ok') then
      return screening_v2.whatsapp_apply_action(v_thr.id, 'tomorrow', 'text', p_at, p_paused, p_chat, p_now);
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id and pending_confirm = 'tomorrow';
    return screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  end if;

  -- 18. a question something came after: ask it again
  if v_q ->> 'state' = 'stale' and v_k in ('book', 'times', 'call', 'tap_notice', 'tomorrow') then
    return screening_v2.whatsapp_natural_again(v_thr.id, v_q, v_xpp, p_now);
  end if;

  -- 19. no question open: the call is planned
  if v_ans = 'no' then
    return screening_v2.whatsapp_natural_ask_no(v_thr.id, p_at, p_now);
  end if;
  -- ▼ 0268 ask want
  -- "can you call me" when no call can go out this minute (night, a halt, both calls of the day used): it is their request,
  -- so they are told when we call, and that call is planned
  if v_wait and v_ans = 'want' and coalesce(p_item ->> 'call_ask', '') = 'true' and screening_v2.whatsapp_tap_on()
     and screening_v2.whatsapp_natural_ack_code(v_thr.id, v_xpp, p_now) is not distinct from 'nat_when' then
    return screening_v2.whatsapp_apply_action(v_thr.id, 'now', 'text', p_at, p_paused, p_chat, p_now);
  end if;
  -- ▲ 0268 ask want
  if v_ans = 'want' then
    return screening_v2.whatsapp_natural_again(v_thr.id, null, v_xpp, p_now);
  end if;
  v_done := screening_v2.whatsapp_natural_ack(v_thr.id, v_xpp, p_now);
  if v_done = 'nat_quiet' and v_ans = 'yes' and screening_v2.whatsapp_natural_ack_code(v_thr.id, v_xpp, p_now) is not null then
    return screening_v2.whatsapp_natural_chat(v_thr.id, p_at, p_paused, p_chat, p_now);
  end if;
  return v_done;
end;
$$;

-- whatsapp_natural_claim: 0261's body
create or replace function screening_v2.whatsapp_natural_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_res   jsonb;
  v_items jsonb := '[]'::jsonb;
  v_ids   uuid[];
  v_item  jsonb;
  v_id    uuid;
  v_call  text;
  v_q     jsonb;
  -- ▼ 0268 ask claim declare
  v_new   uuid;
  v_ask   boolean;
  v_first boolean;
  -- ▲ 0268 ask claim declare
begin
  if p_now is null or not isfinite(p_now) or not screening_v2.whatsapp_natural_on() then
    return screening_v2.whatsapp_chat_claim(p_now, p_limit, p_daily_turns);
  end if;
  -- the rows today's claim is about to take (same order, same limit), locked here first
  select array_agg(x.id) into v_ids from (
    select w.id from screening_v2.whatsapp_threads w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit greatest(1, least(coalesce(p_limit, 5), 20))
     for update skip locked) x;
  -- they tapped Not interested while their message waited: no answer after it, the team sees it
  update screening_v2.whatsapp_threads
     set chat_pending_at = null, chat_lease_until = null, needs_team = true
   where id = any (v_ids) and closed_reason = 'whatsapp_not_interested' and closed_at >= chat_pending_at;
  -- N40: a queued message with no lease was not marked by us: marks still standing there were answered on another path
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_threads t
   where t.id = any (v_ids) and t.chat_lease_until is null and cm.thread_id = t.id and cm.awaiting and cm.wish is null;
  v_res := screening_v2.whatsapp_chat_claim(p_now, p_limit, p_daily_turns);
  for v_item in select * from jsonb_array_elements(coalesce(v_res -> 'items', '[]'::jsonb)) loop
    v_id := (v_item ->> 'thread_id')::uuid;
    update screening_v2.whatsapp_threads t
       set chat_claimed_at = p_now,
           chat_claim_seq = (select max(cm.seq) from screening_v2.whatsapp_chat_messages cm
                              where cm.thread_id = t.id and cm.awaiting)
     where t.id = v_id;
    select screening_v2.whatsapp_natural_call_state(t.application_link_id) into v_call
      from screening_v2.whatsapp_threads t where t.id = v_id;
    -- while a question of ours holds the call, the model may not promise one (N25, N26)
    if v_call = 'live' and (select screening_v2.whatsapp_natural_hold(e.id, p_now) from screening_v2.phone_engagements e
                              join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                             where t.id = v_id
                             and not screening_v2.whatsapp_round_hidden(e.id)
                             order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) is not null then
      v_call := 'held';
    end if;
    -- N63: their "Call me now" still stands, so a call is planned, also on a cycle no notice was sent for (they rang in,
    -- 0257): the model is told so, not "No call is planned"
    if v_call = 'live' and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes')
       and (select screening_v2.whatsapp_tap_honoured(t.tap_engagement_id, p_now) from screening_v2.whatsapp_threads t where t.id = v_id) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▼ 0261 times claim planned
    -- N98: the ten minutes of the press are over, but the cycle it opened still has a call to come (a halt, a long queue,
    -- the night): the model is told so
    if v_call = 'live' and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes') and exists (
         select 1 from screening_v2.whatsapp_threads t
           join screening_v2.phone_engagements e on e.id = t.tap_engagement_id and e.application_link_id = t.application_link_id
          where t.id = v_id and t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow')
            and t.closed_reason is null and t.answer is distinct from 'no'
            and not e.inbound_only and e.terminal_at is null
            and not exists (select 1 from screening_v2.phone_engagements n
                             where n.application_link_id = e.application_link_id and n.cycle_number > e.cycle_number)) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▲ 0261 times claim planned
    -- ▼ 0268 ask claim
    -- a waiting round: no call is planned, but they can have one if they ask. Once they asked, it is planned
    select e.id into v_new from screening_v2.phone_engagements e
      join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
     where t.id = v_id order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
    -- (a cold application that never said Yes: its first question is still the one to answer, as on any open round)
    v_first := exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_id and t.lane = 'cold' and t.answer is null);
    v_ask := v_call = 'live' and not v_first and screening_v2.whatsapp_round_waiting(v_new);
    if v_call = 'live' and not v_ask and not v_first and v_item ->> 'state' not in ('notice_sent', 'deferred', 'yes')
       and screening_v2.whatsapp_own_round(v_new) then
      v_item := v_item || jsonb_build_object('state', case when v_item ->> 'lane' = 'cold' then 'yes' else 'notice_sent' end);
    end if;
    -- ▲ 0268 ask claim
    -- "Shall I call you on <day> at <time>?" is still open: an answer that settles nothing asks it again (N44)
    v_q := screening_v2.whatsapp_natural_open_ask(v_id, p_now, null, p_now);
    -- ▼ 0261 times claim
    -- the chat may read everyday times; and the one true line about the hold they asked for (N16)
    if screening_v2.whatsapp_natural_times_on() then
      v_item := v_item || jsonb_build_object('times', true, 'not_before', (
        select to_char(t.deferred_until at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI')
          from screening_v2.whatsapp_threads t
         where t.id = v_id and v_call = 'live' and t.deferred_until > p_now and t.times_hold_until = t.deferred_until
           and t.deferral_cycle = (select e.cycle_number from screening_v2.phone_engagements e
                                    where e.application_link_id = t.application_link_id
                                    and not screening_v2.whatsapp_round_hidden(e.id)
                                    order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)));
    end if;
    -- ▲ 0261 times claim
    v_items := v_items || jsonb_build_array(v_item || jsonb_build_object(
      'natural', true,
      -- ▼ 0261 times hinglish claim
      'hinglish', screening_v2.whatsapp_natural_hinglish_on(),
      -- ▲ 0261 times hinglish claim
      -- ▼ 0268 ask call
      -- an API of before 0268 reads `ended` alone: she offers nothing, as then
      'call', case when v_ask then 'ended' else v_call end, 'ask', v_ask,
      -- ▲ 0268 ask call
      -- ▼ 0261 times team call
      -- N80: our team set the time of the live call: the chat cannot change it, so she does not offer to
      'team_call', screening_v2.whatsapp_natural_team_call(v_id),
      -- ▲ 0261 times team call
      'time_open', v_call = 'live' and v_q ->> 'kind' = 'book' and not (v_q ->> 'old')::boolean and screening_v2.whatsapp_book_on(),
      'chat', screening_v2.whatsapp_natural_history(v_id, p_now),
      'mid_sha', (select r.provider_sha256 from screening_v2.whatsapp_inbound_receipts r
                   where r.thread_id = v_id and r.kind <> 'reaction' order by r.received_at desc, r.provider_sha256 limit 1)));
  end loop;
  -- taken but not answered (staff quiet, opted out, over the limit): nothing waits any more
  update screening_v2.whatsapp_threads
     set chat_first_at = null, chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0
   where id = any (v_ids) and chat_pending_at is null;
  update screening_v2.whatsapp_chat_messages cm set awaiting = false
    from screening_v2.whatsapp_threads t
   where t.id = any (v_ids) and t.chat_pending_at is null and cm.thread_id = t.id and cm.awaiting;
  return v_res || jsonb_build_object('items', v_items);
end;
$$;

-- whatsapp_natural_settle: 0261's body
create or replace function screening_v2.whatsapp_natural_settle(
  p_thread_id uuid, p_claimed_at timestamptz, p_fn text, p_args jsonb, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  a         jsonb := coalesce(p_args, '{}'::jsonb);
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_inv     screening_v2.whatsapp_lexy_invites%rowtype;
  v_on      boolean := screening_v2.whatsapp_natural_on();
  v_lexy    boolean;
  v_claimed timestamptz;
  v_seq     bigint;
  v_first   timestamptz;
  v_pend    timestamptz;
  v_lease   timestamptz;
  v_disc    integer;
  v_newer   boolean;
  v_end     text;
  v_code    text;
  v_res     jsonb;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now)
     or p_fn is null or p_fn not in ('chat', 'tap', 'book', 'lexy', 'again', 'finish') or jsonb_typeof(a) <> 'object' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_lexy := v_thr.lane = 'lexy';
  if v_lexy <> (p_fn = 'lexy') and p_fn <> 'finish' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_claimed := v_thr.chat_claimed_at; v_seq := v_thr.chat_claim_seq; v_first := v_thr.chat_first_at;
  v_pend := v_thr.chat_pending_at; v_lease := v_thr.chat_lease_until; v_disc := v_thr.chat_discards;
  if v_lexy then
    select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = p_thread_id for update;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;
    v_claimed := v_inv.chat_claimed_at; v_seq := v_inv.chat_claim_seq; v_first := v_inv.chat_first_at;
    v_pend := v_inv.chat_pending_at; v_lease := v_inv.chat_lease_until; v_disc := v_inv.chat_discards;
  end if;

  if v_on then
    -- whose turn is it? (a claim made just before the switch went on carries no mark, only its lease)
    if v_claimed is distinct from p_claimed_at
       and not (v_claimed is null and v_lease is not distinct from p_claimed_at + interval '2 minutes') then
      return jsonb_build_object('status', 'superseded');
    end if;
    v_newer := exists (select 1 from screening_v2.whatsapp_chat_messages cm
                        where cm.thread_id = p_thread_id and cm.awaiting and cm.seq > coalesce(v_seq, 0)
                          and cm.created_at > p_now - interval '24 hours');
    if v_thr.opted_out_at is not null then
      v_end := 'none';
    elsif (v_thr.closed_reason = 'whatsapp_not_interested' and v_thr.closed_at > p_claimed_at)
          or (v_lexy and v_inv.closed_reason = 'not_interested' and v_inv.closed_at > p_claimed_at)
          or (v_thr.pending_confirm = 'stop' and v_thr.pending_confirm_at > p_claimed_at) then
      v_end := 'team';
    elsif v_disc = 0 and p_fn <> 'finish'
          and (v_newer or v_thr.answer_at >= date_trunc('second', p_claimed_at))
          and not coalesce(case when v_lexy then v_inv.chat_limited_day else v_thr.chat_limited_day end
                           = screening_v2.phone_ist_date(p_now), false) then
      v_pend := coalesce(v_pend, p_now);
      v_lease := greatest(p_now, least(v_pend + interval '4 seconds', coalesce(v_first, v_pend) + interval '10 seconds'));
      if v_lexy then
        update screening_v2.whatsapp_lexy_invites
           set chat_discards = 1, chat_claimed_at = null, chat_claim_seq = null, chat_pending_at = v_pend,
               chat_lease_until = v_lease, chat_turns_day = greatest(0, chat_turns_day - 1),
               chat_turns_total = greatest(0, chat_turns_total - 1)
         where id = v_inv.id;
      else
        update screening_v2.whatsapp_threads
           set chat_discards = 1, chat_claimed_at = null, chat_claim_seq = null, chat_pending_at = v_pend,
               chat_lease_until = v_lease, chat_turns_day = greatest(0, chat_turns_day - 1),
               chat_turns_cycle = greatest(0, chat_turns_cycle - 1)
         where id = v_thr.id;
      end if;
      return jsonb_build_object('status', 'superseded', 'again', true);
    end if;
  end if;

  if v_end is not null or p_fn = 'finish' then
    v_res := jsonb_build_object('status', 'ok', 'sent', 'none', 'action', 'none');
    if v_end = 'team' then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    -- the turn is over: today's release
    if v_lexy then
      update screening_v2.whatsapp_lexy_invites
         set chat_lease_until = null,
             chat_pending_at = case when v_end is not null or chat_pending_at <= p_claimed_at then null else chat_pending_at end
       where id = v_inv.id;
    else
      update screening_v2.whatsapp_threads
         set chat_lease_until = null,
             chat_pending_at = case when v_end is not null or chat_pending_at <= p_claimed_at then null else chat_pending_at end
       where id = v_thr.id;
    end if;
  elsif p_fn = 'chat' then
    v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', p_now);
  elsif p_fn = 'again' and not v_on then   -- switched off while she wrote: the turn ends as one she could not answer
    v_res := screening_v2.whatsapp_chat_settle(p_thread_id, p_claimed_at, 'handoff', null, null, p_now);
  elsif p_fn = 'again' or (v_on and p_fn = 'book' and screening_v2.whatsapp_natural_rang_in(p_thread_id)) then   -- N27
    update screening_v2.whatsapp_threads
       set chat_lease_until = null,
           chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end
     where id = v_thr.id;
    -- ▼ 0261 times settle
    -- a turn about a time ("after 6" in a longer talk): the offer; nothing in it to act on: the list, as before
    -- pressed "Call me now" while she wrote: the press is the newer word (N103)
    if jsonb_typeof(a -> 'when') = 'object' and not coalesce(v_thr.tap_at > p_claimed_at, false) then
      if screening_v2.whatsapp_natural_times_on() and screening_v2.whatsapp_book_on() then
        v_end := screening_v2.whatsapp_natural_when_time(p_thread_id, a -> 'when', coalesce((a ->> 'xpp')::boolean, false), p_now);
      end if;
      if v_end is null then
        v_end := screening_v2.whatsapp_chat_settle_book(p_thread_id, p_claimed_at, 'none', null, coalesce((a ->> 'xpp')::boolean, false), p_now) ->> 'action';
      end if;
    end if;
    if v_end is null then
    -- ▲ 0261 times settle
    v_end := screening_v2.whatsapp_natural_again(
      p_thread_id, screening_v2.whatsapp_natural_open_ask(p_thread_id, p_now, null, p_now),
      coalesce((a ->> 'xpp')::boolean, false), p_now);
    -- ▼ 0261 times settle end
    end if;
    -- ▲ 0261 times settle end
    if v_end = 'nat_quiet' then
      -- said within 6 hours: once more, their message is never left without an answer (only a ringing phone is)
      v_code := screening_v2.whatsapp_natural_ack_code(p_thread_id, coalesce((a ->> 'xpp')::boolean, false), p_now);
      v_end := case when v_code is null then 'none' else screening_v2.whatsapp_natural_say(p_thread_id, v_code, p_now) end;
    end if;
    if a ->> 'team' = 'true' then   -- N54: they asked for a person, or she could not answer: the team sees it
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    v_res := jsonb_build_object('status', 'ok', 'sent', v_end, 'action', v_end);
    v_end := null;
  elsif v_on and p_fn = 'tap' and (screening_v2.whatsapp_natural_rang_in(p_thread_id)   -- N27: no button for it
         -- ▼ 0268 ask offer
         -- N85: only while a call they ask for can still go out today
         or not coalesce((select screening_v2.whatsapp_now_fits(e.id, p_now) from screening_v2.phone_engagements e
                           where e.application_link_id = v_thr.application_link_id
                           order by e.cycle_number desc, e.created_at desc, e.id desc limit 1), true)) then
         -- ▲ 0268 ask offer
    v_res := jsonb_build_object('status', 'no_offer', 'reason', 'off', 'tap', false);
  elsif p_fn = 'tap' then
    v_res := screening_v2.whatsapp_chat_settle_tap(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', p_now);
  elsif p_fn = 'book' then
    v_res := screening_v2.whatsapp_chat_settle_book(p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'arg',
                                                    coalesce((a ->> 'xpp')::boolean, false), p_now);
  else
    v_res := screening_v2.whatsapp_lexy_chat_settle(
      p_thread_id, p_claimed_at, a ->> 'kind', a ->> 'text', a ->> 'action', a ->> 'topic', p_now,
      coalesce((a ->> 'fixed')::boolean, true), coalesce(a ->> 'fixed_code', 'lexy_unknown'),
      coalesce((a ->> 'new_link')::boolean, false));
  end if;
  if not v_on then
    return v_res;
  end if;

  if v_res ->> 'status' = 'calling' then
    -- the phone is ringing: the caller settles once more (its words, or finish); until then nothing is cleared
    update screening_v2.whatsapp_threads set chat_pending_at = v_pend, chat_lease_until = v_lease where id = v_thr.id;
    return v_res;
  end if;
  if v_res ->> 'status' is distinct from 'ok' then
    return v_res;
  end if;
  update screening_v2.whatsapp_chat_messages set awaiting = false
   where thread_id = p_thread_id and awaiting and (v_end is not null or seq <= coalesce(v_seq, 0));
  v_newer := exists (select 1 from screening_v2.whatsapp_chat_messages cm
                      where cm.thread_id = p_thread_id and cm.awaiting and cm.created_at > p_now - interval '24 hours');
  if v_lexy then
    update screening_v2.whatsapp_lexy_invites
       set chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0,
           chat_first_at = case when v_newer then p_now end,
           chat_pending_at = case when v_newer then p_now else chat_pending_at end,
           chat_lease_until = case when v_newer then p_now + interval '4 seconds' end
     where id = v_inv.id;
  else
    update screening_v2.whatsapp_threads
       set chat_claimed_at = null, chat_claim_seq = null, chat_discards = 0,
           chat_first_at = case when v_newer then p_now end,
           chat_pending_at = case when v_newer then p_now else chat_pending_at end,
           chat_lease_until = case when v_newer then p_now + interval '4 seconds' end
     where id = v_thr.id;
  end if;
  -- `again`: they wrote while it was written; the caller wakes the chat after the quiet wait
  return case when v_newer then v_res || jsonb_build_object('again', true) else v_res end;
end;
$$;

-- whatsapp_record_inbound: 0260's body
create or replace function screening_v2.whatsapp_record_inbound(
  p_items        jsonb,
  p_chat_enabled boolean,
  p_now          timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_item     jsonb;
  v_mid      text;
  v_from     text;
  v_ctx      text;
  v_kind     text;
  v_choice   text;
  v_class    text;
  v_text     text;
  v_hint     uuid;
  v_at       timestamptz;
  v_thr      uuid;
  v_n        integer;
  v_ins      integer;
  v_action   text;
  v_paused   boolean;
  v_received integer := 0;
  v_dupes    integer := 0;
  v_matched  integer := 0;
  v_actions  jsonb := '{}'::jsonb;
  v_done     text;
  v_stop     boolean;
  v_cand     uuid;
  -- ▼ 0222 lexy route declare
  v_pick     uuid;
  -- ▲ 0222 lexy route declare
  -- ▼ 0246 book declare
  v_bk       text;
  -- ▲ 0246 book declare
  -- ▼ 0260 natural declare
  v_nat      boolean;
  v_to       jsonb;
  v_seen     jsonb;
  -- ▲ 0260 natural declare
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 100
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select c.paused_at is not null into v_paused from screening_v2.whatsapp_control c where c.control_key = 'default';
  v_paused := coalesce(v_paused, false);
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_mid := v_item ->> 'mid_sha';
    v_from := v_item ->> 'from_sha';
    continue when coalesce(v_mid, '') !~ '^[0-9a-f]{64}$' or coalesce(v_from, '') !~ '^[0-9a-f]{64}$';
    v_ctx := case when coalesce(v_item ->> 'context_sha', '') ~ '^[0-9a-f]{64}$' then v_item ->> 'context_sha' end;
    v_kind := case when v_item ->> 'kind' in ('button', 'text', 'media', 'reaction', 'other')
                   then v_item ->> 'kind' else 'other' end;
    v_choice := case when v_item ->> 'choice' in ('yes', 'no', 'tomorrow', 'stop', 'later', 'keep')
                     then v_item ->> 'choice' end;
    v_class := case when v_item ->> 'class' in ('stop', 'stop_maybe', 'yes', 'no', 'tomorrow', 'other')
                    then v_item ->> 'class' end;
    v_text := left(v_item ->> 'text', 2000);
    v_hint := case when coalesce(v_item ->> 'thread_hint', '')
                        ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then (v_item ->> 'thread_hint')::uuid end;
    v_at := null;
    if coalesce(v_item ->> 'at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$' then
      v_at := (v_item ->> 'at')::timestamptz;
    end if;
    insert into screening_v2.whatsapp_inbound_receipts (provider_sha256, kind, class, received_at)
    values (v_mid, v_kind, case when v_kind = 'button' then v_choice else v_class end, p_now)
    on conflict (provider_sha256) do nothing;
    get diagnostics v_ins = row_count;
    if v_ins = 0 then
      v_dupes := v_dupes + 1;
      continue;
    end if;
    v_received := v_received + 1;
    v_stop := (v_kind = 'button' and v_choice = 'stop') or (v_kind = 'text' and v_class = 'stop');
    if v_stop then
      v_at := least(coalesce(v_at, p_now), p_now);   -- a STOP always acts, whatever its age (F4)
    elsif v_at is null or v_at < p_now - interval '7 days' or v_at > p_now + interval '5 minutes' then
      update screening_v2.whatsapp_inbound_receipts set class = 'stale' where provider_sha256 = v_mid;
      continue;
    end if;
    -- ▼ 0260 natural react
    -- The API adds `nat` (what the words can mean) only while its own arm is on; both arms, or nothing below runs.
    -- A thumbs up on our newest open question: the question once more; no other reaction does anything.
    v_nat := coalesce(jsonb_typeof(v_item -> 'nat') = 'object', false) and screening_v2.whatsapp_natural_on();
    if v_nat then
      -- N68: the number first, in id order, so that two messages at the same moment see each other's reply
      perform 1 from screening_v2.whatsapp_threads t where t.recipient_sha256 = v_from order by t.id for update;
      v_seen := screening_v2.whatsapp_natural_seen(v_from, p_now);
    end if;
    if v_nat and v_kind = 'reaction' then
      v_done := screening_v2.whatsapp_natural_react(v_from, v_item, v_mid, v_at, p_now);
      perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
      if v_done is not null then
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
      end if;
    end if;
    -- ▲ 0260 natural react
    continue when v_kind = 'reaction';

    v_thr := null;
    v_action := null;
    if v_ctx is not null then
      select t.id into v_thr
        from screening_v2.whatsapp_messages m
        join screening_v2.whatsapp_threads t on t.id = m.thread_id
       where m.provider_sha256 = v_ctx and t.recipient_sha256 = v_from;
    end if;
    if v_thr is null and v_hint is not null then
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.id = v_hint and t.recipient_sha256 = v_from;
    end if;
    if v_thr is null and v_stop then
      -- A STOP matches every thread of the number, whatever its age (F4); it acts for the whole line.
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from
       order by t.last_activity_at desc, t.id
       limit 1;
      if v_thr is null then
        -- No thread left (the 90-day clean-up): still never call the people with this number again.
        v_n := 0;
        for v_cand in select k.id from screening_v2.candidates k
                       where k.phone_e164 like '+91%' and screening_v2.sha256_hex(k.phone_e164) = v_from loop
          perform screening_v2.suppress_candidate_phone(v_cand, 'candidate_opt_out', 'candidate', null, p_now);
          v_n := v_n + 1;
        end loop;
        if v_n > 0 then
          v_actions := v_actions || jsonb_build_object('stop_no_thread',
                         coalesce((v_actions ->> 'stop_no_thread')::integer, 0) + 1);
        end if;
        continue;
      end if;
      v_action := 'stop';
    end if;
    if v_thr is null then
      select count(*) into v_n from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from and t.last_outbound_at > p_now - interval '7 days';
      select t.id into v_thr from screening_v2.whatsapp_threads t
       where t.recipient_sha256 = v_from and t.last_outbound_at > p_now - interval '7 days'
       order by t.last_outbound_at desc, t.id
       limit 1;
      if v_n > 1 then
        v_action := case when v_choice = 'stop' or v_class = 'stop' then 'stop' else 'ambiguous' end;
      end if;
      -- ▼ 0222 lexy route
      -- Several threads and one of them Lexy's: the one open thread takes it (design 1.4 step 5).
      if v_n > 1 and v_action = 'ambiguous' then
        v_pick := screening_v2.whatsapp_route_open_thread(v_from, p_now);
        if v_pick is not null then
          v_thr := v_pick;
          v_action := null;
        end if;
      end if;
      -- ▲ 0222 lexy route
    end if;
    -- ▼ 0260 natural pick
    -- Several applications on one number: which one this is about (or the question which one).
    if v_nat then
      v_to := screening_v2.whatsapp_natural_pick(v_from, v_thr, v_action, v_item, v_mid, v_at, v_paused,
                                                 p_chat_enabled, p_now);
      if v_to ? 'done' then
        v_done := v_to ->> 'done';
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        v_matched := v_matched + 1;
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
        continue;
      end if;
      v_thr := (v_to ->> 'thread')::uuid;
      v_action := v_to ->> 'action';
    end if;
    -- ▲ 0260 natural pick
    continue when v_thr is null;    -- a number we did not write to: receipt only
    v_matched := v_matched + 1;
    update screening_v2.whatsapp_inbound_receipts set thread_id = v_thr where provider_sha256 = v_mid;
    update screening_v2.whatsapp_threads
       set last_inbound_at = greatest(coalesce(last_inbound_at, v_at), v_at), last_activity_at = p_now,
           updated_at = p_now
     where id = v_thr;
    if v_kind = 'text' and v_text is not null and btrim(v_text) <> '' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'text', v_text, v_at);
    elsif v_kind = 'button' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'button', left(v_item ->> 'label', 64), v_at);
    elsif v_kind = 'media' then
      insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
      values (v_thr, 'in', 'media', null, v_at);
    end if;
    v_action := coalesce(v_action, case
      when v_kind = 'button' then coalesce(v_choice, 'other')
      when v_kind = 'text' then coalesce(v_class, 'other')
      when v_kind = 'media' then 'media'
      else 'other' end);
    -- ▼ 0222 lexy call ask
    -- "call me" is a Yes for Christy (the class is decided before the thread is known, so the API marks
    -- it `call_ask`); on a Lexy thread it is a question the chat answers. Only a Lexy thread reads the flag.
    if v_action = 'yes' and v_kind = 'text'
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane = 'lexy') then
      if v_item ->> 'call_ask' = 'true' then
        v_action := 'other';
      end if;
    end if;
    -- ▲ 0222 lexy call ask
    -- ▼ 0230 tap map
    -- "Call me now" (0230): the button arrives as choice yes + tap, a typed phrase keeps its class + tap.
    -- With the switch on it is the action `now` on a Christy thread; off, today's choice / class stands.
    if v_item ->> 'tap' = 'true' and v_action in ('yes', 'other')
       and screening_v2.whatsapp_tap_on()
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane in ('warm', 'cold')) then
      v_action := 'now';
    end if;
    -- FX-7: a "Call me now" button tapped on a warm thread after the switch went off (the button was
    -- sent while it was on) is acknowledged as a Yes is answered on a cold question, never silence.
    if v_item ->> 'tap' = 'true' and v_kind = 'button' and v_action = 'yes'
       and not screening_v2.whatsapp_tap_on()
       and exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane = 'warm') then
      v_action := 'tap_off';
    end if;
    -- ▲ 0230 tap map
    -- ▼ 0268 ask round
    -- Their calls are over and they write: a round nothing dials is opened, so what they ask for can be done.
    if v_nat then
      perform screening_v2.whatsapp_ask_message(v_thr, v_item, v_kind, v_action, p_now);
    end if;
    -- ▲ 0268 ask round
    -- ▼ 0260 natural route
    -- What the words answer: our last open question, when it is fresh. Null: everything below as before.
    if v_nat then
      v_done := screening_v2.whatsapp_natural_route(v_thr, v_item, v_kind, v_action, v_mid, v_at, v_paused,
                                                    p_chat_enabled, p_now);
      if v_done is not null then
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
        v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
        continue;
      end if;
    end if;
    -- ▲ 0260 natural route
    -- ▼ 0260 natural held
    if not v_nat and v_kind = 'text' and v_action = 'yes'
       and screening_v2.whatsapp_natural_yes_held(v_thr, v_item, p_now) then   -- N76
      v_actions := v_actions || jsonb_build_object('nat_held', coalesce((v_actions ->> 'nat_held')::integer, 0) + 1);
      continue;
    end if;
    -- ▲ 0260 natural held
    -- ▼ 0246 book map
    -- M063: a booking button (a list row, Yes call then, Other times / Change time, Cancel this time), or a
    -- typed whole-message time the API read (item `book`), is booking code's on a Christy thread. Switch off:
    -- a booking button never writes a Yes and never calls (X2); a typed time takes today's path.
    -- review2 M2: a whole-message "no" (class no) whose thread's newest message from us, within 24 hours, is the
    -- booking ask ("Shall I call you on <day> at <time>?", a bkask_ reply) declines that time, not the role:
    -- booking code answers it (book_decline), never the No confirmation. Switch off: today's path.
    v_bk := null;
    if exists (select 1 from screening_v2.whatsapp_threads t where t.id = v_thr and t.lane in ('warm', 'cold')) then
      if v_kind = 'button' and v_action = 'other' and v_item ->> 'choice' = 'unbook' then
        v_bk := 'book_unbook';
      elsif v_kind = 'button' and v_action = 'other' and v_item ->> 'choice' in ('pick', 'at', 'times') then
        v_bk := case when not screening_v2.whatsapp_book_on() then 'book_off'
                     when v_item ->> 'choice' = 'pick' then 'book_pick'
                     when v_item ->> 'choice' = 'at' then 'book_take'
                     else 'book_times' end;
      elsif v_kind = 'text' and v_action in ('other', 'yes') and coalesce(v_item ->> 'tap', '') <> 'true'
            and screening_v2.whatsapp_book_on() and v_item -> 'book' ->> 'kind' in ('at', 'refused') then
        v_bk := case when v_item -> 'book' ->> 'kind' = 'at' then 'book_ask' else 'book_refused' end;
      elsif v_kind = 'text' and v_action = 'no' and screening_v2.whatsapp_book_on()
            and coalesce((select left(m.reply_code, 6) = 'bkask_' from screening_v2.whatsapp_messages m
                           where m.thread_id = v_thr and m.created_at > p_now - interval '24 hours'
                           order by m.created_at desc, m.id desc
                           limit 1), false) then
        v_bk := 'book_decline';
      end if;
    end if;
    if v_bk is not null then
      v_done := screening_v2.whatsapp_book_apply(
        v_thr, v_bk,
        case when v_bk = 'book_refused' then v_item -> 'book' ->> 'why'
             when v_bk = 'book_ask' then v_item -> 'book' ->> 'slot'
             else v_item ->> 'book_slot' end,
        case when v_kind = 'button' then 'button' else 'text' end,
        v_at, coalesce(v_item ->> 'book_xpp', '') = 'true', p_now);
      -- ▼ 0260 natural book
      if v_nat then
        perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
        perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
      end if;
      -- ▲ 0260 natural book
      v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
      continue;
    end if;
    -- ▲ 0246 book map
    v_done := screening_v2.whatsapp_apply_action(
      v_thr, v_action, case when v_kind = 'button' then 'button' else 'text' end,
      v_at, v_paused, p_chat_enabled, p_now);
    -- ▼ 0260 natural after
    if v_nat then
      perform screening_v2.whatsapp_natural_after(v_thr, v_done, p_now);   -- marked, and a short wait for the rest
      perform screening_v2.whatsapp_natural_once(v_from, v_seen, v_item, v_mid, v_done, v_at, p_now);
      perform screening_v2.whatsapp_natural_tap(v_thr, v_seen, v_item, v_action, v_done, v_at, p_now);
    end if;
    -- ▲ 0260 natural after
    v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
  end loop;
  return jsonb_build_object('status', 'ok', 'received', v_received, 'duplicates', v_dupes,
                            'matched', v_matched, 'actions', v_actions);
end;
$$;

-- whatsapp_apply_statuses: 0216's body
create or replace function screening_v2.whatsapp_apply_statuses(p_items jsonb, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_item    jsonb;
  v_m       screening_v2.whatsapp_messages%rowtype;
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_status  text;
  v_rank    integer;
  v_old     integer;
  v_applied integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 200
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    continue when coalesce(v_item ->> 'id_sha', '') !~ '^[0-9a-f]{64}$';
    v_status := v_item ->> 'status';
    continue when v_status is null or v_status not in ('sent', 'delivered', 'read', 'failed');
    select * into v_m from screening_v2.whatsapp_messages
     where provider_sha256 = v_item ->> 'id_sha' for update;
    continue when not found;
    v_rank := case v_status when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 else 0 end;
    v_old := case v_m.status when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 else 0 end;
    if v_status = 'failed' then
      continue when v_m.status not in ('sent', 'unknown');
      update screening_v2.whatsapp_messages
         set status = 'failed',
             failure_code = case when coalesce(v_item ->> 'code', '') ~ '^[a-z0-9_]{1,48}$'
                                 then v_item ->> 'code' else 'meta_failed' end,
             status_at = p_now
       where id = v_m.id;
      v_applied := v_applied + 1;
      -- ▼ 0268 ask lost
      if v_m.purpose = 'reply' then
        perform screening_v2.whatsapp_tell_lost(v_m.thread_id, v_m.reply_code, p_now);
      end if;
      -- ▲ 0268 ask lost
      if v_m.purpose = 'cold_question' and coalesce(v_item ->> 'kind', '') <> 'recipient' then
        perform screening_v2.whatsapp_cold_try_failed(v_m.thread_id, p_now);
      end if;
      if v_m.purpose = 'cold_question' and coalesce(v_item ->> 'kind', '') = 'recipient' then
        select * into v_thr from screening_v2.whatsapp_threads where id = v_m.thread_id for update;
        if v_thr.closed_reason is null and v_thr.answer is null and v_thr.last_inbound_at is null then
          update screening_v2.whatsapp_threads
             set closed_reason = 'whatsapp_undeliverable', closed_at = p_now, last_activity_at = p_now,
                 updated_at = p_now
           where id = v_thr.id;
          perform screening_v2.whatsapp_close_cycle(v_thr.application_link_id, 'whatsapp_undeliverable', p_now);
        end if;
      end if;
      continue;
    end if;
    continue when v_m.status not in ('sent', 'delivered', 'read', 'unknown') or v_rank <= v_old;
    update screening_v2.whatsapp_messages set status = v_status, status_at = p_now where id = v_m.id;
    v_applied := v_applied + 1;
  end loop;
  return jsonb_build_object('status', 'ok', 'applied', v_applied);
end;
$$;

-- whatsapp_tap_apply: 0230's body
create or replace function screening_v2.whatsapp_tap_apply(
  p_thread_id    uuid,
  p_action       text,
  p_source       text,
  p_at           timestamptz,
  p_paused       boolean,
  p_chat_enabled boolean,
  p_now          timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_today date := screening_v2.phone_ist_date(p_now);
  v_out   text;
  v_code  text;
  v_same  boolean;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if v_thr.answer_at is not null and p_at is not null and p_at < v_thr.answer_at then
    return 'stale';
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_thr.lane = 'cold' and (v_thr.closed_reason is not null or v_thr.answer = 'no'
                              or v_eng.id is null or v_eng.terminal_at is not null) then
    -- whatsapp_tap_takes never takes a 'yes' here, so this runs today's Yes path once.
    return screening_v2.whatsapp_apply_action(p_thread_id, 'yes', p_source, p_at, p_paused, p_chat_enabled, p_now);
  end if;
  if v_thr.tap_day is distinct from v_today then
    update screening_v2.whatsapp_threads set tap_day = v_today, tap_count_day = 0 where id = v_thr.id;
    v_thr.tap_count_day := 0;
  end if;
  -- FX-6: a tap from a number that is no longer the candidate's writes no Yes (the press answers closed).
  -- FX-17b: and clears nothing either (a "Call me tomorrow" or a STOP confirmation stands): the number is
  -- checked before any write.
  v_same := exists (select 1 from screening_v2.candidates c
                     where c.id = v_eng.candidate_id and c.phone_e164 is not null
                       and screening_v2.sha256_hex(c.phone_e164) = v_thr.recipient_sha256);
  if v_thr.lane = 'cold' and v_thr.answer is null and v_same then
    update screening_v2.whatsapp_threads
       set answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_source
     where id = v_thr.id;
  end if;
  if v_same or v_eng.id is null then
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null,
           deferred_until = case when deferral_cycle = v_eng.cycle_number then null else deferred_until end
     where id = v_thr.id;
  end if;

  v_out := screening_v2.whatsapp_tap_press(p_thread_id, p_now);

  -- FX-12: a warm ask that could not be served at once ends this cycle's notice wait (whatsapp_tap_gate).
  -- FX-15: a stamped ask too, so a stamp that lapses (a halt, the fleet cap, no capacity) after "Calling
  -- you now" / "as soon as I can" never falls back to the notice wait; while the stamp lives the gate
  -- answers from it first. Only the thread is written: no hold moved. The first ask of the cycle is kept;
  -- keyed by the cycle's engagement id, so a later cycle starts with no ask.
  if v_thr.lane = 'warm' and v_eng.id is not null and v_out in ('stamped', 'soon', 'out_of_hours', 'tomorrow') then
    update screening_v2.whatsapp_threads
       set tap_asked_at = case when tap_asked_engagement_id = v_eng.id then tap_asked_at else p_now end,
           tap_asked_engagement_id = v_eng.id
     where id = v_thr.id;
  end if;

  v_code := case v_out when 'stamped' then 'tap_calling'
                       when 'soon' then 'tap_soon'
                       when 'out_of_hours' then 'tap_out_of_hours'
                       when 'tomorrow' then 'tap_tomorrow'
                       when 'booked' then 'tap_booked'
                       when 'closed' then 'tap_closed' end;
  if v_code is not null then
    -- 0268: an honoured press rings only after its reply, so that one always goes out
    if v_thr.tap_count_day >= screening_v2.whatsapp_tap_daily_max()
       and not (v_out = 'stamped' and screening_v2.whatsapp_natural_on()) then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    else
      perform screening_v2.whatsapp_queue_reply(v_thr.id, v_code, p_now);
      if v_out = 'closed' then
        update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      end if;
    end if;
  end if;
  update screening_v2.whatsapp_threads
     set tap_count_day = tap_count_day + 1, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  return 'tap_' || v_out;
end;
$$;

-- whatsapp_book_say: 0246's body
create or replace function screening_v2.whatsapp_book_say(p_thread_id uuid, p_code text, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_today date := screening_v2.phone_ist_date(p_now);
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found or p_code is null then
    return false;
  end if;
  if v_thr.book_day is distinct from v_today then
    update screening_v2.whatsapp_threads set book_day = v_today, book_count_day = 0 where id = v_thr.id;
    v_thr.book_count_day := 0;
  end if;
  -- 0268: a time that was taken rings only after it was confirmed to them, so that one always goes out
  if v_thr.book_count_day >= screening_v2.whatsapp_book_daily_max()
     and not (p_code ~ '^(bkok|bkmoved)_' and screening_v2.whatsapp_natural_on()) then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return false;
  end if;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, p_code, p_now);
  update screening_v2.whatsapp_threads
     set book_count_day = book_count_day + 1, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  return true;
end;
$$;

-- whatsapp_book_cancel: 0246's body
create or replace function screening_v2.whatsapp_book_cancel(p_thread_id uuid, p_at timestamptz, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_eng screening_v2.phone_engagements%rowtype;
  v_own screening_v2.phone_appointments%rowtype;
  v_r   jsonb;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  if p_at is not null and v_thr.book_tap_at is not null and p_at < v_thr.book_tap_at then
    return 'book_cancel_stale';
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
  perform 1 from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1
   for update;
  if v_eng.id is null then
    return 'book_cancel_none';
  end if;
  if v_eng.state in ('dialing', 'in_call', 'reconnecting') then
    return 'book_cancel_in_call';
  end if;
  select ap.* into v_own from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  if v_own.id is null then
    if exists (select 1 from screening_v2.phone_appointments ap
                where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
                  and ap.source <> 'candidate_whatsapp') then
      perform screening_v2.whatsapp_book_answer(p_thread_id, 'taken', null, 'take', false, p_now);
      return 'book_cancel_taken';
    end if;
    return 'book_cancel_none';
  end if;
  if v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2 then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkhave_' || to_char(v_own.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'book_cancel_kept';
  end if;
  v_r := screening_v2.cancel_phone_appointment(v_own.id, 'candidate_request', null, v_own.version, p_now);
  if v_r ->> 'status' is distinct from 'ok' then
    return 'book_cancel_none';
  end if;
  -- ▼ 0268 ask cancel
  -- no call was planned before they picked this time: none is announced now, the round waits for their next word
  -- (a round that cannot rest, a call session is still bound to it, is called tomorrow, as before)
  if screening_v2.whatsapp_natural_on() and screening_v2.whatsapp_own_round(v_eng.id)
     and screening_v2.whatsapp_ask_rest(v_thr.application_link_id, p_now) then
    update screening_v2.whatsapp_threads
       set book_tap_at = coalesce(p_at, p_now), pending_confirm = null, pending_confirm_at = null,
           last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_book_say(p_thread_id, 'nat_when', p_now);
    return 'book_cancel_ok';
  end if;
  -- ▲ 0268 ask cancel
  update screening_v2.whatsapp_threads
     set deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                          + make_interval(mins => screening_v2.whatsapp_wait_minutes()),
         deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals + 1 else 1 end,
         deferral_cycle = v_eng.cycle_number,
         book_tap_at = coalesce(p_at, p_now),
         pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  perform screening_v2.whatsapp_book_say(p_thread_id, 'bkcancelled', p_now);
  return 'book_cancel_ok';
end;
$$;

-- phone_route_admit: 0216's body
create or replace function screening_v2.phone_route_admit(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_verdict text;
  v_link_id uuid;
  -- ▼ 0216 whatsapp declare
  v_gate    text;
  -- ▲ 0216 whatsapp declare
begin
  select application_link_id into v_link_id
    from screening_v2.phone_engagements where id = p_engagement_id;
  v_verdict := screening_v2.phone_route_verdict(p_engagement_id, p_kind, p_now);
  if v_verdict = 'ok' then
    -- ▼ 0216 whatsapp gate
    -- WHATSAPP (0216). A cycle the WhatsApp rule holds (a cold lead without a Yes, a warm notice not
    -- yet given its 10 minutes, a deferral, a STOP confirmation) is refused with the existing benign
    -- row refusal and the gate code as mapping_status, before the hand-over. An eligible row dialled
    -- as initial or no_answer_retry is parked as 0208 parks a lane refusal, so it leaves the head of
    -- the legacy due read: never earlier than it was (W24), until a warm wait ends, else 15 minutes;
    -- never a row with a live booking. The dialable read never offers a gated row.
    v_gate := screening_v2.phone_whatsapp_gate(p_engagement_id, p_kind, p_now);
    if v_gate <> 'ok' then
      if p_kind in ('initial', 'no_answer_retry') then
        update screening_v2.phone_engagements e
           set next_eligible_at = greatest(coalesce(e.next_eligible_at, p_now),
                                           case when v_gate = 'wa_wait'
                                                then coalesce(screening_v2.whatsapp_wait_until(p_engagement_id, p_now),
                                                              p_now + interval '15 minutes')
                                                -- 0268: only our reply to their request is still on its way
                                                when v_gate = 'wa_sending' and screening_v2.whatsapp_natural_on() then p_now + interval '1 minute'
                                                else p_now + interval '15 minutes' end),
               version = e.version + 1, updated_at = p_now
         where e.id = p_engagement_id
           and e.state = 'eligible'
           and e.terminal_at is null
           and not exists (select 1 from screening_v2.phone_appointments ap
                            where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed'));
      end if;
      return jsonb_build_object('status', 'mapping_not_enabled', 'mapping_status', v_gate);
    end if;
    -- ▲ 0216 whatsapp gate
    perform screening_v2.phone_route_sync_agent(v_link_id, p_engagement_id, p_now);
    return null;
  end if;
  if v_verdict = 'stage_conflict' then
    perform screening_v2.phone_route_block_link(v_link_id, p_now);
    perform screening_v2.phone_route_close(p_engagement_id,
                                           array['eligible', 'scheduled', 'reconnecting'],
                                           'admission', p_now);
    return jsonb_build_object('status', 'engagement_terminal',
                              'state', 'cancelled',
                              'reason', 'stage_conflict');
  end if;
  if p_kind in ('initial', 'no_answer_retry') then
    update screening_v2.phone_engagements
       set next_eligible_at = greatest(coalesce(next_eligible_at, p_now), p_now + interval '15 minutes'),
           version = version + 1, updated_at = p_now
     where id = p_engagement_id
       and state = 'eligible'
       and terminal_at is null;
  end if;
  return jsonb_build_object('status', 'mapping_not_enabled', 'mapping_status', v_verdict);
end;
$$;

-- stamp_phone_attempt_dial: 0250's body
create or replace function screening_v2.stamp_phone_attempt_dial(
  p_attempt_id  uuid,
  p_lease_token uuid,
  p_line_id     uuid,
  p_now         timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng_id  uuid;
  v_created timestamptz;
  v_line    uuid;
  v_req     text;
begin
  if p_attempt_id is null or p_lease_token is null or p_now is null or not isfinite(p_now) then
    return 'invalid';
  end if;

  select a.engagement_id, a.created_at into v_eng_id, v_created
    from screening_v2.phone_call_attempts a where a.id = p_attempt_id;
  if not found then
    return 'fenced';
  end if;

  v_line := case when p_line_id is not null and exists (select 1 from screening_v2.phone_caller_lines l
                                                          where l.id = p_line_id and l.state = 'active')
                 then p_line_id end;

  v_req := case
    when exists (
      select 1 from screening_v2.phone_inbound_calls i
       where i.callback_engagement_id = v_eng_id
         and i.outcome = 'stamped'
         and i.callback_at <= v_created
         and i.callback_at > v_created - make_interval(mins => screening_v2.phone_callback_ttl_minutes())
         and not exists (select 1 from screening_v2.phone_call_attempts x
                          where x.engagement_id = v_eng_id
                            and x.id <> p_attempt_id
                            and x.created_at >= i.callback_at
                            and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')))
      then 'callback'
    when exists (
      select 1 from screening_v2.whatsapp_threads t
       where t.tap_engagement_id = v_eng_id
         and t.tap_outcome = 'stamped'
         and t.tap_at <= v_created
         -- ▼ 0268 ask stamp
         -- the ten minutes start when our reply was sent (whatsapp_tap_clock)
         and screening_v2.whatsapp_tap_clock(t.id, v_created) > v_created - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())
         -- ▲ 0268 ask stamp
         and not exists (select 1 from screening_v2.phone_call_attempts x
                          where x.engagement_id = v_eng_id
                            and x.id <> p_attempt_id
                            and x.created_at >= t.tap_at
                            and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')))
      then 'wa_tap'
    -- ▼ 0268 ask stamp own
    -- a round the chat opened is dialled only when they asked for it: "yes", "tomorrow" or a time they chose
    when screening_v2.whatsapp_own_round(v_eng_id) then 'wa_tap'
    -- ▲ 0268 ask stamp own
  end;

  update screening_v2.phone_call_attempts
     set dial_started_at = p_now, caller_line_id = v_line, requested_by = v_req
   where id = p_attempt_id
     and lease_token = p_lease_token
     and lease_expires_at > p_now
     and dial_started_at is null
     and state in ('admitted','ringing');

  return case when found then 'stamped' else 'fenced' end;
end;
$$;

-- r1_send_round: 0147's body
create or replace function screening_v2.r1_send_round(
  p_candidate_id uuid, p_role_id uuid, p_created_by uuid, p_link_token_digest text,
  p_candidate_status_at_send text, p_expires_at timestamptz, p_now timestamptz default now()
) returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_month date := date_trunc('month', p_now)::date;
  v_round uuid := gen_random_uuid();
begin
  if p_link_token_digest is null or p_link_token_digest !~ '^[a-f0-9]{64}$' or p_expires_at <= p_now then return jsonb_build_object('status','invalid_request'); end if;
  -- Same lock order in every capacity writer: settings, then month.
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found or not v_settings.enabled then return jsonb_build_object('status','disabled'); end if;
  if v_settings.paused then return jsonb_build_object('status','paused'); end if;
  insert into screening_v2.r1_budget_month(month_start) values(v_month) on conflict do nothing;
  perform 1 from screening_v2.r1_budget_month where month_start=v_month for update;
  if not exists (select 1 from screening_v2.candidates c where c.id=p_candidate_id and c.decision_use_blocked_at is null) then return jsonb_build_object('status','candidate_ineligible'); end if;
  if not exists (select 1 from screening_v2.roles r where r.id=p_role_id and r.interview_kind='sales_r1') then return jsonb_build_object('status','role_not_configured'); end if;
  if exists (select 1 from screening_v2.interview_rounds r where r.candidate_id=p_candidate_id and r.kind='sales_r1' and r.status in ('invited','in_progress')) then return jsonb_build_object('status','round_active'); end if;
  if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and not (e.inbound_only and e.state = 'eligible') /* 0268: marked, nothing dials it */ and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then return jsonb_build_object('status','phone_engagement_active'); end if;
  if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then return jsonb_build_object('status','phone_assessment_pending'); end if;
  -- Fail closed: anything but an explicit true refuses.
  if coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then return jsonb_build_object('status','capacity_exhausted'); end if;
  insert into screening_v2.interview_rounds(id,candidate_id,role_id,kind,link_token_digest,expires_at,candidate_status_at_send,created_by,held_minutes,hold_month) values(v_round,p_candidate_id,p_role_id,'sales_r1',p_link_token_digest,p_expires_at,p_candidate_status_at_send,p_created_by,v_settings.admission_hold_minutes,v_month);
  update screening_v2.r1_budget_month set minutes_reserved=minutes_reserved+v_settings.admission_hold_minutes,updated_at=p_now where month_start=v_month;
  return jsonb_build_object('status','ok','id',v_round,'round_status','invited','expires_at',p_expires_at);
end;
$$;

-- r1_meet_create_round_from_ashby: 0142's body
create or replace function screening_v2.r1_meet_create_round_from_ashby(
  p_ashby_interview_event_id uuid,
  p_ashby_schedule_id text,
  p_ashby_application_id text,
  p_ashby_interview_stage_id text,
  p_ashby_interview_id text,
  p_ashby_scheduled_by_user_id text,
  p_attested_at timestamptz,
  p_ashby_updated_at timestamptz,
  p_meet_url text,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_created_by uuid,
  p_objective_profile text default 'r1_dex_sales',
  p_expiry_grace_sec integer default 7200,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_has_booking boolean;
  v_link_candidate uuid;
  v_link_terminal text;
  v_candidate_id uuid;
  v_candidate_status text;
  v_expires timestamptz;
  v_retry_after timestamptz;
  v_template screening_v2.interview_round_consent_templates%rowtype;
  v_role_id uuid;
  v_role_count integer;
  v_send jsonb;
  v_code text;
  v_live_id uuid;
  v_hold_minutes numeric;
  v_hold_month date;
  v_uncounted boolean;
  v_round screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_status text;
  v_reason text;
  v_result text;
  v_out jsonb;
  v_rebind boolean := false;
  v_old_status text;
  v_old_expires timestamptz;
  v_round_live boolean;
  v_round_lapsed boolean;
  v_lapsed_id uuid;
  v_lapsed_version integer;
begin
  -- 1. Validation. Nothing is written.
  if p_ashby_interview_event_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'event_id');
  end if;
  if p_ashby_schedule_id is null or p_ashby_schedule_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'schedule_id');
  end if;
  if p_ashby_application_id is null or p_ashby_application_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'application_id');
  end if;
  if p_ashby_interview_stage_id is not null and p_ashby_interview_stage_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'stage_id');
  end if;
  if p_ashby_interview_id is not null and p_ashby_interview_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'interview_id');
  end if;
  if p_ashby_scheduled_by_user_id is null or p_ashby_scheduled_by_user_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'attester');
  end if;
  if p_meet_url is null or p_meet_url !~ '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'meet_url');
  end if;
  if p_start_at is null or p_end_at is null or p_end_at <= p_start_at
     or p_end_at > p_start_at + interval '24 hours' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'slot');
  end if;
  if p_attested_at is null or p_attested_at > p_now + interval '5 minutes' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'attested_at');
  end if;
  if p_objective_profile is null or p_objective_profile not in ('r1_dex_sales') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'profile');
  end if;
  if p_expiry_grace_sec is null or p_expiry_grace_sec not between 900 and 86400 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'grace');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  -- 2. The event lock, then the booking row: a replay always reads the event's booking first.
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_booking:' || p_ashby_interview_event_id::text, 0));
  select * into v_booking
    from screening_v2.r1_meet_bookings b
   where b.ashby_interview_event_id = p_ashby_interview_event_id
   for update;
  v_has_booking := found;
  if v_has_booking then
    -- Terminal = history; only a failed booking that Ashby moved to a new, unstarted slot or Meet
    -- link is revived.
    if v_booking.status in ('completed', 'cancelled', 'drained')
       or (v_booking.status = 'failed'
           and (p_start_at <= p_now
                or (p_start_at, p_end_at, p_meet_url)
                   is not distinct from (v_booking.start_at, v_booking.end_at, v_booking.meet_url))) then
      return jsonb_build_object('status', 'booking_terminal', 'booking_id', v_booking.id,
                                'booking_status', v_booking.status, 'reason', v_booking.reason);
    end if;
    -- A booking with a round: exists, unless the round lapsed under a booking whose bot was never
    -- dispatched, for a slot that has not started (re-bound). A round HR cancelled or that
    -- completed is never re-bound.
    if v_booking.round_id is not null and v_booking.status <> 'failed' then
      select r.status, r.expires_at into v_old_status, v_old_expires
        from screening_v2.interview_rounds r
       where r.id = v_booking.round_id;
      v_round_live := coalesce(v_old_status in ('invited', 'in_progress') and v_old_expires > p_now, false);
      v_round_lapsed := coalesce(v_old_status = 'expired'
                                 or (v_old_status in ('invited', 'in_progress') and v_old_expires <= p_now),
                                 false);
      if not v_round_lapsed
         or v_booking.status in ('bot_joining', 'human_present', 'in_call')
         or p_start_at <= p_now then
        return jsonb_build_object(
          'status', 'exists', 'booking_id', v_booking.id, 'round_id', v_booking.round_id,
          'candidate_id', v_booking.candidate_id, 'booking_status', v_booking.status,
          'reason', v_booking.reason, 'version', v_booking.version,
          'key_attempt', v_booking.key_attempt, 'round_expires_at', v_old_expires,
          'round_live', v_round_live, 'objective_profile', v_booking.objective_profile);
      end if;
    end if;
    if p_ashby_updated_at < v_booking.ashby_updated_at then
      return jsonb_build_object('status', 'stale_update', 'booking_id', v_booking.id);
    end if;
    -- A revival or a re-bind needs the bot gone first (a re-bound bot_scheduled booking is
    -- replaced, a failed one released).
    if v_booking.recall_bot_id is not null then
      return jsonb_build_object('status', 'bot_attached', 'booking_id', v_booking.id,
                                'booking_status', v_booking.status, 'version', v_booking.version,
                                'key_attempt', v_booking.key_attempt);
    end if;
    v_rebind := v_booking.round_id is not null or v_booking.status = 'failed';
    if v_rebind and v_booking.version >= 50 then
      return jsonb_build_object('status', 'version_exhausted', 'booking_id', v_booking.id,
                                'version', v_booking.version);
    end if;
    if p_start_at <= p_now then
      return jsonb_build_object('status', 'in_past', 'booking_id', v_booking.id);
    end if;
  -- 3. No booking and a slot that has started: never booked. Nothing is written.
  elsif p_start_at <= p_now then
    return jsonb_build_object('status', 'in_past');
  end if;

  <<decide>>
  begin
    -- 4. The candidate: the Ashby application link, by its verbatim id.
    select l.candidate_id, l.terminal_state into v_link_candidate, v_link_terminal
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
    if v_link_candidate is null then
      v_status := 'unmatched_application';
      v_reason := 'application_unknown';
      exit decide;
    end if;
    if v_link_terminal is not null then
      v_status := 'unmatched_application';
      v_reason := 'application_terminal';
      exit decide;
    end if;
    v_candidate_id := v_link_candidate;

    -- 5. The round creator must be a real auth user (critic A2).
    if p_created_by is null then
      v_status := 'unmapped_scheduler';
      v_reason := 'scheduler_unmapped';
      exit decide;
    end if;
    if not exists (select 1 from auth.users u where u.id = p_created_by) then
      v_status := 'unmapped_scheduler';
      v_reason := 'created_by_unknown';
      exit decide;
    end if;

    -- 6. The bounded expiry (critic A1, C10).
    v_expires := p_end_at + make_interval(secs => p_expiry_grace_sec);
    if v_expires > p_now + interval '14 days' then
      v_retry_after := v_expires - interval '14 days';
      v_status := 'blocked';
      v_reason := 'slot_too_far';
      exit decide;
    end if;

    -- 7. The notice: the newest active release (admission's exact predicate) for en-IN.
    select t.* into v_template
      from screening_v2.interview_round_consent_templates t
     where t.is_active
       and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                         where x.is_active)
       and t.locale = 'en-IN';
    if not found or jsonb_array_length(v_template.required_consents) = 0 then
      v_status := 'blocked';
      v_reason := 'consent_template_unavailable';
      exit decide;
    end if;

    -- 8. Exactly one sales_r1 role.
    select count(*), (array_agg(r.id))[1] into v_role_count, v_role_id
      from screening_v2.roles r
     where r.interview_kind = 'sales_r1';
    if v_role_count <> 1 then
      v_status := 'blocked';
      v_reason := 'role_not_configured';
      exit decide;
    end if;

    -- 8a. A lapsed Meet round that nothing can use any more is expired, as the sweep would do
    -- (r1_sweep_expired_rounds: invited and past its expiry). r1_transition_round takes settings,
    -- the hold month and the round, and compares the version read here.
    select r.id, r.version into v_lapsed_id, v_lapsed_version
      from screening_v2.interview_rounds r
     where r.candidate_id = v_candidate_id and r.kind = 'sales_r1' and r.channel = 'meet'
       and r.status = 'invited' and r.starts_used = 0 and r.expires_at <= p_now
       and not exists (select 1 from screening_v2.call_sessions s
                        where s.interview_round_id = r.id
                          and s.status in ('created', 'waiting', 'in_progress'))
       and not exists (select 1 from screening_v2.r1_meet_bookings o
                        where o.round_id = r.id
                          and o.status not in ('completed', 'cancelled', 'failed', 'drained')
                          and o.ashby_interview_event_id <> p_ashby_interview_event_id)
     limit 1;
    if v_lapsed_id is not null then
      perform screening_v2.r1_transition_round(v_lapsed_id, 'expire', v_lapsed_version, null, null, p_now);
    end if;

    -- 9. The round, through r1_send_round. The digest's preimage is never stored or returned.
    select c.status into v_candidate_status
      from screening_v2.candidates c
     where c.id = v_candidate_id;
    v_send := screening_v2.r1_send_round(
      v_candidate_id, v_role_id, p_created_by,
      encode(sha256(convert_to('r1-meet-unusable:' || gen_random_uuid()::text || ':'
                               || gen_random_uuid()::text, 'UTF8')), 'hex'),
      v_candidate_status, v_expires, p_now);
    v_code := v_send ->> 'status';
    if v_code = 'ok' then
      v_round_id := (v_send ->> 'id')::uuid;
      -- Allowed by trg_interview_rounds_channel_locked: invited, unstarted, no consent yet.
      update screening_v2.interview_rounds set channel = 'meet' where id = v_round_id;
      v_status := 'pending';
      v_reason := 'eligible';
      v_result := 'created';
      exit decide;
    end if;
    if v_code in ('disabled', 'paused', 'candidate_ineligible', 'role_not_configured',
                  'phone_engagement_active', 'phone_assessment_pending', 'capacity_exhausted') then
      v_status := 'blocked';
      v_reason := v_code;
      exit decide;
    end if;
    if v_code is distinct from 'round_active' then
      raise exception 'r1_meet_create_round_from_ashby: unexpected answer from r1_send_round'
        using errcode = 'P0001';
    end if;

    -- 10. Re-link. r1_send_round already holds the settings row; take the live round's hold month
    -- (exactly as the round transitions do) and then the round.
    v_status := 'blocked';
    v_reason := 'round_active';
    select r.id, r.held_minutes, r.hold_month, r.charged_attempt_number > r.attempts_counted
      into v_live_id, v_hold_minutes, v_hold_month, v_uncounted
      from screening_v2.interview_rounds r
     where r.candidate_id = v_candidate_id and r.kind = 'sales_r1'
       and r.status in ('invited', 'in_progress');
    if v_live_id is null then
      exit decide;
    end if;
    if v_hold_minutes > 0 then
      if v_hold_month is null then
        exit decide;
      end if;
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    elsif v_uncounted and v_hold_month is not null then
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    end if;
    select * into v_round from screening_v2.interview_rounds where id = v_live_id for update;
    -- Reusable: a Meet round that is still live and unexpired (so its hold still counts and no
    -- capacity re-check is needed), has starts and attempts left, no live session and no live
    -- booking. A browser round is never taken over.
    if v_round.id is null
       or v_round.channel <> 'meet'
       or v_round.status not in ('invited', 'in_progress')
       or v_round.expires_at <= p_now
       or v_round.starts_used >= 3
       or v_round.attempts_counted >= v_round.attempts_allowed
       or exists (select 1 from screening_v2.call_sessions s
                   where s.interview_round_id = v_round.id
                     and s.status in ('created', 'waiting', 'in_progress'))
       or exists (select 1 from screening_v2.r1_meet_bookings b
                   where b.round_id = v_round.id
                     and b.status not in ('completed', 'cancelled', 'failed', 'drained')) then
      exit decide;
    end if;
    -- r1_send_round answered round_active before running its two phone checks, so they run here.
    declare
      p_candidate_id constant uuid := v_candidate_id;
    begin
      -- copied from r1_send_round (0128)
      if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and not (e.inbound_only and e.state = 'eligible') /* 0268: marked, nothing dials it */ and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
        v_reason := 'phone_engagement_active';
        exit decide;
      end if;
      if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then
        v_reason := 'phone_assessment_pending';
        exit decide;
      end if;
    end;
    -- The notice for the ROUND's audience.
    select t.* into v_template
      from screening_v2.interview_round_consent_templates t
     where t.is_active
       and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                         where x.is_active)
       and t.locale = v_round.consent_locale;
    if not found or jsonb_array_length(v_template.required_consents) = 0 then
      v_reason := 'consent_template_unavailable';
      exit decide;
    end if;
    -- The hold stays in its original month (as a reissue does); only the expiry moves.
    update screening_v2.interview_rounds
       set expires_at = v_expires, version = version + 1, updated_at = p_now
     where id = v_round.id;
    -- The live consent is superseded, never edited in place (routes/r1-candidate.ts); the
    -- recording erase trigger (0127) ignores `superseded`.
    update screening_v2.interview_round_consents
       set withdrawn_at = p_now,
           proof = coalesce(proof, '{}'::jsonb)
             || jsonb_build_object('decision', 'superseded', 'superseded_at', p_now)
     where round_id = v_round.id and withdrawn_at is null;
    v_round_id := v_round.id;
    v_status := 'pending';
    v_reason := 'eligible';
    v_result := 'relinked';
  end decide;

  -- The HR-attested consent of a created or re-linked round (D-M034-9 / D-M034-11): a normal live
  -- consent for the newest template, so admission and the API consent read accept it unchanged.
  if v_result is not null then
    insert into screening_v2.interview_round_consents
      (round_id, template_id, consents, proof, granted_at, method,
       attested_by_external_id, attested_at, india_location_attested)
    values (v_round_id, v_template.id, v_template.required_consents,
            jsonb_build_object(
              'decision', 'granted', 'method', 'hr_attested_ashby', 'captured_at', p_now,
              'template_version', v_template.version, 'locale', v_template.locale,
              'attested_by_external_id', p_ashby_scheduled_by_user_id,
              'attested_at', p_attested_at, 'india_location_attested', true,
              'source', 'ashby_interview_schedule',
              'ashby_interview_event_id', p_ashby_interview_event_id,
              'ashby_schedule_id', p_ashby_schedule_id),
            p_now, 'hr_attested_ashby', p_ashby_scheduled_by_user_id, p_attested_at, true);
  end if;

  -- The booking: every outcome from here on is recorded on the event's one row. A revival or a
  -- re-bind is a new bot generation with no ticket and no session of the old attempt.
  if v_has_booking then
    update screening_v2.r1_meet_bookings
       set ashby_schedule_id = p_ashby_schedule_id,
           ashby_application_id = p_ashby_application_id,
           ashby_interview_stage_id = p_ashby_interview_stage_id,
           ashby_interview_id = p_ashby_interview_id,
           ashby_scheduled_by_user_id = p_ashby_scheduled_by_user_id,
           ashby_updated_at = greatest(ashby_updated_at, p_ashby_updated_at),
           candidate_id = v_candidate_id,
           round_id = v_round_id,
           objective_profile = p_objective_profile,
           status = v_status,
           reason = v_reason,
           meet_url = p_meet_url,
           start_at = p_start_at,
           end_at = p_end_at,
           version = case when v_rebind then version + 1 else version end,
           key_attempt = case when v_rebind then 0 else key_attempt end,
           ticket_digest = case when v_rebind then null else ticket_digest end,
           ticket_not_before = case when v_rebind then null else ticket_not_before end,
           ticket_expires_at = case when v_rebind then null else ticket_expires_at end,
           ticket_claimed_at = case when v_rebind then null else ticket_claimed_at end,
           ticket_arms = case when v_rebind then 0 else ticket_arms end,
           session_id = case when v_rebind then null else session_id end,
           updated_at = p_now
     where id = v_booking.id
    returning * into v_booking;
  else
    insert into screening_v2.r1_meet_bookings
      (ashby_interview_event_id, ashby_schedule_id, ashby_application_id,
       ashby_interview_stage_id, ashby_interview_id, ashby_scheduled_by_user_id, ashby_updated_at,
       candidate_id, round_id, objective_profile, status, reason, meet_url, start_at, end_at,
       created_at, updated_at)
    values (p_ashby_interview_event_id, p_ashby_schedule_id, p_ashby_application_id,
            p_ashby_interview_stage_id, p_ashby_interview_id, p_ashby_scheduled_by_user_id,
            p_ashby_updated_at, v_candidate_id, v_round_id, p_objective_profile, v_status, v_reason,
            p_meet_url, p_start_at, p_end_at, p_now, p_now)
    returning * into v_booking;
  end if;

  if v_result is not null then
    v_out := jsonb_build_object(
      'status', v_result, 'booking_id', v_booking.id, 'round_id', v_booking.round_id,
      'candidate_id', v_booking.candidate_id, 'booking_status', v_booking.status,
      'reason', v_booking.reason, 'version', v_booking.version,
      'key_attempt', v_booking.key_attempt, 'round_expires_at', v_expires,
      'objective_profile', v_booking.objective_profile);
  else
    v_out := jsonb_build_object('status', v_status, 'reason', v_reason, 'booking_id', v_booking.id);
    if v_retry_after is not null then
      v_out := v_out || jsonb_build_object('retry_after', v_retry_after);
    end if;
  end if;
  if v_rebind then
    v_out := v_out || jsonb_build_object('rebound', true);
  end if;
  return v_out;
end;
$$;

-- r1_meet_create_round_from_public: 0163's body
create or replace function screening_v2.r1_meet_create_round_from_public(
  p_booking_id uuid,
  p_public_request_id uuid,
  p_candidate_id uuid,
  p_ashby_application_id text,
  p_meet_url text,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_created_by uuid,
  p_consent jsonb,
  p_slot_seats integer,
  p_public_day_limit integer,
  p_bot_day_limit integer,
  p_objective_profile text default 'r1_dex_sales',
  p_expiry_grace_sec integer default 7200,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_candidate_id constant uuid := p_candidate_id;
  v_consent_ok boolean;
  v_agreement jsonb;                                               -- 0163
  v_replay screening_v2.r1_meet_bookings%rowtype;
  v_day date;
  v_counts jsonb;
  v_refusal text;
  v_expires timestamptz;
  v_template screening_v2.interview_round_consent_templates%rowtype;
  v_role_id uuid;
  v_role_count integer;
  v_lapsed_id uuid;
  v_lapsed_version integer;
  v_candidate_status text;
  v_send jsonb;
  v_code text;
  v_live_id uuid;
  v_hold_minutes numeric;
  v_hold_month date;
  v_uncounted boolean;
  v_round screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_result text;
  v_booking screening_v2.r1_meet_bookings%rowtype;
begin
  -- 0163: the single-checkbox agreement, when the form sent one, is read apart and removed -- 0163
  -- from the consent before the closed-shape check below, which stays exactly as it was.   -- 0163
  v_agreement := p_consent -> 'agreement';                                               -- 0163
  if jsonb_typeof(p_consent) = 'object' then p_consent := p_consent - 'agreement'; end if;   -- 0163
  -- 1. Validation. Nothing is read or written.
  if p_booking_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'booking_id');
  end if;
  if p_public_request_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  if p_candidate_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'candidate_id');
  end if;
  if p_ashby_application_id is null or p_ashby_application_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'application_id');
  end if;
  if p_meet_url is null or p_meet_url !~ '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'meet_url');
  end if;
  if p_start_at is null or p_end_at is null
     or p_end_at - p_start_at not between interval '30 minutes' and interval '60 minutes' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'slot');
  end if;
  if p_created_by is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'created_by');
  end if;
  -- The form's consent, a closed shape: an object of template_version (1..64 chars), consents
  -- (1..8 unique keys), in_india (a JSON boolean) and the optional ip_prefix (1..64 chars) and
  -- user_agent (1..256 chars). Checked in steps, so no function ever sees a value of the wrong type.
  v_consent_ok := p_consent is not null and jsonb_typeof(p_consent) = 'object';
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_object_keys(p_consent) k(key)
                                 where k.key not in ('template_version', 'consents', 'in_india',
                                                     'ip_prefix', 'user_agent'))
      and coalesce(jsonb_typeof(p_consent -> 'template_version') = 'string', false)
      and coalesce(jsonb_typeof(p_consent -> 'consents') = 'array', false)
      and coalesce(jsonb_typeof(p_consent -> 'in_india') = 'boolean', false)
      and coalesce(jsonb_typeof(p_consent -> 'ip_prefix'), 'null') in ('null', 'string')
      and coalesce(jsonb_typeof(p_consent -> 'user_agent'), 'null') in ('null', 'string');
  end if;
  if v_consent_ok then
    v_consent_ok := char_length(p_consent ->> 'template_version') between 1 and 64
      and jsonb_array_length(p_consent -> 'consents') between 1 and 8
      and not exists (select 1 from jsonb_array_elements(p_consent -> 'consents') e(item)
                       where jsonb_typeof(e.item) <> 'string')
      and coalesce(char_length(p_consent ->> 'ip_prefix') between 1 and 64, true)
      and coalesce(char_length(p_consent ->> 'user_agent') between 1 and 256, true);
  end if;
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_array_elements_text(p_consent -> 'consents') e(item)
                                 where e.item !~ '^[a-z][a-z0-9_]{0,63}$')
      and (select count(distinct e.item) from jsonb_array_elements_text(p_consent -> 'consents') e(item))
          = jsonb_array_length(p_consent -> 'consents');
  end if;
  if v_consent_ok and v_agreement is not null then                                      -- 0163
    v_consent_ok := screening_v2.r1_meet_public_agreement_ok(v_agreement);              -- 0163
  end if;                                                                              -- 0163
  if not v_consent_ok then
    return jsonb_build_object('status', 'invalid_request', 'field', 'consent');
  end if;
  if p_slot_seats is null or p_slot_seats not between 1 and 15 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'seats');
  end if;
  if p_public_day_limit is null or p_public_day_limit not between 1 and 200
     or p_bot_day_limit is null or p_bot_day_limit not between 1 and 200 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'day_limit');
  end if;
  if p_objective_profile is null or p_objective_profile not in ('r1_dex_sales') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'profile');
  end if;
  if p_expiry_grace_sec is null or p_expiry_grace_sec not between 900 and 86400 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'grace');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  -- 2. Replay: the request id already made a booking (nothing is written).
  select * into v_replay
    from screening_v2.r1_meet_bookings b
   where b.public_request_id = p_public_request_id;
  if found then
    if v_replay.candidate_id = p_candidate_id
       and v_replay.ashby_application_id = p_ashby_application_id then
      return jsonb_build_object('status', 'replayed', 'booking_id', v_replay.id,
                                'start_at', v_replay.start_at, 'end_at', v_replay.end_at);
    end if;
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  -- 3. The booking id is new.
  if exists (select 1 from screening_v2.r1_meet_bookings b where b.id = p_booking_id) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'booking_id');
  end if;
  -- 4. A slot that has started is never booked.
  if p_start_at <= p_now then
    return jsonb_build_object('status', 'refused', 'code', 'in_past');
  end if;

  -- 5. The candidate lock, the replay again under it, then the IST day lock.
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_public:candidate:' || p_candidate_id::text, 0));
  select * into v_replay
    from screening_v2.r1_meet_bookings b
   where b.public_request_id = p_public_request_id;
  if found then
    if v_replay.candidate_id = p_candidate_id
       and v_replay.ashby_application_id = p_ashby_application_id then
      return jsonb_build_object('status', 'replayed', 'booking_id', v_replay.id,
                                'start_at', v_replay.start_at, 'end_at', v_replay.end_at);
    end if;
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  v_day := (p_start_at at time zone 'Asia/Kolkata')::date;
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_public:day:' || to_char(v_day, 'YYYY-MM-DD'), 0));

  -- 6. Capacity under the day lock.
  if screening_v2.r1_meet_public_slot_count(p_start_at, p_end_at, null) >= p_slot_seats then
    return jsonb_build_object('status', 'refused', 'code', 'slot_full');
  end if;
  v_counts := screening_v2.r1_meet_public_day_count(v_day, null);
  if (v_counts ->> 'public')::integer >= p_public_day_limit
     or (v_counts ->> 'total')::integer >= p_bot_day_limit then
    return jsonb_build_object('status', 'refused', 'code', 'day_full');
  end if;

  -- 7. The refusal predicates the precheck answers (§12).
  v_refusal := screening_v2.r1_meet_public_refusal(p_candidate_id, p_ashby_application_id, p_now);
  if v_refusal is not null then
    return jsonb_build_object('status', 'refused', 'code', v_refusal);
  end if;

  -- 8. The round creator, the bounded expiry, the form's consent and the role.
  if not exists (select 1 from auth.users u where u.id = p_created_by) then
    return jsonb_build_object('status', 'refused', 'code', 'created_by_unknown');
  end if;
  v_expires := p_end_at + make_interval(secs => p_expiry_grace_sec);
  if v_expires > p_now + interval '14 days' then
    return jsonb_build_object('status', 'refused', 'code', 'slot_too_far');
  end if;
  -- newest active notice (0142 step 7)
  select t.* into v_template
    from screening_v2.interview_round_consent_templates t
   where t.is_active
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active)
     and t.locale = 'en-IN';
  if not found or jsonb_array_length(v_template.required_consents) = 0 then
    return jsonb_build_object('status', 'refused', 'code', 'consent_template_unavailable');
  end if;
  if p_consent ->> 'template_version' <> v_template.version then
    return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
  end if;
  if not (v_template.required_consents <@ (p_consent -> 'consents'))
     or p_consent -> 'in_india' is distinct from 'true'::jsonb then
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');
  end if;
  if v_agreement is not null   -- 0163
     and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then   -- 0163
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');   -- 0163
  end if;   -- 0163
  select count(*), (array_agg(r.id))[1] into v_role_count, v_role_id
    from screening_v2.roles r
   where r.interview_kind = 'sales_r1';
  if v_role_count <> 1 then
    return jsonb_build_object('status', 'refused', 'code', 'role_not_configured');
  end if;

  -- 9a. A lapsed Meet round that nothing can use any more is expired, as the sweep would do. The
  -- booking being created is not one of its live bookings (0142 compares the Ashby event id, a
  -- public booking has none: R01 1.3).
  -- copied from r1_meet_create_round_from_ashby (0142) step 8a, is distinct from
  select r.id, r.version into v_lapsed_id, v_lapsed_version
    from screening_v2.interview_rounds r
   where r.candidate_id = v_candidate_id and r.kind = 'sales_r1' and r.channel = 'meet'
     and r.status = 'invited' and r.starts_used = 0 and r.expires_at <= p_now
     and not exists (select 1 from screening_v2.call_sessions s
                      where s.interview_round_id = r.id
                        and s.status in ('created', 'waiting', 'in_progress'))
     and not exists (select 1 from screening_v2.r1_meet_bookings o
                      where o.round_id = r.id
                        and o.status not in ('completed', 'cancelled', 'failed', 'drained')
                        and o.id is distinct from p_booking_id)
   limit 1;
  if v_lapsed_id is not null then
    perform screening_v2.r1_transition_round(v_lapsed_id, 'expire', v_lapsed_version, null, null, p_now);
  end if;

  -- 9b. The round, through r1_send_round. The digest's preimage is never stored or returned.
  -- One R1 per candidate, read again once r1_send_round has made a NEW round: §12 skips
  -- r1_completed when it finds a round to re-link, and that round can stop being live before
  -- r1_send_round reads the candidate's rounds under the settings lock (HR's cancel, the sweep, a
  -- late counted attempt), so r1_send_round answers ok. The §12 predicate is read as is (the new
  -- round, invited with no counted attempt, matches neither conjunct). A hit raises R1M01, which
  -- only this block raises and catches: its subtransaction undoes the new round, its hold and the
  -- month row, and the create answers refused r1_completed. Any other error is not caught.
  begin
    -- copied from r1_meet_create_round_from_ashby (0142) step 9
    select c.status into v_candidate_status
      from screening_v2.candidates c
     where c.id = v_candidate_id;
    v_send := screening_v2.r1_send_round(
      v_candidate_id, v_role_id, p_created_by,
      encode(sha256(convert_to('r1-meet-unusable:' || gen_random_uuid()::text || ':'
                               || gen_random_uuid()::text, 'UTF8')), 'hex'),
      v_candidate_status, v_expires, p_now);
    v_code := v_send ->> 'status';
    if v_code = 'ok'
       and exists (select 1 from screening_v2.interview_rounds r
                    where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
                      and (r.status = 'completed' or r.attempts_counted > 0)) then
      raise exception 'r1_meet_create_round_from_public: the candidate already has an R1'
        using errcode = 'R1M01';
    end if;
  exception when sqlstate 'R1M01' then
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
  end;
  if v_code in ('disabled', 'paused', 'candidate_ineligible', 'role_not_configured',
                'phone_engagement_active', 'phone_assessment_pending', 'capacity_exhausted') then
    return jsonb_build_object('status', 'refused', 'code', v_code);
  end if;
  if v_code is distinct from 'ok' and v_code is distinct from 'round_active' then
    raise exception 'r1_meet_create_round_from_public: unexpected answer from r1_send_round'
      using errcode = 'P0001';
  end if;
  if v_code = 'ok' then
    v_round_id := (v_send ->> 'id')::uuid;
    -- Allowed by trg_interview_rounds_channel_locked: invited, unstarted, no consent yet.
    update screening_v2.interview_rounds set channel = 'meet' where id = v_round_id;
    v_result := 'created';
  else
    -- 9c. Re-link. r1_send_round already holds the settings row; take the live round's hold
    -- month (exactly as the round transitions do) and then the round.
    -- copied from r1_meet_create_round_from_ashby (0142) step 10
    select r.id, r.held_minutes, r.hold_month, r.charged_attempt_number > r.attempts_counted
      into v_live_id, v_hold_minutes, v_hold_month, v_uncounted
      from screening_v2.interview_rounds r
     where r.candidate_id = v_candidate_id and r.kind = 'sales_r1'
       and r.status in ('invited', 'in_progress');
    if v_live_id is null then
      return jsonb_build_object('status', 'refused', 'code', 'already_booked');
    end if;
    if v_hold_minutes > 0 then
      if v_hold_month is null then
        return jsonb_build_object('status', 'refused', 'code', 'already_booked');
      end if;
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    elsif v_uncounted and v_hold_month is not null then
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    end if;
    select * into v_round from screening_v2.interview_rounds where id = v_live_id for update;
    -- Reusable: a Meet round that is still live and unexpired (so its hold still counts and no
    -- capacity re-check is needed), has starts and attempts left, no live session and no live
    -- booking. A browser round is never taken over.
    -- copied from r1_meet_create_round_from_ashby (0142) step 10 reuse
    if v_round.id is null
       or v_round.channel <> 'meet'
       or v_round.status not in ('invited', 'in_progress')
       or v_round.expires_at <= p_now
       or v_round.starts_used >= 3
       or v_round.attempts_counted >= v_round.attempts_allowed
       or exists (select 1 from screening_v2.call_sessions s
                   where s.interview_round_id = v_round.id
                     and s.status in ('created', 'waiting', 'in_progress'))
       or exists (select 1 from screening_v2.r1_meet_bookings b
                   where b.round_id = v_round.id
                     and b.status not in ('completed', 'cancelled', 'failed', 'drained')) then
      return jsonb_build_object('status', 'refused', 'code', 'already_booked');
    end if;
    -- r1_send_round answered round_active before running its two phone checks, so they run here.
    -- copied from r1_send_round (0128)
    if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and not (e.inbound_only and e.state = 'eligible') /* 0268: marked, nothing dials it */ and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
      return jsonb_build_object('status', 'refused', 'code', 'phone_engagement_active');
    end if;
    if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then
      return jsonb_build_object('status', 'refused', 'code', 'phone_assessment_pending');
    end if;
    -- The notice for the ROUND's audience, and the form's consent against it.
    -- newest active notice (0142 step 7)
    select t.* into v_template
      from screening_v2.interview_round_consent_templates t
     where t.is_active
       and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                         where x.is_active)
       and t.locale = v_round.consent_locale;
    if not found or jsonb_array_length(v_template.required_consents) = 0 then
      return jsonb_build_object('status', 'refused', 'code', 'consent_template_unavailable');
    end if;
    if p_consent ->> 'template_version' <> v_template.version then
      return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
    end if;
    if not (v_template.required_consents <@ (p_consent -> 'consents'))
       or p_consent -> 'in_india' is distinct from 'true'::jsonb then
      return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');
    end if;
    if v_agreement is not null   -- 0163
       and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then   -- 0163
      return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');   -- 0163
    end if;   -- 0163
    -- The hold stays in its original month (as a reissue does); only the expiry moves.
    update screening_v2.interview_rounds
       set expires_at = v_expires, version = version + 1, updated_at = p_now
     where id = v_round.id;
    -- The live consent is superseded, never edited in place (routes/r1-candidate.ts); the
    -- recording erase trigger (0127) ignores `superseded`.
    update screening_v2.interview_round_consents
       set withdrawn_at = p_now,
           proof = coalesce(proof, '{}'::jsonb)
             || jsonb_build_object('decision', 'superseded', 'superseded_at', p_now)
     where round_id = v_round.id and withdrawn_at is null;
    v_round_id := v_round.id;
    v_result := 'relinked';
  end if;

  -- 10. The candidate's own consent from the form: a normal candidate_web row (method and the
  -- attestation columns keep their defaults: candidate_web, NULL), so admission and the API
  -- consent read accept it unchanged. The stored keys are the notice's required set.
  insert into screening_v2.interview_round_consents
    (round_id, template_id, consents, proof, granted_at)
  values (v_round_id, v_template.id, v_template.required_consents,
          jsonb_build_object(
            'decision', 'granted', 'captured_at', p_now,
            'template_version', v_template.version, 'locale', v_template.locale,
            'ip_prefix', p_consent ->> 'ip_prefix', 'user_agent', p_consent ->> 'user_agent',
            'source', 'r1_public_booking', 'channel', 'meet',
            'india_location_confirmed', true)
            || case when v_agreement is null then '{}'::jsonb else jsonb_build_object('agreement', v_agreement) end,   -- 0163
          p_now);

  -- The booking: public, no Ashby event, schedule or scheduler; the calendar event id is the
  -- booking id without dashes (the event S06 created before this call).
  insert into screening_v2.r1_meet_bookings
    (id, source, ashby_interview_event_id, ashby_schedule_id, ashby_application_id,
     ashby_interview_stage_id, ashby_interview_id, ashby_scheduled_by_user_id, ashby_updated_at,
     candidate_id, round_id, objective_profile, status, reason, meet_url, start_at, end_at,
     google_calendar_event_id, calendar_state, public_request_id, created_at, updated_at)
  values (p_booking_id, 'public_page', null, null, p_ashby_application_id,
          null, null, null, null,
          p_candidate_id, v_round_id, p_objective_profile, 'pending', 'eligible', p_meet_url,
          p_start_at, p_end_at,
          replace(p_booking_id::text, '-', ''), 'created', p_public_request_id, p_now, p_now)
  returning * into v_booking;

  -- The bot, the calendar invite and the Ashby "Booked" tag (contracts section 5).
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'ensure_bot', 'booking_id', v_booking.id),
          'r1-meet:ensure-bot:' || v_booking.id::text, 10)
  on conflict do nothing;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'calendar_sync', 'op', 'invite', 'booking_id', v_booking.id),
          'r1-meet:calendar:' || v_booking.id::text || ':invite', 10)
  on conflict do nothing;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'ashby_booked_tag', 'op', 'add', 'booking_id', v_booking.id),
          'r1-meet:ashby-tag:' || v_booking.id::text || ':add', 10)
  on conflict do nothing;

  return jsonb_build_object(
    'status', 'booked', 'result', v_result, 'booking_id', v_booking.id,
    'round_id', v_booking.round_id, 'candidate_id', v_booking.candidate_id,
    'start_at', v_booking.start_at, 'end_at', v_booking.end_at,
    'version', v_booking.version, 'key_attempt', v_booking.key_attempt,
    'round_expires_at', v_expires);
end;
$$;

-- r1_meet_public_refusal: 0151's body
create or replace function screening_v2.r1_meet_public_refusal(
  p_candidate_id uuid,
  p_ashby_application_id text,
  p_now timestamptz
)
returns text
language plpgsql
stable
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_candidate_id constant uuid := p_candidate_id;
  v_link_found boolean;
  v_link_candidate uuid;
  v_link_terminal text;
  v_link_mapping uuid;
  v_link_person text;
  v_round screening_v2.interview_rounds%rowtype;
  v_reusable boolean := true;
  v_lapsed_id uuid;
  v_lapsed_version integer;
  v_locale text := 'en-IN';
  v_role_count integer;
  v_template screening_v2.interview_round_consent_templates%rowtype;
  v_settings screening_v2.r1_settings%rowtype;
begin
  -- The Ashby application link, by its verbatim id, bound to THIS candidate, and its Ashby person.
  select l.candidate_id, l.terminal_state, l.job_mapping_id, l.external_candidate_id
    into v_link_candidate, v_link_terminal, v_link_mapping, v_link_person
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
  v_link_found := found;
  if not v_link_found or v_link_candidate is distinct from p_candidate_id then
    return 'application_unknown';
  end if;
  if v_link_terminal is not null then
    return 'application_terminal';
  end if;
  -- ▼ 0151 M035-DUP-a the link's own mapping, or the live mapping of the same job
  -- A link keeps the mapping it was imported under (0109 never re-points history). When that
  -- mapping was archived and the job was mapped again, the job's ONE live enabled row counts.
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link_mapping and m.status = 'enabled' and m.archived_at is null)
     and not exists (select 1
                       from screening_v2.ashby_job_mappings lm
                       join screening_v2.ashby_job_mappings jm
                         on jm.provider = lm.provider and jm.external_job_id = lm.external_job_id
                      where lm.id = v_link_mapping
                        and jm.status = 'enabled' and jm.archived_at is null) then
    return 'mapping_unavailable';
  end if;
  -- ▲ 0151 M035-DUP-a the link's own mapping, or the live mapping of the same job
  -- copied from 0130 subject_request_hold
  if exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = p_candidate_id
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')
  ) then
    return 'dsar_hold';
  end if;
  -- The same Ashby person held under ANOTHER local candidate (contracts 9, S04 F2): one person can
  -- have two candidate rows (two applications imported apart), and a hold on either covers the
  -- person. The 0130 lists, on every local candidate linked to this link's Ashby candidate id.
  -- Both person reads scan the links table (external_candidate_id has no index, as 0134 notes):
  -- fine at today's size; a later migration can add one on lower(external_candidate_id).
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
      join screening_v2.data_subject_requests d on d.candidate_id = l2.candidate_id
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')
  ) then
    return 'dsar_hold';
  end if;
  if not exists (select 1 from screening_v2.candidates c
                  where c.id = p_candidate_id and c.decision_use_blocked_at is null) then
    return 'candidate_ineligible';
  end if;
  -- ... and the same person blocked from decisions under another local candidate.
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
      join screening_v2.candidates c on c.id = l2.candidate_id
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and c.decision_use_blocked_at is not null
  ) then
    return 'candidate_ineligible';
  end if;

  -- A live booking of either source.
  if exists (select 1 from screening_v2.r1_meet_bookings b
              where b.candidate_id = p_candidate_id
                and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')) then
    return 'already_booked';
  end if;
  -- ▼ 0151 M035-DUP-b a live booking or live R1 round of the same Ashby person elsewhere
  -- One person can have several local candidate rows (one per Ashby application). A live booking
  -- or a live sales_r1 round on ANOTHER row of the same Ashby candidate id (case ignored) answers
  -- already_booked, so one person never holds two R1 bookings. A lapsed invited round is not live.
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and l2.candidate_id is not null
       and l2.candidate_id <> p_candidate_id
       and (exists (select 1 from screening_v2.r1_meet_bookings b2
                     where b2.candidate_id = l2.candidate_id
                       and b2.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
            or exists (select 1 from screening_v2.interview_rounds r2
                        where r2.candidate_id = l2.candidate_id and r2.kind = 'sales_r1'
                          and (r2.status = 'in_progress' or (r2.status = 'invited' and r2.expires_at > p_now))))
  ) then
    return 'already_booked';
  end if;
  -- ▲ 0151 M035-DUP-b a live booking or live R1 round of the same Ashby person elsewhere
  -- The candidate's live round: at most one (uq_interview_rounds_candidate_kind_live, 0115).
  select * into v_round
    from screening_v2.interview_rounds r
   where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
     and r.status in ('invited', 'in_progress');
  -- Expirable: the lapsed Meet round the create would expire first (0142 step 8a). Without a
  -- booking of the caller yet, no booking is left out.
  -- copied from r1_meet_create_round_from_ashby (0142) step 8a, without the event conjunct
  select r.id, r.version into v_lapsed_id, v_lapsed_version
    from screening_v2.interview_rounds r
   where r.candidate_id = v_candidate_id and r.kind = 'sales_r1' and r.channel = 'meet'
     and r.status = 'invited' and r.starts_used = 0 and r.expires_at <= p_now
     and not exists (select 1 from screening_v2.call_sessions s
                      where s.interview_round_id = r.id
                        and s.status in ('created', 'waiting', 'in_progress'))
     and not exists (select 1 from screening_v2.r1_meet_bookings o
                      where o.round_id = r.id
                        and o.status not in ('completed', 'cancelled', 'failed', 'drained'))
   limit 1;
  -- Reusable: the live round the create would re-link (0142 step 10).
  -- copied from r1_meet_create_round_from_ashby (0142) step 10 reuse
  if v_round.id is null
     or v_round.channel <> 'meet'
     or v_round.status not in ('invited', 'in_progress')
     or v_round.expires_at <= p_now
     or v_round.starts_used >= 3
     or v_round.attempts_counted >= v_round.attempts_allowed
     or exists (select 1 from screening_v2.call_sessions s
                 where s.interview_round_id = v_round.id
                   and s.status in ('created', 'waiting', 'in_progress'))
     or exists (select 1 from screening_v2.r1_meet_bookings b
                 where b.round_id = v_round.id
                   and b.status not in ('completed', 'cancelled', 'failed', 'drained')) then
    v_reusable := false;
  end if;
  if v_round.id is not null and not v_reusable and v_lapsed_id is null then
    return 'already_booked';
  end if;
  -- One R1 per candidate: nothing to re-link (an expirable round is not live), and a round that is
  -- completed or holds a counted attempt (HR's retake round once cancelled or expired keeps its
  -- count). The create re-reads exactly this predicate after r1_send_round makes a new round.
  if not v_reusable
     and exists (select 1 from screening_v2.interview_rounds r
                  where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
                    and (r.status = 'completed' or r.attempts_counted > 0)) then
    return 'r1_completed';
  end if;

  -- copied from r1_send_round (0128)
  if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and not (e.inbound_only and e.state = 'eligible') /* 0268: marked, nothing dials it */ and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
    return 'phone_engagement_active';
  end if;
  if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then
    return 'phone_assessment_pending';
  end if;

  select count(*) into v_role_count
    from screening_v2.roles r
   where r.interview_kind = 'sales_r1';
  if v_role_count <> 1 then
    return 'role_not_configured';
  end if;

  -- The notice: the re-linked round's audience, else the public (en-IN) one.
  if v_reusable then
    v_locale := v_round.consent_locale;
  end if;
  -- newest active notice (0142 step 7)
  select t.* into v_template
    from screening_v2.interview_round_consent_templates t
   where t.is_active
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active)
     and t.locale = v_locale;
  if not found or jsonb_array_length(v_template.required_consents) = 0 then
    return 'consent_template_unavailable';
  end if;

  select * into v_settings from screening_v2.r1_settings where singleton;
  if not found or not v_settings.enabled then
    return 'disabled';
  end if;
  if v_settings.paused then
    return 'paused';
  end if;
  if not v_reusable then
    -- copied from r1_send_round (0128) capacity
    if coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then
      return 'capacity_exhausted';
    end if;
  end if;
  return null;
end;
$$;

revoke all on function screening_v2.phone_cycle_max() from public, anon, authenticated;
grant execute on function screening_v2.phone_cycle_max() to service_role;
revoke all on function screening_v2.phone_outbound_cycles(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_outbound_cycles(uuid) to service_role;
revoke all on function screening_v2.whatsapp_own_round(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_own_round(uuid) to service_role;
revoke all on function screening_v2.whatsapp_round_hidden(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_round_hidden(uuid) to service_role;
revoke all on function screening_v2.whatsapp_round_waiting(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_round_waiting(uuid) to service_role;
revoke all on function screening_v2.whatsapp_thread_waiting(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_thread_waiting(uuid) to service_role;
revoke all on function screening_v2.whatsapp_reply_tells(text) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_reply_tells(text) to service_role;
revoke all on function screening_v2.whatsapp_tap_clock(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_clock(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_honoured(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_honoured(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_day_left(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_day_left(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_now_fits(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_now_fits(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_asked_call(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_asked_call(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_open(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_open(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_round(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_round(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_spent(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_spent(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_rest(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_rest(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tell_lost(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tell_lost(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_message(uuid, jsonb, text, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_message(uuid, jsonb, text, text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_ask_reply(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_ask_reply(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_queue_reply(uuid, text, timestamptz, uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_queue_reply(uuid, text, timestamptz, uuid) to service_role;
revoke all on function screening_v2.open_phone_inbound_cycle(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_answer(text, text, text, timestamptz, text, boolean, text, text[], boolean, boolean) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_answer(text, text, text, timestamptz, text, boolean, text, text[], boolean, boolean) to service_role;
revoke all on function screening_v2.request_phone_rescreen(uuid, text, text, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.request_phone_rescreen(uuid, text, text, text, uuid, timestamptz) to service_role;
revoke all on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_whatsapp_gate(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_whatsapp_gate(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.phone_due_row_dialable(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_due_row_dialable(uuid, timestamptz) to service_role;
revoke all on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_press(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_press(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_followups(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_followups(timestamptz, integer) to service_role;
revoke all on function screening_v2.whatsapp_plan(timestamptz, integer, integer, integer, boolean, text[]) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_plan(timestamptz, integer, integer, integer, boolean, text[]) to service_role;
revoke all on function screening_v2.whatsapp_claim(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_claim(timestamptz, integer) to service_role;
revoke all on function screening_v2.whatsapp_settle(uuid, text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_settle(uuid, text, text, text, text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_reconcile(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_reconcile(timestamptz, integer) to service_role;
revoke all on function screening_v2.whatsapp_natural_rang_in(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_rang_in(uuid) to service_role;
revoke all on function screening_v2.whatsapp_natural_call_state(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_call_state(uuid) to service_role;
revoke all on function screening_v2.whatsapp_natural_ringing(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_ringing(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_ack_code(uuid, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_ack_code(uuid, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_ack(uuid, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_ack(uuid, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_again(uuid, jsonb, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_again(uuid, jsonb, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_not_stop(uuid, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_not_stop(uuid, text, timestamptz, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_now_said(uuid, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_now_said(uuid, text, uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_team_call(uuid) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_team_call(uuid) to service_role;
revoke all on function screening_v2.whatsapp_natural_offer(uuid, timestamptz, timestamptz, timestamptz, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_offer(uuid, timestamptz, timestamptz, timestamptz, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_hold_until(uuid, timestamptz, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_hold_until(uuid, timestamptz, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_settle_held(timestamptz, boolean) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_settle_held(timestamptz, boolean) to service_role;
revoke all on function screening_v2.whatsapp_natural_time_route(uuid, jsonb, jsonb, text, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_time_route(uuid, jsonb, jsonb, text, text, timestamptz, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_wish(uuid, jsonb, timestamptz, boolean, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_wish(uuid, jsonb, timestamptz, boolean, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_route(uuid, jsonb, text, text, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_route(uuid, jsonb, text, text, text, timestamptz, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_claim(timestamptz, integer, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_claim(timestamptz, integer, integer) to service_role;
revoke all on function screening_v2.whatsapp_natural_settle(uuid, timestamptz, text, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_settle(uuid, timestamptz, text, jsonb, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_record_inbound(jsonb, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_record_inbound(jsonb, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_apply_statuses(jsonb, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_apply_statuses(jsonb, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_apply(uuid, text, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_apply(uuid, text, text, timestamptz, boolean, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_book_say(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_book_say(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_book_cancel(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_book_cancel(uuid, timestamptz, timestamptz) to service_role;
revoke all on function screening_v2.phone_route_admit(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_route_admit(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.r1_send_round(uuid, uuid, uuid, text, text, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_send_round(uuid, uuid, uuid, text, text, timestamptz, timestamptz) to service_role;
revoke all on function screening_v2.r1_meet_create_round_from_ashby(uuid, text, text, text, text, text, timestamptz, timestamptz, text, timestamptz, timestamptz, uuid, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_create_round_from_ashby(uuid, text, text, text, text, text, timestamptz, timestamptz, text, timestamptz, timestamptz, uuid, text, integer, timestamptz) to service_role;
revoke all on function screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz) to service_role;
revoke all on function screening_v2.r1_meet_public_refusal(uuid, text, timestamptz) from public, anon, authenticated, service_role;

-- ── the check on the round number: last, so the table is closed to others only for a moment ────────────────────────────
do $$
begin
  for i in 1..100 loop
    begin
      lock table screening_v2.phone_engagements in access exclusive mode nowait;
      return;
    exception when lock_not_available then null;
    end;
    perform pg_sleep(0.1);
  end loop;
  raise exception '0268: phone_engagements stayed busy for 10 seconds' using errcode = 'lock_not_available';
end;
$$;
alter table screening_v2.phone_engagements drop constraint if exists chk_phone_engagements_cycle_number;
alter table screening_v2.phone_engagements
  add constraint chk_phone_engagements_cycle_number check (cycle_number between 1 and 50) not valid;
alter table screening_v2.phone_engagements validate constraint chk_phone_engagements_cycle_number;

notify pgrst, 'reload schema';
