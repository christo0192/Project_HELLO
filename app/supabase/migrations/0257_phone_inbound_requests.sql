-- =====================================================================
-- 0257_phone_inbound_requests.sql: the call-back line and the request paths know the inbound screening
--
-- WHY. 0256 lets a candidate who calls us be screened on that call, and marks a cycle opened that way
-- `inbound_only`: nothing dials it. This file covers what 0256 left out: the hang-up and the keys of such a
-- call, its two outcomes, and the requests that turn a marked cycle into a normal one.
--
-- THE RULE FOR A MARKED CYCLE. A request that is HONOURED clears the marker, in the same transaction and after
-- every refusal, so a refused request changes nothing. A person who asked not to be called stays marked for
-- every path. After "wrong person" on an inbound call only the team can start calls again, or a later call on which
-- the person consents, books, or asks to be called another time.
--
-- RE-DECLARED (12 functions): each is its newest body byte for byte plus the lines between
-- `▼ M065 inbound` and `▲ M065 inbound` (app/api/src/__tests__/m065-inbound-migration.test.ts). Every added
-- line tests something no row has while the inbound screening is off, so today's answers do not change.
--
-- OUTCOMES of a call row: `bridged` (a conversation took place) and `caller_left` (hung up before it).
--
-- DEPLOY. Two CHECKs are dropped and added again on a small table; the rest are function bodies. No custom SET
-- clause beyond search_path (the migration role is not a superuser). Merge outside calling hours.
-- ROLLBACK. app/supabase/rollback/m065_pr1b_rollback.sql (its header is the runbook).
-- =====================================================================

set local lock_timeout = '5s';

-- The one table this file alters, taken without queueing: a waiting exclusive lock would hold up calls.
do $$
begin
  for i in 1..100 loop
    begin
      lock table screening_v2.phone_inbound_calls in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      null;
    end;
    perform pg_sleep(0.1);
  end loop;
  raise exception '0257: phone_inbound_calls stayed busy for 10 seconds; nothing was changed, run it again';
end;
$$;

alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_outcome;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_outcome check (outcome is null or outcome in (
    'stamped','again','in_call','closed','booked','soon','out_of_hours','tomorrow',
    'unmatched','opted_out','opt_out_no_candidate','opt_out_failed','opt_out_cancelled',
    'no_key','rate_limited','bridged','caller_left'));
alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_fallback;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_fallback check (
  bot_fallback is null or bot_fallback in (
    'caller_left','deadline','barrier','room_error','session_error','dial_failed','replay',
    'worker_no_join','worker_refused','header_mismatch','lease_reclaimed','provider_event',
    'capacity','server','admit_refused','not_routable','sql_stop','lock_timeout','bot_lost'));

-- The dial result says the caller talked to the bot. Safe to call twice; it never changes an outcome.
--   {"status":"ok"|"not_answered"|"not_found"}
create or replace function screening_v2.phone_inbound_mark_bridged(p_call_uuid text, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ok boolean;
begin
  update screening_v2.phone_inbound_calls i
     set outcome = 'bridged', step = 'done', updated_at = p_now
   where i.plivo_call_uuid = p_call_uuid
     and i.route = 'bot'
     and i.outcome is null
     and i.bot_fallback is null
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.id = i.inbound_attempt_id and a.answered_at is not null);
  if found then
    return jsonb_build_object('status', 'ok');
  end if;
  select coalesce(i.outcome = 'bridged', false) or coalesce(i.bot_fallback = 'bot_lost', false) into v_ok
    from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = p_call_uuid;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  return jsonb_build_object('status', case when v_ok then 'ok' else 'not_answered' end);
end;
$$;

-- The bot was lost in the middle of the conversation and the caller now hears the recorded message: its keys
-- count again, from this moment. `bot_lost` marks the row: phone_inbound_mark_bridged and a second call of this
-- function leave it alone, so a key already pressed is never undone. The hang-up still writes `bridged` when no
-- key was pressed. Any other call, and one that ended normally: nothing changes.
--   {"status":"ok"|"not_found"}   ok = the keys work
create or replace function screening_v2.phone_inbound_bot_lost(p_call_uuid text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.phone_inbound_calls i
     set step = 'greeted', greeted_at = p_now, bot_fallback = 'bot_lost', updated_at = p_now
   where i.plivo_call_uuid = p_call_uuid
     and i.route = 'bot'
     and i.outcome is null
     and i.bot_fallback is null
     and i.ended_at is null
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.id = i.inbound_attempt_id and a.answered_at is not null);
  if found or exists (select 1 from screening_v2.phone_inbound_calls i
                       where i.plivo_call_uuid = p_call_uuid and i.bot_fallback = 'bot_lost') then
    return jsonb_build_object('status', 'ok');
  end if;
  return jsonb_build_object('status', 'not_found');
