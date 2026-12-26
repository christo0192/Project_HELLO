-- =====================================================================
-- 0256_phone_inbound_screening.sql: the data model for screening a candidate who calls us
--
-- WHY. A candidate who misses our call often rings back. Today they hear a recorded message and press a
-- key (0253). This migration lets the same screening run on the call they placed. It ships the tables'
-- new columns, the functions and the counting rules; NOTHING CALLS THE NEW PATHS YET.
--
-- WHAT IS NEW.
--   * Attempt kind `inbound`. Such an attempt is never a dial: it adds nothing to the dial cap, the day
--     limits, the rejection count, the hang-up cap or the no-answer budget. While live it does count
--     towards the fleet's live cap and "this person is on a call".
--   * phone_engagements.inbound_only: a cycle opened because a closed-out person rang in. Nothing ever
--     dials it until the person consents on their own call or asks, in a way we honour, to be called.
--   * phone_inbound_answer: today's answer (phone_callback_answer, called, not copied), then who is
--     calling, then an inbound attempt or the recorded message. Off while
--     phone_dial_rules.inbound_bot_on is false, the default.
--   * end_phone_inbound_attempt_unbridged: the one way an attempt ends that never reached the bot. The
--     engagement goes back exactly as it was.
--
-- WHAT IS RE-DECLARED (eight functions, §9). Each is its newest body byte for byte plus the lines between
-- `▼ M065 inbound` and `▲ M065 inbound`; app/api/src/__tests__/m065-inbound-migration.test.ts strips the
-- blocks and compares the rest with the newest earlier declaration, and fails any later re-declaration
-- that drops or edits them. Every added line tests something no row has while inbound is off
-- (kind = 'inbound', inbound_only, a call row with route 'bot'), so outbound results do not change.
--
-- PRIVACY. The caller's number is an argument only, compared with candidates.phone_e164 and hashed. A
-- caller with a candidate record now keeps the digest even without a recent dial (the per-caller limit
-- and the keys need it); 0253's retention clears it after 30 days as before.
--
-- DEPLOY. Additive columns with constant defaults; the re-added checks scan three small tables under a
-- short exclusive lock. The four tables are locked together first, without waiting (see below), so a call
-- in progress is never caught in a deadlock. Merge outside calling hours. The migration
-- role is not a superuser: the only SET clauses are search_path, statement_timeout and lock_timeout.
--
-- ROLLBACK. Off, with no deploy: update screening_v2.phone_dial_rules set inbound_bot_on = false.
-- The bodies: app/supabase/rollback/m065_pr1a_rollback.sql (its header is the runbook).
-- =====================================================================

set local lock_timeout = '5s';

-- The four tables this file alters, all at once or none. Live calls lock the engagement before the attempt;
-- the ALTERs below would lock the attempts first, and the two would wait for each other. So: ask for all four
-- without waiting, and if one is busy let go of those already taken (the inner block rolls back) and try
-- again. Nothing here ever waits while it holds a table, so no order of theirs can deadlock with it.
do $$
begin
  for i in 1..100 loop
    begin
      lock table screening_v2.phone_engagements, screening_v2.phone_call_attempts,
                 screening_v2.phone_inbound_calls, screening_v2.phone_dial_rules
        in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      null;
    end;
    perform pg_sleep(0.1);
  end loop;
  raise exception '0256: the phone tables stayed busy for 10 seconds; nothing was changed, run it again';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Schema (additive).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Plain drop and re-add, no NOT VALID: inside one transaction the exclusive lock is held to commit
-- either way.
alter table screening_v2.phone_call_attempts drop constraint if exists chk_phone_call_attempts_kind;
alter table screening_v2.phone_call_attempts add constraint chk_phone_call_attempts_kind check (
  kind in ('initial','no_answer_retry','reconnect','scheduled','inbound'));

alter table screening_v2.phone_call_attempts
  add column if not exists inbound_prior_state            text null,
  add column if not exists inbound_prior_next_eligible_at timestamptz null,
  add column if not exists inbound_prior_state_reason     text null,
  add column if not exists inbound_prior_last_attempt_at  timestamptz null,
  add column if not exists inbound_note                   text null;

alter table screening_v2.phone_call_attempts drop constraint if exists chk_phone_attempts_inbound_prior_state;
alter table screening_v2.phone_call_attempts add constraint chk_phone_attempts_inbound_prior_state check (
  inbound_prior_state is null
  or inbound_prior_state in ('eligible','scheduled','reconnecting','awaiting_retry'));
alter table screening_v2.phone_call_attempts drop constraint if exists chk_phone_attempts_inbound_prior_reason;
alter table screening_v2.phone_call_attempts add constraint chk_phone_attempts_inbound_prior_reason check (
  inbound_prior_state_reason is null or inbound_prior_state_reason ~ '^[a-z0-9_.:-]{1,64}$');
alter table screening_v2.phone_call_attempts drop constraint if exists chk_phone_attempts_inbound_note;
alter table screening_v2.phone_call_attempts add constraint chk_phone_attempts_inbound_note check (
  inbound_note is null or inbound_note in ('wrong_person','opt_out_inbound'));

comment on column screening_v2.phone_call_attempts.inbound_prior_state is
  '0256: the engagement state an inbound attempt was admitted from, awaiting_retry included '
  '(prior_engagement_state maps it to eligible). Written only by the inbound admission.';
comment on column screening_v2.phone_call_attempts.inbound_note is
  '0256: what an inbound caller told us that the outcome alone does not say: wrong_person or '
  'opt_out_inbound. Null on every outbound attempt.';

alter table screening_v2.phone_engagements
  add column if not exists inbound_only boolean not null default false;
comment on column screening_v2.phone_engagements.inbound_only is
  '0256: this cycle was opened by an inbound call of a closed-out person. It is never dialled while '
  'true (no due read returns it, admission refuses it, it blocks no other screening). Cleared by '
  'phone_inbound_clear_marker: at consent, or when a request to be called is honoured.';

alter table screening_v2.phone_dial_rules
  add column if not exists inbound_bot_on boolean not null default false;
comment on column screening_v2.phone_dial_rules.inbound_bot_on is
  '0256: false = phone_inbound_answer gives the recorded call-back answer to everybody. One update '
  'switches the inbound screening off with no restart.';

alter table screening_v2.phone_inbound_calls
  add column if not exists route                  text null,
  add column if not exists inbound_attempt_id     uuid null,     -- no FK (as the matched ids)
  add column if not exists inbound_session_id     uuid null,     -- no FK
  add column if not exists barrier_started_at     timestamptz null,
  add column if not exists barrier_passed_at      timestamptz null,
  add column if not exists greeted_at             timestamptz null,
  add column if not exists bot_fallback           text null,
  add column if not exists inbound_agent_snapshot text[] null;

alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_route;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_route check (
  route is null or route in ('recorded','bot','unknown_clips'));
alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_fallback;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_fallback check (
  bot_fallback is null or bot_fallback in (
    'caller_left','deadline','barrier','room_error','session_error','dial_failed','replay',
    'worker_no_join','worker_refused','header_mismatch','lease_reclaimed','provider_event',
    'capacity','server','admit_refused','not_routable','sql_stop','lock_timeout'));
alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_bot;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_bot check (
  route is distinct from 'bot' or inbound_attempt_id is not null);
-- 0250 allowed a digest only on a matched row. A caller with a record and no recent dial now keeps the
-- digest too (the per-caller limit and press 1 need it); such a row always has a route. Rows written by
-- phone_callback_answer alone have no route, so they are held to the 0250 rule as before.
alter table screening_v2.phone_inbound_calls drop constraint if exists chk_phone_inbound_match;
alter table screening_v2.phone_inbound_calls add constraint chk_phone_inbound_match check (
  caller_sha256 is null or matched_engagement_id is not null or route is not null);

create index if not exists idx_phone_inbound_attempt on screening_v2.phone_inbound_calls (inbound_attempt_id)
  where inbound_attempt_id is not null;
create index if not exists idx_phone_inbound_session on screening_v2.phone_inbound_calls (inbound_session_id)
  where inbound_session_id is not null;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. The rules, one function each: a rule changes by replacing its function, never a body.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_inbound_max_live()
returns integer language sql immutable set search_path = pg_catalog
as $$ select 1 $$;
comment on function screening_v2.phone_inbound_max_live() is
  '0256: how many inbound screenings may be live at once.';

create or replace function screening_v2.phone_inbound_postcall_hold()
returns interval language sql immutable set search_path = pg_catalog
as $$ select interval '0 seconds' $$;
comment on function screening_v2.phone_inbound_postcall_hold() is
  '0256: how long after an inbound call ends the inbound line still counts as busy. 0 = no hold.';

create or replace function screening_v2.phone_inbound_unbridged_guard()
returns interval language sql immutable set search_path = pg_catalog
as $$ select interval '120 seconds' $$;
comment on function screening_v2.phone_inbound_unbridged_guard() is
  '0256: after an inbound call that never reached the bot, a due engagement is not dialled for this '
  'long, so nobody is rung while still listening to the recorded message.';

create or replace function screening_v2.phone_inbound_refusal_is_opt_out()
returns boolean language sql immutable set search_path = pg_catalog
as $$ select true $$;
comment on function screening_v2.phone_inbound_refusal_is_opt_out() is
  '0256: an explicit no at the consent question of an inbound call opts the person out, as on an '
  'outbound call. False = the call only ends and the engagement goes back.';

create or replace function screening_v2.phone_inbound_reopen_closed()
returns boolean language sql immutable set search_path = pg_catalog
as $$ select true $$;
comment on function screening_v2.phone_inbound_reopen_closed() is
  '0256: a caller whose screening was closed out or opted out gets a new, never-dialled cycle.';

create or replace function screening_v2.phone_inbound_mismatch_releases_number()
returns boolean language sql immutable set search_path = pg_catalog
as $$ select false $$;
comment on function screening_v2.phone_inbound_mismatch_releases_number() is
  '0256: false = "wrong person" on an inbound call never counts towards releasing the number.';

-- When a call that ended before consent may be followed by a dial. A booking and an owed reconnect
-- keep their time; everybody else waits for tomorrow's opening at the earliest.
create or replace function screening_v2.phone_inbound_preconsent_next_at(
  p_prior text, p_prior_next timestamptz, p_now timestamptz)