end;
$$;

-- True while the wait on an engagement is the one end_phone_inbound_attempt_unbridged wrote for its newest
-- attempt: that attempt ended without the bot, no other wait stood when it did (the end function writes its own
-- only then), and nobody has moved the time since. Read by a key press and a tap, never by a planner or a sweep.
create or replace function screening_v2.phone_inbound_guard_hold(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select a.kind = 'inbound' and a.state = 'abandoned' and a.abandon_reason = 'infra_deferred'
           and (a.inbound_prior_next_eligible_at is null or a.inbound_prior_next_eligible_at <= a.ended_at)
           and e.next_eligible_at = a.ended_at + screening_v2.phone_inbound_unbridged_guard()
      from screening_v2.phone_engagements e
      join screening_v2.phone_call_attempts a on a.engagement_id = e.id
     where e.id = p_engagement_id and e.state in ('eligible','awaiting_retry') and e.terminal_at is null
     order by a.admitted_at desc, a.attempt_seq desc
     limit 1), false);
$$;
revoke all on function screening_v2.phone_inbound_guard_hold(uuid) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_mark_bridged(text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_mark_bridged(text, timestamptz) to service_role;
revoke all on function screening_v2.phone_inbound_bot_lost(text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_bot_lost(text, timestamptz) to service_role;

-- Re-declared functions: the newest body, byte for byte, plus the lines between the markers.
-- phone_inbound_marker_hold: 0256, line 387.
create or replace function screening_v2.phone_inbound_marker_hold(p_engagement_id uuid, p_by_ta boolean)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng   screening_v2.phone_engagements%rowtype;
  v_phone text;
begin
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id;
  if not found or v_eng.terminal_at is not null or not v_eng.inbound_only then
    return null;
  end if;
  select c.phone_e164 into v_phone from screening_v2.candidates c where c.id = v_eng.candidate_id;
  if exists (select 1 from screening_v2.phone_suppressions s where s.candidate_id = v_eng.candidate_id)
     or (v_phone is not null
         and exists (select 1 from screening_v2.phone_suppressions s
                      where s.phone_sha256 = screening_v2.sha256_hex(v_phone))) then
    return 'suppressed';
  end if;
  -- Somebody on that phone said the candidate is not there. Only the team may start dialling again,
  -- until a later inbound call goes well (the newest one is read).
  if not coalesce(p_by_ta, false)
     and (select a.inbound_note from screening_v2.phone_call_attempts a
           where a.engagement_id = v_eng.id and a.kind = 'inbound'
           order by a.admitted_at desc, a.attempt_seq desc
           limit 1) = 'wrong_person' then
    return 'held_wrong_person';
  end if;
  -- ▼ M065 inbound hold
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
  return null;
end;
$$;

-- phone_inbound_clear_marker: 0256, line 423.
create or replace function screening_v2.phone_inbound_clear_marker(
  p_engagement_id uuid, p_now timestamptz, p_by_ta boolean)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_hold text;
begin
  -- ▼ M065 inbound wait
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
  perform 1 from screening_v2.phone_engagements e
    where e.id = p_engagement_id and e.terminal_at is null and e.inbound_only
    for update;
  if not found then
    return 'not_marked';
  end if;
  v_hold := screening_v2.phone_inbound_marker_hold(p_engagement_id, p_by_ta);
  if v_hold is not null then
    return v_hold;
  end if;
  update screening_v2.phone_engagements
     set inbound_only = false,
         -- The two reasons below describe a marked cycle only.
         state_reason = case when state_reason in ('inbound_waiting','inbound_opted_out') then null else state_reason end,
         version = version + 1, updated_at = p_now
   where id = p_engagement_id;
  return 'cleared';
end;
$$;

-- phone_callback_hangup: 0253, line 727.
create or replace function screening_v2.phone_callback_hangup(
  p_call_uuid    text,
  p_bill_seconds integer,
  p_now          timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
-- ▼ M065 inbound declare
declare
  v_end text;
-- ▲ M065 inbound declare
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now) then
    return 'unknown';
  end if;
  perform screening_v2.phone_inbound_retention(p_now);
  -- ▼ M065 inbound hang-up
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
  update screening_v2.phone_inbound_calls
     set ended_at = coalesce(ended_at, p_now),
         bill_seconds = coalesce(bill_seconds,
                                 case when p_bill_seconds is null then null
                                      else greatest(0, least(p_bill_seconds, 86400)) end),
         outcome = coalesce(outcome, case step when 'confirm_9' then 'opt_out_cancelled' else 'no_key' end),
         step = 'done',
         updated_at = p_now
   where plivo_call_uuid = p_call_uuid;
  return case when found then 'ok' else 'unknown' end;
end;
$$;

-- phone_callback_digits: 0253, line 579.
create or replace function screening_v2.phone_callback_digits(
  p_call_uuid text,
  p_digits    text,
  p_from      text,
  p_now       timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_in  screening_v2.phone_inbound_calls%rowtype;
  v_d   text;
  v_out text;
  v_say text;
  v_cid uuid;
  v_res jsonb;
  v_n   integer;
  v_bad integer;
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'stale');
  end if;
  select * into v_in from screening_v2.phone_inbound_calls where plivo_call_uuid = p_call_uuid for update;
  -- ▼ M065 inbound keys
  -- After a bot call that failed the message starts late: the 180 seconds below run from that moment.
  v_in.created_at := coalesce(v_in.greeted_at, v_in.created_at);
  -- ▲ M065 inbound keys
  if not found or v_in.created_at <= p_now - interval '180 seconds' or v_in.step = 'done' then
    return jsonb_build_object('status', 'stale');
  end if;

  v_d := case when p_digits ~ '^[0-9*#]$' then p_digits else 'other' end;

  if v_in.step = 'greeted' then
    if v_d = '1' and v_in.greeting = 'open' then
      update screening_v2.phone_inbound_calls
         set key_pressed = '1', step = 'done', updated_at = p_now
       where id = v_in.id;
      if v_in.matched_engagement_id is null then
        v_out := 'unmatched';
      else
        v_out := screening_v2.phone_callback_press(v_in.id, p_now);
      end if;
      update screening_v2.phone_inbound_calls
         set outcome = v_out, updated_at = p_now
       where id = v_in.id;
      v_say := 'press1';
    elsif v_d = '9' then
      update screening_v2.phone_inbound_calls
         set key_pressed = '9', step = 'confirm_9', updated_at = p_now
       where id = v_in.id;
      v_out := null;
      v_say := 'confirm9';
    else
      update screening_v2.phone_inbound_calls
         set key_pressed = 'other', step = 'done', outcome = 'no_key', updated_at = p_now
       where id = v_in.id;
      v_out := 'no_key';
      v_say := 'goodbye';
    end if;
  else
    -- step = 'confirm_9'
    if v_d = '9' then
      v_n := 0;
      v_bad := 0;
      if p_from is null or p_from !~ '^\+91[6-9][0-9]{9}$' then
        v_out := 'opt_out_failed';
      else
        for v_cid in select c.id from screening_v2.candidates c
                      where c.phone_e164 = p_from order by c.id limit 50 loop
          v_n := v_n + 1;
          v_res := screening_v2.suppress_candidate_phone(v_cid, 'candidate_opt_out', 'candidate', null, p_now);
          if v_res ->> 'status' is distinct from 'ok' then
            v_bad := v_bad + 1;
          end if;
        end loop;
        v_out := case when v_n = 0 then 'opt_out_no_candidate'
                      when v_bad > 0 then 'opt_out_failed'
                      else 'opted_out' end;
      end if;
      update screening_v2.phone_inbound_calls
         set step = 'done', outcome = v_out, updated_at = p_now
       where id = v_in.id;
      v_say := case when v_out in ('opted_out', 'opt_out_no_candidate') then 'optout_done' else 'goodbye' end;
    else
      update screening_v2.phone_inbound_calls
         set step = 'done', outcome = 'opt_out_cancelled', updated_at = p_now
       where id = v_in.id;
      v_out := 'opt_out_cancelled';
      v_say := 'goodbye';
    end if;
  end if;

  return jsonb_build_object('status', 'ok', 'say', v_say, 'outcome', v_out);
end;
$$;

-- phone_callback_report: 0253, line 763.
create or replace function screening_v2.phone_callback_report(p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'days', coalesce((
      select jsonb_agg(d.entry order by d.ist_date, d.line nulls last)
        from (
          select screening_v2.phone_ist_date(i.created_at) as ist_date,
                 l.label as line,
                 jsonb_build_object(
                   'ist_date', screening_v2.phone_ist_date(i.created_at),
                   'line', l.label,
                   'calls', count(*),
                   'greeting', jsonb_build_object(
                     'open', count(*) filter (where i.greeting = 'open'),
                     'closed', count(*) filter (where i.greeting = 'closed'),
                     'limited', count(*) filter (where i.greeting = 'limited')),
                   'key_1', count(*) filter (where i.key_pressed = '1'),
                   'key_9_confirmed', count(*) filter (where i.outcome in ('opted_out', 'opt_out_no_candidate',
                                                                          'opt_out_failed')),
                   'outcomes', jsonb_build_object(
                     'stamped', count(*) filter (where i.outcome = 'stamped'),
                     'again', count(*) filter (where i.outcome = 'again'),
                     'in_call', count(*) filter (where i.outcome = 'in_call'),
                     'closed', count(*) filter (where i.outcome = 'closed'),
                     'booked', count(*) filter (where i.outcome = 'booked'),
                     'soon', count(*) filter (where i.outcome = 'soon'),
                     'out_of_hours', count(*) filter (where i.outcome = 'out_of_hours'),
                     'tomorrow', count(*) filter (where i.outcome = 'tomorrow'),
                     'unmatched', count(*) filter (where i.outcome = 'unmatched'),
                     'opted_out', count(*) filter (where i.outcome = 'opted_out'),
                     'opt_out_no_candidate', count(*) filter (where i.outcome = 'opt_out_no_candidate'),
                     'opt_out_failed', count(*) filter (where i.outcome = 'opt_out_failed'),
                     'opt_out_cancelled', count(*) filter (where i.outcome = 'opt_out_cancelled'),
                     'no_key', count(*) filter (where i.outcome = 'no_key'),
                     -- ▼ M065 inbound outcomes
                     'bridged', count(*) filter (where i.outcome = 'bridged'),
                     'caller_left', count(*) filter (where i.outcome = 'caller_left'),
                     -- ▲ M065 inbound outcomes
                     'rate_limited', count(*) filter (where i.outcome = 'rate_limited')),
                   'matched', count(*) filter (where i.matched_engagement_id is not null),
                   'unmatched', count(*) filter (where i.matched_engagement_id is null),
                   'bill_seconds', coalesce(sum(i.bill_seconds), 0)) as entry
            from screening_v2.phone_inbound_calls i
            left join screening_v2.phone_caller_lines l on l.id = i.caller_line_id
           where screening_v2.phone_ist_date(i.created_at) between p_from and p_to
           group by screening_v2.phone_ist_date(i.created_at), l.label
        ) d), '[]'::jsonb));
$$;

-- phone_callback_press: 0253, line 124.
create or replace function screening_v2.phone_callback_press(p_inbound_id uuid, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  -- ▼ 0253 callback row-declare
  -- was:   v_thr     screening_v2.whatsapp_threads%rowtype;
  v_in      screening_v2.phone_inbound_calls%rowtype;
  -- ▲ 0253 callback row-declare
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
  -- ▼ 0253 callback shape-declare
  v_shape   boolean;
  -- ▲ 0253 callback shape-declare
  -- ▼ M065 inbound press declare
  v_guard   boolean;
  -- ▲ M065 inbound press declare
  v_last    uuid;
  v_ledger  uuid;
begin
  -- ▼ 0253 callback input
  -- was:   if p_thread_id is null or p_now is null or not isfinite(p_now) then
  if p_inbound_id is null or p_now is null or not isfinite(p_now) then
  -- ▲ 0253 callback input
    return 'soon';
  end if;
  -- ▼ 0253 callback row
  -- was:   select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  -- was:   if not found or v_thr.lane not in ('warm', 'cold') then
  -- The caller holds this row's lock; the thread lane check has no counterpart here.
  select * into v_in from screening_v2.phone_inbound_calls where id = p_inbound_id;
  if not found then
  -- ▲ 0253 callback row
    return 'closed';
  end if;
  select e.* into v_peek from screening_v2.phone_engagements e
  -- ▼ 0253 callback link-peek
  -- was:    where e.application_link_id = v_thr.application_link_id
   where e.application_link_id = (select ie.application_link_id from screening_v2.phone_engagements ie
                                   where ie.id = v_in.matched_engagement_id)
  -- ▲ 0253 callback link-peek
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  -- ▼ 0253 callback again
  -- was:   if v_peek.id is not null and v_thr.tap_outcome = 'stamped' and v_thr.tap_engagement_id = v_peek.id
  -- was:      and screening_v2.whatsapp_tap_honoured(v_peek.id, p_now) then
  -- An honoured press-1 stamp on this cycle, from any call (each call is its own row, so the thread's
  -- "my own stamp" test is the cycle's stamp here).
  if v_peek.id is not null
     and screening_v2.phone_callback_honoured(v_peek.id, p_now) then
  -- ▲ 0253 callback again
    return 'again';
  end if;
  if v_peek.id is not null and v_peek.terminal_at is null
     and v_peek.state in ('dialing', 'in_call', 'reconnecting') then
    -- ▼ M065 inbound press lost bot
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
    return 'in_call';
  end if;

  if v_peek.id is null then
    v_out := 'closed';
  else
    -- ▼ 0253 callback link-lock
    -- was:     perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_thr.application_link_id::text));
    -- was:     select * into v_link from screening_v2.ashby_application_links where id = v_thr.application_link_id for update;
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'),
                                  hashtext((select ie.application_link_id from screening_v2.phone_engagements ie
                                             where ie.id = v_in.matched_engagement_id)::text));
    select * into v_link from screening_v2.ashby_application_links
     where id = (select ie.application_link_id from screening_v2.phone_engagements ie
                  where ie.id = v_in.matched_engagement_id) for update;
    -- ▲ 0253 callback link-lock
    select e.* into v_eng from screening_v2.phone_engagements e
    -- ▼ 0253 callback link-eng
    -- was:      where e.application_link_id = v_thr.application_link_id
     where e.application_link_id = (select ie.application_link_id from screening_v2.phone_engagements ie
                                     where ie.id = v_in.matched_engagement_id)
    -- ▲ 0253 callback link-eng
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
    -- ▼ 0253 callback fx6
    -- was:     elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
    elsif v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) is distinct from v_in.caller_sha256 then
    -- ▲ 0253 callback fx6
      -- FX-6: the tap came from a number that is no longer the candidate's (the reply claim's
      -- number_changed test): never stamp, never dial the new number; the team looks.
      v_out := 'closed';
    elsif v_eng.state in ('dialing', 'in_call', 'reconnecting') then
      v_out := 'in_call';
    elsif exists (select 1 from screening_v2.phone_suppressions s1
                   where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
       or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
      v_out := 'closed';
    -- ▼ M065 inbound press hold
    -- "Wrong person" on an inbound call: a key press from the same phone does not start calls again.
    elsif screening_v2.phone_inbound_marker_hold(v_eng.id, false) is not null then
      v_out := 'closed';
    -- ▲ M065 inbound press hold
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
        -- ▼ 0253 callback shape
        -- The hold written TODAY by 0195's pre-disclosure deferral or 0252's first-decline deferral (both
        -- next_eligible_at = tomorrow's window opening) after the cycle's newest counted attempt, made
        -- today, ended pre-disclosure or was marked a rejection; never while an infra backoff of the last
        -- hour stands. A callback_deferred_in_call hold never has a matching attempt.
        v_shape := v_eng.state = 'eligible'
          and v_eng.next_eligible_at = screening_v2.phone_next_window_open(
                (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata')
          and exists (select 1 from screening_v2.phone_call_attempts a
                       where a.id = (select a2.id from screening_v2.phone_call_attempts a2
                                      where a2.engagement_id = v_eng.id
                                        and (a2.state <> 'abandoned'
                                             or a2.abandon_reason is distinct from 'infra_deferred')
                                      order by a2.admitted_at desc, a2.attempt_seq desc limit 1)
                         and a.ist_date = screening_v2.phone_ist_date(p_now)
                         and (a.outcome_class = 'abandoned_pre_disclosure' or a.rejection is not null))
          and not exists (select 1 from screening_v2.phone_call_attempts a
                           where a.engagement_id = v_eng.id and a.abandon_reason = 'infra_deferred'
                             -- ▼ M065 inbound infra read
                             -- A call of theirs that never reached the bot is not a dial of ours that failed.
                             and a.kind <> 'inbound'
                             -- ▲ M065 inbound infra read
                             and coalesce(a.ended_at, a.admitted_at) > p_now - interval '1 hour');
        -- ▲ 0253 callback shape
        -- ▼ M065 inbound press guard
        -- The two minutes our own end of a failed bridge leaves behind do not refuse a request: it is honoured
        -- now, and the wait itself stays (below).
        v_guard := screening_v2.phone_inbound_guard_hold(v_eng.id);
        v_shape := v_shape or v_guard;
        -- ▲ M065 inbound press guard
        if v_eng.state = 'eligible' and v_eng.next_eligible_at > p_now
        -- ▼ 0253 callback soon
        -- was:            and ((v_eng.state_reason is distinct from 'call_now' and not v_park) or v_grace) then
           and ((v_eng.state_reason is distinct from 'call_now' and not v_park and not v_shape) or v_grace) then
        -- ▲ 0253 callback soon
          v_out := 'soon';          -- N18: any other hold is kept
        elsif v_eng.session_id is not null and not exists (
                select 1 from screening_v2.call_sessions s
                 where s.id = v_eng.session_id and s.mode = 'live'
                   and s.status in ('created', 'waiting', 'in_progress')) then
          v_out := 'soon';
        else
          v_retry := v_eng.state = 'awaiting_retry';
          begin
            -- ▼ M065 inbound press clear
            -- An honoured request makes an inbound-only cycle a normal one. Any refusal below undoes it.
            perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
            -- ▲ M065 inbound press clear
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
                -- ▼ 0253 callback ledger
                -- was:                 ('internal', 'wa_tap:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                -- was:                  null, null, 'engagement.call_now_retry', p_now, true, null,
                -- was:                  jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'whatsapp_tap', 'site', 'whatsapp_tap'),
                ('internal', 'callback:' || v_eng.id::text || ':' || coalesce(v_last::text, 'none'), v_eng.id,
                 null, null, 'engagement.call_now_retry', p_now, true, null,
                 jsonb_build_object('prior_state', 'awaiting_retry', 'reason', 'callback_line', 'site', 'callback_line'),
                -- ▲ 0253 callback ledger
                 p_now)
              on conflict (source, provider_event_id) do nothing
              returning id into v_ledger;
              if v_ledger is null then
                -- ▼ 0253 callback raise-once
                -- was:                 raise exception using errcode = 'PWT01', message = 'tap: retry already brought forward once';
                raise exception using errcode = 'PCB01', message = 'callback: retry already brought forward once';
                -- ▲ 0253 callback raise-once
              end if;
              update screening_v2.phone_engagements
                 set state = 'eligible', state_reason = 'call_now', next_eligible_at = p_now,
                     version = version + 1, updated_at = p_now
               where id = v_eng.id and state = 'awaiting_retry' and terminal_at is null;
              if not found then
                -- ▼ 0253 callback raise-moved
                -- was:                 raise exception using errcode = 'PWT01', message = 'tap: the retry moved meanwhile';
                raise exception using errcode = 'PCB01', message = 'callback: the retry moved meanwhile';
                -- ▲ 0253 callback raise-moved
              end if;
            -- ▼ 0253 callback shorten
            -- was:             elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now') then
            elsif v_eng.next_eligible_at > p_now and (v_park or v_eng.state_reason = 'call_now' or v_shape) then
            -- ▲ 0253 callback shorten
              update screening_v2.phone_engagements
                 set next_eligible_at = p_now, updated_at = p_now
               where id = v_eng.id;
            end if;
            -- ▼ 0253 callback stamp
            -- was:             update screening_v2.whatsapp_threads
            -- was:                set tap_at = p_now, tap_engagement_id = v_eng.id, tap_outcome = 'stamped', tap_outcome_at = p_now,
            -- was:                    tap_followup_at = null, updated_at = p_now
            -- was:              where id = v_thr.id;
            update screening_v2.phone_inbound_calls
               set callback_at = p_now, callback_engagement_id = v_eng.id, outcome = 'stamped', updated_at = p_now
             where id = p_inbound_id;
            -- ▲ 0253 callback stamp
            if not screening_v2.phone_due_row_dialable(v_eng.id, p_now) then
              -- ▼ 0253 callback raise-dialable
              -- was:               raise exception using errcode = 'PWT01', message = 'tap: not dialable';
              raise exception using errcode = 'PCB01', message = 'callback: not dialable';
              -- ▲ 0253 callback raise-dialable
            end if;
            -- ▼ M065 inbound press line
            -- Their line may still be busy with the message or our closing words: no dial before the wait is over,
            -- nor in the 20 seconds after the request.
            if v_guard then
              update screening_v2.phone_engagements
                 set next_eligible_at = greatest(v_eng.next_eligible_at, p_now + interval '20 seconds')
               where id = v_eng.id;
            end if;
            -- ▲ M065 inbound press line
            v_out := 'stamped';
          exception
            -- ▼ 0253 callback handler
            -- was:             when sqlstate 'PWT01' then
            when sqlstate 'PCB01' then
            -- ▲ 0253 callback handler
              v_out := 'soon';
          end;
        end if;
      end if;
    end if;
  end if;

  -- ▼ M065 inbound press lost bot wait
  -- The sweep ended the attempt of the lost bot before the press: the hold stays and so does the answer, but the
  -- person asked for a call, so the cycle is dialled when the hold is over.
  if v_out in ('soon', 'tomorrow', 'out_of_hours') and v_in.route = 'bot' and v_in.bot_fallback = 'bot_lost' then
    perform screening_v2.phone_inbound_clear_marker(v_eng.id, p_now, false);
  end if;
  -- ▲ M065 inbound press lost bot wait
  -- ▼ 0253 callback write
  -- was:   if v_out not in ('stamped', 'again', 'in_call') then
  -- was:     update screening_v2.whatsapp_threads
  -- was:        set tap_outcome = v_out, tap_outcome_at = p_now, updated_at = p_now
  -- was:      where id = v_thr.id;
  if v_out not in ('stamped') then
    update screening_v2.phone_inbound_calls
       set outcome = v_out, updated_at = p_now
     where id = p_inbound_id;
  -- ▲ 0253 callback write
  end if;
  return v_out;
end;
$$;

-- whatsapp_tap_press: 0230, line 333.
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

-- partner_press_call_now: 0214, line 291.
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

-- schedule_phone_appointment: 0246, line 1246.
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
  if v_eng.next_eligible_at is not null and p_starts_at < v_eng.next_eligible_at then
    return jsonb_build_object('status', 'slot_not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;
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

-- request_phone_rescreen: 0114, line 4375.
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

  if v_prev.cycle_number >= 3 then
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

-- whatsapp_plan: 0246, line 2234.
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

-- confirm_candidate_voice_callback: 0113, line 822.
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

revoke all on function screening_v2.phone_inbound_marker_hold(uuid, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_clear_marker(uuid, timestamptz, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_callback_hangup(text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_callback_hangup(text, integer, timestamptz) to service_role;
revoke all on function screening_v2.phone_callback_digits(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_callback_digits(text, text, text, timestamptz) to service_role;
revoke all on function screening_v2.phone_callback_report(date, date) from public, anon, authenticated;
grant execute on function screening_v2.phone_callback_report(date, date) to service_role;
revoke all on function screening_v2.phone_callback_press(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.whatsapp_tap_press(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_press(uuid, timestamptz) to service_role;
revoke all on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.partner_press_call_now(uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) to service_role;
revoke all on function screening_v2.request_phone_rescreen(uuid, text, text, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.request_phone_rescreen(uuid, text, text, text, uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_plan(timestamptz, integer, integer, integer, boolean, text[]) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_plan(timestamptz, integer, integer, integer, boolean, text[]) to service_role;
revoke all on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) to service_role;

notify pgrst, 'reload schema';