returns timestamptz
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select case
    when p_prior in ('scheduled','reconnecting') then p_prior_next
    else greatest(p_prior_next,
                  screening_v2.phone_next_window_open(
                    (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata'))
  end
$$;
comment on function screening_v2.phone_inbound_preconsent_next_at(text, timestamptz, timestamptz) is
  '0256: next_eligible_at after an inbound call that ended before consent.';

-- A hook: whether a server can take this call. It answers yes until a later migration replaces it.
-- phone_inbound_answer calls it after the live count passed, under the admission lock and before any
-- engagement row lock; a refusal later in that call rolls back whatever it wrote.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
returns boolean
language sql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$ select true $$;
comment on function screening_v2.phone_inbound_server_take(text, timestamptz) is
  '0256: hook, always true here: whether a server can take this inbound call. False = the caller '
  'hears the recorded message (bot_fallback server).';

-- Its counterpart: the call this server was taken for did not go to it. Called by phone_inbound_answer
-- where an EARLIER request of the same call took the server and this one answers with the recorded
-- message. A refusal inside the same request needs no call: the take is rolled back with it.
create or replace function screening_v2.phone_inbound_server_release(p_call_uuid text)
returns void
language sql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$ $$;
comment on function screening_v2.phone_inbound_server_release(text) is
  '0256: hook, does nothing here: gives back the server phone_inbound_server_take took for this call.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Who is calling, and whether the line is free.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The engagement a caller is matched to. Only the newest cycle of each application takes part.
--   {"kind":"no_record"}      no candidate record holds the number
--   {"kind":"none"}           records, but no engagement
--   {"kind":"open"|"closed_out"|"pending"|"terminal", engagement_id, candidate_id, role_id, state,
--    cycle_number}
-- Order: an open screening, dialled most recently first; then a closed-out one (unless the person
-- completed a screening for the same job); then one still waiting for its prerequisites; then the
-- newest other finished one. Never returns or logs the number.
create or replace function screening_v2.phone_inbound_pick_engagement(p_from text, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids  uuid[];
  v_kind text;
  v_pick screening_v2.phone_engagements%rowtype;
begin
  if p_from is null or p_from !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('kind', 'no_record');
  end if;
  if not exists (select 1 from screening_v2.candidates c where c.phone_e164 = p_from) then
    return jsonb_build_object('kind', 'no_record');
  end if;

  -- The newest cycle of every application any of the records is on.
  select array_agg(e.id) into v_ids
    from screening_v2.candidates c
    join screening_v2.phone_engagements e on e.candidate_id = c.id
   where c.phone_e164 = p_from
     and not exists (select 1 from screening_v2.phone_engagements n
                      where n.application_link_id = e.application_link_id
                        and n.cycle_number > e.cycle_number);
  if v_ids is null then
    return jsonb_build_object('kind', 'none');
  end if;

  -- 1. An open screening a call can serve (or that is on a call now).
  select e.* into v_pick
    from screening_v2.phone_engagements e
    left join lateral (
      select max(a.admitted_at) filter (
               where a.kind <> 'inbound'
                 and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')) as dialled_at,
             max(a.admitted_at) as any_at
        from screening_v2.phone_call_attempts a
       where a.engagement_id = e.id) t on true
   where e.id = any (v_ids)
     and e.terminal_at is null
     and e.state in ('eligible','awaiting_retry','scheduled','reconnecting','dialing','in_call')
   order by t.dialled_at desc nulls last, t.any_at desc nulls last, e.created_at desc, e.id
   limit 1;
  if found then
    v_kind := 'open';
  end if;

  -- 2. A closed-out one, unless the person completed a screening for the same job.
  if v_kind is null then
    select e.* into v_pick
      from screening_v2.phone_engagements e
     where e.id = any (v_ids)
       and e.state in ('abandoned_no_answer','opted_out')
       and not exists (
         select 1 from screening_v2.phone_engagements d
          where d.id = any (v_ids)
            and d.state = 'completed'
            and screening_v2.ashby_links_same_job(d.application_link_id, e.application_link_id))
     order by e.terminal_at desc, e.id
     limit 1;
    if found then
      v_kind := 'closed_out';
    end if;
  end if;

  -- 3. One still waiting for its prerequisites.
  if v_kind is null then
    select e.* into v_pick
      from screening_v2.phone_engagements e
     where e.id = any (v_ids)
       and e.terminal_at is null
       and e.state = 'pending_prereqs'
     order by e.created_at desc, e.id
     limit 1;
    if found then
      v_kind := 'pending';
    end if;
  end if;

  -- 4. The newest other finished one.
  if v_kind is null then
    select e.* into v_pick
      from screening_v2.phone_engagements e
     where e.id = any (v_ids)
       and e.state in ('completed','wrong_number','cancelled','failed')
     order by e.terminal_at desc, e.id
     limit 1;
    if found then
      v_kind := 'terminal';
    end if;
  end if;

  if v_kind is null then
    return jsonb_build_object('kind', 'none');
  end if;
  return jsonb_build_object('kind', v_kind, 'engagement_id', v_pick.id, 'candidate_id', v_pick.candidate_id,
                            'role_id', v_pick.role_id, 'state', v_pick.state,
                            'cycle_number', v_pick.cycle_number);
end;
$$;

-- Live is by state, whatever the lease: a late heartbeat never makes a second caller fit.
create or replace function screening_v2.phone_inbound_capacity_full(p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select (select count(*) from screening_v2.phone_call_attempts a
           where a.kind = 'inbound'
             and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
           >= screening_v2.phone_inbound_max_live()
      or (screening_v2.phone_inbound_postcall_hold() > interval '0 seconds'
          and exists (select 1 from screening_v2.phone_call_attempts a
                       where a.kind = 'inbound'
                         and a.ended_at > p_now - screening_v2.phone_inbound_postcall_hold()))
$$;

-- The hourly limit for the bot: 120 calls in the last hour from people we have a record of (a stored digest).
-- One number counts at most six times, so the limit needs at least twenty different people: neither a
-- stranger nor one known number can take the bot away from everybody else. The call itself never counts.
create or replace function screening_v2.phone_inbound_hour_full(p_call_uuid text, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(sum(least(c.calls, 6)), 0) >= 120
    from (select count(*) as calls
            from screening_v2.phone_inbound_calls i
           where i.created_at > p_now - interval '1 hour'
             and i.caller_sha256 is not null
             and i.plivo_call_uuid is distinct from p_call_uuid
           group by i.caller_sha256) c;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The marker of a cycle nobody asked us to dial.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Why the marker may not be cleared, or null (also null when there is no marker). A path that would
-- honour a request asks this before it decides anything.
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
  return null;
end;
$$;

-- not_marked | suppressed | held_wrong_person | cleared.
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. An inbound attempt that never reached the bot.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The one way such an attempt ends: the engagement goes back exactly as it was, nothing is charged,
-- and a time that is due waits phone_inbound_unbridged_guard(). Safe to call twice; it changes nothing
-- once the caller was answered. Locks: engagement, attempt, call row.
--   {"status":"ended"|"already_ended"|"answered"|"not_found"|"invalid","room_name":text|null}
create or replace function screening_v2.end_phone_inbound_attempt_unbridged(
  p_attempt_id uuid, p_reason text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng_id   uuid;
  v_eng      screening_v2.phone_engagements%rowtype;
  v_att      screening_v2.phone_call_attempts%rowtype;
  v_session  uuid;
  v_room     text;
  v_next     timestamptz;
  v_restored boolean := false;
begin
  if p_attempt_id is null or p_now is null or not isfinite(p_now)
     or p_reason is null or p_reason not in (
       'caller_left','deadline','barrier','room_error','session_error','dial_failed','replay',
       'worker_no_join','worker_refused','header_mismatch','lease_reclaimed','provider_event') then
    return jsonb_build_object('status', 'invalid', 'room_name', null);
  end if;

  select a.engagement_id into v_eng_id
    from screening_v2.phone_call_attempts a
   where a.id = p_attempt_id and a.kind = 'inbound';
  if not found then
    return jsonb_build_object('status', 'not_found', 'room_name', null);
  end if;
  select * into v_eng from screening_v2.phone_engagements where id = v_eng_id for update;
  select * into v_att from screening_v2.phone_call_attempts where id = p_attempt_id for update;
  if v_eng.id is null or v_att.id is null then
    return jsonb_build_object('status', 'not_found', 'room_name', null);
  end if;

  if v_att.answered_at is not null then
    return jsonb_build_object('status', 'answered', 'room_name', null);
  end if;

  select i.inbound_session_id into v_session
    from screening_v2.phone_inbound_calls i
   where i.inbound_attempt_id = v_att.id
   order by i.created_at desc, i.id desc
   limit 1;
  v_room := case when v_session is not null then 'phone-' || v_session::text end;

  if v_att.state <> 'admitted' then
    return jsonb_build_object('status', 'already_ended', 'room_name', v_room);
  end if;

  update screening_v2.phone_call_attempts
     set state          = 'abandoned',
         abandon_reason = 'infra_deferred',
         outcome_class  = null,
         lease_token    = null,
         lease_owner    = null,
         ended_at       = p_now
   where id = v_att.id;

  if v_eng.terminal_at is null and v_eng.state = 'dialing' then
    v_next := v_att.inbound_prior_next_eligible_at;
    if v_next is null or v_next <= p_now then
      v_next := p_now + screening_v2.phone_inbound_unbridged_guard();
    end if;
    update screening_v2.phone_engagements
       set state            = coalesce(v_att.inbound_prior_state, v_att.prior_engagement_state),
           state_reason     = v_att.inbound_prior_state_reason,
           last_attempt_at  = v_att.inbound_prior_last_attempt_at,
           next_eligible_at = v_next,
           version          = version + 1,
           updated_at       = p_now
     where id = v_eng.id;
    v_restored := true;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_ended', 'phone_call_attempt', v_att.id::text, 'success',
     jsonb_build_object('engagement_id', v_att.engagement_id,
                        'attempt_seq', v_att.attempt_seq,
                        'attempt_state', 'abandoned',
                        'reason', 'inbound_' || p_reason,
                        'answered', false,
                        'budget_charged', false,
                        'restored', v_restored,
                        'restored_state', case when v_restored
                          then coalesce(v_att.inbound_prior_state, v_att.prior_engagement_state) end));

  -- The caller now hears the recorded message: the keys work from this moment. The matched ids stay.
  update screening_v2.phone_inbound_calls
     set route        = 'recorded',
         greeting     = 'open',
         step         = 'greeted',
         greeted_at   = p_now,
         bot_fallback = p_reason,
         updated_at   = p_now
   where inbound_attempt_id = v_att.id
     and route = 'bot'
     and outcome is null;

  return jsonb_build_object('status', 'ended', 'room_name', v_room);
end;
$$;

create or replace function screening_v2.end_phone_inbound_attempt_for_call(
  p_call_uuid text, p_reason text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_attempt uuid;
begin
  select i.inbound_attempt_id into v_attempt
    from screening_v2.phone_inbound_calls i
   where i.plivo_call_uuid = p_call_uuid;
  if v_attempt is null then
    return jsonb_build_object('status', 'not_found', 'room_name', null);
  end if;
  return screening_v2.end_phone_inbound_attempt_unbridged(v_attempt, p_reason, p_now);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. A new cycle for a closed-out caller, and the inbound admission.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- request_phone_rescreen's (0114) opening for an inbound caller: on the engagement's own application,
-- also for an opted-out person, and marked inbound_only. Runs only inside phone_inbound_answer's
-- sub-block, which rolls it back on any later refusal. {"status":"ok","engagement_id":...} or a refusal.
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
  if v_prev.cycle_number >= 3 then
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

-- The inbound admission: admit_phone_attempt's (0208) shared refusals, insert and engagement update,
-- without what only a dial needs (suppression, the time gate, budgets, day limits, the fleet's daily
-- cap, routing, the dial job). The caller holds the phone_admission lock. The state the engagement had
-- is saved on the attempt, so an end before consent can put it back.
create or replace function screening_v2.phone_inbound_admit(
  p_engagement_id uuid, p_lease_owner text, p_honour_halt boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id    uuid;
  v_link       screening_v2.ashby_application_links%rowtype;
  v_eng        screening_v2.phone_engagements%rowtype;
  v_consent    screening_v2.consent_records%rowtype;
  v_required   screening_v2.consent_type[];
  v_phone      text;
  v_valid      boolean;
  v_halted_at  timestamptz;
  v_prior      text;
  v_attempt_id uuid;
begin
  select e.application_link_id into v_link_id from screening_v2.phone_engagements e where e.id = p_engagement_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('eligible','awaiting_retry','scheduled','reconnecting') then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  if exists (select 1 from screening_v2.phone_call_attempts a
              where a.engagement_id = v_eng.id
                and a.state in ('admitted','ringing','answered_unclassified','human','machine')) then
    return jsonb_build_object('status', 'attempt_in_flight');
  end if;

  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'application_terminal');
  end if;
  if v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live');
  end if;
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link.job_mapping_id and m.status = 'enabled') then
    return jsonb_build_object('status', 'mapping_not_enabled');
  end if;
  if v_link.intake_type is distinct from 'phone_parsing'
     and (v_link.external_resume_file_handle is null
          or (select r.state from screening_v2.ashby_resume_ingestions r
               where r.application_link_id = v_link.id) is distinct from 'ready') then
    return jsonb_build_object('status', 'ingestion_not_ready');
  end if;

  select * into v_consent from screening_v2.consent_records
   where candidate_id = v_eng.candidate_id
   order by created_at desc, id desc limit 1;
  if not found then
    return jsonb_build_object('status', 'consent_missing');
  end if;
  if v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted');
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;
  select t.required_consents into v_required from screening_v2.consent_templates t
   where t.is_active
   order by t.updated_at desc, t.id desc limit 1;
  if v_required is null then
    return jsonb_build_object('status', 'consent_template_inactive');
  end if;
  if not (v_required <@ v_consent.consents) then
    return jsonb_build_object('status', 'consent_subset_missing');
  end if;

  select c.phone_e164, c.phone_valid into v_phone, v_valid
    from screening_v2.candidates c where c.id = v_eng.candidate_id;
  if not coalesce(v_valid, false) or v_phone is null or v_phone !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('status', 'phone_invalid');
  end if;

  if not screening_v2.phone_ist_window_open(p_now) then
    return jsonb_build_object('status', 'window_closed');
  end if;
  if coalesce(p_honour_halt, false) then
    select k.halted_at into v_halted_at from screening_v2.phone_control k
     where k.control_key = 'default' for share;
    if not found then
      return jsonb_build_object('status', 'halt_unreadable');
    end if;
    if v_halted_at is not null then
      return jsonb_build_object('status', 'halted');
    end if;
  end if;

  -- Nobody else on this person or this line (Guard A of the outbound admission).
  if exists (
    select 1
      from screening_v2.candidates c
      join screening_v2.phone_engagements e on e.candidate_id = c.id
      join screening_v2.phone_call_attempts a on a.engagement_id = e.id
     where (c.phone_e164 = v_phone or c.id = v_eng.candidate_id)
       and e.id <> v_eng.id
       and a.state in ('admitted','ringing','answered_unclassified','human','machine')
       and a.lease_expires_at > p_now) then
    return jsonb_build_object('status', 'candidate_call_in_flight');
  end if;
  if (select count(*) from screening_v2.phone_call_attempts a
       where a.state in ('admitted','ringing','answered_unclassified','human','machine')
         and a.lease_expires_at > p_now) >= screening_v2.phone_max_concurrent() then
    return jsonb_build_object('status', 'at_capacity');
  end if;

  v_prior := v_eng.state;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq, prior_engagement_state,
     lease_token, lease_owner, lease_expires_at, admitted_at, created_at,
     inbound_prior_state, inbound_prior_next_eligible_at, inbound_prior_state_reason,
     inbound_prior_last_attempt_at)
  values
    (v_eng.id,
     (select coalesce(max(a.attempt_seq), 0) + 1 from screening_v2.phone_call_attempts a
       where a.engagement_id = v_eng.id),
     v_eng.epoch, 'inbound', 'admitted', screening_v2.phone_ist_date(p_now), 1,
     case when v_prior = 'awaiting_retry' then 'eligible' else v_prior end,
     gen_random_uuid(), left(nullif(btrim(p_lease_owner), ''), 128), p_now + interval '60 seconds', p_now, p_now,
     v_prior, v_eng.next_eligible_at, v_eng.state_reason, v_eng.last_attempt_at)
  returning id into v_attempt_id;
  update screening_v2.phone_call_attempts
     set participant_identity = 'phone-' || v_attempt_id::text
   where id = v_attempt_id;

  -- awaiting_retry has no edge to dialing: it passes through eligible.
  if v_prior = 'awaiting_retry' then
    update screening_v2.phone_engagements
       set state = 'eligible', version = version + 1, updated_at = p_now
     where id = v_eng.id;
  end if;
  update screening_v2.phone_engagements
     set state             = 'dialing',
         state_reason      = null,
         last_attempt_at   = p_now,
         consent_record_id = v_consent.id,
         version           = version + 1,
         updated_at        = p_now
   where id = v_eng.id;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_admitted', 'phone_call_attempt', v_attempt_id::text, 'success',
     jsonb_build_object('engagement_id', v_eng.id, 'kind', 'inbound', 'epoch', v_eng.epoch,
                        'prior_state', v_prior, 'inbound_only', v_eng.inbound_only));

  return jsonb_build_object('status', 'ok', 'attempt_id', v_attempt_id, 'epoch', v_eng.epoch,
                            'engagement_id', v_eng.id, 'candidate_id', v_eng.candidate_id,
                            'role_id', v_eng.role_id, 'session_id', v_eng.session_id);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. /answer: who is calling, and what they get.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- One call, one transaction. phone_callback_answer runs first and writes its row as it does alone;
-- everything here is decided after it.
--   {"status":"ok","replay":bool,"route":"recorded"|"bot"|"unknown_clips","greeting":...,
--    "bot_fallback":text|null,"attempt_id","epoch","engagement_id","candidate_id","role_id",
--    "existing_session_id","room_name"} | {"status":"invalid"}
-- room_name is set only when this call ended an attempt whose room must be deleted.
--
-- TIME LIMITS. The two SET clauses bound the whole RPC (applied before the call by the API gateway,
-- as 0201's query function) and each lock wait. A cancelled statement is NOT caught: it rolls back
-- everything, so the caller of this function knows nothing was written. The handlers name only the
-- lock failures and this function's own refusal code.
--
-- LOCKS: phone_admission, phone_candidate, then (a closed-out caller) phone_rescreen and
-- ashby_phone_engagement, then application, engagement, attempt: the outbound admission's order.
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
           and ((v_pick->>'cycle_number')::integer >= 3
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

-- The session the inbound call uses. Written only while the attempt can still be joined.
create or replace function screening_v2.phone_inbound_set_session(p_call_uuid text, p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_session_id is null then
    return jsonb_build_object('status', 'invalid');
  end if;
  update screening_v2.phone_inbound_calls i
     set inbound_session_id = p_session_id
   where i.plivo_call_uuid = p_call_uuid
     and i.route = 'bot'
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.id = i.inbound_attempt_id
                    and a.state in ('admitted','ringing','answered_unclassified','human','machine'));
  return jsonb_build_object('status', case when found then 'ok' else 'not_live' end);
end;
$$;

-- The bot is in the room. not_live tells a first request that lost to a replay that its attempt ended.
create or replace function screening_v2.phone_inbound_mark_barrier(
  p_call_uuid text, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  update screening_v2.phone_inbound_calls i
     set barrier_passed_at = coalesce(i.barrier_passed_at, p_now)
   where i.plivo_call_uuid = p_call_uuid
     and i.route = 'bot'
     and exists (select 1 from screening_v2.phone_call_attempts a
                  where a.id = i.inbound_attempt_id
                    and a.state in ('admitted','ringing','answered_unclassified','human','machine'));
  return jsonb_build_object('status', case when found then 'ok' else 'not_live' end);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8. Reads for the worker context and the room check.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- {"call_direction":"inbound","inbound_dialled_before":bool,"inbound_no_dial":bool} while the session's
-- live attempt is an inbound one; {} otherwise (every outbound call). Before consent the attempt is not
-- bound to the session, so the call row is read too.
create or replace function screening_v2.phone_session_inbound_context(p_session_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select jsonb_build_object(
             'call_direction', 'inbound',
             'inbound_dialled_before', exists (
               select 1
                 from screening_v2.phone_engagements o
                 join screening_v2.phone_call_attempts d on d.engagement_id = o.id
                where o.application_link_id = e.application_link_id
                  and d.kind <> 'inbound'
                  and (d.state <> 'abandoned' or d.abandon_reason is distinct from 'infra_deferred')),
             -- On the do-not-call list, whatever screening is open: nobody will dial them, so the bot
             -- must not promise a call.
             'inbound_no_dial', (
               exists (select 1 from screening_v2.phone_suppressions s where s.candidate_id = e.candidate_id)
               or exists (select 1 from screening_v2.phone_suppressions s
                            join screening_v2.candidates c on c.id = e.candidate_id
                           where s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))))
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where a.kind = 'inbound'
       and a.state in ('admitted','ringing','answered_unclassified','human','machine')
       and (a.session_id = p_session_id
            or a.id in (select i.inbound_attempt_id from screening_v2.phone_inbound_calls i
                         where i.inbound_session_id = p_session_id))
     order by a.admitted_at desc, a.id desc
     limit 1), '{}'::jsonb)
$$;

-- One row per session asked for. The attempt is found through the call row or the bound session (before
-- consent none is bound), then the PERSON's newest attempt is returned: a later outbound call can use
-- the same session and room before consent, when nothing ties its attempt to the session, and that room
-- must never look like a finished inbound one. found = false: say nothing about that session.
create or replace function screening_v2.phone_inbound_orphan_read(p_session_ids uuid[])
returns table (session_id uuid, found boolean, kind text, state text, ended_at timestamptz)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select s.id, n.id is not null, n.kind, n.state, n.ended_at
    from unnest(p_session_ids) as s(id)
    left join lateral (
      select y.id, y.kind, y.state, y.ended_at
        from screening_v2.phone_engagements e
        join screening_v2.phone_engagements e2 on e2.candidate_id = e.candidate_id
        join screening_v2.phone_call_attempts y on y.engagement_id = e2.id
       where e.id = (
         select x.engagement_id
           from screening_v2.phone_call_attempts x
          where x.session_id = s.id
             or x.id in (select i.inbound_attempt_id from screening_v2.phone_inbound_calls i
                          where i.inbound_session_id = s.id)
          order by x.admitted_at desc, x.attempt_seq desc
          limit 1)
       order by y.admitted_at desc, y.attempt_seq desc
       limit 1) n on true
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §9. Re-declared functions: the newest body, byte for byte, plus the lines between the markers.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- phone_engagement_reached_dials: 0199, line 73.
create or replace function screening_v2.phone_engagement_reached_dials(p_engagement_id uuid)
returns integer
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select count(*)::integer
    from screening_v2.phone_call_attempts a
   where a.engagement_id = p_engagement_id
     -- ▼ M065 inbound counters
     and a.kind <> 'inbound'
     -- ▲ M065 inbound counters
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
     and a.outcome_class is distinct from 'provider_error'
     and not (coalesce(a.outcome_class in ('cancelled','window_closed'), false)
              and a.answered_at is null)
$$;

-- phone_due_row_dialable: 0216, line 756.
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
              and (e.state <> 'eligible' or (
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

-- phone_due_sibling_blocked: 0216, line 923.
create or replace function screening_v2.phone_due_sibling_blocked(
  p_engagement_id             uuid,
  p_now                       timestamptz,
  p_reconnect_backoff_seconds integer,
  p_exclude_phone_parsing     boolean
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.phone_engagements b
      join screening_v2.phone_engagements a                 -- the person's other engagements
        on a.candidate_id = b.candidate_id and a.id <> b.id
      join screening_v2.ashby_application_links la on la.id = a.application_link_id
     where b.id = p_engagement_id
       -- a is due by the read's own filters ...
       and a.terminal_at is null
       -- ▼ M065 inbound never dialled
       -- A cycle nothing dials holds back none of the person's other screenings.
       and not a.inbound_only
       -- ▲ M065 inbound never dialled
       and a.state in ('eligible', 'reconnecting', 'scheduled')
       and case when a.state = 'reconnecting'
                then a.updated_at <= p_now - make_interval(secs => greatest(0, coalesce(p_reconnect_backoff_seconds, 0)))
                else a.next_eligible_at is null or a.next_eligible_at <= p_now end
       -- ... sorts before b in the read's order (due reconnects first, then oldest first) ...
       and ((a.state = 'reconnecting') > (b.state = 'reconnecting')
            or ((a.state = 'reconnecting') = (b.state = 'reconnecting')
                and (a.updated_at, a.id) < (b.updated_at, b.id)))
       -- ... is one the legacy pass claims the candidate for: not held by the M017 hold, its
       -- mapping not predicted paused or drift (that row is never claimed), its appointment
       -- started (a slot still ahead is skipped before the claim) ...
       and (coalesce(p_exclude_phone_parsing, false) is false
            or a.state = 'reconnecting'
            or la.intake_type <> 'phone_parsing')
       and not exists (select 1 from screening_v2.ashby_job_mappings m
                        where m.id = la.job_mapping_id and m.status in ('paused', 'drift'))
       and (a.state <> 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments ap
               where ap.engagement_id = a.id
                 and ap.status in ('scheduled', 'confirmed')
                 and ap.starts_at <= p_now))
       -- ... and that this read drops.
       -- ▼ 0216 whatsapp
       -- was: and not screening_v2.phone_due_row_dialable(a.id, p_now))
       and not screening_v2.phone_due_row_dialable(a.id, p_now)
       -- ... unless the WhatsApp gate ALONE holds it (W5, W23): an eligible sibling with no live
       -- booking and no dial today that would be dialable with the gate passed. A sibling in a call,
       -- reconnecting, booked or dialled today, or held by anything else (a lane refusal included,
       -- W25), still blocks exactly as in 0186.
       and not (a.state = 'eligible'
                and not exists (select 1 from screening_v2.phone_appointments ap2
                                 where ap2.engagement_id = a.id and ap2.status in ('scheduled', 'confirmed'))
                and not exists (select 1 from screening_v2.phone_call_attempts x
                                 where x.engagement_id = a.id
                                   and x.ist_date = screening_v2.phone_ist_date(p_now))
                and screening_v2.phone_whatsapp_gate(a.id, 'initial', p_now) <> 'ok'
                and screening_v2.whatsapp_dialable_ungated(a.id, p_now)))
       -- ▲ 0216 whatsapp
$$;

-- ensure_ashby_phone_engagement: 0212, line 333.
create or replace function screening_v2.ensure_ashby_phone_engagement(
  p_application_link_id uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link screening_v2.ashby_application_links%rowtype;
  v_map screening_v2.ashby_job_mappings%rowtype;
  v_candidate screening_v2.candidates%rowtype;
  v_ing_state text;
  v_eng screening_v2.phone_engagements%rowtype;
  v_template screening_v2.consent_templates%rowtype;
  v_consent screening_v2.consent_records%rowtype;
  v_next timestamptz;
  -- ▼ 0208 routing declare
  v_lane_role uuid;
  -- ▲ 0208 routing declare
begin
  perform pg_advisory_xact_lock(
    hashtext('ashby_phone_engagement'),
    hashtext(coalesce(p_application_link_id::text, ''))
  );

  select * into v_link
    from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby'
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  if v_link.candidate_id is null then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  select * into v_candidate
    from screening_v2.candidates
   where id = v_link.candidate_id;
  if not found then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  -- Automatic Ashby materialization is allowed to create only the first
  -- cycle. A terminal cycle is history, not an invitation to create an
  -- implicit re-screen; explicit re-screen intent owns every later cycle.
  if not exists (
    select 1 from screening_v2.phone_engagements
     where application_link_id = v_link.id
  ) then
    insert into screening_v2.phone_engagements (
      application_link_id, candidate_id, role_id, cycle_number,
      state, state_reason
    ) values (
      v_link.id, v_candidate.id, v_candidate.role_id, 1,
      'pending_prereqs', 'evaluating'
    );
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc
   limit 1
   for update;

  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('pending_prereqs', 'eligible') then
    return jsonb_build_object('status', 'engagement_active', 'state', v_eng.state,
                              'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing hand-over
  -- A cold or governed Hello Christy cycle whose conversation has not begun is handed to its
  -- lane's agent first (engagement, candidate, never-started sessions), so the identity and
  -- role checks below see the agent that will call. A legacy link is never touched.
  if screening_v2.phone_route_sync_agent(v_link.id, v_eng.id, p_now) then
    select * into v_candidate from screening_v2.candidates where id = v_link.candidate_id;
    select * into v_eng from screening_v2.phone_engagements where id = v_eng.id;
  end if;
  -- ▲ 0208 routing hand-over

  if v_eng.candidate_id <> v_candidate.id
     or v_eng.role_id is distinct from v_candidate.role_id then
    update screening_v2.phone_engagements
       set state_reason = 'identity_mismatch', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'identity_mismatch', 'engagement_id', v_eng.id);
  end if;

  if v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
    update screening_v2.phone_engagements
       set state = 'cancelled', state_reason = 'application_terminal',
           terminal_at = p_now, updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'application_terminal', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing block
  -- Moved between New Lead and Hello Christy (blocked at import or re-import, or seen in the
  -- stage history after routing went live): this cycle is closed as cancelled / stage_conflict,
  -- no consent is minted, and the person reads "Not called", on a paused job too (checked
  -- before the mapping and role checks). Before go-live a link that is not blocked never enters
  -- here (the history check is off until then).
  if v_link.routing_block is not null
     or screening_v2.phone_route_stage_conflict(v_link.id) then
    perform screening_v2.phone_route_block_link(v_link.id, p_now);
    perform screening_v2.phone_route_close(v_eng.id, array['pending_prereqs', 'eligible'],
                                           'ensure', p_now);
    return jsonb_build_object('status', 'engagement_terminal', 'state', 'cancelled',
                              'reason', 'stage_conflict', 'engagement_id', v_eng.id);
  end if;
  -- ▲ 0208 routing block

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  -- ▼ 0208 role check
  -- was: if not found or v_map.status <> 'enabled' or v_map.role_id is distinct from v_candidate.role_id then
  -- A legacy link: exactly the 0130 test. A cold or governed link: the candidate's role must be
  -- one of the job's agents (role_id, cold_role_id, warm_role_id); which one may dial is decided
  -- at admission (the verdict and the hand-over).
  if not found or v_map.status <> 'enabled'
     or (case when screening_v2.phone_route_link_lane(v_link.id, p_now) = 'legacy'
              then v_map.role_id is distinct from v_candidate.role_id
              else not coalesce(v_candidate.role_id = any (array_remove(
                     array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id], null)), false)
         end) then
  -- ▲ 0208 role check
    update screening_v2.phone_engagements
       set state_reason = 'mapping_not_enabled', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'mapping_not_enabled', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0130 M017-b intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-b intake gate open
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link.id;
  if v_ing_state is distinct from 'ready' then
    update screening_v2.phone_engagements
       set state_reason = 'ingestion_not_ready', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'ingestion_not_ready', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0130 M017-b intake gate close
  end if;
  -- ▲ 0130 M017-b intake gate close

  if not coalesce(v_candidate.phone_valid, false)
     or v_candidate.phone_e164 is null
     or v_candidate.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    update screening_v2.phone_engagements
       set state_reason = 'phone_invalid', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'phone_invalid', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0114 C8-b duplicate hold
  -- Same-role duplicate application (C8). ONLY a first-cycle engagement still
  -- in `pending_prereqs` that is not an HR rescreen child and was not
  -- released by an operator can be held: 0042 lets pending_prereqs reach
  -- only eligible|cancelled, an eligible row is never relabelled, and an HR
  -- rescreen cycle is never held. Placed after the phone_invalid return and
  -- BEFORE the consent checks, so no consent record is minted for a held row.
  --
  -- Lock order: the link and the engagement (locked above), THEN the
  -- `ashby_person_identity` advisory lock. It is keyed by ROLE: a hold needs
  -- the same role, so every row that could match this one serialises on the
  -- same key, and the second of two racing rows always sees the first one's
  -- committed promotion.
  --
  -- Another row blocks this one only when it is a DIFFERENT candidate row of
  -- the SAME role that matches on the phone line, the normalised email, or
  -- (external_candidate_id, job mapping) AND holds an engagement that is live
  -- past prerequisites (eligible, scheduled, dialing, in_call, reconnecting,
  -- awaiting_retry) or `completed`. A pending_prereqs row (held or not)
  -- promised no call and never blocks, so two stuck rows cannot hold each
  -- other; a withdrawn, failed, unreached or cancelled screen never blocks,
  -- so a re-application after it is screened.
  --
  -- The row stays pending_prereqs with state_reason duplicate_application.
  -- The result names only THIS engagement, never the other row; no number,
  -- email or external id is returned, logged or audited.
  if v_eng.state = 'pending_prereqs'
     and v_eng.cycle_number = 1
     and not exists (select 1 from screening_v2.phone_rescreen_requests r
                      where r.new_engagement_id = v_eng.id)
     and not exists (select 1 from screening_v2.phone_identity_hold_releases h
                      where h.engagement_id = v_eng.id) then
    -- ▼ 0208 role family open
    -- Once routing is live (or for a cold link), one person's cold and warm applications carry
    -- different roles, so the hold compares the job's whole role family (the else branch
    -- below). With no lane column set, or routing never live and a Hello Christy link (both
    -- switches off, agents merely attached), this is the 0114 text, unchanged.
    if (v_map.cold_role_id is null and v_map.warm_role_id is null)
       or (v_link.call_lane is distinct from 'cold' and screening_v2.phone_routing_go_live() is null) then
    -- ▲ 0208 role family open
    perform pg_advisory_xact_lock(
      hashtext('ashby_person_identity'),
      hashtext(coalesce(v_candidate.role_id::text, ''))
    );
    if exists (
      select 1
        from screening_v2.candidates c
        join screening_v2.phone_engagements o on o.candidate_id = c.id
       where c.id <> v_candidate.id
         and c.role_id = v_candidate.role_id
         and ((o.terminal_at is null and o.state <> 'pending_prereqs')
              or o.state = 'completed')
         -- ▼ M065 inbound duplicate hold
         -- A cycle opened by an inbound call and not asked for holds no other application.
         and not o.inbound_only
         -- ▲ M065 inbound duplicate hold
         and (c.phone_e164 = v_candidate.phone_e164
              or (nullif(btrim(v_candidate.email), '') is not null
                  and c.email is not null
                  and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
              or (v_link.external_candidate_id is not null
                  and exists (
                    select 1 from screening_v2.ashby_application_links l2
                     where l2.candidate_id = c.id
                       and l2.external_candidate_id = v_link.external_candidate_id
                       and l2.job_mapping_id = v_link.job_mapping_id)))
         -- ▼ 0212 same job
         -- Owner decision 2026-12-16: only the person's application on the SAME Ashby job holds
         -- this one; a different job is never a duplicate, whatever agent the jobs share.
         and screening_v2.ashby_links_same_job(o.application_link_id, v_link.id)
         -- ▲ 0212 same job
    ) then
      update screening_v2.phone_engagements
         set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
    end if;
    -- ▼ 0208 role family else
    else
      -- Every family role's identity lock, in one order, so two holds never deadlock and every
      -- row that could match this one serialises on a shared key.
      for v_lane_role in
        select distinct x from unnest(array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id]) x
         where x is not null order by x
      loop
        perform pg_advisory_xact_lock(hashtext('ashby_person_identity'), hashtext(v_lane_role::text));
      end loop;
      if exists (
        select 1
          from screening_v2.candidates c
          join screening_v2.phone_engagements o on o.candidate_id = c.id
         where c.id <> v_candidate.id
           and c.role_id = any (array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id])
           and ((o.terminal_at is null and o.state <> 'pending_prereqs')
                or o.state = 'completed')
           -- ▼ M065 inbound duplicate hold
           -- A cycle opened by an inbound call and not asked for holds no other application.
           and not o.inbound_only
           -- ▲ M065 inbound duplicate hold
           and (c.phone_e164 = v_candidate.phone_e164
                or (nullif(btrim(v_candidate.email), '') is not null
                    and c.email is not null
                    and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
                or (v_link.external_candidate_id is not null
                    and exists (
                      select 1 from screening_v2.ashby_application_links l2
                       where l2.candidate_id = c.id
                         and l2.external_candidate_id = v_link.external_candidate_id
                         and l2.job_mapping_id = v_link.job_mapping_id)))
           -- ▼ 0212 same job
           and screening_v2.ashby_links_same_job(o.application_link_id, v_link.id)
           -- ▲ 0212 same job
      ) then
        update screening_v2.phone_engagements
           set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
         where id = v_eng.id;
        return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
      end if;
    end if;
    -- ▲ 0208 role family else
  end if;
  -- ▲ 0114 C8-b duplicate hold
  if v_link.submitted_at is null or v_link.submitted_at > p_now + interval '5 minutes' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_evidence_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_evidence_missing', 'engagement_id', v_eng.id);
  end if;

  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_candidate.id
   order by created_at desc, id desc
   limit 1;

  if found and v_consent.status <> 'granted' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_not_granted', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_not_granted', 'engagement_id', v_eng.id);
  end if;

  if not found then
    select * into v_template
      from screening_v2.consent_templates
     where is_active
     order by updated_at desc, id desc
     limit 1;
    if not found or v_template.required_consents is null then
      update screening_v2.phone_engagements
         set state_reason = 'consent_template_inactive', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'consent_template_inactive', 'engagement_id', v_eng.id);
    end if;

    insert into screening_v2.consent_records (
      candidate_id, source, proof, created_at, updated_at, version, consents,
      status, classification_level
    ) values (
      v_candidate.id,
      'job_application',
      jsonb_build_object('basis', 'ashby_application_submission', 'application_link_id', v_link.id),
      v_link.submitted_at,
      p_now,
      v_template.version,
      v_template.required_consents,
      'granted',
      3
    ) returning * into v_consent;
    -- ▼ 0130 M017-c consent basis
    if v_link.intake_type = 'phone_parsing' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis','ashby_ai_stage_application','intake_type','phone_parsing')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0130 M017-c consent basis
    -- ▼ 0208 cold consent basis
    -- A New Lead lead did not apply to this screening: its minted record says so (basis
    -- ashby_new_lead, lane cold). Source stays job_application.
    if v_link.call_lane = 'cold' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis', 'ashby_new_lead', 'lane', 'cold')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0208 cold consent basis

    update screening_v2.candidates
       set consent_source = 'job_application', consent_at = v_link.submitted_at,
           updated_at = p_now
     where id = v_candidate.id;
  end if;

  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    update screening_v2.phone_engagements
       set state_reason = 'consent_expired', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_expired', 'engagement_id', v_eng.id);
  end if;

  select * into v_template
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if not found or not (v_template.required_consents <@ v_consent.consents) then
    update screening_v2.phone_engagements
       set state_reason = 'consent_subset_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_subset_missing', 'engagement_id', v_eng.id);
  end if;

  v_next := case
    when screening_v2.phone_ist_window_open(p_now) then p_now
    else screening_v2.phone_next_window_open(p_now)
  end;

  update screening_v2.phone_engagements
     set state = 'eligible', state_reason = null, consent_record_id = v_consent.id,
         next_eligible_at = v_next, updated_at = p_now, version = version + 1
   where id = v_eng.id;

  return jsonb_build_object(
    'status', case when v_next <= p_now then 'eligible' else 'scheduled_next_window' end,
    'engagement_id', v_eng.id,
    'next_eligible_at', v_next
  );
end;
$$;

-- admit_phone_attempt: 0208, line 1321.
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
  if p_kind in ('initial','no_answer_retry') then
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

-- release_ashby_number_after_identity_mismatch: 0130, line 1804.
create or replace function screening_v2.release_ashby_number_after_identity_mismatch(
  p_attempt_id uuid,
  p_now        timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng_id         uuid;
  v_link_id        uuid;
  v_candidate_id   uuid;
  v_link           screening_v2.ashby_application_links%rowtype;
  v_eng            screening_v2.phone_engagements%rowtype;
  v_candidate      screening_v2.candidates%rowtype;
  v_latest_id      uuid;
  v_latest_outcome text;
  v_prior_counts   boolean;
begin
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  -- 1. Find the link and the candidate. These reads take no locks.
  select a.engagement_id into v_eng_id
    from screening_v2.phone_call_attempts a
   where a.id = p_attempt_id;
  if v_eng_id is not null then
    select e.application_link_id, e.candidate_id into v_link_id, v_candidate_id
      from screening_v2.phone_engagements e
     where e.id = v_eng_id;
  end if;
  if v_link_id is null or v_candidate_id is null then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- 2. The ensure lock order: advisory lock, link, engagement.
  perform pg_advisory_xact_lock(
    hashtext('ashby_phone_engagement'),
    hashtext(coalesce(v_link_id::text, ''))
  );

  select * into v_link
    from screening_v2.ashby_application_links
   where id = v_link_id and provider = 'ashby'
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where id = v_eng_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- 3. Only the deferral this attempt just ended, and only while it still
  --    stands.
  -- ▼ M065 inbound wrong person
  -- The caller's number is only claimed on an inbound call: "wrong person" there never releases the
  -- number and never counts as the first of two.
  if exists (select 1 from screening_v2.phone_call_attempts i
              where i.id = p_attempt_id and i.kind = 'inbound')
     and not screening_v2.phone_inbound_mismatch_releases_number() then
    return jsonb_build_object('status', 'not_applicable');
  end if;
  -- ▲ M065 inbound wrong person
  select a.id, a.outcome_class into v_latest_id, v_latest_outcome
    from screening_v2.phone_call_attempts a
   where a.engagement_id = v_eng.id
   order by a.admitted_at desc, a.attempt_seq desc
   limit 1;
  if v_eng.terminal_at is not null
     or v_eng.state is distinct from 'eligible'
     or v_eng.state_reason is distinct from 'abandoned_pre_disclosure'
     or v_latest_id is distinct from p_attempt_id
     or v_latest_outcome is distinct from 'abandoned_pre_disclosure' then
    return jsonb_build_object('status', 'not_applicable');
  end if;

  -- 4. Only an Ashby-applied number HR never verified.
  select * into v_candidate
    from screening_v2.candidates
   where id = v_eng.candidate_id
   for update;
  if not found
     or v_candidate.ashby_phone_applied_at is null
     or not coalesce(v_candidate.phone_valid, false)
     or v_candidate.phone_e164 is null
     or exists (
       select 1 from screening_v2.phone_number_verifications v
        where v.candidate_id = v_candidate.id
          and v.phone_sha256 = screening_v2.sha256_hex(v_candidate.phone_e164)
     ) then
    return jsonb_build_object('status', 'not_applicable');
  end if;

  -- 5. B2: one more try. A replay of the recorded first mismatch writes
  --    nothing.
  if v_link.identity_mismatch_attempt_id = p_attempt_id then
    return jsonb_build_object('status', 'first_mismatch_retry');
  end if;
  --    The recorded attempt counts only while it is another attempt of this
  --    engagement, admitted on the number now applied. Anything else is
  --    stale, and this mismatch is the first.
  v_prior_counts := v_link.identity_mismatch_attempt_id is not null
    and exists (
      select 1 from screening_v2.phone_call_attempts m
       where m.id = v_link.identity_mismatch_attempt_id
         and m.engagement_id = v_eng.id
         and m.admitted_at >= v_candidate.ashby_phone_applied_at
    );
  if not v_prior_counts then
    update screening_v2.ashby_application_links
       set identity_mismatch_attempt_id = p_attempt_id
     where id = v_link.id;
    return jsonb_build_object('status', 'first_mismatch_retry');
  end if;

  -- 6. The second mismatch. Invalidate the number; phone_raw and the marker
  --    stay.
  update screening_v2.candidates
     set phone_e164 = null, phone_valid = false, updated_at = p_now
   where id = v_candidate.id;

  -- 7. End the engagement: eligible -> cancelled.
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'identity_unconfirmed',
         terminal_at = p_now, updated_at = p_now, version = version + 1
   where id = v_eng.id;

  -- 8. Record the outcome on the link.
  update screening_v2.ashby_application_links
     set profile_outcome = 'identity_unconfirmed', profile_checked_at = p_now
   where id = v_link.id;

  return jsonb_build_object('status', 'released', 'engagement_id', v_eng.id);
end;
$$;

-- reclaim_phone_attempt_leases: 0112, line 408.
create or replace function screening_v2.reclaim_phone_attempt_leases(
  p_limit integer     default 50,
  p_now   timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row       record;
  v_att       screening_v2.phone_call_attempts%rowtype;
  v_eng_id    uuid;
  v_restored  integer;
  v_jobs      integer;
  v_count     integer := 0;
  v_finalized integer;
  v_redial_at timestamptz;
  v_limit    constant integer := greatest(1, least(coalesce(p_limit, 50), 500));
begin
  for v_row in
    select id, engagement_id, answered_at
      from screening_v2.phone_call_attempts
     where state in ('admitted','ringing','answered_unclassified','human','machine')
       and lease_expires_at is not null
       -- ── A CONNECTED CALL IS NOT A DEAD LEG ──────────────────────────
       -- RCA 2026-09-10. `'human'` — a consented, talking candidate — sat in
       -- the same IN-list as `'admitted'`, with ZERO grace and no liveness
       -- check of any kind, so this sweep abandoned two live conversations at
       -- `lease_expires_at <= p_now`. It does not hang up: the room and the
       -- SIP leg carry on, the candidate keeps talking to a bot whose attempt
       -- the database has already written off and whose engagement has been
       -- rolled back to `eligible`. Whatever that leg goes on to score is then
       -- ignored, because `assessment.completed` is gated on `in_call`.
       --
       -- A leg that ANSWERED now gets one extra grace period before it can be
       -- taken. Legs that never answered are untouched — a ringing phone that
       -- stops heartbeating should still be reclaimed promptly, because its
       -- fleet slot is holding up somebody else's call.
       --
       -- This is a delay, not an exemption: a genuinely dead worker still
       -- loses its slot, one grace later. The sibling worker reaper already
       -- cross-checks LiveKit room liveness before stopping a machine; this
       -- sweep has no such signal available in SQL, so bounded extra patience
       -- is the honest substitute.
       and lease_expires_at <=
             p_now - case
                       when answered_at is null then interval '0 seconds'
                       -- VOICEMAIL GETS NO GRACE. The grace protects a
                       -- CONVERSATION; `machine` is a classified answering
                       -- machine, with nobody to protect and a fleet slot that
                       -- another candidate is waiting for. `answered_at` is
                       -- stamped on the answered_unclassified transition
                       -- regardless of who picked up, so without this the
                       -- grace would hold a slot two extra minutes for every
                       -- voicemail in a burst — at a cap of ten, that is real.
                       when state = 'machine' then interval '0 seconds'
                       else screening_v2.phone_answered_reclaim_grace()
                     end
     order by lease_expires_at asc
     limit v_limit
  loop
    select id into v_eng_id
      from screening_v2.phone_engagements
     where id = v_row.engagement_id
     for update skip locked;
    if not found then
      continue;
    end if;

    select * into v_att
      from screening_v2.phone_call_attempts
     where id = v_row.id
       and state in ('admitted','ringing','answered_unclassified','human','machine')
       and lease_expires_at is not null
       -- The SAME predicate as the scan above, re-evaluated under the lock.
       -- The scan is unlocked, so a leg can be answered (or heartbeaten)
       -- between the two — and without repeating the grace here, a call that
       -- became live in that window would still be abandoned.
       and lease_expires_at <=
             p_now - case
                       when answered_at is null then interval '0 seconds'
                       -- VOICEMAIL GETS NO GRACE. The grace protects a
                       -- CONVERSATION; `machine` is a classified answering
                       -- machine, with nobody to protect and a fleet slot that
                       -- another candidate is waiting for. `answered_at` is
                       -- stamped on the answered_unclassified transition
                       -- regardless of who picked up, so without this the
                       -- grace would hold a slot two extra minutes for every
                       -- voicemail in a burst — at a cap of ten, that is real.
                       when state = 'machine' then interval '0 seconds'
                       else screening_v2.phone_answered_reclaim_grace()
                     end
     for update skip locked;
    if not found then
      continue;
    end if;

    -- ▼ M065 inbound reclaim
    -- Never answered: the engagement goes back exactly as it was before the call.
    if v_att.kind = 'inbound' and v_att.state = 'admitted' and v_att.answered_at is null then
      perform screening_v2.end_phone_inbound_attempt_unbridged(v_att.id, 'lease_reclaimed', p_now);
      v_count := v_count + 1;
      continue;
    end if;
    -- ▲ M065 inbound reclaim
    update screening_v2.phone_call_attempts
       set state         = 'abandoned',
           outcome_class = null,
           lease_token   = null,
           lease_owner   = null,
           ended_at      = p_now
     where id = v_att.id;

    update screening_v2.job_queue
       set status       = 'completed',
           completed_at = p_now
     where name = 'phone.dial'
       and dedup_key = 'phone.dial:' || v_att.id::text
       and status in ('pending', 'delayed');
    get diagnostics v_jobs = row_count;

    if exists (
      select 1
        from screening_v2.call_sessions s
       where s.id = v_att.session_id
         and s.status = 'completed'
         and exists (
           select 1 from screening_v2.assessments a
            where a.session_id = s.id and a.source = 'phone'
         )
    ) then
      perform screening_v2.apply_phone_event(
        p_source            => 'internal',
        p_event_type        => 'assessment.completed',
        p_attempt_id        => null,
        p_engagement_id     => v_att.engagement_id,
        p_provider_event_id => 'reclaim:assessment.completed:' || v_att.session_id::text,
        p_epoch             => null,
        p_metadata          => null,
        p_now               => p_now
      );
      v_restored := 0;
    else
      -- ── 0112 / E3: HOLD THE NEXT DIAL ───────────────────────────────
      -- Without this the restored engagement is due on the very next pass
      -- (next_eligible_at is the only admission time gate) and is redialled
      -- within seconds. Computed from the attempt being reclaimed, before
      -- the restore, so it reflects the state the engagement returns to.
      -- 'reconnecting' (and anything unforeseen) yields null: untouched.
      v_redial_at := case
        -- ▼ M065 inbound reclaim
        when v_att.kind = 'inbound'
          then screening_v2.phone_inbound_preconsent_next_at(
                 v_att.inbound_prior_state, v_att.inbound_prior_next_eligible_at, p_now)
        -- ▲ M065 inbound reclaim
        when v_att.prior_engagement_state = 'eligible'
             and v_att.ist_day_seq = 1
             and v_att.kind in ('initial', 'no_answer_retry')
          then p_now + screening_v2.phone_same_day_retry_delay()
        when v_att.prior_engagement_state = 'eligible'
          then screening_v2.phone_next_window_open(
                 (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                   at time zone 'Asia/Kolkata')
        when v_att.prior_engagement_state = 'scheduled'
          then p_now + interval '15 minutes'
        else null
      end;

      update screening_v2.phone_engagements
         set state        = v_att.prior_engagement_state,
             state_reason = 'lease_reclaimed',
             -- greatest(): never pull an existing, later hold forward.
             next_eligible_at = case when v_redial_at is null then next_eligible_at
                                     else greatest(coalesce(next_eligible_at, p_now), v_redial_at) end,
             version      = version + 1,
             updated_at   = p_now
       where id = v_att.engagement_id
         and terminal_at is null
         and state in ('dialing', 'in_call');
      get diagnostics v_restored = row_count;

      -- ── 0071 / X5a: DRIVE A CRASHED SESSION TERMINAL SO ITS ─────────
      -- ── RECORDING CAN FINALIZE ──────────────────────────────────────
      -- We are in the RESTORE branch: this reclaim is ENDING the
      -- conversation's lease (no completed+scored screening won above). A
      -- worker crash posts no terminal session status, so the session sits
      -- `in_progress` with a live egress and no object key, and the 0038
      -- finalize trigger — which fires only on a terminal transition — never
      -- runs. Drive it to `expired`/`grace_timeout` (a valid `in_progress ->
      -- expired` edge, 0006 §9) ONLY when the stuck-recording shape is
      -- present, so a session with no egress or an already-finalized one is
      -- left untouched. The transition fires trg_enqueue_recording_finalize
      -- (0038) in THIS transaction and the finalize job is enqueued. Charges
      -- no budget: terminalizing a session is not a dial attempt.
      --
      -- Guarded on the SAME stuck shape the 0038 sweeper index enumerates
      -- (egress id present, object key null, egress status 'active', not
      -- deleted/revoked/quarantined) plus the terminal-reason coherence the
      -- 0006 CHECK requires. `for update skip locked` so this never blocks a
      -- concurrent live completion of the same session.
      update screening_v2.call_sessions s
         set status          = 'expired',
             terminal_reason = 'grace_timeout',
             ended_at        = coalesce(s.ended_at, p_now),
             updated_at      = p_now
       where s.id = v_att.session_id
         and s.status = 'in_progress'
         and s.recording_egress_id is not null
         and s.recording_object_key is null
         and s.recording_egress_status = 'active'
         and s.recording_deleted_at is null
         and s.recording_revoked_at is null
         and coalesce(s.recording_quarantined, false) = false;
      get diagnostics v_finalized = row_count;
    end if;

    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
       'phone_attempt_ended', 'phone_call_attempt', v_att.id::text, 'success',
       jsonb_build_object('engagement_id', v_att.engagement_id,
                          'attempt_seq', v_att.attempt_seq,
                          'attempt_state', 'abandoned',
                          'reason', 'lease_reclaimed',
                          -- Whether this leg had a human on it, and so which
                          -- grace it was held under. An operator reading a
                          -- reclaim needs to tell "a phone that never answered
                          -- stopped heartbeating" from "a conversation was
                          -- taken away", and the two want different responses.
                          'answered', v_att.answered_at is not null,
                          'budget_charged', false,
                          'restored', v_restored > 0,
                          'restored_state',
                          case when v_restored > 0
                               then v_att.prior_engagement_state else null end,
                          -- 0112 / E3: the hold this reclaim computed. Null on
                          -- the scored branch and on a no-op restore (the
                          -- engagement was not restored), and for a
                          -- 'reconnecting' restore, which is not held. It is
                          -- the computed hold, not the stored column: a later
                          -- hold already on the row wins via greatest().
                          'redial_not_before',
                          case when v_restored > 0 then v_redial_at end,
                          'dial_jobs_completed', v_jobs,
                          -- 0071 / X5a: read from the UPDATE's own row count,
                          -- so an operator sees exactly when a reclaim also
                          -- terminalized a crashed session for finalization.
                          'session_finalize_terminalized',
                          coalesce(v_finalized, 0) > 0));

    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('status', 'ok', 'reclaimed', v_count, 'limit', v_limit);
end;
$$;

-- apply_phone_event: 0254, line 71.
create or replace function screening_v2.apply_phone_event(
  p_source            text,
  p_event_type        text,
  p_attempt_id        uuid        default null,
  p_engagement_id     uuid        default null,
  p_provider_event_id text        default null,
  p_epoch             integer     default null,
  p_metadata          jsonb       default null,
  p_now               timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_att        screening_v2.phone_call_attempts%rowtype;
  v_eng        screening_v2.phone_engagements%rowtype;
  v_eng_id     uuid;
  v_subject    text;
  v_event_id   text;
  v_ignored    text;
  v_new_state  text;        -- engagement target, null = no engagement change
  v_att_state  text;        -- attempt target, null = no attempt change
  v_outcome    text;
  v_charge     text;        -- 'no_answer' | 'reconnect' | 'provider' | null
  v_reason     text;
  v_bump_epoch boolean := false;
  v_defer      boolean := false;
  v_row_id     uuid;
  v_existing   screening_v2.phone_call_events%rowtype;
  v_slot_start timestamptz;
  v_metadata   jsonb;
  v_phone      text;
  v_digest     text;
  v_suppressed boolean := false;
  v_defer_at   timestamptz;
  -- 0044: set by the one edge whose claim must be backed by a real score.
  v_needs_assessment boolean := false;
  -- 0045: the engagement is non-terminal but its session has already ended.
  v_stranded         boolean := false;
  -- ▼ 0114 C1-a/C2 declare
  -- C1 (R3): the unlocked consented-live continuation read below.
  v_consent_session_status text;
  v_consented_live         boolean := false;
  -- C1: ONLY disclosure.delivered resets reconnects_used now; consent.resumed
  -- bumps the epoch without resetting the reconnect budget.
  v_reset_reconnects       boolean := false;
  -- C2: callback.deferred_in_call detaches the leg's session (E4 precedent).
  v_detach_session         boolean := false;
  -- ▲ 0114 C1-a/C2 declare
  -- ▼ 0195 hangup cap
  v_hangup_limit           integer;
  -- ▲ 0195 hangup cap
  -- ▼ 0252 rejections
  v_reject                 text;
  v_reject_limit           integer;
  v_rejections             integer;
  -- ▲ 0252 rejections
  -- ▼ 0254 opt-out
  -- Set by the opt-out-before-consent branch; read by its appointment cancel.
  v_optout_pre_consent     boolean := false;
  -- ▲ 0254 opt-out
  -- ▼ M065 inbound declare
  v_inbound_exact          boolean := false;   -- never answered: put everything back
  v_inbound_clear          boolean := false;   -- clear the inbound_only marker, if it may be cleared
  v_inbound_note           text;
  -- ▲ M065 inbound declare
begin
  if p_source is null or p_source not in
     ('livekit_webhook','provider_callback','provider_poll','internal','reconciliation') then
    return jsonb_build_object('status', 'invalid_source');
  end if;

  -- Unsanitized metadata is DROPPED, not stored and not fatal. Refusing
  -- the whole call would lose the event, and the ledger exists to record
  -- events; storing it would durably persist a provider envelope on an
  -- append-only table. The replacement marker says plainly that
  -- something was discarded, so this is visible rather than silent.
  v_metadata := case
    when screening_v2.phone_event_metadata_sanitized(p_metadata) then p_metadata
    else jsonb_build_object('metadata_rejected', true)
  end;
  if p_event_type is null or p_event_type !~ '^[a-z][a-z0-9_.]{1,63}$' then
    return jsonb_build_object('status', 'invalid_event_type');
  end if;

  -- ── Resolve the subject, taking locks in the pinned order ──────────
  if p_attempt_id is not null then
    select engagement_id into v_eng_id
      from screening_v2.phone_call_attempts where id = p_attempt_id;
  else
    v_eng_id := p_engagement_id;
  end if;

  if v_eng_id is not null then
    select * into v_eng from screening_v2.phone_engagements
     where id = v_eng_id for update;
    if not found then
      v_eng_id := null;
    end if;
  end if;

  -- ── 0045: IS THIS ENGAGEMENT STRANDED? ─────────────────────────────
  -- A conversation that ended while nobody was holding the engagement in
  -- `in_call`. Before 0045's heartbeat the normal way to get here was a
  -- mid-call lease reclaim: the sweep restored `prior_engagement_state`
  -- (always one of these three) while the agent talked on, and the
  -- agent's eventual `assessment.completed` then hit an `in_call` guard
  -- that no longer held and was ignored as `unexpected_event`. The
  -- screening was conducted, persisted and SCORED, and the engagement
  -- never heard about it.
  --
  -- All three conditions are load-bearing:
  --   * one of the three states the reclaimer can restore — NOT any
  --     non-terminal state, because `dialing` and `pending_prereqs` have
  --     no ended conversation behind them;
  --   * a bound session, since an engagement with no `session_id` has
  --     nothing to be stranded BY;
  --   * that session already TERMINAL. Without this a stray
  --     `assessment.aborted` could terminate an `eligible` engagement
  --     that is merely waiting its turn to be dialled.
  --
  -- The read is UNLOCKED. `call_sessions` is last in the pinned lock
  -- order, so taking no lock here cannot close a cycle, and the value is
  -- only ever used to permit a refusal-free transition that a separate
  -- interlock re-checks.
  -- ── AND ONLY THE SWEEP MAY DRIVE IT ────────────────────────────────
  -- `v_stranded` is a property of the ENGAGEMENT, not of the caller, and a
  -- first draft stopped there. That is not an interlock: ANY caller posting
  -- these two event types drives the same widened edges — including
  -- `POST /api/internal/phone/events`, whose worker allowlist contains
  -- `assessment.aborted`, which carries no assessment interlock of its own.
  -- A delayed or retried `assessment.aborted` landing after the engagement
  -- had moved to `reconnecting` with a bound terminal session was
  -- `unexpected_event` and harmless before 0045; after it, it was terminal
  -- `failed`.
  --
  -- So the branch is additionally gated on the SHAPE ONLY THE SWEEP
  -- PRODUCES: an `internal` post carrying NO attempt id. Every worker post
  -- names its attempt, so no worker can reach these edges however delayed
  -- or replayed it is.
  if v_eng_id is not null
     and p_source = 'internal'
     and p_attempt_id is null
     and v_eng.terminal_at is null
     and v_eng.state in ('eligible','scheduled','reconnecting')
     and v_eng.session_id is not null then
    select exists (
      select 1 from screening_v2.call_sessions s
       where s.id = v_eng.session_id
         and s.status in ('completed','failed','cancelled','expired')
    ) into v_stranded;
  end if;
  if p_attempt_id is not null and v_eng_id is not null then
    select * into v_att from screening_v2.phone_call_attempts
     where id = p_attempt_id for update;
  end if;
  -- ▼ 0114 C1-a consent read
  -- ── IS THIS DIAL A CONTINUATION OF A CONSENTED, LIVE SESSION? (C1) ──
  -- A reconnect leg, or any redial into the engagement's live session,
  -- adopts that session and its room, and the worker's gate finds durable
  -- consent and asks nothing again. `admit_phone_attempt` put the engagement
  -- in `dialing`, and `disclosure.delivered` is never posted for such a leg,
  -- so before 0114 the whole resumed conversation ran in `dialing`: its
  -- completion and abort were `unexpected_event` and its drop was labelled
  -- abandoned_pre_disclosure (83ce56fb, e6bc7f18, fd9b54f0).
  --
  -- A continuation is recognised ONLY when all of these hold: the engagement
  -- is non-terminal `dialing`; the post names an attempt; the engagement is
  -- bound to a session that CLAIMS this engagement (0107
  -- phone_engagement_id); a phone_session_plans row exists for the
  -- engagement (the plan is snapshotted only after consent); and that
  -- session is `in_progress`. A completed, failed, expired or cancelled
  -- session is never continued, and with NO plan PR-A's A2 pin holds (the
  -- 0095 pre-disclosure branch below is unchanged).
  --
  -- UNLOCKED, exactly like the 0045 stranded read above: call_sessions is
  -- LAST in the pinned lock order, and the value only selects between
  -- edges the engagement transition trigger re-checks.
  if v_eng_id is not null
     and v_eng.state = 'dialing'
     and v_eng.terminal_at is null
     and p_attempt_id is not null
     and v_att.id is not null
     and v_eng.session_id is not null then
    select s.status into v_consent_session_status
      from screening_v2.call_sessions s
     where s.id = v_eng.session_id
       and s.phone_engagement_id = v_eng.id
       and exists (select 1 from screening_v2.phone_session_plans p
                    where p.engagement_id = v_eng.id);
    v_consented_live := coalesce(v_consent_session_status = 'in_progress', false);
  end if;
  -- ▲ 0114 C1-a consent read

  -- ── The deterministic synthetic id ─────────────────────────────────
  -- provider_event_id is NOT NULL on the table, because a unique index
  -- over a nullable column does not dedup and the non-provider channels
  -- are exactly the ones that recover a dropped webhook.
  v_subject := coalesce(p_attempt_id::text, v_eng_id::text, 'unbound');
  if p_provider_event_id is not null then
    v_event_id := p_provider_event_id;
  elsif p_source = 'internal' then
    v_event_id := 'internal:' || v_subject || ':' || p_event_type
                  || ':' || coalesce(p_epoch, -1)::text;
  elsif p_source = 'provider_poll' then
    v_event_id := 'poll:' || v_subject || ':' || p_event_type;
  elsif p_source = 'reconciliation' then
    v_event_id := 'recon:' || v_subject || ':' || p_event_type;
  else
    -- A webhook or provider callback with no provider id is not
    -- dedupable and must not be silently invented.
    return jsonb_build_object('status', 'provider_event_id_required');
  end if;
  if v_event_id !~ '^[A-Za-z0-9_.:-]{1,200}$' then
    return jsonb_build_object('status', 'invalid_provider_event_id');
  end if;

  -- ── The verdict, decided BEFORE anything is written ────────────────
  if v_eng_id is null or (p_attempt_id is not null and v_att.id is null) then
    v_ignored := 'unknown_attempt';
  elsif v_eng.terminal_at is not null then
    v_ignored := 'terminal';
  -- Fencing must not be optional. An ingress that omits its epoch is
  -- fenced against the epoch stored ON THE ATTEMPT, which #18 keeps in
  -- step with the engagement's. Without this fallback a callback
  -- belonging to a superseded conversation and carrying no epoch applied
  -- against the NEW one — charging a reconnect on a call still up.
  elsif coalesce(p_epoch, v_att.epoch) is not null
        and coalesce(p_epoch, v_att.epoch) < v_eng.epoch then
    v_ignored := 'stale_epoch';
  -- ▼ M065 inbound late event
  -- A late event of an attempt that has ENDED, while the engagement is `dialing` again. The epoch moves only
  -- at consent, so the ended attempt and the newer one carry the same value and the fence above cannot tell
  -- them apart. Two of our own dials are hours apart; a person who rings us is back within seconds, so the
  -- event would land on the newer call: consent it never gave, or a charge for a call still up. It applies
  -- when the ended attempt is inbound, or an inbound one is live now; with neither, nothing changes.
  -- `candidate.opt_out` is not named: its do-not-call row must still be written (by the opt-out block below).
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
  else
    case
      -- ── from `dialing` ──────────────────────────────────────────────
      -- ▼ M065 inbound before consent
      -- An INBOUND attempt before consent: the caller rang us, so an end here charges nobody and closes
      -- nothing; the engagement goes back to the state it was admitted from. Placed before every
      -- `dialing` branch, so a consented-live continuation behaves the same. An event not named here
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
      when v_eng.state = 'dialing' and p_event_type = 'sip.participant_joined' then
        -- #14. JOIN IS NOT ANSWER. The SIP leg being up says nothing
        -- about who, or what, is on it. No assessment, no egress, no
        -- agent speech may follow from this state.
        v_att_state := 'answered_unclassified';

      -- ── ANSWER, as a first-class ledger fact (0067) ────────────────
      -- A leg was answered. This is gated on the ATTEMPT being in a live
      -- PRE-CLASSIFICATION state, not on the engagement, because `dialing`
      -- OUTLIVES the answer and a classified attempt has already recorded
      -- its answer. It stamps `answered_at` (through the attempt-update
      -- block, exactly as 0055 does) and moves the engagement NOWHERE — it
      -- is not consent and must not be mistaken for it. From `admitted`/
      -- `ringing` it advances the attempt to `answered_unclassified`; a
      -- second `call.answered` on an already-answered attempt is a harmless
      -- self-update that re-coalesces the already-set `answered_at`, and a
      -- redelivery of the SAME event id is deduped by the ledger and reads
      -- back the original verdict. An engagement-scoped post with no
      -- attempt matches no branch (v_att.state is null) and is recorded as
      -- `unexpected_event`, never as a spurious `attempt_required`.
      when p_event_type = 'call.answered'
           and v_att.state in ('admitted','ringing','answered_unclassified') then
        v_att_state := 'answered_unclassified';

      when v_eng.state = 'dialing' and p_event_type = 'classify.human' then
        v_att_state := 'human';                                        -- #16
      when v_eng.state = 'dialing' and p_event_type = 'classify.machine' then
        -- #15. A voicemail must produce NO scored session: it charges a
        -- no-answer attempt, never a reconnect, and the attempt ends.
        v_att_state := 'ended'; v_outcome := 'voicemail'; v_charge := 'no_answer';
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_rejected_busy' then
        v_att_state := 'ended'; v_outcome := 'busy'; v_charge := 'no_answer';   -- #11
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_timeout' then
        v_att_state := 'ended'; v_outcome := 'no_answer'; v_charge := 'no_answer'; -- #12
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_rejected_transport' then
        v_att_state := 'ended'; v_outcome := 'provider_error'; v_charge := 'provider'; -- #13
      when v_eng.state = 'dialing' and p_event_type = 'disclosure.refused' then
        -- #17. Terminal, and the purge/suppression that must accompany
        -- it is P4's transaction, not this one.
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';
        v_reason := 'disclosure_refused';
      when v_eng.state = 'dialing' and p_event_type = 'disclosure.delivered' then
        -- #18. The ONLY place a conversation begins: bump the fencing
        -- epoch and reset the reconnect budget for the new conversation.
        v_new_state := 'in_call'; v_bump_epoch := true;
        -- ▼ 0114 C1-c
        -- The reset is keyed on THIS flag, not on v_bump_epoch: C1's
        -- consent.resumed also bumps the epoch but continues a conversation.
        v_reset_reconnects := true;
        -- ▲ 0114 C1-c
      when v_eng.state = 'dialing' and p_event_type = 'candidate.wrong_number' then
        v_new_state := 'wrong_number'; v_att_state := 'ended'; v_outcome := 'wrong_number';
        v_reason := 'wrong_number';

      -- ▼ 0114 C1-b
      -- ── from `dialing`, a CONTINUATION of a consented, live session (C1) ──
      -- R1. The resumed leg's worker posts `consent.resumed` (internal only)
      -- once its answer is confirmed. The conversation CONTINUES: the
      -- engagement returns to `in_call` and the fencing epoch is bumped on
      -- the engagement and this attempt, so late posts from the previous leg
      -- are refused as stale exactly as after disclosure.delivered. The
      -- attempt state is NOT changed (no classification is forged) and the
      -- reconnect budget is NOT reset (R3). The attempt is bound to the
      -- continued session below.
      when v_eng.state = 'dialing' and p_event_type = 'consent.resumed'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_new_state := 'in_call'; v_bump_epoch := true;
      -- R0. Already continued (or disclosed) on this live attempt: an
      -- applied no-op, so a worker retry converges instead of being recorded
      -- as unexpected. The same event id is deduped by the ledger anyway.
      when v_eng.state = 'in_call' and p_event_type = 'consent.resumed'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human') then
        null;
      -- The DROP RACE. A continuation leg that drops before R1 lands (about
      -- 1-3 s) is still a consented candidate dropping mid-conversation:
      -- the in_call drop body below, VERBATIM (charge a reconnect, #21
      -- budget exhausted, #20 window-closed deferral). With no plan, or a
      -- session that is not live, the pre-disclosure branch below applies.
      when v_eng.state = 'dialing'
           and p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_att_state := 'ended'; v_outcome := 'disconnected';
        if v_eng.reconnects_used >= 3 then
          -- #21. Three reconnects have already been GRANTED and used;
          -- this drop earns no fourth. Terminal, and no further charge —
          -- `reconnecting` with an unredeemable budget would be a state
          -- with no outgoing edge and nothing left to drive it.
          v_new_state := 'failed'; v_reason := 'reconnect_budget_exhausted';
        elsif screening_v2.phone_ist_window_open(p_now) then
          -- #19. The charge happens HERE, at the grant, not at the dial:
          -- `reconnects_used` counts drops that have been granted a
          -- reconnect, and the grant that takes it to 3 is precisely the
          -- one being redeemed by the next admission.
          v_new_state := 'reconnecting'; v_charge := 'reconnect';
        else
          -- #20. The boundary is evaluated when the reconnect would be
          -- ACTED ON, not when the disconnect happened. A wait outside
          -- the window charges NOTHING and is deferred to a real slot.
          v_new_state := 'scheduled'; v_defer := true; v_reason := 'window_closed';
        end if;
      -- ▲ 0114 C1-b
      -- ▼ 0114 C1-e
      -- ── a continuation leg whose consent.resumed was NOT recorded (C1) ──
      -- The worker fails OPEN when R1 does not apply (answer unconfirmed, a
      -- timeout, a transport error): the conversation continues while the
      -- engagement stays `dialing`. The candidate's withdrawal or callback
      -- request on that leg must still land, or the session would be
      -- partial-scored on the PREVIOUS leg's attempt (the 4352df89 shape).
      -- Same gate as R1 (internal, answered/human attempt, consented-live
      -- session), and the in_call bodies VERBATIM: #24 opt-out (its suppression
      -- row and the C7-b session cancel follow below) and the C2-a deferral
      -- (uncharged, session detached, 3rd = callback_deferral_limit). The
      -- attempt is bound to the continued session (C1-d).
      when v_eng.state = 'dialing' and p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
      when v_eng.state = 'dialing' and p_event_type = 'callback.deferred_in_call'
           and p_source = 'internal'
           and v_att.state in ('human','answered_unclassified')
           and v_consented_live then
        v_att_state := 'ended'; v_outcome := 'callback_deferred';
        v_detach_session := true;
        if (select count(*) from screening_v2.phone_call_events ev
             where ev.engagement_id = v_eng.id
               and ev.event_type = 'callback.deferred_in_call'
               and ev.applied) >= 2 then
          v_new_state := 'failed'; v_reason := 'callback_deferral_limit';
        else
          v_new_state := 'eligible'; v_reason := 'callback_deferred_in_call';
          v_defer_at  := screening_v2.phone_next_window_open(
                           (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                             at time zone 'Asia/Kolkata');
        end if;
      -- The RECONCILER now reports a vanished participant on an answered
      -- `dialing` leg, so the drop-race branch above has a production producer
      -- (the webhook is not delivered in production). Outside a consented-live
      -- continuation that report is recorded and NOT applied: a pre-consent
      -- answered leg keeps today's path (the worker's own E3 departure post,
      -- else reclaim, charging nobody). The webhook and worker sources still
      -- reach the 0043 pre-disclosure branch below unchanged (PR-A's A2 pin).
      when v_eng.state = 'dialing' and p_source = 'reconciliation'
           and p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_att.state in ('answered_unclassified','human')
           and not v_consented_live then
        v_ignored := 'unexpected_event';
      -- ▲ 0114 C1-e
      -- ▼ 0254 opt-out
      -- ── from `dialing`, an OPT-OUT BEFORE CONSENT (0254) ──────────────
      -- The gate asks the name and the consent questions while the engagement
      -- is still `dialing` (`disclosure.delivered` is the only edge to
      -- `in_call`). A person who says "stop calling me" there is told they will
      -- not be contacted again, and the worker posts candidate.opt_out on the
      -- answered attempt. Before 0254 only the consented-live continuation
      -- (C1-e above) took it from `dialing`, so a first-call opt-out matched no
      -- branch, was recorded as `unexpected_event`, wrote no suppression row,
      -- and the lease reclaim later made the person dialable again. Its
      -- siblings `disclosure.refused` and `candidate.deferred_pre_disclosure`
      -- were already taken from this state.
      --
      -- The C1-e gate without the consented-live condition (C1-e still takes a
      -- consented leg first, so only the rest reaches here) and the in_call #24
      -- body verbatim: the suppression row and the audit rows follow below. No
      -- session is bound to the attempt (C1-d keys on v_consented_live); an
      -- in_progress session the engagement is bound to is cancelled as
      -- candidate_opt_out by the C7 tail, exactly as after disclosure.refused.
      -- Nothing is charged, and the outcome is opt_out, so neither the 0195
      -- hang-up run nor the 0252 rejection count reads this attempt as a
      -- hang-up or a rejection. The flag cancels the live appointment below.
      when v_eng.state = 'dialing' and p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human') then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
        v_optout_pre_consent := true;
      -- ▲ 0254 opt-out
      -- ── from `dialing`, ANSWERED but PRE-DISCLOSURE (0043 / P3-1) ───
      -- The gap P3 recorded and could not close: a candidate who PICKS UP
      -- and hangs up before `disclosure.delivered` left the engagement in
      -- `dialing` with the attempt in `answered_unclassified`/`human` and
      -- NO legal edge, so the drop was recorded as `unexpected_event` and
      -- the outcome was unrecorded rather than classified.
      --
      -- Three things make this branch truthful rather than convenient:
      --
      --   * IT IS GATED ON THE ATTEMPT, NOT THE ENGAGEMENT. `dialing`
      --     OUTLIVES THE ANSWER (0042 #14: join is not answer), so the
      --     engagement state alone cannot tell a leg that rang out from a
      --     leg somebody picked up. Only `answered_unclassified` and
      --     `human` reach here; `admitted`/`ringing` fall through to the
      --     §4 default exactly as before. Calling an unanswered drop
      --     "abandoned" would be the mirror of the P3 HIGH that called an
      --     answered call `no_answer`.
      --   * IT CHARGES NOTHING. No no-answer budget, no reconnect budget,
      --     no provider budget. A hangup during our own identity line is
      --     not evidence the line is bad, and a reconnect grant is exactly
      --     what `reconnects_used` records -- an "uncharged reconnect" is
      --     not a thing. The engagement returns to `eligible`, a legal
      --     edge out of `dialing`.
      --   * IT IS BOUNDED BY AN INDEX THAT ALREADY EXISTS, not by a new
      --     counter. The attempt keeps today's `ist_date` and its
      --     `initial`/`no_answer_retry`/`scheduled` kind, so
      --     `uq_phone_attempts_one_per_ist_day` refuses the next admission
      --     with `daily_attempt_exists` until the IST day rolls. A gating
      --     counter with no reset lifecycle is the one-way latch this
      --     project has already paid for twice; the per-day index needs no
      --     lifecycle because the day supplies it.
      --
      -- `next_eligible_at` is moved to the next legal instant on the next
      -- IST day for the same reason the provider path does it: the row
      -- must say out loud when it may next be tried rather than looking
      -- eligible now and being refused by an index.
      --
      -- `candidate.deferred_pre_disclosure` is the THIRD member and the one
      -- that is not a hangup: the candidate answered, said "call me later",
      -- and asked for it BEFORE the disclosure. It shares this branch because
      -- it shares every property that matters -- the attempt ends, nothing is
      -- charged, and the engagement leaves `dialing` for a legal state. It is
      -- a DISTINCT event type rather than a reused `sip.participant_left`
      -- because posting "the participant left" about somebody still holding
      -- the handset would be false, and the ledger is the place an operator
      -- goes to find out what actually happened.
      --
      -- It exists because `schedule_phone_appointment` refuses outright while
      -- the engagement is `dialing` (`attempt_in_flight`) -- a live dial owns
      -- the engagement, and rescheduling under it would put the calendar and
      -- the wire into disagreement. So a pre-disclosure "later" must FIRST
      -- end the attempt truthfully and uncharged, and only then book from a
      -- legal state. The alternative -- relaxing the guard -- would trade a
      -- real invariant for the convenience of one code path.
      --
      -- Idempotency needs no special handling. A redelivery carrying the
      -- same `provider_event_id` hits `uq_phone_call_events_provider` and
      -- is answered with the ORIGINAL verdict; a genuinely distinct second
      -- event finds the engagement in `eligible`, matches no branch and is
      -- recorded as `unexpected_event`. Neither loops.
      when v_eng.state = 'dialing'
           and p_event_type in ('sip.participant_left','sip.connection_aborted',
                                'candidate.deferred_pre_disclosure')
           and v_att.state in ('answered_unclassified','human') then
        v_att_state := 'ended'; v_outcome := 'abandoned_pre_disclosure';
        v_new_state := 'eligible'; v_reason := 'abandoned_pre_disclosure';
        v_defer_at  := screening_v2.phone_next_window_open(
                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                           at time zone 'Asia/Kolkata');
        -- ▼ 0195 hangup cap
        -- A HANG-UP (never `candidate.deferred_pre_disclosure`, which keeps
        -- the path above unchanged) that brings this engagement row's run of
        -- pre-consent hang-ups in a row, this one included, to
        -- phone_max_pre_consent_hangups() closes the row as
        -- abandoned_no_answer / pre_consent_hangup_limit instead of returning
        -- it to eligible. Still uncharged, the attempt still ends
        -- abandoned_pre_disclosure, and next_eligible_at keeps its value, as
        -- the no-answer close leaves it. A null or non-positive limit is no
        -- cap. The run is read at event time from this row's earlier attempts
        -- (no counter, no backfill): the hang-ups after the newest attempt
        -- that ENDS the run, ordered by attempt_seq.
        --   skip   never reached a person: no answer, busy, voicemail, a
        --          provider error, and an abandoned, cancelled or
        --          consent-failed attempt with neither answered_at nor
        --          classified_at. The 0055 trigger stamps answered_at on
        --          every answered or classified leg, so a lease-reclaimed
        --          ANSWERED leg (maybe a consented conversation) is not
        --          skipped: it ends the run.
        --   count  abandoned_pre_disclosure whose applied ledger event is a
        --          hang-up, with no applied deferral for the same attempt.
        --   end    everything else, a deferral included, and any shape not
        --          listed here (it can only make the cap fire later).
        v_hangup_limit := screening_v2.phone_max_pre_consent_hangups();
        if p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_hangup_limit > 0
           and (with prior as (
                  select a.attempt_seq,
                         case
                           -- ▼ M065 inbound counters
                           when a.kind = 'inbound' then 'skip'
                           -- ▲ M065 inbound counters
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
                   where a.engagement_id = v_eng.id
                     and a.id <> v_att.id)
                select count(*)::integer
                  from prior
                 where cls = 'count'
                   and attempt_seq > coalesce((select max(p.attempt_seq) from prior p
                                                where p.cls = 'end'), 0)) + 1 >= v_hangup_limit then
          v_new_state := 'abandoned_no_answer';
          v_reason    := 'pre_consent_hangup_limit';
          v_defer_at  := null;
        end if;
        -- ▲ 0195 hangup cap

      -- ── from `in_call` ──────────────────────────────────────────────
      when v_eng.state = 'in_call'
           and p_event_type in ('sip.participant_left','sip.connection_aborted') then
        v_att_state := 'ended'; v_outcome := 'disconnected';
        if v_eng.reconnects_used >= 3 then
          -- #21. Three reconnects have already been GRANTED and used;
          -- this drop earns no fourth. Terminal, and no further charge —
          -- `reconnecting` with an unredeemable budget would be a state
          -- with no outgoing edge and nothing left to drive it.
          v_new_state := 'failed'; v_reason := 'reconnect_budget_exhausted';
        elsif screening_v2.phone_ist_window_open(p_now) then
          -- #19. The charge happens HERE, at the grant, not at the dial:
          -- `reconnects_used` counts drops that have been granted a
          -- reconnect, and the grant that takes it to 3 is precisely the
          -- one being redeemed by the next admission.
          v_new_state := 'reconnecting'; v_charge := 'reconnect';
        else
          -- #20. The boundary is evaluated when the reconnect would be
          -- ACTED ON, not when the disconnect happened. A wait outside
          -- the window charges NOTHING and is deferred to a real slot.
          v_new_state := 'scheduled'; v_defer := true; v_reason := 'window_closed';
        end if;
      -- ── THE STRANDED PATH SETS NO ATTEMPT EDGE ─────────────────
      -- `v_att_state := 'ended'` is right for `in_call`: there is a live
      -- attempt and this event ends it. On the STRANDED path there is no
      -- attempt at all — the sweep posts by ENGAGEMENT, because the
      -- attempt that carried the conversation was reclaimed and ended long
      -- ago. Setting an attempt edge anyway made every stranded post fail
      -- the `attempt_required` guard below, so the whole resolution was
      -- dead code that still reported a healthy sweep. A real-Postgres
      -- test is what caught it; nothing in the SQL reads wrong.
      when (v_eng.state = 'in_call' or v_stranded)
           and p_event_type = 'assessment.completed' then
        -- #22, WITH THE 0044 INTERLOCK (enforced below, before the insert).
        --
        -- 0045 widened the guard to the STRANDED states. This cannot
        -- fabricate a completion: the interlock below still refuses unless
        -- a `source='phone'` assessment row actually exists for the bound
        -- session, so the only engagements this can complete are ones that
        -- really were screened and really were scored. That is the whole
        -- point — a scored screening must reach its engagement without
        -- anybody's phone ringing a second time.
        v_new_state := 'completed';
        v_needs_assessment := true;
        if not v_stranded then
          v_att_state := 'ended'; v_outcome := 'completed';
        end if;
      when (v_eng.state = 'in_call' or v_stranded)
           and p_event_type = 'assessment.aborted' then
        -- Every other `ended` path names an outcome; an operator
        -- filtering on outcome_class must not lose these rows.
        v_new_state := 'failed';
        v_reason := 'assessment_aborted';
        if not v_stranded then
          v_att_state := 'ended'; v_outcome := 'disconnected';
        end if;
      when v_eng.state = 'in_call' and p_event_type = 'candidate.wrong_number' then
        v_new_state := 'wrong_number'; v_att_state := 'ended'; v_outcome := 'wrong_number'; -- #23
        v_reason := 'wrong_number';
      when v_eng.state = 'in_call' and p_event_type = 'candidate.opt_out' then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
      -- ▼ 0168 not interested
      -- The candidate answered the opening interest question with a clear no.
      -- Terminal for THIS engagement only (no line suppression, no consent
      -- drop): cancelled with its own reason, the attempt ends as `declined`
      -- (the candidate refusing), nothing is charged, no assessment.
      when v_eng.state = 'in_call' and p_event_type = 'candidate.not_interested' then
        v_new_state := 'cancelled'; v_att_state := 'ended'; v_outcome := 'declined';
        v_reason := 'candidate_not_interested';
      -- ▲ 0168 not interested
      -- ▼ 0114 C7-a
      -- ── a mid-call withdrawal that LOST THE RACE to the drop (C7) ──────
      -- The worker posts candidate.opt_out after the candidate withdrew, but
      -- the provider's drop usually lands first and moves the engagement out
      -- of `in_call`. Only that exact shape is accepted: an internal post
      -- naming the engagement's LATEST attempt, which the drop ended as
      -- `disconnected`, at the current epoch, while the engagement waits on
      -- that drop's reconnect -- `reconnecting`, or `scheduled/window_closed`
      -- whose live appointments are ALL the drop's own system_deferral slot
      -- (R5: #20 always inserts one; they are cancelled below). Any HR- or
      -- candidate-sourced live appointment means a human booked a call, so
      -- this does not apply. Nothing is charged and the attempt is not
      -- touched; the suppression block below records the line opt-out.
      when p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and p_attempt_id is not null
           and v_att.id is not null
           and v_att.engagement_id = v_eng.id
           and v_att.state = 'ended'
           and v_att.outcome_class = 'disconnected'
           and (p_epoch is null or p_epoch = v_eng.epoch)
           and v_att.id = (select a.id from screening_v2.phone_call_attempts a
                            where a.engagement_id = v_eng.id
                            order by a.admitted_at desc, a.attempt_seq desc
                            limit 1)
           and (v_eng.state = 'reconnecting'
                or (v_eng.state = 'scheduled'
                    and v_eng.state_reason = 'window_closed'
                    and not exists (
                      select 1 from screening_v2.phone_appointments ap
                       where ap.engagement_id = v_eng.id
                         and ap.status in ('scheduled','confirmed')
                         and ap.source <> 'system_deferral'))) then
        v_new_state := 'opted_out'; v_reason := 'candidate_opt_out';
      -- ▲ 0114 C7-a
      -- ▼ 0114 C2-a
      -- ── the IN-CALL CALLBACK DEFERRAL (C2-P1) ─────────────────────────
      -- The candidate asked to be called later and no slot could be booked.
      -- That is a deferral, not a screening and not an abort: the attempt
      -- ends `callback_deferred`, NOTHING is charged, and the engagement is
      -- redialled at the next IST-day window (the deferred_pre_disclosure
      -- expression). The leg's session is detached and its 0107 claim
      -- released below, so the next dial mints a fresh session behind a
      -- fresh consent gate (PR-B E4 precedent). Two earlier applied
      -- deferrals make this the third: the engagement fails truthfully
      -- rather than deferring for ever.
      when v_eng.state = 'in_call' and p_event_type = 'callback.deferred_in_call'
           and v_att.state in ('human','answered_unclassified') then
        v_att_state := 'ended'; v_outcome := 'callback_deferred';
        v_detach_session := true;
        if (select count(*) from screening_v2.phone_call_events ev
             where ev.engagement_id = v_eng.id
               and ev.event_type = 'callback.deferred_in_call'
               and ev.applied) >= 2 then
          v_new_state := 'failed'; v_reason := 'callback_deferral_limit';
        else
          v_new_state := 'eligible'; v_reason := 'callback_deferred_in_call';
          v_defer_at  := screening_v2.phone_next_window_open(
                           (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                             at time zone 'Asia/Kolkata');
        end if;
      -- ▲ 0114 C2-a

      -- ── from `awaiting_retry` ───────────────────────────────────────
      -- #28 has no branch here on purpose. The no-answer charge that
      -- lands on 3 goes STRAIGHT to `abandoned_no_answer` (below), so an
      -- `awaiting_retry` engagement always has budget left and a
      -- `budget.exhausted` branch could never fire. An unreachable
      -- branch reads as a safety net and is not one.
      when v_eng.state = 'awaiting_retry' and p_event_type = 'day.rolled'
           and screening_v2.phone_ist_date(p_now)
               > screening_v2.phone_ist_date(coalesce(v_eng.last_attempt_at, p_now)) then
        v_new_state := 'eligible';                                      -- #27

      -- #27b (0095). THE SAME-DAY SECOND CHANCE. Before this edge the ONLY
      -- way out of `awaiting_retry` was the IST day rolling, so a candidate
      -- whose phone was in a pocket at 10am waited until tomorrow. Now an
      -- unanswered dial is retried once more the SAME day, after
      -- `phone_same_day_retry_delay()`.
      --
      -- Deliberately a DIFFERENT event from `day.rolled`, not a widening of
      -- it: `day.rolled` means "a new day began", and a same-day retry must
      -- not be able to masquerade as one. The IST-date equality below is the
      -- mirror of #27's inequality, so exactly one of the two can ever fire.
      -- `admit_phone_attempt` still enforces the two-dial ceiling, so this
      -- edge cannot produce a third dial even if posted repeatedly.
      when v_eng.state = 'awaiting_retry' and p_event_type = 'retry.same_day_due'
           and v_eng.last_attempt_at is not null
           and screening_v2.phone_ist_date(p_now)
               = screening_v2.phone_ist_date(v_eng.last_attempt_at)
           and p_now >= v_eng.last_attempt_at
                        + screening_v2.phone_same_day_retry_delay() then
        v_new_state := 'eligible';
        v_reason    := 'same_day_retry_due';

      -- ── from `pending_prereqs` ──────────────────────────────────────
      when v_eng.state = 'pending_prereqs' and p_event_type = 'prereq.satisfied' then
        -- #2. Advisory only: every prerequisite is RE-CHECKED, under a
        -- lock, inside admit_phone_attempt. This edge cannot authorise a
        -- dial on its own.
        v_new_state := 'eligible';

      -- ── from any non-terminal state ─────────────────────────────────
      -- #30 (0095). OUR FAULT, NOT THEIRS — and never confused with a
      -- refusal. Three exits after `call.answered` used to post NOTHING at
      -- all: `consent_start_failed`, `classify_human_failed` and
      -- `disclosure_not_recorded`. The worker returned, the reaper found the
      -- session, and `finalize_phone_partial_sessions` stamped `completed` /
      -- `conversation_complete` — the same transition the happy path uses.
      -- Issue #286: candidate NEELU S was recorded as SCREENED without ever
      -- being asked a question, and could not be redialled without a human
      -- noticing.
      --
      -- This is NOT `disclosure.refused`. A candidate who declines is
      -- terminal and must never be dialled again; a consent gate that broke
      -- because our RPC returned a malformed body is a fault we own, and the
      -- candidate is owed the call they never got. Conflating the two either
      -- redials someone who said no, or abandons someone we failed.
      --
      -- Lands on `awaiting_retry`, so the ordinary retry machinery carries
      -- it: the same-day edge above if the budget allows, otherwise the day
      -- roll. The engagement is NOT terminal and the cycle is NOT closed.
      -- SCOPED TO `dialing`, exactly like `disclosure.refused` (#17) and every
      -- other gate edge. The whole consent gate runs while the engagement is
      -- `dialing`: `classify.human` (#16) moves no state, and
      -- `disclosure.delivered` (#18) is the ONLY edge to `in_call`. So all
      -- three exits that post this event are in `dialing` by construction.
      --
      -- An earlier draft left this unconditional on state. That handed a
      -- buggy or replayed worker post the power to yank a LIVE screening out
      -- of `in_call` and into `awaiting_retry` mid-conversation. It is
      -- reachable: `run_phone_gate` fails OPEN on a `fetch_durable_consent`
      -- error, so a reconnect into an already-consented call can re-run the
      -- gate. Out of `dialing` this is now `unexpected_event` — logged,
      -- recorded, and unable to touch a call in progress.
      when v_eng.state = 'dialing' and p_event_type = 'consent.failed' then
        v_new_state := 'awaiting_retry';                                -- #30
        v_reason    := 'consent_gate_failed';
        if v_att.id is not null and v_att.state in
           ('admitted','ringing','answered_unclassified','human','machine') then
          v_att_state := 'ended'; v_outcome := 'consent_failed';
        end if;

      when p_event_type in ('hr.cancelled','emergency.stop','ashby.stage_left','prereq.lost') then
        v_new_state := 'cancelled';                                     -- #3 / #29
        v_reason    := replace(p_event_type, '.', '_');
        if v_att.id is not null and v_att.state in
           ('admitted','ringing','answered_unclassified','human','machine') then
          v_att_state := 'ended'; v_outcome := 'cancelled';
        end if;

      -- ── from `dialing`, PRE-ANSWER: the worker's ring verdicts (0113 / E6) ─
      -- Until 0113 nothing could record a truthful ring-out or reject. The
      -- worker took SIP-participant PRESENCE for the answer, and LiveKit adds
      -- that participant when it starts DIALING, so every leg was already
      -- `answered_unclassified` before anybody picked up; the `sip.originate_*`
      -- edges are the provider's and the worker may not post them. The worker
      -- now waits for a REAL answer (`sip.callStatus` 'active' or the agent
      -- track being subscribed) and, when none comes, posts exactly one of
      -- these three.
      --
      -- FENCED HERE, NOT ONLY IN THE WORKER. The attempt must still be
      -- PRE-ANSWER -- `admitted`/`ringing` with `answered_at` null -- so no
      -- answered call can ever be charged as a no-answer or a busy, whatever a
      -- buggy or replayed worker posts. Every other shape (answered, already
      -- ended by the reconciler's `sip.originate_timeout`, engagement moved on)
      -- matches nothing and falls through to `unexpected_event`, charging
      -- nothing. The epoch fence above still refuses a superseded leg.
      --
      -- The charges are the provider edges' (#11-#13) exactly, through the one
      -- budget ladder below: a reject is `busy` and a ring-out `no_answer`,
      -- both on the no-answer budget; `call.failed` (a SIP trunk failure) is
      -- `provider_error` on the IST-day-paced provider budget.
      --
      -- DEPENDENCY: this edge is reachable only while nothing moves a ringing
      -- attempt to `answered_unclassified`. The LiveKit webhook maps
      -- participant_joined to `sip.participant_joined` (#14), and the SIP
      -- participant joins at DIALING; enabling that webhook would disarm this
      -- branch, so it must be re-gated first. It is not delivered today.
      when v_eng.state = 'dialing'
           and p_event_type in ('call.no_answer','call.busy','call.failed')
           and v_att.state in ('admitted','ringing')
           and v_att.answered_at is null then
        v_att_state := 'ended';
        v_outcome   := case p_event_type
                         when 'call.busy'   then 'busy'
                         when 'call.failed' then 'provider_error'
                         else 'no_answer'
                       end;
        v_charge    := case p_event_type
                         when 'call.failed' then 'provider'
                         else 'no_answer'
                       end;

      else
        v_ignored := 'unexpected_event';                                -- the §4 default
    end case;
  end if;

  -- ── An engagement-scoped post cannot drive an attempt-scoped edge ──
  -- Both attempt writes below are guarded by `v_att.id is not null`, and
  -- a guard that SKIPS is not a guard: the engagement half of the
  -- transition would still be applied. `classify.machine` posted with
  -- only an engagement id would charge a no-answer attempt and move to
  -- `awaiting_retry` while leaving the attempt live and holding a fleet
  -- slot; `disclosure.delivered` would bump the engagement's epoch and
  -- not the attempt's, fencing out every later event on that attempt and
  -- leaving a conversation nothing could end.
  --
  -- So the requirement is decided WITH the verdict, before anything is
  -- written, and answered with a stable refusal. Nothing is recorded:
  -- this is a malformed call, not an event that happened.
  if v_ignored is null and v_att.id is null
     and (v_att_state is not null or v_bump_epoch) then
    return jsonb_build_object('status', 'attempt_required',
                              'event_type', p_event_type,
                              'engagement_state', v_eng.state);
  end if;

  -- ── 0044: A COMPLETION CLAIM MUST BE BACKED BY A REAL SCORE ────────
  -- `assessment.completed` takes the engagement to terminal `completed`
  -- with outcome_class = 'completed', which the engagement state, P6's
  -- health backlog and the P7 calendar queue all read as a SCORED
  -- screening. That claim is unrecoverable once committed, so it is
  -- checked here rather than trusted from the worker — the same reason
  -- 0043 put the disclosure gate in attach_phone_attempt_recording
  -- instead of in phone.py: a worker-side ordering rule survives exactly
  -- until someone reorders two awaits.
  --
  -- IT IS A PRE-INSERT REFUSAL, AND THAT IS THE WHOLE POINT. The
  -- `internal` source mints a DETERMINISTIC provider_event_id, so a
  -- recorded refusal would be read back verbatim by every later delivery
  -- of the same claim — and a worker that posted one moment too early
  -- could then never complete the call at all. Recording this would turn
  -- a retryable timing problem into a permanent wedge. So nothing is
  -- written, exactly as for `attempt_required` above, and a re-post once
  -- scoring has landed is a fresh event that applies.
  --
  -- Nothing is charged either: the engagement stays precisely where it
  -- was, with every budget untouched.
  if v_ignored is null and v_needs_assessment
     and (v_eng.session_id is null
          or not exists (
            select 1 from screening_v2.assessments a
             where a.session_id = v_eng.session_id
               and a.source = 'phone')) then
    return jsonb_build_object('status', 'assessment_missing',
                              'event_type', p_event_type,
                              'engagement_state', v_eng.state);
  end if;

  -- ── One INSERT, already carrying the final verdict ─────────────────
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    (p_source, v_event_id,
     case when v_ignored = 'unknown_attempt' then null else v_eng_id end,
     case when v_ignored = 'unknown_attempt' then null else p_attempt_id end,
     p_epoch, p_event_type, p_now, v_ignored is null, v_ignored, v_metadata, p_now)
  on conflict do nothing
  returning id into v_row_id;
  -- ▼ 0254 opt-out
  -- ── A DO-NOT-CALL REQUEST IS NEVER LOST (0254 safety net) ──────────
  -- An internal candidate.opt_out names an attempt of this engagement that a
  -- person answered, and no branch took it: the engagement is already
  -- terminal, the shape matched nothing (`unexpected_event`), or the epoch
  -- moved on while the person on the older leg was speaking (`stale_epoch`:
  -- the fence protects the call state, this row is about the person). The event
  -- stays recorded as not applied with its reason and the answer is
  -- unchanged, but the person asked not to be called, so the line is
  -- suppressed here with the values the live suppression block writes
  -- (reason candidate_opt_out, source candidate): the C7 way of recording the
  -- line opt-out without touching the attempt, and without moving the
  -- engagement either. Idempotent: an existing row for the line is kept, and
  -- the audit row is written only when this statement added the row.
  -- It also runs when the CASE accepts the event (v_ignored is null) but
  -- the ledger already holds its id (v_row_id is null). A re-post carries the
  -- id of the first delivery, so an opt-out recorded as ignored before
  -- call.answered landed, or by the 0252 body, is only read back below and
  -- never applied: the row is written here instead. An opt-out that WAS
  -- applied left the engagement terminal, so its replay is `terminal`, not
  -- null. Not taken: an epoch above the
  -- engagement's, an engagement-scoped post, an attempt nobody answered or a
  -- machine answered, and any other source.
  -- ONE booking holds the row back, whatever the ignored reason: a live slot
  -- the CANDIDATE booked (never HR, never the system) after the named attempt
  -- had ended. Then the booking is their later word. A slot booked before or
  -- during that call is not (an in-call booking carries the attempt's own
  -- ended_at), nor is any slot while the attempt has not ended.
  if (v_ignored in ('unexpected_event','terminal','stale_epoch')
      or (v_ignored is null and v_row_id is null))
     and p_event_type = 'candidate.opt_out'
     and p_source = 'internal'
     and v_att.id is not null
     and v_att.engagement_id = v_eng.id
     and (v_att.answered_at is not null
          or v_att.state in ('answered_unclassified','human'))
     and v_att.state is distinct from 'machine'
     and v_att.outcome_class is distinct from 'voicemail'
     and (p_epoch is null or p_epoch <= v_eng.epoch)
     and not (v_att.ended_at is not null
              and exists (
                select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = v_eng.id
                   and ap.status in ('scheduled','confirmed')
                   and ap.source in ('candidate_voice','candidate_whatsapp')
                   and ap.created_at > v_att.ended_at)) then
    select phone_e164 into v_phone
      from screening_v2.candidates where id = v_eng.candidate_id;
    if v_phone is not null then
      v_digest := screening_v2.sha256_hex(v_phone);
      insert into screening_v2.phone_suppressions
        (candidate_id, phone_sha256, reason, source, created_at)
      values
        (v_eng.candidate_id, v_digest, 'candidate_opt_out', 'candidate', p_now)
      on conflict (phone_sha256) do nothing;
      if found then
        insert into screening_v2.audit_events
          (actor_id, actor_type, action, target_type, target_id, result, metadata)
        values
          ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
           'phone_suppression_added', 'phone_suppression', v_digest, 'success',
           jsonb_build_object('engagement_id', v_eng.id,
                              'reason', 'candidate_opt_out',
                              'source', 'candidate',
                              'event_type', p_event_type,
                              'ignored_reason',
                              coalesce(v_ignored, 'duplicate_not_applied')));
      end if;
    end if;
  end if;
  -- ▲ 0254 opt-out

  if v_row_id is null then
    -- A duplicate delivery. Read back the ORIGINAL row and hand the
    -- caller exactly the answer the first delivery received, so a
    -- webhook retry storm converges instead of diverging.
    select * into v_existing from screening_v2.phone_call_events
     where source = p_source and provider_event_id = v_event_id;
    return jsonb_build_object(
      'status', case when v_existing.applied then 'applied' else 'ignored' end,
      'applied', v_existing.applied,
      'ignored_reason', v_existing.ignored_reason,
      'event_id', v_existing.id,
      'duplicate', true);
  end if;

  if v_ignored is not null then
    return jsonb_build_object('status', 'ignored', 'applied', false,
                              'ignored_reason', v_ignored,
                              'event_id', v_row_id, 'duplicate', false);
  end if;

  -- ── Apply. Budgets move HERE and nowhere else ──────────────────────
  if v_charge = 'no_answer' then
    if v_eng.no_answer_attempts + 1 >= v_eng.no_answer_limit then
      v_new_state := 'abandoned_no_answer'; v_reason := 'no_answer_budget_exhausted';
    else
      v_new_state := 'awaiting_retry';
    end if;
  elsif v_charge = 'provider' then
    if v_eng.provider_failures + 1 >= 5 then
      v_new_state := 'failed'; v_reason := 'provider_budget_exhausted';
    else
      -- THE PROVIDER BUDGET IS PACED BY THE IST DAY, DELIBERATELY.
      -- The engagement returns to `eligible`, but the failed attempt
      -- keeps kind='initial'/'no_answer_retry' and today's ist_date, so
      -- uq_phone_attempts_one_per_ist_day refuses the next admission
      -- with `daily_attempt_exists` until the IST day rolls. Exhausting
      -- the five-failure budget therefore takes up to five IST days.
      --
      -- That is the choice, not an accident. The alternative — letting a
      -- provider error free the day — would mean an engagement could be
      -- dialled up to six times in one day whenever our transport was
      -- flaky, and the per-day index is an ANTI-HARASSMENT invariant.
      -- We cannot tell from a transport rejection whether the line rang;
      -- fail closed on that uncertainty, at the cost of throughput and
      -- never at the candidate's.
      --
      -- `next_eligible_at` is set to the next legal instant on the next
      -- IST day so the row says out loud when it may next be tried,
      -- rather than looking eligible now and being refused by an index.
      v_new_state := 'eligible';
      v_defer_at  := screening_v2.phone_next_window_open(
                       (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                         at time zone 'Asia/Kolkata');
    end if;
  end if;
  -- ▼ 0252 rejections
  v_reject_limit := screening_v2.phone_max_rejections_per_cycle();
  if v_reject_limit > 0
     and v_att.id is not null
     and v_att.requested_by is null
     and v_att.kind in ('initial', 'no_answer_retry')
     and v_att.dial_started_at is not null then
    if v_outcome = 'busy'
       and p_now >= v_att.dial_started_at
       and p_now - v_att.dial_started_at
           <= make_interval(secs => screening_v2.phone_reject_ring_seconds()) then
      v_reject := 'declined';
    elsif v_outcome = 'abandoned_pre_disclosure'
          and p_event_type = 'sip.participant_left'
          and v_att.state in ('answered_unclassified', 'human')
          and v_att.answered_at is not null
          and p_now >= v_att.answered_at
          and p_now - v_att.answered_at
              <= make_interval(secs => screening_v2.phone_reject_talk_seconds()) then
      v_reject := 'early_hangup';
    end if;
    -- ▼ M065 inbound crossed calls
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
    if v_reject is not null and v_new_state in ('awaiting_retry', 'eligible') then
      select count(*)::integer into v_rejections
        from screening_v2.phone_call_attempts a
       where a.engagement_id = v_eng.id
         and a.id <> v_att.id
         and a.rejection is not null;
      if v_rejections + 1 >= v_reject_limit then
        v_new_state := 'abandoned_no_answer';
        v_reason    := 'rejected_twice';
        v_defer_at  := null;
      elsif v_new_state = 'awaiting_retry' then
        v_defer_at  := screening_v2.phone_next_window_open(
                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                           at time zone 'Asia/Kolkata');
      end if;
    end if;
  end if;
  -- ▲ 0252 rejections

  -- #18 bumps the engagement's fencing epoch; the LIVE attempt must
  -- carry the new value, or the fallback above would fence the very
  -- conversation that just started.
  if v_bump_epoch then
    update screening_v2.phone_call_attempts
       set epoch = v_eng.epoch + 1
     where id = v_att.id;
  end if;
  -- ▼ 0114 C1-d
  -- Every continuation edge (R1, the drop race, and C1-e's opt-out and
  -- deferral) binds the continued session to the attempt that carries it, so
  -- partial-finalize, the score suppression and the assessment handler all
  -- read THIS leg (the latest attempt on the session), not the previous one.
  -- v_consented_live holds only for a `dialing` engagement whose bound,
  -- planned session is in_progress, and only these event types reach a
  -- continuation edge from it.
  if v_consented_live
     and v_att.state in ('answered_unclassified','human')
     and v_new_state is not null
     and p_event_type in ('consent.resumed','sip.participant_left',
                          'sip.connection_aborted','candidate.opt_out',
                          'callback.deferred_in_call') then
    update screening_v2.phone_call_attempts
       set session_id = coalesce(session_id, v_eng.session_id)
     where id = v_att.id;
  end if;
  -- ▲ 0114 C1-d

  if v_att_state is not null then
    update screening_v2.phone_call_attempts
       set state         = v_att_state,
           outcome_class = coalesce(v_outcome, outcome_class),
           answered_at   = case when v_att_state = 'answered_unclassified'
                                then coalesce(answered_at, p_now) else answered_at end,
           classified_at = case when v_att_state in ('human','machine')
                                then coalesce(classified_at, p_now) else classified_at end,
           ended_at      = case when v_att_state = 'ended' then p_now else ended_at end,
           -- An ended attempt releases its fleet slot immediately; a
           -- freed slot must not wait for a lease to lapse.
           lease_token   = case when v_att_state = 'ended' then null else lease_token end,
           lease_owner   = case when v_att_state = 'ended' then null else lease_owner end
     where id = v_att.id;
  end if;
  -- ▼ 0252 rejections
  if v_reject is not null then
    update screening_v2.phone_call_attempts set rejection = v_reject where id = v_att.id;
  end if;
  -- ▲ 0252 rejections

  -- #20: a window-closed reconnect is parked on a real, legal slot
  -- rather than on a state that merely claims to be scheduled.
  if v_defer then
    v_slot_start := screening_v2.phone_next_window_open(p_now);
    insert into screening_v2.phone_appointments
      (engagement_id, starts_at, ends_at, ist_date, status, source,
       created_by, created_at, updated_at)
    values
      (v_eng.id, v_slot_start, v_slot_start + interval '30 minutes',
       screening_v2.phone_ist_date(v_slot_start), 'scheduled', 'system_deferral',
       '00000000-0000-0000-0000-000000000000'::uuid, p_now, p_now)
    on conflict do nothing;
  end if;

  if v_new_state is not null then
    update screening_v2.phone_engagements
       set state           = v_new_state,
           state_reason    = coalesce(v_reason, state_reason),
           -- ▼ 0114 C2-a detach
           session_id      = case when v_detach_session then null else session_id end,
           -- ▲ 0114 C2-a detach
           epoch           = case when v_bump_epoch then epoch + 1 else epoch end,
           -- THE reconnect budget. It is reset only when a genuinely NEW
           -- conversation begins — an `initial`, `no_answer_retry` or
           -- `scheduled` dial. Resetting it on a RECONNECT's disclosure
           -- would make "max 3 reconnects" unenforceable: every
           -- reconnect that reached in_call would zero the counter, so
           -- it could never exceed 1, the reconnect-exhaustion refusal
           -- and the #21 `failed` edge would both be dead code, and a
           -- flapping line could be re-dialled without limit. On a
           -- BILLABLE dialer that is the bound that must actually hold.
           reconnects_used = case
                               when v_reset_reconnects
                                    and coalesce(v_att.kind, 'initial') <> 'reconnect'
                                 then 0
                               when v_charge = 'reconnect' then reconnects_used + 1
                               else reconnects_used end,
           no_answer_attempts = case when v_charge = 'no_answer'
                                     then no_answer_attempts + 1 else no_answer_attempts end,
           provider_failures  = case when v_charge = 'provider'
                                     then provider_failures + 1 else provider_failures end,
           terminal_at     = case
                               when v_new_state in ('completed','abandoned_no_answer',
                                                    'opted_out','wrong_number','failed','cancelled')
                               then p_now else null end,
           next_eligible_at = case
                                when v_defer then v_slot_start
                                when v_defer_at is not null then v_defer_at
                                else next_eligible_at end,
           version          = version + 1,
           updated_at       = p_now
     where id = v_eng.id;
  end if;
  -- ▼ M065 inbound apply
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
  -- There is deliberately no "charged but no state change" branch: every
  -- path that sets v_charge also sets v_new_state, so such a branch would
  -- be unreachable code pretending to be a safety net.

  -- ── Audit only the outcomes an operator must be able to find ───────
  if v_att_state in ('human','machine') then
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
       'phone_attempt_classified', 'phone_call_attempt', v_att.id::text, 'success',
       jsonb_build_object('engagement_id', v_eng.id, 'classification', v_att_state,
                          'event_type', p_event_type));
  end if;
  -- ── THE SUPPRESSION IS PART OF THE OPT-OUT, NOT A FOLLOW-UP ────────
  -- An opt-out modelled only on the engagement is enforced PER
  -- APPLICATION: the same person applying to a second role would be
  -- dialled again, because the second engagement has its own terminal
  -- state and knows nothing about the first. The obligation follows the
  -- LINE, so it is recorded against the line's digest, and it is
  -- recorded in THIS transaction — a terminal transition that commits
  -- without its suppression is the split this substrate exists to
  -- prevent, and a deferred obligation is documentation, not a control.
  if v_new_state in ('opted_out','wrong_number') then
    select phone_e164 into v_phone
      from screening_v2.candidates where id = v_eng.candidate_id;

    if v_phone is not null then
      v_digest := screening_v2.sha256_hex(v_phone);
      insert into screening_v2.phone_suppressions
        (candidate_id, phone_sha256, reason, source, created_at)
      values
        (v_eng.candidate_id, v_digest,
         case when v_new_state = 'opted_out' then 'candidate_opt_out' else 'wrong_number' end,
         'candidate', p_now)
      -- The line may already be suppressed from an earlier application.
      -- That is the mechanism working, not a conflict to resolve.
      on conflict (phone_sha256) do nothing;
      v_suppressed := true;

      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
         'phone_suppression_added', 'phone_suppression', v_digest, 'success',
         -- The DIGEST is the target id, and there is no number anywhere
         -- in this row. That is the whole point of keying on a digest.
         jsonb_build_object('engagement_id', v_eng.id,
                            'reason', case when v_new_state = 'opted_out'
                                           then 'candidate_opt_out' else 'wrong_number' end,
                            'source', 'candidate'));
    end if;

    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      -- The one place `candidate` is the truthful actor type: the
      -- outcome originated with the person on the line.
      ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
       'phone_opt_out_recorded', 'phone_engagement', v_eng.id::text, 'success',
       -- `suppression_written` is read from what actually happened. An
       -- engagement with no number on record CANNOT suppress a line it
       -- does not know, and saying so is better than implying a control
       -- that was not applied. Such an engagement is also undialable
       -- (admission refuses `phone_invalid`), so the two facts are
       -- coherent — but an operator must be able to see the gap.
       jsonb_build_object('outcome', v_new_state, 'reason', v_reason,
                          'event_type', p_event_type,
                          'suppression_written', v_suppressed));
  end if;

  -- ▼ 0114 C7-a/C2-a/C7-b tail
  -- C7 (R5): the withdrawn engagement's own system_deferral slot is
  -- cancelled. Only the C7 branch reaches opted_out from `scheduled`.
  if v_new_state = 'opted_out' and v_eng.state = 'scheduled' then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed')
       and source = 'system_deferral';
  end if;
  -- ▼ 0254 opt-out
  -- An opt-out before consent leaves no live appointment on this engagement.
  -- `schedule_phone_appointment` refuses while `dialing` and a booked dial
  -- fulfils its slot at admission, but a slot booked while prerequisites
  -- were pending stays live through `eligible` and a cold dial. Every live
  -- slot of the engagement is cancelled, whoever booked it: the person asked
  -- not to be called. A status-only update (the 0092 window trigger does not
  -- re-check it), taken before call_sessions in the pinned lock order.
  if v_optout_pre_consent then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed');
  end if;
  -- ▲ 0254 opt-out

  -- ▼ M065 inbound appointments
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
  -- call_sessions is LAST in the pinned lock order (engagement,
  -- appointment, then sessions); both statements below sit there.
  --
  -- C2: release the deferred leg's 0107 engagement claim, guarded on this
  -- engagement's own claim (the 0113 E4 statement's shape). The leg is
  -- still in_progress until partial-finalize, so under 0112's live-only
  -- index the next dial's createSession would otherwise hit 23505.
  if v_detach_session then
    update screening_v2.call_sessions
       set phone_engagement_id = null
     where phone_engagement_id = v_eng.id
       and id in (v_eng.session_id, v_att.session_id);
  end if;

  -- C7: a withdrawn or wrong-number candidate's live session is CANCELLED
  -- with the truthful reason (purge-and-suppress, 0042), never left
  -- in_progress for partial-finalize to complete and score.
  if v_new_state in ('opted_out','wrong_number') and v_eng.session_id is not null then
    update screening_v2.call_sessions
       set status          = 'cancelled',
           terminal_reason = case when v_new_state = 'opted_out'
                                  then 'candidate_opt_out' else 'wrong_number' end,
           ended_at        = coalesce(ended_at, p_now),
           updated_at      = p_now
     where id = v_eng.session_id
       and status = 'in_progress';
  end if;
  -- ▼ 0168 not interested: the live session is cancelled with its own
  -- reason, never left in_progress for partial-finalize to complete and score.
  if v_new_state = 'cancelled' and v_reason = 'candidate_not_interested'
     and v_eng.session_id is not null then
    update screening_v2.call_sessions
       set status          = 'cancelled',
           terminal_reason = 'not_interested',
           ended_at        = coalesce(ended_at, p_now),
           updated_at      = p_now
     where id = v_eng.session_id
       and status = 'in_progress';
  end if;
  -- ▲ 0168 not interested
  -- ▲ 0114 C7-a/C2-a/C7-b tail
  return jsonb_build_object('status', 'applied', 'applied', true,
                            'ignored_reason', null,
                            'event_id', v_row_id, 'duplicate', false,
                            'engagement_state', coalesce(v_new_state, v_eng.state),
                            'attempt_state', coalesce(v_att_state, v_att.state));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §10. Who may call what.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- 0001's default privileges would hand every new function to service_role; the internal helpers are
-- called only from the security-definer functions above.
revoke all on function screening_v2.phone_inbound_max_live() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_max_live() to service_role;
revoke all on function screening_v2.phone_inbound_postcall_hold() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_postcall_hold() to service_role;
revoke all on function screening_v2.phone_inbound_unbridged_guard() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_unbridged_guard() to service_role;
revoke all on function screening_v2.phone_inbound_refusal_is_opt_out() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_refusal_is_opt_out() to service_role;
revoke all on function screening_v2.phone_inbound_reopen_closed() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_reopen_closed() to service_role;
revoke all on function screening_v2.phone_inbound_mismatch_releases_number() from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_mismatch_releases_number() to service_role;
revoke all on function screening_v2.phone_inbound_preconsent_next_at(text, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_preconsent_next_at(text, timestamptz, timestamptz) to service_role;
revoke all on function screening_v2.phone_inbound_server_take(text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_server_take(text, timestamptz) to service_role;
revoke all on function screening_v2.phone_inbound_server_release(text) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_server_release(text) to service_role;
revoke all on function screening_v2.end_phone_inbound_attempt_unbridged(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.end_phone_inbound_attempt_unbridged(uuid, text, timestamptz) to service_role;
revoke all on function screening_v2.end_phone_inbound_attempt_for_call(text, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.end_phone_inbound_attempt_for_call(text, text, timestamptz) to service_role;
revoke all on function screening_v2.phone_inbound_answer(text, text, text, timestamptz, text, boolean, text, text[], boolean, boolean) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_answer(text, text, text, timestamptz, text, boolean, text, text[], boolean, boolean) to service_role;
revoke all on function screening_v2.phone_inbound_hour_full(text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_hour_full(text, timestamptz) to service_role;
revoke all on function screening_v2.phone_inbound_set_session(text, uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_set_session(text, uuid) to service_role;
revoke all on function screening_v2.phone_inbound_mark_barrier(text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_mark_barrier(text, timestamptz) to service_role;
revoke all on function screening_v2.phone_session_inbound_context(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_session_inbound_context(uuid) to service_role;
revoke all on function screening_v2.phone_inbound_orphan_read(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_orphan_read(uuid[]) to service_role;
revoke all on function screening_v2.phone_inbound_pick_engagement(text, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_capacity_full(timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_marker_hold(uuid, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_clear_marker(uuid, timestamptz, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.open_phone_inbound_cycle(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_inbound_admit(uuid, text, boolean, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.phone_engagement_reached_dials(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_engagement_reached_dials(uuid) to service_role;
revoke all on function screening_v2.phone_due_row_dialable(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_due_row_dialable(uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean) from public, anon, authenticated;
grant execute on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean) to service_role;
revoke all on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz) to service_role;
revoke all on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz) to service_role;
revoke all on function screening_v2.release_ashby_number_after_identity_mismatch(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.release_ashby_number_after_identity_mismatch(uuid, timestamptz) to service_role;
revoke all on function screening_v2.reclaim_phone_attempt_leases(integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.reclaim_phone_attempt_leases(integer, timestamptz) to service_role;
revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) to service_role;

notify pgrst, 'reload schema';
